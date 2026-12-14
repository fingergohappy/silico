/**
 * CarbonDonHub：核心业务编排层。
 *
 * 连接左侧 AgentProvider 适配器、右侧 ChatTransport 适配器与底层 tmux/watcher/reaper。
 * 本文件零平台 SDK 依赖（不 import discord.js），可配合内存 MockTransport 全链路单测。
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import {
  NodeOfflineError,
  type ClusterHubHandlers,
  type ClusterHubServer,
} from '../cluster/hub-bridge.ts';
import {
  normalizeNodeId,
  paneStorageKey,
  parsePaneRef,
  sanitizeNodeName,
  type NodeToHubFrame,
  type SerializedFilePayload,
} from '../cluster/protocol.ts';
import { parseInterAgentTmuxSummary } from './background.ts';
import { loadAgentQuickCommands, loadTmuxQuickCommands } from '../config.ts';
import { logger } from '../infra/logger.ts';
import {
  capturePane,
  createSession,
  createWindow,
  getPane,
  killPane,
  killSession,
  listPanes,
  sendKeys,
  sendRawKeys,
  type SendKeysOptions,
  type TmuxPane,
} from '../infra/tmux.ts';
import { getProvider, listProviders } from '../providers/registry.ts';
import { COMMON_NAV_SHORTCUTS, resolveKeySpec } from '../providers/shortcuts.ts';
import type {
  AgentSlashCommand,
  ChatEntry,
  ModelStateSnapshot,
  PromptQuestion,
  ProviderShortcut,
} from '../providers/types.ts';
import type {
  ChatTransport,
  ClusterNodeSummary,
  CollabConfirmAction,
  CollabConfirmReason,
  CollabPeerIdentity,
  CollabPeerKind,
  CollabTrustSnapshot,
  DiscoveredPane,
  DmConfigAction,
  DmDraftAction,
  DmDraftCardPayload,
  DmGateAction,
  DmGateCardPayload,
  DmGuestMode,
  DmReceptionSnapshot,
  InboundAttachment,
  InboundDmMessage,
  InboundMessage,
  InboundMessageDelete,
  InboundMessageEdit,
  InboundReaction,
  Member,
  MemberKeysView,
  MemberQueueView,
  MemberScope,
  NotifyMode,
  OutboundFile,
  OutboundMessage,
  OutboundReplyRef,
  PaneContextPreview,
  PermissionPromptAction,
  PermissionPromptPayload,
  QueueActionKind,
  QueueActionResult,
  QueuedMessagePreview,
  QuestionPromptPayload,
  SendKeyResult,
  SwitchModelResult,
  SwitchScopeResult,
  SyncedAvatarAsset,
  TmuxActionResult,
  TmuxPaneView,
  TmuxQuickCommand,
  TransportHandlers,
  UsageSnapshot,
} from '../transports/types.ts';
import {
  filterAvatarPoolByProvider,
  listLocalAvatarFiles,
  loadAvatarPool,
  loadCustomAvatarUrls,
  pickRandomAvatar,
  resolveEmojiForAvatarUrl,
} from './avatars.ts';
import { CollabTrustStore } from './collab-trust.ts';
import { DmReceptionStore } from './dm-reception.ts';
import {
  detectPaneFrom,
  detectSinglePane,
  discoverAgentPanes,
  takePresenceSnapshot,
  verifyMemberPresence,
  verifyMemberPresenceFromSnapshot,
  type PresenceState,
} from './discover.ts';
import { EchoGuard, normalizeEchoText } from './echo-guard.ts';
import { injectToMember } from './injector.ts';
import { LiveProgressTracker } from './live-progress.ts';
import {
  formatInboundWithAttachments,
  MAX_OUTBOUND_FILE_BYTES,
  MAX_OUTBOUND_FILES,
  validateInlineFiles,
  validateOutboundFiles,
} from './media.ts';
import {
  extractMentions,
  replaceMentionsForDiscord,
  resolveDiscordMentionTokens,
  stripLeadingPersonaEmoji,
} from './mentions.ts';
import { Reaper } from './reaper.ts';
import { MemberRegistry, sanitizeAlias } from './registry.ts';
import { routeInboundMessage } from './router.ts';
import { SessionIndex } from './session-index.ts';
import { TranscriptWatcher } from './transcript-watcher.ts';
import { detectClaudeStatusLinePolarity } from '../providers/claude/models.ts';
import { parseUsageFromScreen, stripAnsi } from './usage.ts';

const log = logger('hub');
const PENDING_STALE_MS = 15 * 60_000;
const COLLAB_CONFIRM_STALE_MS = 30 * 60_000;
const MAX_PENDING_CONFIRMS_PER_PEER = 3;
const FORCE_CUT_IN_RE = /^(?:!!|！！)\s*([\s\S]+)$/;

type PendingCollabConfirm = {
  confirmId: string;
  cardMessageId?: string;
  reason: CollabConfirmReason;
  peer: CollabPeerIdentity;
  targetIds: string[];
  targetAliases: string[];
  text: string;
  attachments: InboundAttachment[];
  sourceChannelId: string;
  sourceMessageId: string;
  sourceGuildId?: string;
  createdAt: number;
};

type DmTurnContext = {
  guestUserId: string;
  guestName: string;
  guestUsername: string;
  dmChannelId: string;
  dmMessageId: string;
  deliveryMode: 'auto' | 'draft';
  originalText: string;
};

type PendingDmGate = {
  gateId: string;
  cardMessageId?: string;
  ev: InboundDmMessage;
  agentAlias: string;
  createdAt: number;
};

type PendingDmDraft = {
  draftId: string;
  cardMessageId?: string;
  dm: DmTurnContext;
  memberAlias: string;
  draftText: string;
  direction?: 'reply' | 'outbound';
  createdAt: number;
};

type PendingTurn = {
  id: string;
  channelId: string;
  messageId: string;
  stage: 'sent' | 'queued' | 'seen';
  watching: boolean;
  prompt: OutboundReplyRef;
  normalizedText: string;
  /** 若为 Hub 托管延迟发送（stage === 'queued'），保存待注入的完整文本（含已落盘附件路径） */
  deferredText?: string;
  /** 可直接预填到编辑框的原始正文（不含附件路径或 DM 提示词包装） */
  editableText?: string;
  /** 该目标已解析的附件列表（编辑排队正文时保留附件不丢失） */
  attachments?: InboundAttachment[];
  /** 原生编辑 Discord 消息时需要剥离的路由目标 Role ID */
  stripRoleIds?: string[];
  /** 若本轮来自外部访客 DM，记录回传目标与交付模式（auto / draft） */
  dmContext?: DmTurnContext;
  createdAt: number;
  injectedAt?: number;
};

export type HubConfig = {
  homeDir?: string;
  nodeName?: string;
  allowedUsers: string[];
  sessionAllowlist: string[];
  avatarBaseUrl?: string;
  avatarPoolUrls?: string[];
  reaperIntervalMs: number;
  watcherIntervalMs: number;
  cursorFile?: string;
  collabTrustFile?: string;
  dmReceptionFile?: string;
  collabMaxHops?: number;
  collabMaxHopsConfigured?: boolean;
  collabUserMaxHops?: number;
  collabUserMaxHopsConfigured?: boolean;
  collabTrustedPeers?: string[];
  collabDefaultRoom?: { guildId: string; channelId: string; aliasPrefix?: string };
  tmuxQuickCommands?: TmuxQuickCommand[];
};

export type JoinInput = {
  paneId: string;
  nodeId?: string;
  alias?: string;
  scope?: MemberScope;
  task?: string;
  providerId?: string;
  notifyMode?: NotifyMode;
  sessionId?: string;
  transcriptPath?: string;
  collabChannelId?: string;
  collabGuildId?: string;
};

export type JoinOutcome =
  | { ok: true; member: Member; updated: boolean; switchedScope?: boolean }
  | { ok: false; error: string };

export class CarbonDonHub {
  readonly registry: MemberRegistry;
  readonly collabTrust: CollabTrustStore;
  readonly dmReception: DmReceptionStore;
  readonly sessionIndex = new SessionIndex();
  readonly echoGuard = new EchoGuard();
  readonly liveProgress: LiveProgressTracker;
  readonly watcher: TranscriptWatcher;
  readonly reaper: Reaper;

  #cfg: HubConfig;
  #localNodeLabel: string;
  #cluster?: ClusterHubServer;
  #transport: ChatTransport;
  #startedAt = Date.now();
  #dismissing = new Set<string>();
  #switchingScope = new Set<string>();
  #joining = new Map<string, Promise<JoinOutcome>>();
  #syncedAvatarUrls: string[] = [];
  #syncedAvatarEntries: SyncedAvatarAsset[] = [];
  /** 按成员 FIFO 队列跟踪老大发来的消息，驱动 📨/⏳/⚡ → 👀 → ✅/❌ 反应流转，以及 Hub 托管待发队列 */
  #pendingQueue = new Map<string, PendingTurn[]>();
  #queueSeq = 0;
  #queuePaused = new Set<string>();
  #drainTimers = new Map<string, NodeJS.Timeout>();
  /** 按成员串行化入站投递，避免极快连发两条消息在注入与入队阶段竞态 */
  #memberDeliverChain = new Map<string, Promise<void>>();
  #verifyPresence: (member: Member) => Promise<PresenceState>;
  #sendKeysFn?: typeof import('../infra/tmux.ts').sendKeys;
  #sendRawKeysFn: (paneId: string, keys: readonly string[]) => Promise<void>;
  #capturePaneFn: (paneId: string, lines?: number, opts?: { ansi?: boolean }) => Promise<string>;
  #questionDismissDelayMs: number;
  #permissionCaptureDelayMs: number;
  #modelSwitchWaitMs: number;
  /** 记住每个小弟当前轮次对应的老大触发消息，用于过程卡与最终答复顶部引用 */
  #currentPrompt = new Map<string, OutboundReplyRef>();
  /** 短期缓存各小弟终端底栏解析出的上下文与额度快照（5s TTL，避免连续发卡重复抓屏） */
  #usageCache = new Map<string, { usage?: UsageSnapshot; at: number }>();
  /** 跟踪待老大回答的交互选择题卡片（ask_question / AskUserQuestion） */
  #pendingQuestions = new Map<
    string,
    { memberId: string; cardMessageId?: string; prompt: QuestionPromptPayload }
  >();
  /** 跟踪待老大处理的终端授权弹窗卡片（Notification permission_prompt） */
  #pendingPermissions = new Map<
    string,
    {
      memberId: string;
      cardMessageId?: string;
      targetMember: Member;
      prompt: PermissionPromptPayload;
      createdAt: number;
    }
  >();
  /** 协作群外部 Agent/Bot 连续自动互 @ 计数（老大或外部真人发话、点续轮后归零） */
  #collabAutoHops = 0;
  /** 协作群外部已信任真人连续自动 @ 计数（仅在启用 userMaxAutoHops > 0 时累加；老大发话或点续轮后归零） */
  #collabUserAutoHops = 0;
  /** 同房间本地小弟互 @ 计数（按 scope 分开统计，老大发话归零） */
  #localAutoHops = new Map<string, number>();
  /** 待老大点击确认的协作群外部请求卡片 */
  #pendingCollabConfirms = new Map<string, PendingCollabConfirm>();
  /** 待老大处理的 DM 陌生访客门卫卡片 */
  #pendingDmGates = new Map<string, PendingDmGate>();
  /** 待老大审批的 DM 代理回复草稿卡片 */
  #pendingDmDrafts = new Map<string, PendingDmDraft>();
  /** 防 turn_done hook 先于 watcher.tick() 到达时丢失 dmContext 的短时暂存（60s TTL） */
  #completedDmTurns = new Map<string, { dm: DmTurnContext; at: number }[]>();
  /** 访客首次自动礼貌回复节流（5 分钟内同一访客不重复刷 greeting） */
  #dmGreetAt = new Map<string, number>();

  constructor(opts: {
    config: HubConfig;
    registry: MemberRegistry;
    transport: ChatTransport;
    verifyPresence?: (member: Member) => Promise<PresenceState>;
    sendKeysFn?: typeof import('../infra/tmux.ts').sendKeys;
    sendRawKeysFn?: (paneId: string, keys: readonly string[]) => Promise<void>;
    capturePaneFn?: (paneId: string, lines?: number, opts?: { ansi?: boolean }) => Promise<string>;
    questionDismissDelayMs?: number;
    permissionCaptureDelayMs?: number;
    modelSwitchWaitMs?: number;
    liveEditThrottleMs?: number;
  }) {
    this.#cfg = opts.config;
    this.#localNodeLabel = sanitizeNodeName(
      opts.config.nodeName || hostname().split('.')[0] || 'local',
    );
    this.registry = opts.registry;
    this.collabTrust = new CollabTrustStore(opts.config.collabTrustFile, {
      defaultMaxHops: opts.config.collabMaxHops,
      defaultUserMaxHops: opts.config.collabUserMaxHops,
      overrideMaxHops: opts.config.collabMaxHopsConfigured,
      overrideUserMaxHops: opts.config.collabUserMaxHopsConfigured,
      preTrustedIds: opts.config.collabTrustedPeers,
      defaultRoom: opts.config.collabDefaultRoom,
    });
    this.dmReception = new DmReceptionStore(opts.config.dmReceptionFile);
    this.#transport = opts.transport;
    this.liveProgress = new LiveProgressTracker({ editThrottleMs: opts.liveEditThrottleMs });
    this.#verifyPresence = opts.verifyPresence ?? verifyMemberPresence;
    this.#sendKeysFn = opts.sendKeysFn;
    this.#sendRawKeysFn = opts.sendRawKeysFn ?? sendRawKeys;
    this.#capturePaneFn = opts.capturePaneFn ?? capturePane;
    this.#questionDismissDelayMs = opts.questionDismissDelayMs ?? 350;
    this.#permissionCaptureDelayMs = opts.permissionCaptureDelayMs ?? 150;
    this.#modelSwitchWaitMs = opts.modelSwitchWaitMs ?? 650;

    this.watcher = new TranscriptWatcher({
      registry: this.registry,
      cursorFile: this.#cfg.cursorFile,
      filterMember: (m) => !m.nodeId,
      isLiveWatching: (memberId) => this.#isLiveWatching(memberId),
      onEntries: (member, entries) => this.#onMirroredEntries(member, entries),
    });

    this.reaper = new Reaper({
      registry: this.registry,
      verifyPresence: (m) => this.#verifyPresenceForMember(m),
      ...(opts.verifyPresence
        ? {}
        : {
            verifyBatch: async (members: Member[]) => {
              const states = new Map<string, PresenceState>();
              const locals = members.filter((m) => !m.nodeId);
              const remotes = members.filter((m) => Boolean(m.nodeId));
              if (locals.length) {
                const snap = await takePresenceSnapshot();
                for (const m of locals) {
                  states.set(m.id, verifyMemberPresenceFromSnapshot(m, snap));
                }
              }
              if (remotes.length) {
                await Promise.all(
                  remotes.map(async (m) => {
                    states.set(m.id, await this.#verifyPresenceForMember(m));
                  }),
                );
              }
              return states;
            },
          }),
      onOffline: async (member, state) => {
        const reason =
          state === 'pane_dead'
            ? '💤 终端已关闭，自动回收'
            : state === 'fingerprint_mismatch'
              ? '💤 终端已被其他进程接管，自动回收'
              : '💤 Agent 已退出，自动回收';
        await this.dismissMember(member.id, reason);
      },
      onCleanupOrphans: async () => {
        await this.cleanupOrphanRoles();
        await this.cleanupOrphanSoloChannels();
      },
    });
  }

  get localNodeLabel(): string {
    return this.#localNodeLabel;
  }

  listClusterNodes(): ClusterNodeSummary[] {
    const remote =
      this.#cluster?.listNodes().map((n) => ({ nodeId: n.nodeId, online: n.online })) ?? [];
    return [{ nodeId: this.#localNodeLabel, online: true, local: true }, ...remote];
  }

  listTmuxQuickCommands(): TmuxQuickCommand[] {
    if (this.#cfg.tmuxQuickCommands) return this.#cfg.tmuxQuickCommands;
    if (this.#cfg.homeDir) return loadTmuxQuickCommands(this.#cfg.homeDir);
    return [];
  }

  #toTmuxPaneView(pane: TmuxPane, nodeId?: string): TmuxPaneView {
    const existing = this.registry.findByPane(pane.paneId, nodeId ?? '');
    return {
      paneId: pane.paneId,
      nodeId,
      nodeLabel: nodeId ?? this.#localNodeLabel,
      session: pane.session,
      window: pane.window,
      windowName: pane.windowName,
      index: pane.index,
      fg: pane.fg,
      cwd: pane.cwd,
      display: pane.display,
      alreadyJoined: Boolean(existing),
      memberId: existing?.id,
      memberAlias: existing?.alias,
    };
  }

  async listTmuxPanes(targetNode?: string): Promise<TmuxPaneView[]> {
    const cleanTarget = targetNode?.trim();
    const fetchLocal = async (): Promise<TmuxPaneView[]> => {
      const all = await listPanes().catch(() => []);
      const allow = this.#cfg.sessionAllowlist;
      const filtered = allow.length ? all.filter((p) => allow.includes(p.session)) : all;
      return filtered.map((p) => this.#toTmuxPaneView(p, undefined));
    };
    const fetchRemote = async (nodeId: string): Promise<TmuxPaneView[]> => {
      if (!this.#cluster?.isOnline(nodeId)) return [];
      try {
        const list = await this.#cluster.call(nodeId, 'listAllPanes', {}, 6_000);
        return list.map((p) => this.#toTmuxPaneView(p, nodeId));
      } catch (err) {
        log.warn('列举远端节点 tmux pane 失败', { nodeId, err: String(err) });
        return [];
      }
    };

    let panes: TmuxPaneView[];
    if (cleanTarget && cleanTarget !== 'all') {
      const norm = normalizeNodeId(cleanTarget, this.#localNodeLabel);
      panes = norm ? await fetchRemote(norm) : await fetchLocal();
    } else {
      const remoteNodeIds = this.#cluster?.listOnlineNodeIds() ?? [];
      const [localList, ...remoteLists] = await Promise.all([
        fetchLocal(),
        ...remoteNodeIds.map((id) => fetchRemote(id)),
      ]);
      panes = [...localList, ...remoteLists.flat()];
    }

    return panes.sort((a, b) => {
      const aRemote = a.nodeId ? 1 : 0;
      const bRemote = b.nodeId ? 1 : 0;
      if (aRemote !== bRemote) return aRemote - bRemote;
      const byNode = (a.nodeId ?? '').localeCompare(b.nodeId ?? '', undefined, { numeric: true });
      if (byNode !== 0) return byNode;
      const bySession = a.session.localeCompare(b.session, undefined, { numeric: true });
      if (bySession !== 0) return bySession;
      if (a.window !== b.window) return a.window - b.window;
      return a.paneId.localeCompare(b.paneId, undefined, { numeric: true });
    });
  }

  async tmuxNewSession(args: {
    nodeId?: string;
    name: string;
    windowName?: string;
    cwd?: string;
    command?: string;
    waitMs?: number;
  }): Promise<TmuxActionResult> {
    const targetNodeId = normalizeNodeId(args.nodeId, this.#localNodeLabel);
    if (targetNodeId) {
      if (!this.#cluster?.isOnline(targetNodeId)) {
        return { ok: false, error: `节点 \`${targetNodeId}\` 当前离线，无法新建 session。` };
      }
      try {
        const res = await this.#cluster.call(
          targetNodeId,
          'tmuxNewSession',
          {
            name: args.name,
            windowName: args.windowName,
            cwd: args.cwd,
            command: args.command,
            waitMs: args.waitMs,
          },
          20_000,
        );
        if (!res.ok) return res;
        log.info('已在远端节点新建 tmux session', {
          nodeId: targetNodeId,
          session: res.pane.session,
          paneId: res.pane.paneId,
        });
        return {
          ok: true,
          pane: this.#toTmuxPaneView(res.pane, targetNodeId),
          screenTail: res.screenTail,
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (this.#cfg.sessionAllowlist.length && !this.#cfg.sessionAllowlist.includes(args.name.trim())) {
      return { ok: false, error: `session "${args.name}" 不在 SESSION_ALLOWLIST 中` };
    }
    try {
      const pane = await createSession({
        name: args.name,
        windowName: args.windowName,
        cwd: args.cwd,
      });
      let screenTail: string | undefined;
      const cmd = args.command?.trim();
      if (cmd) {
        await new Promise((r) => setTimeout(r, 300));
        await (this.#sendKeysFn ?? sendKeys)(pane.paneId, cmd, {
          enter: true,
          enterDelayMs: 60,
          bracketedPaste: false,
        });
        const waitMs = Math.max(0, Math.min(args.waitMs ?? 800, 10_000));
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
        screenTail = await this.#capturePaneFn(pane.paneId, 45).catch(() => '');
      }
      const latest = (await getPane(pane.paneId)) ?? pane;
      log.info('已在本机新建 tmux session', { session: latest.session, paneId: latest.paneId });
      return { ok: true, pane: this.#toTmuxPaneView(latest, undefined), screenTail };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async tmuxNewWindow(args: {
    nodeId?: string;
    session: string;
    windowName?: string;
    cwd?: string;
    command?: string;
    waitMs?: number;
  }): Promise<TmuxActionResult> {
    const targetNodeId = normalizeNodeId(args.nodeId, this.#localNodeLabel);
    if (targetNodeId) {
      if (!this.#cluster?.isOnline(targetNodeId)) {
        return { ok: false, error: `节点 \`${targetNodeId}\` 当前离线，无法新建 window。` };
      }
      try {
        const res = await this.#cluster.call(
          targetNodeId,
          'tmuxNewWindow',
          {
            session: args.session,
            windowName: args.windowName,
            cwd: args.cwd,
            command: args.command,
            waitMs: args.waitMs,
          },
          20_000,
        );
        if (!res.ok) return res;
        log.info('已在远端节点新建 tmux window', {
          nodeId: targetNodeId,
          session: res.pane.session,
          paneId: res.pane.paneId,
        });
        return {
          ok: true,
          pane: this.#toTmuxPaneView(res.pane, targetNodeId),
          screenTail: res.screenTail,
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (
      this.#cfg.sessionAllowlist.length &&
      !this.#cfg.sessionAllowlist.includes(args.session.trim())
    ) {
      return { ok: false, error: `session "${args.session}" 不在 SESSION_ALLOWLIST 中` };
    }
    try {
      const pane = await createWindow({
        session: args.session,
        windowName: args.windowName,
        cwd: args.cwd,
      });
      let screenTail: string | undefined;
      const cmd = args.command?.trim();
      if (cmd) {
        await new Promise((r) => setTimeout(r, 300));
        await (this.#sendKeysFn ?? sendKeys)(pane.paneId, cmd, {
          enter: true,
          enterDelayMs: 60,
          bracketedPaste: false,
        });
        const waitMs = Math.max(0, Math.min(args.waitMs ?? 800, 10_000));
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
        screenTail = await this.#capturePaneFn(pane.paneId, 45).catch(() => '');
      }
      const latest = (await getPane(pane.paneId)) ?? pane;
      log.info('已在本机新建 tmux window', { session: latest.session, paneId: latest.paneId });
      return { ok: true, pane: this.#toTmuxPaneView(latest, undefined), screenTail };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async tmuxRunCommand(args: {
    paneId: string;
    nodeId?: string;
    command: string;
    waitMs?: number;
  }): Promise<TmuxActionResult> {
    const parsed = parsePaneRef(args.paneId);
    const paneId = parsed.paneId;
    const targetNodeId = normalizeNodeId(args.nodeId ?? parsed.nodeId, this.#localNodeLabel);
    const cmd = args.command.trim();
    if (!cmd) return { ok: false, error: '命令不能为空' };

    if (targetNodeId) {
      if (!this.#cluster?.isOnline(targetNodeId)) {
        return { ok: false, error: `节点 \`${targetNodeId}\` 当前离线，无法执行命令。` };
      }
      try {
        const res = await this.#cluster.call(
          targetNodeId,
          'tmuxRunCommand',
          { paneId, command: cmd, waitMs: args.waitMs },
          20_000,
        );
        if (!res.ok) return res;
        log.info('已在远端 tmux pane 执行命令', { nodeId: targetNodeId, paneId });
        return {
          ok: true,
          pane: this.#toTmuxPaneView(res.pane, targetNodeId),
          screenTail: res.screenTail,
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const paneBefore = await getPane(paneId);
    if (!paneBefore) return { ok: false, error: `找不到 pane ${paneId}` };
    if (
      this.#cfg.sessionAllowlist.length &&
      !this.#cfg.sessionAllowlist.includes(paneBefore.session)
    ) {
      return { ok: false, error: `session "${paneBefore.session}" 不在 SESSION_ALLOWLIST 中` };
    }
    try {
      await (this.#sendKeysFn ?? sendKeys)(paneId, cmd, {
        enter: true,
        enterDelayMs: 60,
        bracketedPaste: false,
      });
      const waitMs = Math.max(0, Math.min(args.waitMs ?? 800, 10_000));
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      const latest = (await getPane(paneId)) ?? paneBefore;
      const screenTail = await this.#capturePaneFn(paneId, 45).catch(() => '');
      log.info('已在本机 tmux pane 执行命令', { paneId });
      return { ok: true, pane: this.#toTmuxPaneView(latest, undefined), screenTail };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async tmuxCaptureScreen(args: {
    paneId: string;
    nodeId?: string;
    lines?: number;
  }): Promise<TmuxActionResult> {
    const parsed = parsePaneRef(args.paneId);
    const paneId = parsed.paneId;
    const targetNodeId = normalizeNodeId(args.nodeId ?? parsed.nodeId, this.#localNodeLabel);

    if (targetNodeId) {
      if (!this.#cluster?.isOnline(targetNodeId)) {
        return { ok: false, error: `节点 \`${targetNodeId}\` 当前离线，无法截屏。` };
      }
      try {
        const [list, screenTail] = await Promise.all([
          this.#cluster.call(targetNodeId, 'listAllPanes', {}, 6_000),
          this.#cluster.call(targetNodeId, 'capturePane', { paneId, lines: args.lines ?? 45 }, 8_000),
        ]);
        const pane = list.find((p) => p.paneId === paneId);
        if (!pane) return { ok: false, error: `节点 \`${targetNodeId}\` 上找不到 pane ${paneId}` };
        return { ok: true, pane: this.#toTmuxPaneView(pane, targetNodeId), screenTail };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const pane = await getPane(paneId);
    if (!pane) return { ok: false, error: `找不到 pane ${paneId}` };
    if (this.#cfg.sessionAllowlist.length && !this.#cfg.sessionAllowlist.includes(pane.session)) {
      return { ok: false, error: `session "${pane.session}" 不在 SESSION_ALLOWLIST 中` };
    }
    const screenTail = await this.#capturePaneFn(paneId, args.lines ?? 45).catch(() => '');
    return { ok: true, pane: this.#toTmuxPaneView(pane, undefined), screenTail };
  }

  async tmuxSendRawKey(args: {
    paneId: string;
    nodeId?: string;
    keys: string[];
    waitMs?: number;
  }): Promise<TmuxActionResult> {
    const parsed = parsePaneRef(args.paneId);
    const paneId = parsed.paneId;
    const targetNodeId = normalizeNodeId(args.nodeId ?? parsed.nodeId, this.#localNodeLabel);
    if (targetNodeId) {
      if (!this.#cluster?.isOnline(targetNodeId)) {
        return { ok: false, error: `节点 \`${targetNodeId}\` 当前离线。` };
      }
      try {
        const r = await this.#cluster.call(targetNodeId, 'sendRawKeys', { paneId, keys: args.keys });
        if (!r.ok) return { ok: false, error: r.error };
        const waitMs = Math.max(0, Math.min(args.waitMs ?? 350, 5_000));
        if (waitMs > 0) await new Promise((res) => setTimeout(res, waitMs));
        return this.tmuxCaptureScreen({ paneId, nodeId: targetNodeId });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (this.#cfg.sessionAllowlist.length) {
      const pane = await getPane(paneId);
      if (!pane) return { ok: false, error: `找不到 pane ${paneId}` };
      if (!this.#cfg.sessionAllowlist.includes(pane.session)) {
        return { ok: false, error: `session "${pane.session}" 不在 SESSION_ALLOWLIST 中` };
      }
    }

    try {
      await this.#sendRawKeysFn(paneId, args.keys);
      const waitMs = Math.max(0, Math.min(args.waitMs ?? 350, 5_000));
      if (waitMs > 0) await new Promise((res) => setTimeout(res, waitMs));
      return this.tmuxCaptureScreen({ paneId });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async tmuxKill(args: {
    nodeId?: string;
    kind: 'pane' | 'session';
    target: string;
  }): Promise<{ ok: true; summary: string } | { ok: false; error: string }> {
    const parsed = args.kind === 'pane' ? parsePaneRef(args.target) : { paneId: args.target };
    const cleanTarget = parsed.paneId.trim();
    const targetNodeId = normalizeNodeId(args.nodeId ?? parsed.nodeId, this.#localNodeLabel);
    const nodeLabel = targetNodeId ?? this.#localNodeLabel;

    const matchesSession = (m: Member, session: string): boolean => {
      if (m.paneSession) return m.paneSession === session;
      const prefix = m.nodeId ? `${m.nodeId} · ${session} · ` : `${session} · `;
      return m.paneDisplay.startsWith(prefix);
    };

    // 若待关闭的 pane / session 中有已入群小弟，提前找出来并在关闭后立刻优雅退场
    const toDismiss =
      args.kind === 'pane'
        ? [this.registry.findByPane(cleanTarget, targetNodeId ?? '')].filter(
            (m): m is Member => Boolean(m),
          )
        : this.registry
            .listByNode(targetNodeId)
            .filter((m) => matchesSession(m, cleanTarget));

    if (targetNodeId) {
      if (!this.#cluster?.isOnline(targetNodeId)) {
        return { ok: false, error: `节点 \`${targetNodeId}\` 当前离线，无法关闭。` };
      }
      try {
        const res = await this.#cluster.call(targetNodeId, 'tmuxKill', {
          kind: args.kind,
          target: cleanTarget,
        });
        if (!res.ok) return res;
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    } else {
      if (this.#cfg.sessionAllowlist.length) {
        if (args.kind === 'session') {
          if (!this.#cfg.sessionAllowlist.includes(cleanTarget)) {
            return { ok: false, error: `session "${cleanTarget}" 不在 SESSION_ALLOWLIST 中` };
          }
        } else {
          const pane = await getPane(cleanTarget);
          if (!pane) return { ok: false, error: `找不到 pane ${cleanTarget}` };
          if (!this.#cfg.sessionAllowlist.includes(pane.session)) {
            return { ok: false, error: `session "${pane.session}" 不在 SESSION_ALLOWLIST 中` };
          }
        }
      }
      try {
        if (args.kind === 'session') await killSession(cleanTarget);
        else await killPane(cleanTarget);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    for (const m of toDismiss) {
      await this.dismissMember(m.id, '🛑 老大通过 /tmux 关闭了终端').catch(() => {});
    }

    const kindLabel = args.kind === 'session' ? 'session' : 'pane';
    log.info('已通过 /tmux 关闭终端', { nodeId: targetNodeId, kind: args.kind, target: cleanTarget });
    return {
      ok: true,
      summary: `🗑️ 已关闭 **${nodeLabel}** 的 ${kindLabel} \`${cleanTarget}\`${
        toDismiss.length ? `（已同步退场 ${toDismiss.length} 位小弟）` : ''
      }。`,
    };
  }

  attachCluster(cluster: ClusterHubServer): void {
    this.#cluster = cluster;
  }

  createClusterHandlers(): ClusterHubHandlers {
    return {
      onNodeConnected: async (info) => {
        this.#syncNodeMembers(info.nodeId);
        for (const m of this.registry.listByNode(info.nodeId)) {
          if (this.#hasDeferredItem(m.id) && !this.#queuePaused.has(m.id) && !this.#isMemberBusy(m.id)) {
            this.#scheduleDeferredDrain(m, 300);
          }
        }
      },
      onHook: async (nodeId, providerId, payload) => {
        await this.handleHookIngress(providerId, payload, nodeId);
      },
      onEntries: async (nodeId, memberId, paneId, entries) => {
        const member =
          this.registry.get(memberId) ?? this.registry.findByPane(paneId, nodeId);
        if (!member) return;
        await this.#onMirroredEntries(member, entries);
      },
      onCliRequest: async (nodeId, req) => this.#handleRemoteCliRequest(nodeId, req),
    };
  }

  #syncNodeMembers(nodeId: string | undefined): void {
    if (!nodeId || !this.#cluster) return;
    const members = this.registry.listByNode(nodeId);
    const liveWatchingIds = members
      .filter((m) => this.#isLiveWatching(m.id))
      .map((m) => m.id);
    this.#cluster.sendFrame(nodeId, {
      type: 'sync_members',
      members,
      liveWatchingIds,
    });
  }

  async #verifyPresenceForMember(member: Member): Promise<PresenceState> {
    if (!member.nodeId) return this.#verifyPresence(member);
    if (!this.#cluster?.isOnline(member.nodeId)) return 'node_offline';
    try {
      return await this.#cluster.call(member.nodeId, 'verifyPresence', { member });
    } catch (err) {
      log.warn('远端节点在线检测失败，按离线保护处理', {
        nodeId: member.nodeId,
        paneId: member.paneId,
        err: String(err),
      });
      return 'node_offline';
    }
  }

  async #sendKeysForMember(
    member: Member,
    text: string,
    opts: SendKeysOptions = {},
  ): Promise<void> {
    if (!member.nodeId) {
      await (this.#sendKeysFn ?? sendKeys)(member.paneId, text, opts);
      return;
    }
    if (!this.#cluster?.isOnline(member.nodeId)) {
      throw new NodeOfflineError(member.nodeId);
    }
    const res = await this.#cluster.call(member.nodeId, 'sendKeys', {
      paneId: member.paneId,
      text,
      enter: opts.enter,
      enterDelayMs: opts.enterDelayMs,
      bracketedPaste: opts.bracketedPaste,
      ...(opts.submitKeys?.length ? { submitKeys: [...opts.submitKeys] } : {}),
    });
    if (!res.ok) throw new Error(res.error);
  }

  async #sendRawKeysForMember(member: Member, keys: readonly string[]): Promise<void> {
    if (!member.nodeId) {
      await this.#sendRawKeysFn(member.paneId, keys);
      return;
    }
    if (!this.#cluster?.isOnline(member.nodeId)) {
      throw new NodeOfflineError(member.nodeId);
    }
    const res = await this.#cluster.call(member.nodeId, 'sendRawKeys', {
      paneId: member.paneId,
      keys: [...keys],
    });
    if (!res.ok) throw new Error(res.error);
  }

  async #capturePaneForMember(
    member: Member,
    lines = 24,
    opts?: { ansi?: boolean },
  ): Promise<string> {
    if (!member.nodeId) {
      return this.#capturePaneFn(member.paneId, lines, opts);
    }
    if (!this.#cluster?.isOnline(member.nodeId)) return '';
    return this.#cluster.call(member.nodeId, 'capturePane', {
      paneId: member.paneId,
      lines,
      ...(opts?.ansi ? { ansi: true } : {}),
    });
  }

  #parseUsageForMember(member: Member, rawScreenTail: string): UsageSnapshot | undefined {
    const hints =
      member.providerId === 'claude' && !member.nodeId
        ? detectClaudeStatusLinePolarity(process.env, member.transcriptPath)
        : undefined;
    return parseUsageFromScreen(rawScreenTail, member.providerId, hints);
  }

  async #captureUsageForMember(
    member: Member,
    opts?: { fresh?: boolean },
  ): Promise<UsageSnapshot | undefined> {
    const now = Date.now();
    const cached = this.#usageCache.get(member.id);
    if (!opts?.fresh && cached && now - cached.at < 5_000) {
      return cached.usage;
    }
    const timeout = new Promise<string>((resolve) => {
      const t = setTimeout(() => resolve(''), 1_500);
      t.unref?.();
    });
    const tail = await Promise.race([
      this.#capturePaneForMember(member, 12, { ansi: true }).catch(() => ''),
      timeout,
    ]);
    const usage = this.#parseUsageForMember(member, tail);
    this.#usageCache.set(member.id, { usage, at: Date.now() });
    return usage;
  }

  async #fetchHistoryForMember(
    member: Member,
    limit: number,
    timeoutMs?: number,
  ): Promise<{ entries: ChatEntry[]; source?: string }> {
    if (member.nodeId) {
      if (!this.#cluster?.isOnline(member.nodeId)) return { entries: [] };
      return this.#cluster.call(
        member.nodeId,
        'fetchHistory',
        {
          providerId: member.providerId,
          paneId: member.paneId,
          sessionId: member.sessionId,
          transcriptPath: member.transcriptPath,
          cwd: member.cwd,
          limit,
        },
        timeoutMs,
      );
    }
    const provider = getProvider(member.providerId);
    if (!provider) return { entries: [] };
    return provider.fetchHistory(
      {
        paneId: member.paneId,
        sessionId: member.sessionId,
        transcriptPath: member.transcriptPath,
        cwd: member.cwd,
      },
      limit,
    );
  }

  /** 单聊新入场时自动回放最近 1~2 条原生对话历史，方便老大直接衔接上下文。 */
  async #postSoloRecentHistory(member: Member): Promise<void> {
    if (member.scope !== 'solo') return;
    if (!member.sessionId && !member.transcriptPath) return;
    try {
      const { entries } = await this.#fetchHistoryForMember(member, 2, 5_000);
      const turns = entries
        .filter(
          (e) =>
            (e.role === 'user' && parseInterAgentTmuxSummary(e.text) === null) ||
            (e.role === 'assistant' && e.isFinal !== false),
        )
        .slice(-2);
      if (!turns.length) return;

      const postedIds: string[] = [];
      for (const e of turns) {
        const text = e.text.trim();
        if (!text) continue;
        const ids = await this.#transport.postAs(
          member,
          e.role === 'user'
            ? {
                style: 'user_echo',
                title: '📜 最近历史 · 👤 我',
                text: text.length > 800 ? `${text.slice(0, 799)}…` : text,
              }
            : {
                style: 'reply',
                title: '📜 最近历史',
                text,
              },
        );
        postedIds.push(...ids);
      }
      if (postedIds.length) {
        this.registry.recordMessages(member.id, postedIds);
      }
    } catch (err) {
      log.debug('单聊回放最近历史失败（忽略）', {
        alias: member.alias,
        nodeId: member.nodeId,
        err: String(err),
      });
    }
  }

  async #resolveAttachmentsForMember(
    member: Member,
    attachments: InboundAttachment[],
    nodeCache: Map<string, InboundAttachment[]>,
  ): Promise<InboundAttachment[]> {
    if (!member.nodeId || !attachments.length) return attachments;
    const cached = nodeCache.get(member.nodeId);
    if (cached) return cached;

    const MAX_BATCH_RAW_BYTES = 18 * 1024 * 1024; // 单批 base64 后 ≤ 24MB，低于 32MB WS 帧上限
    const items: { origIdx: number; payload: SerializedFilePayload; rawBytes: number }[] = [];
    for (let i = 0; i < attachments.length; i++) {
      const att = attachments[i]!;
      if (att.localPath && existsSync(att.localPath)) {
        try {
          const buf = await readFile(att.localPath);
          if (buf.byteLength > MAX_OUTBOUND_FILE_BYTES) {
            log.warn('跳过超过单文件 20MB 上限的远端附件', {
              nodeId: member.nodeId,
              name: att.name,
              bytes: buf.byteLength,
            });
            continue;
          }
          items.push({
            origIdx: i,
            payload: { name: att.name, base64: buf.toString('base64') },
            rawBytes: buf.byteLength,
          });
        } catch {
          /* 读取失败保留为传输失败 */
        }
      }
    }

    const cloned: InboundAttachment[] = attachments.map((a) => ({
      ...a,
      localPath: undefined,
    }));

    if (items.length && this.#cluster?.isOnline(member.nodeId)) {
      const batches: (typeof items)[] = [];
      let curBatch: typeof items = [];
      let curBytes = 0;
      for (const item of items) {
        if (curBatch.length && curBytes + item.rawBytes > MAX_BATCH_RAW_BYTES) {
          batches.push(curBatch);
          curBatch = [];
          curBytes = 0;
        }
        curBatch.push(item);
        curBytes += item.rawBytes;
      }
      if (curBatch.length) batches.push(curBatch);

      for (const batch of batches) {
        try {
          const res = await this.#cluster.call(
            member.nodeId,
            'saveInboundFiles',
            { files: batch.map((b) => b.payload) },
            30_000,
          );
          for (let k = 0; k < batch.length; k++) {
            const origIdx = batch[k]!.origIdx;
            const remotePath = res.localPaths[k];
            if (remotePath) {
              cloned[origIdx]!.localPath = remotePath;
            }
          }
        } catch (err) {
          log.warn('向远端节点传输附件失败', {
            nodeId: member.nodeId,
            err: String(err),
          });
        }
      }
    }

    nodeCache.set(member.nodeId, cloned);
    return cloned;
  }

  async #handleRemoteCliRequest(
    nodeId: string,
    req: Extract<NodeToHubFrame, { type: 'cli_req' }>,
  ): Promise<{ status: number; body: unknown }> {
    const body = req.body ?? {};
    switch (req.action) {
      case 'members':
        return { status: 200, body: { ok: true, members: this.registry.list() } };

      case 'join': {
        if (!body.paneId) return { status: 400, body: { ok: false, error: 'missing paneId' } };
        const out = await this.joinMember({
          paneId: body.paneId,
          nodeId,
          alias: body.alias,
          scope: body.scope,
          task: body.task,
          providerId: body.providerId,
          notifyMode: body.notifyMode,
        });
        return { status: out.ok ? 200 : 400, body: out };
      }

      case 'leave': {
        const lookup = body.target || body.paneId;
        if (!lookup) {
          return { status: 400, body: { ok: false, error: 'missing target or paneId' } };
        }
        const member = this.registry.findByTarget(lookup, nodeId);
        if (!member) {
          return { status: 404, body: { ok: false, error: `未找到已入群的小弟 ${lookup}` } };
        }
        const reason = body.note?.trim()
          ? `👋 小弟主动退场：${body.note.trim()}`
          : '👋 小弟已完成任务，主动退场';
        await this.dismissMember(member.id, reason);
        return { status: 200, body: { ok: true, alias: member.alias, paneId: member.paneId } };
      }

      case 'rename': {
        const lookup = body.target || body.paneId;
        if (!lookup || !body.name?.trim()) {
          return { status: 400, body: { ok: false, error: 'missing target/paneId or name' } };
        }
        const member = this.registry.findByTarget(lookup, nodeId);
        if (!member) {
          return { status: 400, body: { ok: false, error: `找不到已入群的小弟 ${lookup}` } };
        }
        const out = await this.renameMember(member.id, body.name);
        return { status: out.ok ? 200 : 400, body: out };
      }

      case 'say': {
        const lookup = body.target || body.paneId;
        const inlineFiles: OutboundFile[] = (body.files ?? []).map((f) => ({
          name: f.name,
          content: Buffer.from(f.base64, 'base64'),
        }));
        if (!lookup || (!body.text?.trim() && !inlineFiles.length)) {
          return { status: 400, body: { ok: false, error: 'missing target/paneId or text/files' } };
        }
        const member = this.registry.findByTarget(lookup, nodeId);
        if (!member) {
          return { status: 400, body: { ok: false, error: `找不到已入群的小弟 ${lookup}` } };
        }
        const out = await this.postManualMessage(member.id, {
          text: body.text,
          inlineFiles,
          mentions: body.mentions,
        });
        return { status: out.ok ? 200 : 400, body: out };
      }

      case 'dm_guests':
        return { status: 200, body: { ok: true, snapshot: this.getDmSnapshot() } };

      case 'dm_send': {
        const to = body.to?.trim() ?? '';
        const text = body.text?.trim() ?? '';
        if (!to || !text) {
          return { status: 400, body: { ok: false, error: 'missing to or text' } };
        }
        const lookup = body.target || body.paneId;
        const caller = lookup ? this.registry.findByTarget(lookup, nodeId) : undefined;
        const out = await this.initiateOutboundDm({
          to,
          text,
          fromTarget: caller?.id ?? lookup,
          forceDraft: Boolean(body.draft),
        });
        return { status: out.ok ? 200 : 400, body: out };
      }
    }
  }

  transportHandlers(): TransportHandlers {
    return {
      onUserMessage: (ev) => this.handleInboundMessage(ev),
      onMessageEdit: (ev) => this.handleInboundMessageEdit(ev),
      onMessageDelete: (ev) => this.handleInboundMessageDelete(ev),
      onReaction: (ev) => this.handleReaction(ev),
      onJoinCommand: async ({
        paneId,
        nodeId,
        scope,
        alias,
        task,
        collabChannelId,
        collabGuildId,
      }) => {
        const res = await this.joinMember({
          paneId,
          nodeId,
          scope,
          alias,
          task,
          collabChannelId,
          collabGuildId,
        });
        if (!res.ok) return `❌ 加入失败：${res.error}`;
        const m = res.member;
        const where =
          m.scope === 'solo'
            ? m.soloRoomKind === 'channel'
              ? `专属单聊频道${m.threadId ? ` <#${m.threadId}>` : ''}`
              : `专属单聊子区${m.threadId ? ` <#${m.threadId}>` : ''}`
            : m.scope === 'collab'
              ? `共享协作群${m.collabChannelId ? ` <#${m.collabChannelId}>` : ''}`
              : '主群';
        const actionVerb = res.switchedScope ? '切换至' : res.updated ? '更新并进入' : '进入';
        return `${m.emoji} **${m.alias}** 已${actionVerb}${where}（\`${m.paneDisplay}\`）`;
      },
      onLeaveCommand: async ({ target, all, channelId, reason }) => {
        if (all || target?.toLowerCase() === 'all') {
          const allMembers = this.registry.list();
          if (!allMembers.length) return '作战室里目前没有在场的小弟。';
          for (const m of allMembers) {
            await this.dismissMember(m.id, reason ?? '🚪 老大下令全员退下');
          }
          return `✅ 已让全部 ${allMembers.length} 名小弟退下。`;
        }
        const resolved = target
          ? this.registry.findByTarget(target)
          : channelId
            ? this.registry.findByThread(channelId)
            : undefined;
        if (!target && !resolved) return '请指定要退下的小弟，或传 `all: true` 清场。';
        if (!resolved) return `找不到在场的小弟 \`${target}\`。`;
        await this.dismissMember(resolved.id, reason ?? '🚪 老大在群里请出退下');
        return `✅ **${resolved.alias}** 已退下。`;
      },
      onRenameCommand: async ({ target, newName }) => {
        const res = await this.renameMember(target, newName);
        if (!res.ok) return `❌ 改名失败：${res.error}`;
        return `✅ **${res.oldAlias}** 已改名为 **${res.member.alias}**。`;
      },
      onSwitchScopeCommand: async ({
        target,
        targetScope,
        channelId,
        collabChannelId,
        collabGuildId,
        beforeRetireOld,
        retireDelayMs,
      }) => {
        let member: Member | undefined;
        if (target?.trim()) {
          member = this.registry.findByTarget(target);
          if (!member) return { ok: false, error: `找不到在场的小弟 \`${target}\`。` };
        } else if (targetScope === 'group') {
          member = channelId ? this.registry.findByThread(channelId) : undefined;
          if (!member && channelId && channelId === this.#transport.getCollabChannelId?.()) {
            const collabs = this.registry.listByScope('collab');
            if (collabs.length === 1) {
              member = collabs[0];
            } else if (collabs.length === 0) {
              return { ok: false, error: '协作群里目前没有我方派驻的小弟。' };
            } else {
              return {
                ok: false,
                error: '协作群有多个我方小弟，请指定要撤回主群的小弟。',
              };
            }
          }
          if (!member) {
            const solos = this.registry.listByScope('solo');
            if (solos.length === 1) {
              member = solos[0];
            } else if (solos.length === 0) {
              const collabs = this.registry.listByScope('collab');
              if (collabs.length === 1) {
                member = collabs[0];
              } else if (collabs.length > 1) {
                return { ok: false, error: '协作群有多位小弟，请指定要撤回主群的小弟。' };
              } else {
                return { ok: false, error: '当前没有在单聊或协作群中的小弟。' };
              }
            } else {
              return {
                ok: false,
                error:
                  '当前有多个单聊小弟，请到对应单聊频道内直接发 `/group`，或在 `/agents`、`/crew` 里点「转群聊」。',
              };
            }
          }
        } else if (targetScope === 'collab') {
          member = channelId ? this.registry.findByThread(channelId) : undefined;
          if (!member) {
            const groups = this.registry.listByScope('group');
            if (groups.length === 1) {
              member = groups[0];
            } else if (groups.length === 0) {
              return { ok: false, error: '主群里目前没有可派入协作群的小弟，请指定目标小弟。' };
            } else {
              return { ok: false, error: '主群有多位小弟，请指定要派入协作群的小弟。' };
            }
          }
        } else {
          member = channelId ? this.registry.findByThread(channelId) : undefined;
          if (!member) {
            const groups = this.registry.listByScope('group');
            if (groups.length === 1) {
              member = groups[0];
            } else if (groups.length === 0) {
              return { ok: false, error: '主群里目前没有可转单聊的小弟。' };
            } else {
              return {
                ok: false,
                error: '主群有多位小弟，请在 `/solo` 后选择要转单聊的小弟。',
              };
            }
          }
        }
        return this.switchMemberScope(member!.id, targetScope, {
          collabChannelId,
          collabGuildId,
          beforeRetireOld,
          retireDelayMs,
        });
      },
      onModeCommand: async ({ target, mode }) => {
        const m = this.registry.findByTarget(target);
        if (!m) return `找不到在场的小弟 \`${target}\`。`;
        const prevMode = m.notifyMode;
        if (prevMode === 'quiet' && mode !== 'quiet') {
          await this.#anchorMemberTranscript(m);
        }
        const updated = this.registry.patch(m.id, { notifyMode: mode }) ?? m;
        const turn = this.liveProgress.get(m.id);
        if (turn) {
          if (mode === 'verbose') {
            turn.active = true;
            turn.compact = false;
            turn.dirty = true;
            await this.liveProgress.flush(updated, this.#liveIo(), { force: true });
          } else if (mode === 'reply') {
            if (!turn.viaReaction) {
              turn.active = true;
              turn.compact = true;
              turn.dirty = true;
              await this.liveProgress.flush(updated, this.#liveIo(), { force: true });
            }
          } else if (!turn.viaReaction) {
            turn.active = false;
            turn.compact = false;
          }
        }
        if (updated.nodeId) {
          this.#syncNodeMembers(updated.nodeId);
          if (mode !== 'quiet') {
            this.#cluster?.sendFrame(updated.nodeId, { type: 'kick_watcher' });
          }
        } else if (mode !== 'quiet') {
          this.watcher.kick();
        }
        return `✅ **${m.alias}** 推送模式已切换为 \`${mode}\`。`;
      },
      onHistoryCommand: async ({ target, limit }) => {
        const m = this.registry.findByTarget(target);
        if (!m) return `找不到在场的小弟 \`${target}\`。`;
        if (m.nodeId && !this.#cluster?.isOnline(m.nodeId)) {
          return `节点 \`${m.nodeId}\` 当前离线，暂时无法拉取 **${m.alias}** 的历史记录。`;
        }
        const provider = getProvider(m.providerId);
        if (!provider) return `未找到 ${m.providerId} 适配器。`;
        const { entries } = await this.#fetchHistoryForMember(
          m,
          Math.max(1, Math.min(limit, 20)),
        );
        const turns = entries.filter(
          (e) =>
            (e.role === 'user' && parseInterAgentTmuxSummary(e.text) === null) ||
            (e.role === 'assistant' && e.isFinal !== false),
        );
        if (!turns.length) return `未找到 **${m.alias}** 的原生会话历史。`;
        // 一条消息一条消息分开推送，明确区分「我的话」与「Agent 的话」
        const postedIds: string[] = [];
        for (const e of turns) {
          const ids = await this.#transport.postAs(
            m,
            e.role === 'user'
              ? { style: 'user_echo', title: '👤 我（历史记录）', text: e.text }
              : { style: 'reply', text: e.text },
          );
          postedIds.push(...ids);
        }
        this.registry.recordMessages(m.id, postedIds);
        return `✅ 已逐条拉取 **${m.alias}** 最近 ${turns.length} 条对话历史。`;
      },
      onAllCommand: async ({ text }) => {
        const targets = this.registry.listByScope('group');
        if (!targets.length) return '主群里目前没有在场的小弟。';
        const promptRef: OutboundReplyRef = { text: text.trim(), source: 'discord' };
        const results: string[] = [];
        for (const m of targets) {
          await this.#serializeMemberDelivery(m.id, async () => {
            const active = await this.#ensureReplyModeForDiscord(m);
            const wasBusy = this.#isMemberBusy(active.id);
            const r = await injectToMember(active, text, {
              echoGuard: this.echoGuard,
              verifyPresence: (member) => this.#verifyPresenceForMember(member),
              sendKeysFn: (_paneId, t, opts) => this.#sendKeysForMember(active, t, opts),
            });
            results.push(r.ok ? `✅ ${active.alias}` : `❌ ${active.alias} (${r.error})`);
            if (r.ok) {
              if (!wasBusy) {
                this.#setCurrentPrompt(active.id, promptRef);
                const lm = this.#liveModeFor(active);
                this.liveProgress.beginTurn(active.id, {
                  active: lm.active,
                  compact: lm.compact,
                  prompt: promptRef,
                });
                if (lm.active) {
                  await this.liveProgress.flush(active, this.#liveIo());
                }
              }
            } else if (r.code !== 'send_failed' && r.code !== 'node_offline') {
              await this.dismissMember(active.id, `💤 ${r.error}，自动回收`);
            }
          });
        }
        return `📣 已向主群小弟广播：\n${results.join('\n')}`;
      },
      onDismissAction: async (memberId) => {
        const m = this.registry.get(memberId);
        if (!m) return '这位小弟已经退下了。';
        await this.dismissMember(m.id, '🚪 老大点击按钮请出退下');
        return `✅ **${m.alias}** 已退下。`;
      },
      getMemberKeysView: (target) => this.getMemberKeysView(target),
      getMemberQueueView: (memberId) => this.getMemberQueueView(memberId),
      onQueueAction: (args) => this.handleQueueAction(args),
      onToggleLiveWatch: (args) => this.toggleLiveWatch(args),
      getCollabTrustSnapshot: () => this.getCollabTrustSnapshot(),
      getCollabRoomBinding: () => this.collabTrust.getRoom(),
      getCollabRoomBindings: () => this.collabTrust.listRooms(),
      onCollabBind: (args) => this.bindCollabChannel(args),
      onCollabUnbind: (args) => this.unbindCollabChannel(args),
      onCollabConfirmAction: (args) => this.handleCollabConfirmAction(args),
      onCollabTrustAdd: (peers) => this.handleCollabTrustAdd(peers),
      onCollabTrustAction: (args) => this.handleCollabTrustAction(args),
      onDmMessage: (ev) => this.handleInboundDm(ev),
      onDmBind: (args) => this.bindDmAgent(args),
      onDmDisable: () => this.disableDmReception(),
      getDmSnapshot: () => this.getDmSnapshot(),
      onDmGateAction: (args) => this.handleDmGateAction(args),
      getPendingDmDraft: (draftId) => this.getPendingDmDraft(draftId),
      onDmDraftAction: (args) => this.handleDmDraftAction(args),
      onDmConfigAction: (args) => this.handleDmConfigAction(args),
      onSendKeyAction: (args) => this.sendKeysToMember(args.target, args.keySpec, {
        waitCaptureMs: args.waitCaptureMs,
      }),
      onSwitchModelAction: (args) => this.switchMemberModel(args.target, args.familyId),
      onSwitchEffortAction: (args) => this.switchMemberEffort(args.target, args.effort),
      onRunSlashCommandAction: (args) => this.runMemberSlashCommand(args.target, args.command),
      getPendingQuestion: (askId) => this.getPendingQuestion(askId),
      onQuestionSelect: (args) => this.handleQuestionSelect(args),
      onQuestionSubmit: (args) => this.handleQuestionSubmit(args),
      onPermissionAction: (args) => this.handlePermissionAction(args),
      listDiscoverablePanes: () => this.listDiscoverablePanes(),
      peekPaneContext: (paneId, nodeId) => this.peekPaneContext(paneId, nodeId),
      listActiveMembers: () => this.registry.list(),
      getMembersUsageMap: async () => {
        const members = this.registry.list();
        const entries = await Promise.all(
          members.map(async (m) => [m.id, await this.#captureUsageForMember(m, { fresh: true })] as const),
        );
        const out: Record<string, UsageSnapshot> = {};
        for (const [id, u] of entries) {
          if (u) out[id] = u;
        }
        return out;
      },
      listClusterNodes: () => this.listClusterNodes(),
      listTmuxQuickCommands: () => this.listTmuxQuickCommands(),
      listTmuxPanes: (nodeId) => this.listTmuxPanes(nodeId),
      tmuxNewSession: (args) => this.tmuxNewSession(args),
      tmuxNewWindow: (args) => this.tmuxNewWindow(args),
      tmuxRunCommand: (args) => this.tmuxRunCommand(args),
      tmuxCaptureScreen: (args) => this.tmuxCaptureScreen(args),
      tmuxSendRawKey: (args) => this.tmuxSendRawKey(args),
      tmuxKill: (args) => this.tmuxKill(args),
      getHealthSummary: async () => {
        const panes = await this.listDiscoverablePanes();
        const transport = this.#transport.getConnectionHealth?.();
        return {
          members: this.registry.list().length,
          panes: panes.length,
          uptimeSec: Math.floor((Date.now() - this.#startedAt) / 1000),
          nodes: this.listClusterNodes(),
          ...(transport ? { transport } : {}),
        };
      },
    };
  }

  async start(): Promise<void> {
    await this.#transport.start(this.transportHandlers());
    await this.reconcileOnStart();
    for (const p of listProviders()) {
      p.warmModelCatalog?.();
    }
    this.watcher.start(this.#cfg.watcherIntervalMs);
    this.reaper.start(this.#cfg.reaperIntervalMs);
  }

  async stop(): Promise<void> {
    this.reaper.stop();
    this.watcher.stop();
    this.liveProgress.stop();
    for (const timer of this.#drainTimers.values()) clearTimeout(timer);
    this.#drainTimers.clear();
    this.registry.flush();
    await this.#transport.stop();
  }

  /** 启动时对账：清理离线期间死掉的小弟与残留的孤儿 Role/单聊频道，同步本机头像库到平台 CDN，并为成员补齐或升级头像。 */
  async reconcileOnStart(): Promise<void> {
    await this.reaper.sweep();
    await this.cleanupOrphanRoles();
    await this.cleanupOrphanSoloChannels();
    await this.#syncLocalAvatarPool();

    const useBaseUrl = Boolean(this.#cfg.avatarBaseUrl && !this.#cfg.avatarPoolUrls?.length);

    for (const m of this.registry.list()) {
      let current = m;
      const memberPoolSet = new Set(this.#resolveAvatarPool(m.providerId));
      const needsRefresh =
        !m.avatarUrl || (!useBaseUrl && memberPoolSet.size > 0 && !memberPoolSet.has(m.avatarUrl));
      const nextAvatarUrl = needsRefresh ? this.#pickAvatar(m.providerId) : m.avatarUrl;
      const matchedEmoji = resolveEmojiForAvatarUrl(this.#syncedAvatarEntries, nextAvatarUrl);
      const patch: Partial<Member> = {};
      if (needsRefresh && nextAvatarUrl !== m.avatarUrl) {
        patch.avatarUrl = nextAvatarUrl;
      }
      if (matchedEmoji && matchedEmoji !== m.emoji) {
        patch.emoji = matchedEmoji;
      }
      if (Object.keys(patch).length > 0) {
        current = this.registry.patch(m.id, patch) ?? m;
      }
      if (current.scope === 'solo' && current.threadId) {
        await this.#transport.syncSoloRoomName?.(current).catch(() => {});
      }
    }
    this.watcher.kick();
  }

  async #syncLocalAvatarPool(): Promise<void> {
    if (!this.#transport.syncAvatarAssetEntries && !this.#transport.syncAvatarAssets) return;
    const customUrls = loadCustomAvatarUrls({
      homeDir: this.#cfg.homeDir,
      envUrls: this.#cfg.avatarPoolUrls,
    });
    if (customUrls.length) return;
    if (this.#cfg.avatarBaseUrl) return;

    const files = listLocalAvatarFiles({ homeDir: this.#cfg.homeDir });
    if (!files.length) return;
    try {
      if (this.#transport.syncAvatarAssetEntries) {
        this.#syncedAvatarEntries = await this.#transport.syncAvatarAssetEntries(files);
        this.#syncedAvatarUrls = this.#syncedAvatarEntries.map((e) => e.url);
      } else if (this.#transport.syncAvatarAssets) {
        this.#syncedAvatarUrls = await this.#transport.syncAvatarAssets(files);
        this.#syncedAvatarEntries = [];
      }
    } catch (err) {
      log.warn('同步本机头像库失败，回退默认头像池', String(err));
    }
  }

  #resolveAvatarPool(providerId?: string): string[] {
    const custom = loadCustomAvatarUrls({
      homeDir: this.#cfg.homeDir,
      envUrls: this.#cfg.avatarPoolUrls,
    });
    if (custom.length) return custom;
    if (this.#syncedAvatarEntries.length) {
      return filterAvatarPoolByProvider(this.#syncedAvatarEntries, providerId);
    }
    return loadAvatarPool({
      homeDir: this.#cfg.homeDir,
      envUrls: this.#cfg.avatarPoolUrls,
      syncedUrls: this.#syncedAvatarUrls,
    });
  }

  #pickAvatar(providerId: string): string | undefined {
    const pool = this.#resolveAvatarPool(providerId);
    if (this.#cfg.avatarBaseUrl && !this.#cfg.avatarPoolUrls?.length) {
      return `${this.#cfg.avatarBaseUrl.replace(/\/$/, '')}/${providerId}.png`;
    }
    const used = new Set(
      this.registry
        .list()
        .map((m) => m.avatarUrl)
        .filter((u): u is string => Boolean(u)),
    );
    return pickRandomAvatar(used, pool);
  }

  async cleanupOrphanRoles(): Promise<number> {
    const active = this.registry.activeRoleIds();
    const known = this.registry.knownRoleIds();
    const hasOrphans = [...known].some((id) => !active.has(id));
    if (!hasOrphans) return 0;
    const resolved = await this.#transport.cleanupOrphanRoles(active, known);
    if (resolved.length) {
      this.registry.clearKnownOrphans(resolved);
      log.info('已清理残留孤儿 Role', { count: resolved.length });
    }
    return resolved.length;
  }

  async cleanupOrphanSoloChannels(): Promise<number> {
    if (!this.#transport.cleanupOrphanSoloChannels) return 0;
    const active = this.registry.activeSoloChannelIds();
    const known = this.registry.knownSoloChannelIds();
    const hasOrphans = [...known].some((id) => !active.has(id));
    if (!hasOrphans) return 0;
    const resolved = await this.#transport.cleanupOrphanSoloChannels(active, known);
    if (resolved.length) {
      this.registry.clearKnownOrphanSoloChannels(resolved);
      log.info('已清理残留孤儿单聊频道', { count: resolved.length });
    }
    return resolved.length;
  }

  async listDiscoverablePanes(): Promise<DiscoveredPane[]> {
    const localPromise = discoverAgentPanes(this.#cfg.sessionAllowlist).catch(() => []);
    const remoteNodeIds = this.#cluster?.listOnlineNodeIds() ?? [];
    const remotePromises = remoteNodeIds.map(async (nodeId) => {
      try {
        const list = await this.#cluster!.call(nodeId, 'discoverPanes', {}, 6_000);
        return list.map((rp): DiscoveredPane => {
          const existing = this.registry.findByPane(rp.paneId, nodeId);
          return {
            paneId: rp.paneId,
            nodeId,
            nodeLabel: nodeId,
            panePid: rp.panePid,
            paneTty: rp.paneTty,
            session: rp.session,
            windowName: rp.windowName,
            display: rp.display,
            cwd: rp.cwd,
            providerId: rp.providerId,
            providerLabel: rp.providerLabel,
            emoji: rp.emoji,
            roleColor: getProvider(rp.providerId)?.roleColor,
            alreadyJoined: Boolean(existing),
            memberId: existing?.id,
            memberAlias: existing?.alias,
            memberScope: existing?.scope,
            memberReturnScope: existing?.returnScope,
          };
        });
      } catch (err) {
        log.warn('发现远端节点 pane 失败', { nodeId, err: String(err) });
        return [] as DiscoveredPane[];
      }
    });

    const [localDetected, ...remoteLists] = await Promise.all([localPromise, ...remotePromises]);
    const localPanes: DiscoveredPane[] = localDetected.map(({ pane, provider }) => {
      const existing = this.registry.findByPane(pane.paneId, '');
      return {
        paneId: pane.paneId,
        nodeId: undefined,
        nodeLabel: this.#localNodeLabel,
        panePid: pane.pid,
        paneTty: pane.tty,
        session: pane.session,
        windowName: pane.windowName,
        display: pane.display,
        cwd: pane.cwd,
        providerId: provider.id,
        providerLabel: provider.displayName,
        emoji: provider.emoji,
        roleColor: provider.roleColor,
        alreadyJoined: Boolean(existing),
        memberId: existing?.id,
        memberAlias: existing?.alias,
        memberScope: existing?.scope,
        memberReturnScope: existing?.returnScope,
      };
    });

    return [...localPanes, ...remoteLists.flat()].sort((a, b) => {
      if (a.alreadyJoined !== b.alreadyJoined) return a.alreadyJoined ? -1 : 1;
      const aRemote = a.nodeId ? 1 : 0;
      const bRemote = b.nodeId ? 1 : 0;
      if (aRemote !== bRemote) return aRemote - bRemote;
      const byNode = (a.nodeId ?? '').localeCompare(b.nodeId ?? '', undefined, { numeric: true });
      if (byNode !== 0) return byNode;
      const bySession = a.session.localeCompare(b.session, undefined, { numeric: true });
      if (bySession !== 0) return bySession;
      const byWin = a.windowName.localeCompare(b.windowName, undefined, { numeric: true });
      if (byWin !== 0) return byWin;
      return a.paneId.localeCompare(b.paneId, undefined, { numeric: true });
    });
  }

  async peekPaneContext(paneRef: string, explicitNodeId?: string): Promise<PaneContextPreview | null> {
    const parsed = parsePaneRef(paneRef);
    const paneId = parsed.paneId;
    const targetNodeId = normalizeNodeId(explicitNodeId ?? parsed.nodeId, this.#localNodeLabel);

    if (targetNodeId) {
      if (!this.#cluster?.isOnline(targetNodeId)) return null;
      const remote = await this.#cluster
        .call(targetNodeId, 'peekPane', { paneId }, 12_000)
        .catch(() => null);
      if (!remote) return null;
      const existing = this.registry.findByPane(remote.pane.paneId, targetNodeId);
      const discovered: DiscoveredPane = {
        paneId: remote.pane.paneId,
        nodeId: targetNodeId,
        nodeLabel: targetNodeId,
        panePid: remote.pane.panePid,
        paneTty: remote.pane.paneTty,
        session: remote.pane.session,
        windowName: remote.pane.windowName,
        display: remote.pane.display,
        cwd: remote.pane.cwd,
        providerId: remote.pane.providerId,
        providerLabel: remote.pane.providerLabel,
        emoji: remote.pane.emoji,
        roleColor: getProvider(remote.pane.providerId)?.roleColor,
        alreadyJoined: Boolean(existing),
        memberId: existing?.id,
        memberAlias: existing?.alias,
        memberScope: existing?.scope,
        memberReturnScope: existing?.returnScope,
      };
      return {
        pane: discovered,
        recentTurns: remote.recentTurns,
        screenTail: remote.screenTail,
      };
    }

    const detected = await detectSinglePane(paneId);
    if (!detected) return null;
    const { pane, provider, agentPid } = detected;
    if (this.#cfg.sessionAllowlist.length && !this.#cfg.sessionAllowlist.includes(pane.session)) {
      return null;
    }
    const existing = this.registry.findByPane(pane.paneId, '');
    const indexed = this.sessionIndex.get(paneStorageKey(pane.paneId));

    const discovered: DiscoveredPane = {
      paneId: pane.paneId,
      nodeId: undefined,
      nodeLabel: this.#localNodeLabel,
      panePid: pane.pid,
      paneTty: pane.tty,
      session: pane.session,
      windowName: pane.windowName,
      display: pane.display,
      cwd: pane.cwd,
      providerId: provider.id,
      providerLabel: provider.displayName,
      emoji: provider.emoji,
      roleColor: provider.roleColor,
      alreadyJoined: Boolean(existing),
      memberId: existing?.id,
      memberAlias: existing?.alias,
      memberScope: existing?.scope,
      memberReturnScope: existing?.returnScope,
    };

    const recentTurns: { role: 'user' | 'assistant'; text: string }[] = [];
    let sessionId = existing?.sessionId ?? indexed?.sessionId;
    let transcriptPath = existing?.transcriptPath ?? indexed?.transcriptPath;

    // 还没收到 hook 时，通过 provider 自己的原生会话反查（如 agy 的 /proc/<pid>/fd）
    if (!sessionId && !transcriptPath && provider.resolveNativeSession) {
      const resolved = await provider.resolveNativeSession({
        paneId: pane.paneId,
        agentPid,
        cwd: pane.cwd,
        allowCwdFallback: true,
      });
      if (resolved) {
        sessionId = resolved.sessionId ?? sessionId;
        transcriptPath = resolved.transcriptPath ?? transcriptPath;
      }
    }

    if (sessionId || transcriptPath) {
      try {
        const hist = await provider.fetchHistory(
          { paneId: pane.paneId, sessionId, transcriptPath, cwd: pane.cwd },
          60,
        );
        for (const e of hist.entries) {
          if (e.role === 'user' || (e.role === 'assistant' && e.isFinal !== false)) {
            recentTurns.push({ role: e.role, text: e.text });
          }
        }
      } catch {
        /* 拿不到原生会话时直接走实时截屏兜底 */
      }
    }

    let screenTail = '';
    try {
      screenTail = await this.#capturePaneFn(pane.paneId, 45);
    } catch {
      screenTail = '(无法抓取终端屏幕)';
    }

    return { pane: discovered, recentTurns: recentTurns.slice(-60), screenTail };
  }

  async joinMember(input: JoinInput): Promise<JoinOutcome> {
    const parsed = parsePaneRef(input.paneId);
    const paneId = parsed.paneId;
    const targetNodeId = normalizeNodeId(input.nodeId ?? parsed.nodeId, this.#localNodeLabel);
    const lockKey = paneStorageKey(paneId, targetNodeId);

    const inflight = this.#joining.get(lockKey);
    if (inflight) return inflight;

    const task = this.#joinMemberInner(input, paneId, targetNodeId).finally(() => {
      if (this.#joining.get(lockKey) === task) {
        this.#joining.delete(lockKey);
      }
    });
    this.#joining.set(lockKey, task);
    return task;
  }

  async #joinMemberInner(
    input: JoinInput,
    paneId: string,
    targetNodeId: string | undefined,
  ): Promise<JoinOutcome> {
    if (targetNodeId) {
      if (!this.#cluster?.isOnline(targetNodeId)) {
        return { ok: false, error: `节点 ${targetNodeId} 当前离线，无法加入 pane ${paneId}` };
      }
      const detected = await this.#cluster
        .call(targetNodeId, 'detectPane', {
          paneId,
          resolveSession: !input.sessionId && !input.transcriptPath,
        })
        .catch(() => null);
      if (!detected) {
        return {
          ok: false,
          error: `在节点 ${targetNodeId} 上找不到或未能识别 pane ${paneId} 的前台 Agent`,
        };
      }

      const indexed = this.sessionIndex.get(paneStorageKey(detected.paneId, targetNodeId));
      const providerId = input.providerId || detected.providerId || indexed?.providerId;
      if (!providerId) {
        return { ok: false, error: `未能识别 ${targetNodeId}@${paneId} 的前台 Agent` };
      }
      const provider = getProvider(providerId);
      const scope: MemberScope = input.scope ?? 'group';
      const targetCollabChannelId =
        scope === 'collab' ? (input.collabChannelId ?? this.#transport.getCollabChannelId?.()) : undefined;
      const targetCollabGuildId =
        scope === 'collab' ? (input.collabGuildId ?? this.#transport.getCollabGuildId?.()) : undefined;
      if (scope === 'collab' && !targetCollabChannelId) {
        return {
          ok: false,
          error: '尚未绑定共享协作频道：请在目标协作频道里直接敲 `/collab bind` 一键绑定（免改 .env、免重启）。',
        };
      }
      const notifyMode: NotifyMode = input.notifyMode ?? 'reply';
      const resolvedSessionId = input.sessionId ?? indexed?.sessionId ?? detected.sessionId;
      const resolvedTranscriptPath =
        input.transcriptPath ?? indexed?.transcriptPath ?? detected.transcriptPath;
      const paneDisplay = `${targetNodeId} · ${detected.display}`;

      const existing = this.registry.findByPane(detected.paneId, targetNodeId);
      if (existing) {
        let current = this.registry.patch(existing.id, {
          task: input.task ?? existing.task,
          notifyMode: input.notifyMode ?? existing.notifyMode,
          sessionId: resolvedSessionId ?? existing.sessionId,
          transcriptPath: resolvedTranscriptPath ?? existing.transcriptPath,
          paneSession: detected.session,
          paneDisplay,
          cwd: detected.cwd,
          lastActiveAt: new Date().toISOString(),
        })!;
        if (input.alias?.trim()) {
          const rn = await this.renameMember(current.id, input.alias.trim());
          if (!rn.ok) return { ok: false, error: rn.error };
          current = rn.member;
        }
        let switchedScope = false;
        if (
          input.scope &&
          (input.scope !== current.scope ||
            (input.scope === 'collab' &&
              targetCollabChannelId &&
              current.collabChannelId !== targetCollabChannelId))
        ) {
          const sw = await this.switchMemberScope(current.id, input.scope, {
            collabChannelId: targetCollabChannelId,
            collabGuildId: targetCollabGuildId,
          });
          if (!sw.ok) return { ok: false, error: sw.error };
          current = sw.member;
          switchedScope = sw.changed;
        }
        this.#syncNodeMembers(targetNodeId);
        this.#cluster.sendFrame(targetNodeId, { type: 'kick_watcher' });
        return { ok: true, member: current, updated: true, switchedScope };
      }

      const id = this.registry.newId();
      const alias = this.registry.allocateAlias(input.alias, providerId, detected.cwd);
      const appearance = this.registry.allocateAppearance(
        provider?.roleColor ?? 0x58a6ff,
        provider?.emoji ?? '🤖',
      );
      const avatarUrl = this.#pickAvatar(providerId);
      const emoji = resolveEmojiForAvatarUrl(this.#syncedAvatarEntries, avatarUrl) ?? appearance.emoji;
      const now = new Date().toISOString();
      const member: Member = {
        id,
        alias,
        providerId,
        displayName: provider?.displayName ?? detected.providerLabel ?? providerId,
        emoji,
        roleColor: appearance.roleColor,
        avatarUrl,
        scope,
        notifyMode,
        collabChannelId: targetCollabChannelId,
        collabGuildId: targetCollabGuildId,
        task: input.task?.trim() || undefined,
        nodeId: targetNodeId,
        paneId: detected.paneId,
        panePid: detected.panePid,
        paneTty: detected.paneTty,
        paneSession: detected.session,
        paneDisplay,
        cwd: detected.cwd,
        sessionId: resolvedSessionId,
        transcriptPath: resolvedTranscriptPath,
        joinedAt: now,
        lastActiveAt: now,
      };

      const spawned = await this.#transport.spawnPersona(member);
      member.roleId = spawned.roleId;
      member.threadId = spawned.threadId;
      member.soloRoomKind = spawned.soloRoomKind;
      member.joinMessageId = spawned.joinMessageId;

      this.registry.upsert(member);
      if (spawned.joinMessageId) {
        this.registry.recordMessages(member.id, [spawned.joinMessageId]);
      }

      await this.#cluster.call(targetNodeId, 'anchorMember', { member }).catch((err) => {
        log.warn('远端节点锚定会话游标失败', { nodeId: targetNodeId, paneId, err: String(err) });
      });
      this.#syncNodeMembers(targetNodeId);
      await this.#postSoloRecentHistory(member);
      log.info('远端小弟入群', {
        nodeId: targetNodeId,
        alias: member.alias,
        paneId: member.paneId,
        scope: member.scope,
      });
      return { ok: true, member, updated: false };
    }

    const pane = await getPane(paneId);
    if (!pane) return { ok: false, error: `找不到 tmux pane ${paneId}` };
    if (this.#cfg.sessionAllowlist.length && !this.#cfg.sessionAllowlist.includes(pane.session)) {
      return { ok: false, error: `session "${pane.session}" 不在 SESSION_ALLOWLIST 中` };
    }

    const detected = await detectPaneFrom(pane);
    const indexed = this.sessionIndex.get(paneStorageKey(pane.paneId));
    const providerId = input.providerId || detected?.provider.id || indexed?.providerId;
    if (!providerId) {
      return {
        ok: false,
        error: `未能识别 pane ${pane.paneId} 的前台 Agent（目前支持已注册的 provider，或显式传 --provider）`,
      };
    }

    const provider = getProvider(providerId);
    const scope: MemberScope = input.scope ?? 'group';
    const targetCollabChannelId =
      scope === 'collab' ? (input.collabChannelId ?? this.#transport.getCollabChannelId?.()) : undefined;
    const targetCollabGuildId =
      scope === 'collab' ? (input.collabGuildId ?? this.#transport.getCollabGuildId?.()) : undefined;
    if (scope === 'collab' && !targetCollabChannelId) {
      return {
        ok: false,
        error: '尚未绑定共享协作频道：请在目标协作频道里直接敲 `/collab bind` 一键绑定（免改 .env、免重启）。',
      };
    }
    const notifyMode: NotifyMode = input.notifyMode ?? 'reply';

    // 若尚未通过 hook 拿到原生会话，尝试通过进程 PID 精确反查（严格模式，不靠 cwd 瞎猜）
    const nativeResolved =
      !input.sessionId && !input.transcriptPath && !indexed?.transcriptPath && provider?.resolveNativeSession
        ? await provider.resolveNativeSession({
            paneId: pane.paneId,
            agentPid: detected?.agentPid,
            cwd: pane.cwd,
            allowCwdFallback: false,
          })
        : null;
    const resolvedSessionId = input.sessionId ?? indexed?.sessionId ?? nativeResolved?.sessionId;
    const resolvedTranscriptPath =
      input.transcriptPath ?? indexed?.transcriptPath ?? nativeResolved?.transcriptPath;

    // 同一 pane 重复 join：幂等更新（若传了新 alias 则同步改名）
    const existing = this.registry.findByPane(pane.paneId, '');
    if (existing) {
      let current = this.registry.patch(existing.id, {
        task: input.task ?? existing.task,
        notifyMode: input.notifyMode ?? existing.notifyMode,
        sessionId: resolvedSessionId ?? existing.sessionId,
        transcriptPath: resolvedTranscriptPath ?? existing.transcriptPath,
        paneSession: pane.session,
        paneDisplay: pane.display,
        cwd: pane.cwd,
        lastActiveAt: new Date().toISOString(),
      })!;
      if (input.alias?.trim()) {
        const rn = await this.renameMember(current.id, input.alias.trim());
        if (!rn.ok) return { ok: false, error: rn.error };
        current = rn.member;
      }
      let switchedScope = false;
      if (
        input.scope &&
        (input.scope !== current.scope ||
          (input.scope === 'collab' &&
            targetCollabChannelId &&
            current.collabChannelId !== targetCollabChannelId))
      ) {
        const sw = await this.switchMemberScope(current.id, input.scope, {
          collabChannelId: targetCollabChannelId,
          collabGuildId: targetCollabGuildId,
        });
        if (!sw.ok) return { ok: false, error: sw.error };
        current = sw.member;
        switchedScope = sw.changed;
      }
      this.watcher.kick();
      return { ok: true, member: current, updated: true, switchedScope };
    }

    const id = this.registry.newId();
    const alias = this.registry.allocateAlias(input.alias, providerId, pane.cwd);
    const appearance = this.registry.allocateAppearance(
      provider?.roleColor ?? 0x58a6ff,
      provider?.emoji ?? '🤖',
    );
    const avatarUrl = this.#pickAvatar(providerId);
    const emoji = resolveEmojiForAvatarUrl(this.#syncedAvatarEntries, avatarUrl) ?? appearance.emoji;

    const now = new Date().toISOString();
    const member: Member = {
      id,
      alias,
      providerId,
      displayName: provider?.displayName ?? providerId,
      emoji,
      roleColor: appearance.roleColor,
      avatarUrl,
      scope,
      notifyMode,
      collabChannelId: targetCollabChannelId,
      collabGuildId: targetCollabGuildId,
      task: input.task?.trim() || undefined,
      paneId: pane.paneId,
      panePid: pane.pid,
      paneTty: pane.tty,
      paneSession: pane.session,
      paneDisplay: pane.display,
      cwd: pane.cwd,
      sessionId: resolvedSessionId,
      transcriptPath: resolvedTranscriptPath,
      joinedAt: now,
      lastActiveAt: now,
    };

    const spawned = await this.#transport.spawnPersona(member);
    member.roleId = spawned.roleId;
    member.threadId = spawned.threadId;
    member.soloRoomKind = spawned.soloRoomKind;
    member.joinMessageId = spawned.joinMessageId;

    this.registry.upsert(member);
    if (spawned.joinMessageId) {
      this.registry.recordMessages(member.id, [spawned.joinMessageId]);
    }

    // 立刻将游标锚定在当前 transcript 末尾，避免入群吐陈年历史，同时不错过下一句话
    await this.watcher.anchorNow(member);
    await this.#postSoloRecentHistory(member);
    log.info('小弟入群', { alias: member.alias, paneId: member.paneId, scope: member.scope });
    return { ok: true, member, updated: false };
  }

  async renameMember(
    target: string,
    rawNewName: string,
  ): Promise<{ ok: true; member: Member; oldAlias: string } | { ok: false; error: string }> {
    const member = this.registry.findByTarget(target);
    if (!member) return { ok: false, error: `找不到已入群的小弟 ${target}` };

    const newAlias = sanitizeAlias(rawNewName);
    if (!newAlias) return { ok: false, error: '新名字不能为空' };

    const oldAlias = member.alias;
    if (oldAlias === newAlias) return { ok: true, member, oldAlias };

    const clash = this.registry
      .list()
      .find((m) => m.id !== member.id && m.alias.toLowerCase() === newAlias.toLowerCase());
    if (clash) {
      const clashPane = clash.nodeId ? `${clash.nodeId}@${clash.paneId}` : clash.paneId;
      return { ok: false, error: `名字「${newAlias}」已被 pane ${clashPane} 占用` };
    }

    const updated = this.registry.patch(member.id, {
      alias: newAlias,
      lastActiveAt: new Date().toISOString(),
    })!;
    if (updated.nodeId) {
      this.#syncNodeMembers(updated.nodeId);
    }

    const ids = await this.#transport.renamePersona(updated, oldAlias);
    this.registry.recordMessages(updated.id, ids);
    log.info('小弟更名', { nodeId: updated.nodeId, paneId: updated.paneId, oldAlias, newAlias });
    return { ok: true, member: updated, oldAlias };
  }

  /**
   * 无缝原地切换群聊 ↔ 单聊（先建新房、再迁移进度与待发队列、最后释放旧房资源；建房失败自动回滚不丢小弟）。
   */
  async switchMemberScope(
    target: string,
    targetScope: MemberScope,
    opts?: {
      collabChannelId?: string;
      collabGuildId?: string;
      beforeRetireOld?: (nextMember: Member) => Promise<void>;
      retireDelayMs?: number;
    },
  ): Promise<SwitchScopeResult> {
    const existing = this.registry.findByTarget(target);
    if (!existing) return { ok: false, error: `找不到在场的小弟 ${target}` };
    if (this.#dismissing.has(existing.id)) return { ok: false, error: '该小弟正在退场中' };
    if (this.#switchingScope.has(existing.id)) {
      return { ok: false, error: '该小弟正在切换房间中，请稍候' };
    }

    const mainChannelId = this.#transport.getMainChannelId?.();
    const collabChannelId =
      targetScope === 'collab'
        ? (opts?.collabChannelId ?? this.#transport.getCollabChannelId?.())
        : this.#transport.getCollabChannelId?.();
    const collabGuildId =
      targetScope === 'collab'
        ? (opts?.collabGuildId ?? this.#transport.getCollabGuildId?.())
        : this.#transport.getCollabGuildId?.();
    if (targetScope === 'collab' && !collabChannelId) {
      return {
        ok: false,
        error: '尚未绑定共享协作频道：请在目标协作频道里直接敲 `/collab bind` 一键绑定（免改 .env、免重启）。',
      };
    }
    const sameCollabRoom =
      targetScope !== 'collab' ||
      !collabChannelId ||
      existing.collabChannelId === collabChannelId;
    if (existing.scope === targetScope && sameCollabRoom) {
      return {
        ok: true,
        member: existing,
        changed: false,
        oldScope: existing.scope,
        mainChannelId,
        collabChannelId,
      };
    }

    this.#switchingScope.add(existing.id);
    try {
      const oldMember: Member = { ...existing };
      const now = new Date().toISOString();
      const nextReturnScope: 'group' | 'solo' | undefined =
        targetScope === 'collab'
          ? oldMember.scope === 'collab'
            ? oldMember.returnScope
            : oldMember.scope
          : undefined;
      const candidate: Member = {
        ...oldMember,
        scope: targetScope,
        roleId: undefined,
        threadId: undefined,
        soloRoomKind: undefined,
        collabChannelId: targetScope === 'collab' ? collabChannelId : undefined,
        collabGuildId: targetScope === 'collab' ? collabGuildId : undefined,
        returnScope: nextReturnScope,
        joinMessageId: undefined,
        lastActiveAt: now,
      };

      // 1. 先建新房间（失败时旧房间与花名册完好无损）
      let spawned: Awaited<ReturnType<ChatTransport['spawnPersona']>>;
      try {
        spawned = await this.#transport.spawnPersona(candidate, {
          switchedFrom: oldMember.scope,
        });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }

      // 2. 跨房上下文隔离：
      //    - 进出共享协作群（collab）时清空 lastPrompt，严防私人 #warroom / 单聊提问被引用泄露到共享群；
      //    - 离开即将删除的单聊独立频道时剥离死链。
      const crossingCollabBoundary = oldMember.scope === 'collab' || targetScope === 'collab';
      const deadSoloChannelId =
        oldMember.scope === 'solo' && oldMember.soloRoomKind === 'channel'
          ? oldMember.threadId
          : undefined;
      let nextLastPrompt = crossingCollabBoundary ? undefined : oldMember.lastPrompt;
      if (crossingCollabBoundary) {
        this.#currentPrompt.delete(oldMember.id);
      } else {
        if (deadSoloChannelId && nextLastPrompt?.channelId === deadSoloChannelId) {
          nextLastPrompt = { text: nextLastPrompt.text, source: nextLastPrompt.source };
        }
        const curPrompt = this.#currentPrompt.get(oldMember.id);
        if (deadSoloChannelId && curPrompt?.channelId === deadSoloChannelId) {
          this.#currentPrompt.set(oldMember.id, { text: curPrompt.text, source: curPrompt.source });
        }
      }

      // 3. 原地更新花名册并同步远端节点
      const updated = this.registry.patch(oldMember.id, {
        scope: targetScope,
        roleId: spawned.roleId,
        threadId: spawned.threadId,
        soloRoomKind: spawned.soloRoomKind,
        collabChannelId: targetScope === 'collab' ? collabChannelId : undefined,
        collabGuildId: targetScope === 'collab' ? collabGuildId : undefined,
        returnScope: nextReturnScope,
        joinMessageId: spawned.joinMessageId,
        lastPrompt: nextLastPrompt,
        lastActiveAt: now,
      })!;
      if (spawned.joinMessageId) {
        this.registry.recordMessages(updated.id, [spawned.joinMessageId]);
      }
      if (updated.nodeId) {
        this.#syncNodeMembers(updated.nodeId);
      }

      // 离开协作群时清理指向该小弟的待确认外部请求卡片
      if (oldMember.scope === 'collab') {
        await this.#clearCollabConfirmsForMember(oldMember.id);
      }

      // 4. 迁移进行中的实况进展卡片（跨入/离开共享协作群时只定格旧卡不把私人思考步骤搬到共享群）
      const oldCardNote =
        updated.scope === 'solo'
          ? `↗️ 已转入专属单聊${updated.threadId ? ` <#${updated.threadId}>` : ''}`
          : updated.scope === 'collab'
            ? `↗️ 已派驻至共享协作群${collabChannelId ? ` <#${collabChannelId}>` : ''}`
            : `↗️ 已转回主群${mainChannelId ? ` <#${mainChannelId}>` : ''}`;
      if (crossingCollabBoundary) {
        await this.liveProgress.finishTurn(oldMember, 'done', this.#liveIo()).catch(() => {});
        this.liveProgress.clear(oldMember.id);
      } else {
        await this.liveProgress.migrateRoom(oldMember, updated, this.#liveIo(), {
          freezeOldCard: oldMember.scope === 'group' || oldMember.soloRoomKind === 'thread',
          oldCardNote,
          clearDeadChannelLink: deadSoloChannelId,
        });
      }

      // 5. 若有挂起的交互选择题卡片，在新房间补发一份以便继续点选（不把私人提问迁移到共享协作群）
      if (updated.scope !== 'collab') {
        for (const qState of this.#pendingQuestions.values()) {
          if (qState.memberId !== updated.id || qState.prompt.status !== 'pending') continue;
          try {
            const ids = await this.#transport.postAs(updated, {
              style: 'system',
              accentColor: 0xf0b132,
              questionPrompt: qState.prompt,
            });
            if (ids[0]) qState.cardMessageId = ids[0];
            this.registry.recordMessages(updated.id, ids);
          } catch (err) {
            log.debug('迁移交互提问卡片失败（忽略）', { alias: updated.alias, err: String(err) });
          }
        }
      }

      // 6. 群聊 → 单聊：自动回放最近 1~2 条原生对话历史，方便直接衔接（进协作群绝不回放私人历史）
      if (updated.scope === 'solo') {
        await this.#postSoloRecentHistory(updated);
      }

      // 7. 若是从即将删除的单聊频道内触发，先回调送出确认提示再删旧频道
      if (opts?.beforeRetireOld) {
        await opts.beforeRetireOld(updated);
      }
      if (opts?.retireDelayMs && opts.retireDelayMs > 0 && deadSoloChannelId) {
        await new Promise((r) => setTimeout(r, opts.retireDelayMs));
      }

      // 8. 释放旧房间身份（旧 Role 或旧单聊频道/子区）；失败保留孤儿记录供巡检自动清理
      try {
        const retireRes = this.#transport.retireOldScopePersona
          ? await this.#transport.retireOldScopePersona(oldMember, updated)
          : await this.#transport.dismissPersona(
              oldMember,
              updated.scope === 'solo'
                ? `💬 已转入专属单聊${updated.threadId ? ` <#${updated.threadId}>` : ''}`
                : updated.scope === 'collab'
                  ? `🤝 已派驻至共享协作群${collabChannelId ? ` <#${collabChannelId}>` : ''}`
                  : `👥 已转回主群${mainChannelId ? ` <#${mainChannelId}>` : ''}`,
            );
        if (retireRes.roleDeleted) {
          this.registry.markRoleDeleted(oldMember.roleId);
        }
        if (
          oldMember.scope === 'solo' &&
          oldMember.soloRoomKind === 'channel' &&
          retireRes.soloChannelDeleted !== false
        ) {
          this.registry.markSoloChannelDeleted(oldMember.threadId);
        }
      } catch (err) {
        log.warn('切换房间后清理旧房间资源异常（已保留待巡检重试）', {
          alias: updated.alias,
          from: oldMember.scope,
          to: updated.scope,
          err: String(err),
        });
      }

      log.info('小弟切换房间模式', {
        nodeId: updated.nodeId,
        alias: updated.alias,
        paneId: updated.paneId,
        from: oldMember.scope,
        to: updated.scope,
      });
      return {
        ok: true,
        member: updated,
        changed: true,
        oldScope: oldMember.scope,
        mainChannelId,
        collabChannelId,
      };
    } finally {
      this.#switchingScope.delete(existing.id);
    }
  }

  async dismissMember(memberId: string, reasonText: string): Promise<Member | null> {
    if (this.#dismissing.has(memberId)) return null;
    const member = this.registry.get(memberId);
    if (!member) return null;

    this.#dismissing.add(memberId);
    try {
      this.#clearDrainTimer(member.id);
      this.#pendingQueue.delete(member.id);
      this.#completedDmTurns.delete(member.id);
      this.#queuePaused.delete(member.id);
      this.#currentPrompt.delete(member.id);
      this.#usageCache.delete(member.id);
      this.liveProgress.clear(member.id);
      for (const [askId, q] of [...this.#pendingQuestions.entries()]) {
        if (q.memberId === member.id) this.#pendingQuestions.delete(askId);
      }
      for (const [permId, p] of [...this.#pendingPermissions.entries()]) {
        if (p.memberId === member.id) this.#pendingPermissions.delete(permId);
      }
      if (member.scope === 'collab') {
        await this.#clearCollabConfirmsForMember(member.id);
      }
      if (!member.nodeId) {
        this.watcher.forget(member.paneId);
      }
      this.echoGuard.forget(paneStorageKey(member.paneId, member.nodeId));
      this.registry.remove(member.id);
      if (member.nodeId) {
        this.#cluster?.sendFrame(member.nodeId, { type: 'forget_pane', paneId: member.paneId });
        this.#syncNodeMembers(member.nodeId);
      }
      try {
        const res = await this.#transport.dismissPersona(member, reasonText);
        if (res.roleDeleted) {
          this.registry.markRoleDeleted(member.roleId);
        }
        if (
          member.scope === 'solo' &&
          member.soloRoomKind === 'channel' &&
          res.soloChannelDeleted !== false
        ) {
          this.registry.markSoloChannelDeleted(member.threadId);
        }
      } catch (err) {
        log.warn('平台侧退场清理异常（已保留 roleId/channelId 待巡检重试删除）', {
          alias: member.alias,
          err: String(err),
        });
      }
      log.info('小弟退场', {
        nodeId: member.nodeId,
        alias: member.alias,
        paneId: member.paneId,
        reasonText,
      });
      return member;
    } finally {
      this.#dismissing.delete(memberId);
    }
  }

  getMemberShortcuts(member: Member): readonly ProviderShortcut[] {
    const provider = getProvider(member.providerId);
    return provider?.shortcuts ?? COMMON_NAV_SHORTCUTS;
  }

  async #inspectMemberModelState(
    member: Member,
    screenTail: string,
  ): Promise<ModelStateSnapshot | undefined> {
    if (member.nodeId) {
      if (!this.#cluster?.isOnline(member.nodeId)) return undefined;
      try {
        return (
          (await this.#cluster.call(member.nodeId, 'inspectModelState', {
            providerId: member.providerId,
            paneId: member.paneId,
            screenTail,
            transcriptPath: member.transcriptPath,
          })) ?? undefined
        );
      } catch (err) {
        log.debug('读取远端模型状态失败（忽略）', {
          nodeId: member.nodeId,
          alias: member.alias,
          err: String(err),
        });
        return undefined;
      }
    }
    const provider = getProvider(member.providerId);
    if (!provider?.inspectModelState) return undefined;
    try {
      return await provider.inspectModelState({
        paneId: member.paneId,
        screenTail,
        transcriptPath: member.transcriptPath,
      });
    } catch (err) {
      log.debug('读取模型状态失败（忽略）', { alias: member.alias, err: String(err) });
      return undefined;
    }
  }

  getMemberSlashCommands(member: Member): AgentSlashCommand[] {
    const provider = getProvider(member.providerId);
    const out: AgentSlashCommand[] = [];
    const seen = new Set<string>();
    const pushAll = (items: readonly AgentSlashCommand[] | undefined) => {
      if (!items?.length) return;
      for (const item of items) {
        const cmd = item.command.trim();
        if (!cmd) continue;
        const key = cmd.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(item);
        if (out.length >= 25) return;
      }
    };

    if (this.#cfg.homeDir) {
      pushAll(loadAgentQuickCommands(this.#cfg.homeDir, member.providerId));
    }
    pushAll(provider?.slashCommands);
    if (!member.nodeId && provider?.discoverSlashCommands) {
      try {
        pushAll(
          provider.discoverSlashCommands({
            cwd: member.cwd,
            transcriptPath: member.transcriptPath,
          }),
        );
      } catch (err) {
        log.debug('扫描本地 Agent 命令失败（忽略）', { alias: member.alias, err: String(err) });
      }
    }
    return out;
  }

  async getMemberKeysView(target: string): Promise<MemberKeysView | null> {
    const member = this.registry.findByTarget(target);
    if (!member) return null;
    const rawScreenTail = await this.#capturePaneForMember(member, 24, { ansi: true }).catch(() => '');
    const screenTail = stripAnsi(rawScreenTail);
    const modelState = await this.#inspectMemberModelState(member, screenTail);
    const usage = this.#parseUsageForMember(member, rawScreenTail);
    this.#usageCache.set(member.id, { usage, at: Date.now() });
    return {
      member,
      shortcuts: this.getMemberShortcuts(member),
      slashCommands: this.getMemberSlashCommands(member),
      screenTail,
      modelState,
      usage,
    };
  }

  async sendKeysToMember(
    target: string,
    keySpec: string,
    opts: { waitCaptureMs?: number } = {},
  ): Promise<SendKeyResult> {
    const member = this.registry.findByTarget(target);
    if (!member) return { ok: false, error: `找不到在场的小弟 \`${target}\`` };

    const shortcuts = this.getMemberShortcuts(member);
    const resolved = resolveKeySpec(keySpec, shortcuts);
    if (!resolved.ok) return { ok: false, error: resolved.error };

    const presence = await this.#verifyPresenceForMember(member);
    if (presence === 'node_offline') {
      return {
        ok: false,
        error: `**${member.alias}** 所在节点 \`${member.nodeId}\` 当前离线（设备可能休眠或断网），恢复连线后再试。`,
      };
    }
    if (presence !== 'ok') {
      const reason =
        presence === 'pane_dead'
          ? '终端已关闭'
          : presence === 'fingerprint_mismatch'
            ? '终端已被其他进程接管'
            : `${member.displayName} 已退出`;
      await this.dismissMember(member.id, `💤 ${reason}，自动回收`);
      return { ok: false, error: `**${member.alias}** ${reason}` };
    }

    try {
      await this.#sendRawKeysForMember(member, resolved.tmuxKeys);
    } catch (err) {
      return {
        ok: false,
        error: `发送按键失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (resolved.tmuxKeys.some((k) => k === 'Escape' || k === 'C-c')) {
      this.liveProgress.markInterrupted(member.id);
      this.#clearDrainTimer(member.id);
      if (this.#hasDeferredItem(member.id)) {
        this.#queuePaused.add(member.id);
        await this.#syncLiveQueueView(member);
      }
    }

    this.registry.patch(member.id, { lastActiveAt: new Date().toISOString() });
    log.info('已向小弟发送按键', {
      nodeId: member.nodeId,
      alias: member.alias,
      paneId: member.paneId,
      keys: resolved.tmuxKeys,
    });

    const waitMs = opts.waitCaptureMs ?? 0;
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
    const rawScreenTail =
      waitMs > 0
        ? await this.#capturePaneForMember(member, 24, { ansi: true }).catch(() => '')
        : '';
    const screenTail = waitMs > 0 ? stripAnsi(rawScreenTail) : '';
    const modelState =
      waitMs > 0 ? await this.#inspectMemberModelState(member, screenTail) : undefined;
    const usage = waitMs > 0 ? this.#parseUsageForMember(member, rawScreenTail) : undefined;
    if (waitMs > 0) this.#usageCache.set(member.id, { usage, at: Date.now() });

    return {
      ok: true,
      member,
      display: resolved.display,
      description: resolved.description,
      shortcuts,
      slashCommands: this.getMemberSlashCommands(member),
      screenTail,
      modelState,
      usage,
    };
  }

  async switchMemberModel(target: string, familyId: string): Promise<SwitchModelResult> {
    const member = this.registry.findByTarget(target);
    if (!member) return { ok: false, error: `找不到在场的小弟 \`${target}\`` };

    if (this.liveProgress.isRunning(member.id)) {
      return {
        ok: false,
        error: `**${member.alias}** 正在思考或执行工具中，请先点「Esc」中断或等本轮完成后再切模型。`,
      };
    }

    const provider = getProvider(member.providerId);
    if (!provider?.inspectModelState || !provider.buildSwitchModelCommand) {
      return { ok: false, error: `${member.displayName} 暂不支持遥控切换模型。` };
    }

    const presence = await this.#verifyPresenceForMember(member);
    if (presence === 'node_offline') {
      return {
        ok: false,
        error: `**${member.alias}** 所在节点 \`${member.nodeId}\` 当前离线（设备可能休眠或断网），恢复连线后再试。`,
      };
    }
    if (presence !== 'ok') {
      const reason =
        presence === 'pane_dead'
          ? '终端已关闭'
          : presence === 'fingerprint_mismatch'
            ? '终端已被其他进程接管'
            : `${member.displayName} 已退出`;
      await this.dismissMember(member.id, `💤 ${reason}，自动回收`);
      return { ok: false, error: `**${member.alias}** ${reason}` };
    }

    const beforeScreen = await this.#capturePaneForMember(member, 24).catch(() => '');
    const beforeState = await this.#inspectMemberModelState(member, beforeScreen);
    const family = beforeState?.models.find((m) => m.id === familyId);
    if (!family) {
      return { ok: false, error: `未找到可选模型 \`${familyId}\`，请先点「刷新」重试。` };
    }

    const cmd = provider.buildSwitchModelCommand({
      family,
      effort: beforeState?.currentEffort,
    });
    if (!cmd) {
      return { ok: false, error: `无法为模型 **${family.label}** 构造切换指令。` };
    }

    try {
      await this.#sendKeysForMember(member, cmd, {
        enter: true,
        enterDelayMs: 120,
      });
    } catch (err) {
      return {
        ok: false,
        error: `发送切模型指令失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (this.#modelSwitchWaitMs > 0) {
      await new Promise((r) => setTimeout(r, this.#modelSwitchWaitMs));
    }
    const rawScreenTail = await this.#capturePaneForMember(member, 24, { ansi: true }).catch(() => '');
    const screenTail = stripAnsi(rawScreenTail);
    const modelState = await this.#inspectMemberModelState(member, screenTail);
    const usage = this.#parseUsageForMember(member, rawScreenTail);
    this.#usageCache.set(member.id, { usage, at: Date.now() });
    this.registry.patch(member.id, { lastActiveAt: new Date().toISOString() });
    log.info('已切换小弟模型', {
      nodeId: member.nodeId,
      alias: member.alias,
      paneId: member.paneId,
      familyId,
      cmd,
    });

    const summary = modelState?.currentModelLabel
      ? `🧠 模型已切为 **${modelState.currentModelLabel}**${modelState.currentEffort ? ` (${modelState.currentEffort})` : ''}`
      : `🧠 已发送 \`${cmd}\` 切换至 **${family.label}**`;

    return {
      ok: true,
      member,
      summary,
      view: {
        member,
        shortcuts: this.getMemberShortcuts(member),
        slashCommands: this.getMemberSlashCommands(member),
        screenTail,
        modelState,
        usage,
      },
    };
  }

  async switchMemberEffort(target: string, effort: string): Promise<SwitchModelResult> {
    const member = this.registry.findByTarget(target);
    if (!member) return { ok: false, error: `找不到在场的小弟 \`${target}\`` };

    if (this.liveProgress.isRunning(member.id)) {
      return {
        ok: false,
        error: `**${member.alias}** 正在思考或执行工具中，请先点「Esc」中断或等本轮完成后再切思考强度。`,
      };
    }

    const provider = getProvider(member.providerId);
    if (!provider?.buildSwitchEffortCommand) {
      return { ok: false, error: `${member.displayName} 暂不支持遥控切换思考强度。` };
    }

    const cleanEffort = effort.trim().toLowerCase();
    const cmd = provider.buildSwitchEffortCommand(cleanEffort);
    if (!cmd) {
      return { ok: false, error: `不支持的思考强度档位 \`${effort}\`。` };
    }

    const presence = await this.#verifyPresenceForMember(member);
    if (presence === 'node_offline') {
      return {
        ok: false,
        error: `**${member.alias}** 所在节点 \`${member.nodeId}\` 当前离线（设备可能休眠或断网），恢复连线后再试。`,
      };
    }
    if (presence !== 'ok') {
      const reason =
        presence === 'pane_dead'
          ? '终端已关闭'
          : presence === 'fingerprint_mismatch'
            ? '终端已被其他进程接管'
            : `${member.displayName} 已退出`;
      await this.dismissMember(member.id, `💤 ${reason}，自动回收`);
      return { ok: false, error: `**${member.alias}** ${reason}` };
    }

    const beforeScreen = await this.#capturePaneForMember(member, 24).catch(() => '');
    const beforeState = await this.#inspectMemberModelState(member, beforeScreen);
    if (
      beforeState &&
      beforeState.availableEfforts.length === 0 &&
      !beforeState.supportsEffortSwitch
    ) {
      return {
        ok: false,
        error: `当前模型${beforeState.currentModelLabel ? `（${beforeState.currentModelLabel}）` : ''}为固定推理预算，不支持调整思考强度。`,
      };
    }
    if (
      beforeState &&
      beforeState.availableEfforts.length > 0 &&
      !beforeState.availableEfforts.includes(cleanEffort)
    ) {
      return {
        ok: false,
        error: `当前模型不支持 \`${cleanEffort}\` 档位（可用：${beforeState.availableEfforts.join(' / ')}）。`,
      };
    }

    try {
      await this.#sendKeysForMember(member, cmd, {
        enter: true,
        enterDelayMs: 120,
      });
    } catch (err) {
      return {
        ok: false,
        error: `发送思考强度指令失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (this.#modelSwitchWaitMs > 0) {
      await new Promise((r) => setTimeout(r, this.#modelSwitchWaitMs));
    }
    const rawScreenTail = await this.#capturePaneForMember(member, 24, { ansi: true }).catch(() => '');
    const screenTail = stripAnsi(rawScreenTail);
    const modelState = await this.#inspectMemberModelState(member, screenTail);
    const usage = this.#parseUsageForMember(member, rawScreenTail);
    this.#usageCache.set(member.id, { usage, at: Date.now() });
    this.registry.patch(member.id, { lastActiveAt: new Date().toISOString() });
    log.info('已切换小弟思考强度', {
      nodeId: member.nodeId,
      alias: member.alias,
      paneId: member.paneId,
      effort: cleanEffort,
      cmd,
    });

    const summary = `⚡ 思考强度已切为 **${modelState?.currentEffort ?? cleanEffort}**`;

    return {
      ok: true,
      member,
      summary,
      view: {
        member,
        shortcuts: this.getMemberShortcuts(member),
        slashCommands: this.getMemberSlashCommands(member),
        screenTail,
        modelState,
        usage,
      },
    };
  }

  async runMemberSlashCommand(target: string, rawCommand: string): Promise<SwitchModelResult> {
    const member = this.registry.findByTarget(target);
    if (!member) return { ok: false, error: `找不到在场的小弟 \`${target}\`` };

    const trimmed = rawCommand.trim();
    if (!trimmed || /[\r\n]/.test(trimmed)) {
      return { ok: false, error: '命令不能为空，且仅支持单行斜杠命令（例如 `/compact`）。' };
    }
    const cleanCmd = trimmed.startsWith('/') || trimmed.startsWith('$') ? trimmed : `/${trimmed}`;
    if (cleanCmd.length < 2 || cleanCmd.length > 200) {
      return { ok: false, error: '命令长度不合法（1–200 字）。' };
    }

    if (this.liveProgress.isRunning(member.id)) {
      return {
        ok: false,
        error: `**${member.alias}** 正在思考或执行工具中，请先点「Esc」中断或等本轮完成后再执行命令。`,
      };
    }

    const presence = await this.#verifyPresenceForMember(member);
    if (presence === 'node_offline') {
      return {
        ok: false,
        error: `**${member.alias}** 所在节点 \`${member.nodeId}\` 当前离线，恢复连线后再试。`,
      };
    }
    if (presence !== 'ok') {
      const reason =
        presence === 'pane_dead'
          ? '终端已关闭'
          : presence === 'fingerprint_mismatch'
            ? '终端已被其他进程接管'
            : `${member.displayName} 已退出`;
      await this.dismissMember(member.id, `💤 ${reason}，自动回收`);
      return { ok: false, error: `**${member.alias}** ${reason}` };
    }

    try {
      await this.#sendKeysForMember(member, cleanCmd, {
        enter: true,
        enterDelayMs: 120,
      });
    } catch (err) {
      return {
        ok: false,
        error: `发送命令失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (this.#modelSwitchWaitMs > 0) {
      await new Promise((r) => setTimeout(r, this.#modelSwitchWaitMs));
    }
    const rawScreenTail = await this.#capturePaneForMember(member, 24, { ansi: true }).catch(() => '');
    const screenTail = stripAnsi(rawScreenTail);
    const modelState = await this.#inspectMemberModelState(member, screenTail);
    const usage = this.#parseUsageForMember(member, rawScreenTail);
    this.#usageCache.set(member.id, { usage, at: Date.now() });
    this.registry.patch(member.id, { lastActiveAt: new Date().toISOString() });
    log.info('已向小弟发送 Agent 斜杠命令', {
      nodeId: member.nodeId,
      alias: member.alias,
      paneId: member.paneId,
      command: cleanCmd,
    });

    return {
      ok: true,
      member,
      summary: `⚡ 已发送 \`${cleanCmd}\``,
      view: {
        member,
        shortcuts: this.getMemberShortcuts(member),
        slashCommands: this.getMemberSlashCommands(member),
        screenTail,
        modelState,
        usage,
      },
    };
  }

  getPendingQuestion(askId: string): QuestionPromptPayload | null {
    return this.#pendingQuestions.get(askId)?.prompt ?? null;
  }

  async handleQuestionSelect(args: {
    askId: string;
    questionIndex: number;
    optionIndices: number[];
  }): Promise<
    { ok: true; member: Member; prompt: QuestionPromptPayload } | { ok: false; error: string }
  > {
    const state = this.#pendingQuestions.get(args.askId);
    if (!state) return { ok: false, error: '该提问已结束或失效。' };
    const member = this.registry.get(state.memberId);
    if (!member) {
      this.#pendingQuestions.delete(args.askId);
      return { ok: false, error: '这位小弟已经退场了。' };
    }
    const q = state.prompt.questions[args.questionIndex];
    if (!q) return { ok: false, error: '无效的问题编号。' };

    const valid = args.optionIndices.filter((i) => Number.isInteger(i) && i >= 0 && i < q.options.length);
    state.prompt = {
      ...state.prompt,
      selections: { ...state.prompt.selections, [args.questionIndex]: valid },
    };
    return { ok: true, member, prompt: state.prompt };
  }

  async handleQuestionSubmit(args: {
    askId: string;
    selections?: Record<number, number[]>;
    note?: string;
    customText?: string;
    cancel?: boolean;
  }): Promise<
    { ok: true; member: Member; prompt: QuestionPromptPayload } | { ok: false; error: string }
  > {
    const state = this.#pendingQuestions.get(args.askId);
    if (!state) return { ok: false, error: '该提问已处理或已过期。' };
    const member = this.registry.get(state.memberId);
    if (!member) {
      this.#pendingQuestions.delete(args.askId);
      return { ok: false, error: '这位小弟已经退场了。' };
    }

    if (args.selections) {
      const sanitized: Record<number, number[]> = { ...state.prompt.selections };
      for (let i = 0; i < state.prompt.questions.length; i++) {
        const q = state.prompt.questions[i]!;
        const rawIdxs = args.selections[i];
        if (!Array.isArray(rawIdxs)) continue;
        sanitized[i] = rawIdxs.filter(
          (idx) => Number.isInteger(idx) && idx >= 0 && idx < q.options.length,
        );
      }
      state.prompt = { ...state.prompt, selections: sanitized };
    }

    const provider = getProvider(member.providerId);
    const escCount = provider?.dismissQuestionEscCount?.(state.prompt.questions.length) ?? 1;
    const sendEscapes = async (): Promise<{ ok: true } | { ok: false; error: string }> => {
      for (let i = 0; i < escCount; i++) {
        const res = await this.sendKeysToMember(member.id, 'esc');
        if (!res.ok) return { ok: false, error: res.error };
        if (i < escCount - 1 && this.#questionDismissDelayMs > 0) {
          await new Promise((r) => setTimeout(r, 180));
        }
      }
      return { ok: true };
    };

    if (args.cancel) {
      this.#pendingQuestions.delete(args.askId);
      const keyRes = await sendEscapes();
      if (!keyRes.ok) return { ok: false, error: keyRes.error };
      const frozen: QuestionPromptPayload = {
        ...state.prompt,
        status: 'cancelled',
        summaryText: '已跳过（发送 Esc 取消提问）',
      };
      if (state.cardMessageId) {
        await this.#transport.editAs?.(member, state.cardMessageId, {
          style: 'system',
          accentColor: 0x6e7681,
          questionPrompt: frozen,
        });
      }
      return { ok: true, member, prompt: frozen };
    }

    let answerText = '';
    let summaryLines: string[] = [];

    if (args.customText?.trim()) {
      const custom = args.customText.trim();
      // 压成单行注入，避免 TUI 中途排队输入时受多行 paste 影响
      answerText = `关于刚才的问题，我的回答：${custom.replace(/\s*\n+\s*/g, '；')}`;
      summaryLines = [`✏️ 自定义回答：${custom}`];
    } else {
      const missing: number[] = [];
      const formattedParts: string[] = [];
      for (let i = 0; i < state.prompt.questions.length; i++) {
        const q = state.prompt.questions[i]!;
        const idxs = state.prompt.selections[i] ?? [];
        if (!idxs.length) {
          missing.push(i + 1);
          continue;
        }
        const chosen = idxs
          .map((idx) => q.options[idx]?.label)
          .filter((x): x is string => Boolean(x));
        if (!chosen.length) {
          missing.push(i + 1);
          continue;
        }
        formattedParts.push(`${i + 1}) ${q.question} → ${chosen.join('、')}`);
        summaryLines.push(`**${i + 1}. ${q.question}**\n→ ${chosen.join('；')}`);
      }

      if (missing.length) {
        return {
          ok: false,
          error: `请先完成第 ${missing.join('、')} 题的选择，或点「✏️ 自定义」直接输入。`,
        };
      }
      const note = args.note?.trim();
      answerText = `关于刚才的问题，我的选择：${formattedParts.join('；')}${
        note ? `；补充说明：${note.replace(/\s*\n+\s*/g, '；')}` : ''
      }`;
      if (note) {
        summaryLines.push(`📝 补充说明：${note}`);
      }
    }

    // 先消费状态防双击重发
    this.#pendingQuestions.delete(args.askId);

    // 1. 按 Provider 规则发送对应次数 Esc，彻底关掉阻塞中的提问弹窗（agy 每题 1 次，Claude 仅 1 次）
    const escRes = await sendEscapes();
    if (!escRes.ok) return { ok: false, error: escRes.error };
    if (this.#questionDismissDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.#questionDismissDelayMs));
    }

    // 2. 注入精确的结构化答案文本（走 echoGuard 防止回声刷屏）
    const activeMember = await this.#ensureReplyModeForDiscord(member);
    const injected = await injectToMember(activeMember, answerText, {
      echoGuard: this.echoGuard,
      verifyPresence: (m) => this.#verifyPresenceForMember(m),
      sendKeysFn: (_paneId, t, opts) => this.#sendKeysForMember(activeMember, t, opts),
    });
    if (!injected.ok) return { ok: false, error: injected.error };

    if (!this.#currentPrompt.has(member.id) && !member.lastPrompt) {
      const qPrompt: OutboundReplyRef = {
        text: args.customText?.trim() || summaryLines.join('；').replace(/\*\*/g, ''),
        source: 'question',
      };
      this.#setCurrentPrompt(member.id, qPrompt);
    }

    const frozen: QuestionPromptPayload = {
      ...state.prompt,
      status: 'submitted',
      summaryText: summaryLines.join('\n'),
    };
    if (state.cardMessageId) {
      await this.#transport.editAs?.(member, state.cardMessageId, {
        style: 'system',
        accentColor: 0x3fb950,
        questionPrompt: frozen,
      });
    }
    log.info('已在 Discord 提交交互提问答案', {
      alias: member.alias,
      askId: args.askId,
      custom: Boolean(args.customText?.trim()),
    });
    return { ok: true, member, prompt: frozen };
  }

  #hasPendingQuestion(memberId: string): boolean {
    for (const q of this.#pendingQuestions.values()) {
      if (q.memberId === memberId && q.prompt.status === 'pending') return true;
    }
    return false;
  }

  async #openQuestionCard(
    member: Member,
    introText: string,
    questions: PromptQuestion[],
  ): Promise<boolean> {
    const sliced = questions.slice(0, 5);
    if (!sliced.length) return false;
    const sig = sliced.map((q) => q.question).join('\n');
    for (const state of this.#pendingQuestions.values()) {
      if (
        state.memberId === member.id &&
        state.prompt.status === 'pending' &&
        state.prompt.questions.map((q) => q.question).join('\n') === sig
      ) {
        // 已由 PreToolUse Hook 或上一轮轮询发出同一组提问卡片，跳过重复发卡
        return false;
      }
    }

    await this.#resolvePendingQuestionsFromTerminal(member);
    if (introText) {
      const introIds = await this.#transport.postAs(member, {
        style: 'reply',
        text: introText,
        replyTo: await this.#ensurePrompt(member),
      });
      this.registry.recordMessages(member.id, introIds);
    }
    const askId = `q_${randomBytes(4).toString('hex')}`;
    const prompt: QuestionPromptPayload = {
      askId,
      questions: sliced,
      selections: {},
      status: 'pending',
    };
    const ids = await this.#transport.postAs(member, {
      style: 'system',
      accentColor: 0xf0b132,
      questionPrompt: prompt,
    });
    this.registry.recordMessages(member.id, ids);
    this.#pendingQuestions.set(askId, {
      memberId: member.id,
      cardMessageId: ids[0],
      prompt,
    });
    return true;
  }

  async #resolvePendingQuestionsFromTerminal(member: Member): Promise<void> {
    for (const [askId, state] of [...this.#pendingQuestions.entries()]) {
      if (state.memberId !== member.id) continue;
      this.#pendingQuestions.delete(askId);
      if (state.cardMessageId) {
        await this.#transport.editAs?.(member, state.cardMessageId, {
          style: 'system',
          accentColor: 0x3fb950,
          questionPrompt: {
            ...state.prompt,
            status: 'resolved_terminal',
            summaryText: '已在终端完成选择',
          },
        });
      }
    }
  }

  async #openPermissionCard(
    member: Member,
    postTarget: Member,
    summary: string,
  ): Promise<void> {
    if (this.#permissionCaptureDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.#permissionCaptureDelayMs));
    }
    const screenTail = (await this.#capturePaneForMember(member, 28).catch(() => '')).trim();
    if (this.#hasPendingQuestion(member.id)) return;

    const now = Date.now();
    for (const [existingId, state] of [...this.#pendingPermissions.entries()]) {
      if (state.memberId !== member.id || state.prompt.status !== 'pending') continue;
      if (now - state.createdAt < 10_000) {
        state.prompt = {
          ...state.prompt,
          summary,
          screenTail: screenTail || state.prompt.screenTail,
        };
        if (state.cardMessageId) {
          await this.#transport.editAs?.(state.targetMember, state.cardMessageId, {
            style: 'error',
            accentColor: 0xf0b132,
            permissionPrompt: state.prompt,
          });
        }
        return;
      }
      this.#pendingPermissions.delete(existingId);
      if (state.cardMessageId) {
        await this.#transport.editAs?.(state.targetMember, state.cardMessageId, {
          style: 'system',
          accentColor: 0x3fb950,
          permissionPrompt: {
            ...state.prompt,
            status: 'resolved_terminal',
            resolutionText: '被新的授权请求替代',
          },
        });
      }
    }

    const permId = `p_${randomBytes(4).toString('hex')}`;
    const prompt: PermissionPromptPayload = {
      permId,
      memberId: member.id,
      summary,
      screenTail: screenTail || undefined,
      status: 'pending',
    };
    const ids = await this.#transport.postAs(postTarget, {
      style: 'error',
      accentColor: 0xf0b132,
      permissionPrompt: prompt,
    });
    this.registry.recordMessages(member.id, ids);
    this.#pendingPermissions.set(permId, {
      memberId: member.id,
      cardMessageId: ids[0],
      targetMember: postTarget,
      prompt,
      createdAt: now,
    });
  }

  async #resolvePendingPermissionsFromTerminal(
    member: Member,
    reason = '授权已处理或弹窗已结束',
  ): Promise<void> {
    if (!this.#pendingPermissions.size) return;
    for (const [permId, state] of [...this.#pendingPermissions.entries()]) {
      if (state.memberId !== member.id) continue;
      this.#pendingPermissions.delete(permId);
      if (state.cardMessageId) {
        await this.#transport.editAs?.(state.targetMember, state.cardMessageId, {
          style: 'system',
          accentColor: 0x3fb950,
          permissionPrompt: {
            ...state.prompt,
            status: 'resolved_terminal',
            resolutionText: reason,
          },
        });
      }
    }
  }

  async handlePermissionAction(args: {
    permId: string;
    action: PermissionPromptAction;
  }): Promise<
    | { ok: true; member: Member; prompt: PermissionPromptPayload; notice?: string }
    | { ok: false; error: string }
  > {
    const state = this.#pendingPermissions.get(args.permId);
    if (!state) return { ok: false, error: '该授权请求已处理或已过期。' };
    const member = this.registry.get(state.memberId);
    if (!member) {
      this.#pendingPermissions.delete(args.permId);
      return { ok: false, error: '这位小弟已经退场了。' };
    }

    if (args.action === 'refresh') {
      const screenTail = (await this.#capturePaneForMember(member, 28).catch(() => '')).trim();
      state.prompt = {
        ...state.prompt,
        screenTail: screenTail || state.prompt.screenTail,
      };
      if (state.cardMessageId) {
        await this.#transport.editAs?.(state.targetMember, state.cardMessageId, {
          style: 'error',
          accentColor: 0xf0b132,
          permissionPrompt: state.prompt,
        });
      }
      return { ok: true, member, prompt: state.prompt, notice: '🔄 已刷新终端授权画面。' };
    }

    const presence = await this.#verifyPresenceForMember(member);
    if (presence === 'node_offline') {
      return {
        ok: false,
        error: `节点 \`${member.nodeId}\` 当前离线，暂时无法发送授权操作。`,
      };
    }
    if (presence !== 'ok') {
      const reason =
        presence === 'pane_dead'
          ? '终端已关闭'
          : presence === 'fingerprint_mismatch'
            ? '终端已被其他进程接管'
            : `${member.displayName} 已退出`;
      await this.dismissMember(member.id, `💤 ${reason}，自动回收`);
      return { ok: false, error: `**${member.alias}** ${reason}` };
    }

    this.#pendingPermissions.delete(args.permId);
    const tmuxKey = args.action === 'allow' ? 'Enter' : 'Escape';
    try {
      await this.#sendRawKeysForMember(member, [tmuxKey]);
    } catch (err) {
      this.#pendingPermissions.set(args.permId, state);
      return {
        ok: false,
        error: `发送授权按键失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const frozen: PermissionPromptPayload = {
      ...state.prompt,
      status: args.action === 'allow' ? 'approved' : 'denied',
      resolutionText:
        args.action === 'allow'
          ? '✅ 已在 Discord 允许（已发送 Enter）'
          : '❌ 已在 Discord 拒绝（已发送 Esc）',
    };
    if (state.cardMessageId) {
      await this.#transport.editAs?.(state.targetMember, state.cardMessageId, {
        style: 'system',
        accentColor: args.action === 'allow' ? 0x3fb950 : 0x6e7681,
        permissionPrompt: frozen,
      });
    }
    this.registry.patch(member.id, { lastActiveAt: new Date().toISOString() });
    log.info('已在 Discord 处理终端授权弹窗', {
      alias: member.alias,
      permId: args.permId,
      action: args.action,
      key: tmuxKey,
    });
    return { ok: true, member, prompt: frozen };
  }

  async #anchorMemberTranscript(member: Member): Promise<void> {
    if (!member.nodeId) {
      await this.watcher.anchorNow(member);
      return;
    }
    if (this.#cluster?.isOnline(member.nodeId)) {
      await this.#cluster.call(member.nodeId, 'anchorMember', { member }, 5_000).catch(() => {});
    }
  }

  async #ensureReplyModeForDiscord(member: Member): Promise<Member> {
    const latest = this.registry.get(member.id) ?? member;
    if (latest.notifyMode !== 'quiet') return latest;

    if (!latest.nodeId) {
      if (!this.watcher.isMirroring(latest.paneId)) {
        await this.#anchorMemberTranscript(latest);
      }
    } else {
      await this.#anchorMemberTranscript(latest);
    }

    const updated =
      this.registry.patch(latest.id, { notifyMode: 'reply' }) ?? { ...latest, notifyMode: 'reply' };
    log.info('Discord 发起对话，自动将静音小弟切换为 reply 模式', {
      alias: updated.alias,
      paneId: updated.paneId,
    });
    if (updated.nodeId) {
      this.#syncNodeMembers(updated.nodeId);
      this.#cluster?.sendFrame(updated.nodeId, { type: 'kick_watcher' });
    } else {
      this.watcher.kick();
    }
    return updated;
  }

  async postManualMessage(
    paneOrTarget: string,
    payload: {
      text?: string;
      filePaths?: string[];
      inlineFiles?: OutboundFile[];
      mentions?: string[];
    },
  ): Promise<
    | {
        ok: true;
        messageIds: string[];
        fileCount: number;
        mentioned?: string[];
        unresolvedMentions?: string[];
      }
    | { ok: false; error: string }
  > {
    const member = this.registry.findByTarget(paneOrTarget);
    if (!member) return { ok: false, error: `找不到已入群的小弟 ${paneOrTarget}` };

    const text = payload.text?.trim() ?? '';
    const filePaths = payload.filePaths ?? [];
    const inlineFiles = payload.inlineFiles ?? [];
    const mentions = payload.mentions?.filter((m) => m.trim().length > 0) ?? [];
    if (!text && !filePaths.length && !inlineFiles.length) {
      return { ok: false, error: '至少需要提供正文或文件路径' };
    }

    const validated = validateOutboundFiles(filePaths);
    if (!validated.ok) return { ok: false, error: validated.error };
    const validatedInline = validateInlineFiles(inlineFiles);
    if (!validatedInline.ok) return { ok: false, error: validatedInline.error };
    const allFiles: OutboundFile[] = [...validated.files, ...validatedInline.files];
    if (allFiles.length > MAX_OUTBOUND_FILES) {
      return {
        ok: false,
        error: `单次最多发送 ${MAX_OUTBOUND_FILES} 个文件（当前 ${allFiles.length} 个）`,
      };
    }

    const prepared =
      text || mentions.length
        ? await this.#prepareOutboundMentions(member, text, undefined, {
            explicitMentions: mentions,
          })
        : null;
    const ids = await this.#transport.postAs(member, {
      text: prepared ? prepared.textForDiscord || undefined : text || undefined,
      mentionContent: prepared?.mentionContent,
      allowedMentionIds: prepared?.allowedMentionIds,
      files: allFiles.length ? allFiles : undefined,
    });
    this.registry.recordMessages(member.id, ids);
    this.registry.patch(member.id, { lastActiveAt: new Date().toISOString() });
    if (prepared && prepared.localTargets.length && ids[0]) {
      await this.#dispatchLocalAgentMentions(member, prepared.localTargets, text, ids[0]);
    }
    return {
      ok: true,
      messageIds: ids,
      fileCount: allFiles.length,
      ...(prepared?.resolvedMentions?.length ? { mentioned: prepared.resolvedMentions } : {}),
      ...(prepared?.unresolvedMentions?.length
        ? { unresolvedMentions: prepared.unresolvedMentions }
        : {}),
    };
  }

  /** Hook Ingress 入口：任何 pane 都会更新全局索引，但仅已入群 pane 才会推送/唤醒镜像。 */
  async handleHookIngress(
    providerId: string,
    rawPayload: unknown,
    nodeId?: string,
  ): Promise<void> {
    const provider = getProvider(providerId);
    if (!provider) return;
    const ev = provider.normalizeHook(rawPayload);
    if (!ev) return;

    const effectiveNode = normalizeNodeId(nodeId, this.#localNodeLabel);
    const storageKey = ev.paneId ? paneStorageKey(ev.paneId, effectiveNode) : undefined;
    this.sessionIndex.record({
      paneId: storageKey,
      providerId: ev.providerId,
      sessionId: ev.sessionId,
      transcriptPath: ev.transcriptPath,
      cwd: ev.cwd,
    });

    if (!ev.paneId) return;
    const member = this.registry.findByPane(ev.paneId, effectiveNode ?? '');
    if (!member) return; // 未入群：静默隔离

    // 防子 Agent（如 image-generator / research subagent）劫持父会话：
    // 子 Agent 继承了父 pane 的 $TMUX_PANE，但其 sessionId 与前台主进程绑定的会话不同。
    if (
      !effectiveNode &&
      ev.sessionId &&
      member.sessionId &&
      ev.sessionId !== member.sessionId &&
      provider.resolveNativeSession
    ) {
      const detected = await detectSinglePane(member.paneId).catch(() => null);
      const liveSession = await provider.resolveNativeSession({
        paneId: member.paneId,
        agentPid: detected?.agentPid,
        cwd: member.cwd,
        allowCwdFallback: false,
      });
      if (liveSession?.sessionId && liveSession.sessionId !== ev.sessionId) {
        log.debug('忽略子 Agent 的 Hook 事件，防止劫持主会话', {
          paneId: member.paneId,
          mainSession: liveSession.sessionId,
          subSession: ev.sessionId,
        });
        return;
      }
    }

    // 若 hook 带来了新/更精确的会话路径，同步回写 member
    const needPatch =
      (ev.sessionId && ev.sessionId !== member.sessionId) ||
      (ev.transcriptPath && ev.transcriptPath !== member.transcriptPath);
    if (needPatch) {
      this.registry.patch(member.id, {
        sessionId: ev.sessionId ?? member.sessionId,
        transcriptPath: ev.transcriptPath ?? member.transcriptPath,
        lastActiveAt: new Date().toISOString(),
      });
      if (member.nodeId) {
        this.#syncNodeMembers(member.nodeId);
      }
    }

    if (ev.type === 'session_end') {
      await this.dismissMember(member.id, `💤 会话结束${ev.summary ? `（${ev.summary}）` : ''}，自动退场`);
      return;
    }

    if (
      ev.type === 'user_prompt' ||
      ev.type === 'turn_done' ||
      ev.type === 'error' ||
      ev.type === 'tool_use'
    ) {
      await this.#resolvePendingPermissionsFromTerminal(member);
    }

    if (ev.type === 'user_prompt') {
      await this.#onUserPromptHook(member);
    } else if (ev.type === 'turn_done') {
      const queue = this.#prunePendingQueue(member.id);
      const head = queue[0];
      const live = this.liveProgress.get(member.id);
      // 防竞态：若上一轮最终答复先落盘并刚把下一条排队消息注入终端（<1.5s），忽略迟到的上一轮 Stop hook
      const isStaleStopForFreshDrain =
        head?.stage === 'sent' &&
        typeof head.injectedAt === 'number' &&
        Date.now() - head.injectedAt < 1500 &&
        (!live || live.items.length === 0);
      if (!isStaleStopForFreshDrain) {
        if (!this.#queuePaused.has(member.id)) {
          this.liveProgress.setQueuedItems(member.id, [], { paused: false });
        }
        await this.liveProgress.finishTurn(member, 'done', this.#liveIo());
        const doneItems = await this.#markPendingDone(member.id, '✅');
        for (const item of doneItems) {
          if (item.dmContext) {
            const list = this.#completedDmTurns.get(member.id) ?? [];
            list.push({ dm: item.dmContext, at: Date.now() });
            this.#completedDmTurns.set(member.id, list);
          }
        }
        if (!this.#queuePaused.has(member.id) && this.#hasDeferredItem(member.id)) {
          this.#scheduleDeferredDrain(member, 600);
        }
      }
    } else if (ev.type === 'error') {
      this.#clearDrainTimer(member.id);
      if (this.#hasDeferredItem(member.id)) {
        this.#queuePaused.add(member.id);
        this.liveProgress.setQueuedItems(member.id, this.#getDeferredPreviews(member.id), {
          paused: true,
        });
      }
      await this.liveProgress.finishTurn(member, 'error', this.#liveIo());
      await this.#markPendingDone(member.id, '❌');
    }

    if (ev.type === 'question' && ev.questions?.length) {
      await this.#openQuestionCard(member, '', ev.questions);
      this.registry.patch(member.id, { lastActiveAt: new Date().toISOString() });
      return;
    }

    if (
      ev.type === 'tool_use' &&
      (ev.summary === 'AskUserQuestion' ||
        ev.summary === 'ask_question' ||
        ev.summary === 'request_user_input' ||
        ev.summary === 'request_user_input_async')
    ) {
      await this.#resolvePendingQuestionsFromTerminal(member);
    }

    const isMirroring = member.nodeId
      ? Boolean(member.transcriptPath || member.sessionId)
      : this.watcher.isMirroring(member.paneId);

    const hookPostTarget =
      member.scope === 'collab' && Boolean(this.#peekDmContext(member.id))
        ? this.#privateMemberView(member)
        : member;

    if (ev.type === 'error' && ev.summary) {
      const ids = await this.#transport.postAs(hookPostTarget, {
        style: 'error',
        title: '⚠️ 执行出错',
        text: ev.summary,
      });
      this.registry.recordMessages(member.id, ids);
    } else if (ev.type === 'permission' && ev.summary) {
      // AskUserQuestion 期间 Claude Code 会伴随发一条 permission_prompt 通知；已弹出交互选择卡时不再重复刷「需要授权」
      if (!this.#hasPendingQuestion(member.id)) {
        await this.#openPermissionCard(member, hookPostTarget, ev.summary);
      }
    } else if (ev.type === 'waiting' && ev.summary && !isMirroring) {
      if (!this.#hasPendingQuestion(member.id)) {
        const ids = await this.#transport.postAs(hookPostTarget, {
          style: 'system',
          accentColor: 0xf0b132,
          title: '⏳ 等待输入',
          text: ev.summary,
        });
        this.registry.recordMessages(member.id, ids);
      }
    }

    // 踢一脚增量镜像，把刚写盘的最新回复立刻推到群里
    if (member.notifyMode !== 'quiet' || this.#isLiveWatching(member.id)) {
      if (member.nodeId) {
        this.#cluster?.sendFrame(member.nodeId, { type: 'kick_watcher' });
      } else {
        this.watcher.kick();
      }
    }
  }

  async toggleLiveWatch(args: {
    memberId: string;
    expand: boolean;
  }): Promise<{ ok: boolean; notice?: string }> {
    const member = this.registry.findByTarget(args.memberId);
    if (!member) {
      return { ok: false, notice: '这位小弟已经退场了。' };
    }
    const queue = this.#pendingQueue.get(member.id);
    if (queue) {
      for (const pending of queue) {
        if (pending.stage !== 'queued') pending.watching = args.expand;
      }
    }
    log.info(args.expand ? '老大点击展开本轮实时过程' : '老大点击收起本轮实时过程', {
      alias: member.alias,
      memberId: member.id,
    });
    if (args.expand) {
      this.liveProgress.setWatching(member.id, true);
      if (member.nodeId) {
        this.#syncNodeMembers(member.nodeId);
        this.#cluster?.sendFrame(member.nodeId, { type: 'kick_watcher' });
      } else {
        this.watcher.kick();
      }
    } else {
      const collapsed =
        member.notifyMode === 'reply' ? this.liveProgress.collapseToCompact(member.id) : undefined;
      if (!collapsed) {
        this.liveProgress.setWatching(member.id, false);
      }
      if (member.nodeId) {
        this.#syncNodeMembers(member.nodeId);
      }
    }
    await this.liveProgress.flush(member, this.#liveIo(), { force: true });
    return { ok: true };
  }

  async handleReaction(ev: InboundReaction): Promise<void> {
    if (!this.#cfg.allowedUsers.includes(ev.userId)) return;
    if (ev.emoji !== '👀') return;

    let matchedPending = false;
    let matchedLocal = false;
    const matchedRemoteNodes = new Set<string>();
    for (const [memberId, queue] of this.#pendingQueue.entries()) {
      for (const pending of queue) {
        if (pending.messageId !== ev.messageId) continue;
        matchedPending = true;
        pending.watching = ev.added;
        const member = this.registry.get(memberId);
        log.info(ev.added ? '老大点 👀 开启本轮实时追看' : '老大取消 👀 关闭本轮实时追看', {
          alias: member?.alias ?? memberId,
          messageId: ev.messageId,
          queued: pending.stage === 'queued',
        });
        // 尚在排队的追问先记下 watching 标记，等真正开始执行时自动开启实时追看
        if (pending.stage === 'queued') continue;
        this.liveProgress.setWatching(memberId, ev.added);
        if (member) {
          if (member.nodeId) {
            matchedRemoteNodes.add(member.nodeId);
            this.#syncNodeMembers(member.nodeId);
          } else {
            matchedLocal = true;
          }
          await this.liveProgress.flush(member, this.#liveIo(), { force: true });
        }
      }
    }

    if (!matchedPending) {
      const cardMemberId = this.liveProgress.findMemberIdByCardMessageId(ev.messageId);
      if (cardMemberId) {
        await this.toggleLiveWatch({ memberId: cardMemberId, expand: ev.added });
        return;
      }
    }

    if (ev.added) {
      if (matchedLocal) this.watcher.kick();
      for (const nodeId of matchedRemoteNodes) {
        this.#cluster?.sendFrame(nodeId, { type: 'kick_watcher' });
      }
    }
  }

  async handleInboundMessage(ev: InboundMessage): Promise<void> {
    const isOwner = this.#cfg.allowedUsers.includes(ev.userId);
    if (!isOwner) {
      if (!ev.isCollab || !ev.senderPeer) {
        log.warn('忽略非白名单用户消息', { userId: ev.userId });
        return;
      }
      await this.#handleExternalCollabInbound(ev);
      return;
    }

    if (ev.isCollab) {
      this.#collabAutoHops = 0;
      this.#collabUserAutoHops = 0;
      this.#localAutoHops.set('collab', 0);
    } else if (!ev.threadId) {
      this.#localAutoHops.set('group', 0);
    }

    const replyTargetChannel = ev.threadId ?? ev.channelId;
    const decision = routeInboundMessage(ev, this.registry, { allowCommands: true });

    switch (decision.kind) {
      case 'ignore':
        return;

      case 'dismiss': {
        await this.dismissMember(decision.target.id, '🚪 老大发话请出退下');
        await this.#transport.react(replyTargetChannel, ev.messageId, '👋');
        return;
      }

      case 'rename': {
        const res = await this.renameMember(decision.target.id, decision.newName);
        if (res.ok) {
          await this.#transport.react(replyTargetChannel, ev.messageId, '🏷️');
        } else {
          await this.#transport.replyNotice(
            replyTargetChannel,
            ev.messageId,
            `❌ 改名失败：${res.error}`,
          );
        }
        return;
      }

      case 'send_key': {
        const errors: string[] = [];
        let anyOk = false;
        for (const target of decision.targets) {
          const res = await this.sendKeysToMember(target.id, decision.keySpec);
          if (res.ok) {
            anyOk = true;
          } else {
            errors.push(`**${target.alias}**：${res.error}`);
          }
        }
        if (anyOk && !errors.length) {
          await this.#transport.react(replyTargetChannel, ev.messageId, '🎛️');
        } else {
          await this.#transport.replyNotice(
            replyTargetChannel,
            ev.messageId,
            `⚠️ 发送按键失败：\n${errors.join('\n')}`,
          );
        }
        return;
      }

      case 'dismissed_reply': {
        await this.#transport.replyNotice(
          replyTargetChannel,
          ev.messageId,
          `⚠️ **${decision.alias}** 已经退场，消息未投递。`,
        );
        return;
      }

      case 'no_members': {
        await this.#transport.replyNotice(
          replyTargetChannel,
          ev.messageId,
          '作战室里目前没有在场的小弟。在终端跟 Agent 说「join don / 加入 don」或直接敲 `/agents` 拉人进来。',
        );
        return;
      }

      case 'ambiguous': {
        const list = decision.groupMembers
          .map((m) => (m.roleId ? `<@&${m.roleId}>` : `\`@${m.alias}\``))
          .join('、');
        await this.#transport.replyNotice(
          replyTargetChannel,
          ev.messageId,
          `当前主群有多位小弟在场：${list}\n请 **Reply** 某条消息、**@小弟** 点名，或用 \`/all\` 广播。`,
        );
        return;
      }

      case 'deliver': {
        const cutInMatch = FORCE_CUT_IN_RE.exec(decision.text.trim());
        const forceCutIn = Boolean(cutInMatch);
        const effectiveDecisionText = cutInMatch ? (cutInMatch[1] ?? '').trim() : decision.text;

        const localFormatted = formatInboundWithAttachments(effectiveDecisionText, ev.attachments);
        if (localFormatted.failedNames.length && !localFormatted.text) {
          await this.#transport.replyNotice(
            replyTargetChannel,
            ev.messageId,
            `⚠️ 附件下载失败（${localFormatted.failedNames.join('、')}），消息未投递，请重试。`,
          );
          return;
        }
        if (!localFormatted.text) return;

        let anyOk = false;
        let okCount = 0;
        let queuedCount = 0;
        let cutInCount = 0;
        const errors: string[] = [];
        const nodeAttachmentCache = new Map<string, InboundAttachment[]>();
        const promptSummary = this.#formatDiscordPromptSummary(effectiveDecisionText, ev.attachments);
        const promptRef: OutboundReplyRef = {
          text: promptSummary,
          source: 'discord',
          ...(ev.guildId ? { guildId: ev.guildId } : {}),
          channelId: replyTargetChannel,
          messageId: ev.messageId,
        };
        for (const target of decision.targets) {
          if (target.nodeId && !this.#cluster?.isOnline(target.nodeId)) {
            errors.push(
              `**${target.alias}**：节点 ${target.nodeId} 当前离线（设备可能休眠或断网），恢复连线后再试`,
            );
            continue;
          }

          let targetText = localFormatted.text;
          let targetAttachments = ev.attachments;
          let targetFailedNames: string[] = [];
          if (target.nodeId && ev.attachments.length) {
            const remoteAtts = await this.#resolveAttachmentsForMember(
              target,
              ev.attachments,
              nodeAttachmentCache,
            );
            const remoteFormatted = formatInboundWithAttachments(effectiveDecisionText, remoteAtts);
            if (!remoteFormatted.text) {
              errors.push(
                `**${target.alias}**：附件传输到节点 ${target.nodeId} 失败（${remoteFormatted.failedNames.join('、')}）`,
              );
              continue;
            }
            targetText = remoteFormatted.text;
            targetAttachments = remoteAtts;
            targetFailedNames = remoteFormatted.failedNames.filter(
              (n) => !localFormatted.failedNames.includes(n),
            );
          }

          await this.#serializeMemberDelivery(target.id, async () => {
            const activeTarget = await this.#ensureReplyModeForDiscord(target);
            const wasBusy = this.#isMemberBusy(activeTarget.id);
            const shouldDefer =
              wasBusy && !forceCutIn && !this.#hasPendingQuestion(activeTarget.id);

            if (shouldDefer) {
              anyOk = true;
              okCount++;
              queuedCount++;
              if (targetFailedNames.length) {
                errors.push(
                  `**${activeTarget.alias}** 部分附件未能传到节点 ${activeTarget.nodeId}：${targetFailedNames.join('、')}`,
                );
              }
              const entry: PendingTurn = {
                id: `q_${++this.#queueSeq}`,
                channelId: replyTargetChannel,
                messageId: ev.messageId,
                stage: 'queued',
                watching: false,
                prompt: promptRef,
                normalizedText: normalizeEchoText(targetText),
                deferredText: targetText,
                editableText: effectiveDecisionText,
                attachments: targetAttachments.length ? targetAttachments : undefined,
                stripRoleIds: activeTarget.roleId ? [activeTarget.roleId] : undefined,
                createdAt: Date.now(),
              };
              const q = this.#prunePendingQueue(activeTarget.id);
              q.push(entry);
              this.#pendingQueue.set(activeTarget.id, q);
              await this.#syncLiveQueueView(activeTarget);
              this.registry.patch(activeTarget.id, { lastActiveAt: new Date().toISOString() });
              return;
            }

            const res = await injectToMember(activeTarget, targetText, {
              echoGuard: this.echoGuard,
              verifyPresence: (m) => this.#verifyPresenceForMember(m),
              sendKeysFn: (_paneId, t, opts) => this.#sendKeysForMember(activeTarget, t, opts),
              immediate: forceCutIn && wasBusy,
            });
            if (res.ok) {
              anyOk = true;
              okCount++;
              if (targetFailedNames.length) {
                errors.push(
                  `**${activeTarget.alias}** 部分附件未能传到节点 ${activeTarget.nodeId}：${targetFailedNames.join('、')}`,
                );
              }
              const now = Date.now();
              const entry: PendingTurn = {
                id: `q_${++this.#queueSeq}`,
                channelId: replyTargetChannel,
                messageId: ev.messageId,
                stage: 'sent',
                watching: false,
                prompt: promptRef,
                normalizedText: normalizeEchoText(targetText),
                createdAt: now,
                injectedAt: now,
              };
              if (wasBusy) {
                if (forceCutIn) cutInCount++;
                const q = this.#prunePendingQueue(activeTarget.id);
                // 插队消息放在已激活条目之后、未发出的延迟排队条目之前
                const firstDeferredIdx = q.findIndex((e) => e.stage === 'queued');
                if (firstDeferredIdx >= 0) q.splice(firstDeferredIdx, 0, entry);
                else q.push(entry);
                this.#pendingQueue.set(activeTarget.id, q);
              } else {
                this.#queuePaused.delete(activeTarget.id);
                const remainingDeferred = this.#prunePendingQueue(activeTarget.id).filter(
                  (e) => e.stage === 'queued' && e.deferredText !== undefined,
                );
                this.#pendingQueue.set(activeTarget.id, [entry, ...remainingDeferred]);
                this.#setCurrentPrompt(activeTarget.id, promptRef);
                const lm = this.#liveModeFor(activeTarget);
                this.liveProgress.beginTurn(activeTarget.id, {
                  active: lm.active,
                  compact: lm.compact,
                  prompt: promptRef,
                  queuedItems: this.#getDeferredPreviews(activeTarget.id),
                  queuePaused: false,
                });
                if (lm.active) {
                  await this.liveProgress.flush(activeTarget, this.#liveIo());
                }
              }
              this.registry.patch(activeTarget.id, { lastActiveAt: new Date().toISOString() });
            } else {
              errors.push(`**${activeTarget.alias}**：${res.error}`);
              if (res.code !== 'send_failed' && res.code !== 'node_offline') {
                await this.dismissMember(activeTarget.id, `💤 ${res.error}，自动回收`);
              }
            }
          });
        }

        if (localFormatted.failedNames.length) {
          errors.push(`部分附件下载失败：${localFormatted.failedNames.join('、')}`);
        }

        if (anyOk && !errors.length) {
          const emoji =
            okCount > 0 && queuedCount === okCount
              ? '⏳'
              : okCount > 0 && cutInCount === okCount
                ? '⚡'
                : '🚀';
          await this.#transport.react(replyTargetChannel, ev.messageId, emoji);
        } else if (errors.length) {
          await this.#transport.replyNotice(
            replyTargetChannel,
            ev.messageId,
            `⚠️ 投递异常：\n${errors.join('\n')}`,
          );
        }
      }
    }
  }

  async #onMirroredEntries(member: Member, entries: ChatEntry[]): Promise<void> {
    // 终端输入回显与最终正式答复各自独立卡片；
    // 中间思考 / 工具调用 / 工具返回结果 / 过渡发言全部汇聚到单张实时进展卡片原地滚动刷新，不刷屏。
    let userEchoPackets: { style: 'user_echo'; text: string }[] = [];
    let replyPackets: { style: 'reply'; text: string; replyTo?: OutboundReplyRef }[] = [];

    let sawFinalReply = false;
    let liveTouched = false;
    let sawTerminalResolution = false;
    let pendingQuestionEntry: { introText: string; questions: PromptQuestion[] } | null = null;
    let postedAny = false;
    const postedIds: string[] = [];

    const flushCompletedReplies = async (drainAfter: boolean): Promise<void> => {
      if (!sawFinalReply) return;
      this.#clearDrainTimer(member.id);
      const peekDmCtx = this.#peekDmContext(member.id);
      const outboundMember =
        peekDmCtx && member.scope === 'collab' ? this.#privateMemberView(member) : member;
      for (const pkt of userEchoPackets) {
        const ids = await this.#transport.postAs(outboundMember, {
          style: pkt.style,
          text: pkt.text,
        });
        postedIds.push(...ids);
        postedAny = true;
      }
      userEchoPackets = [];
      if (!this.#queuePaused.has(member.id)) {
        this.liveProgress.setQueuedItems(member.id, [], { paused: false });
      }
      await this.liveProgress.finishTurn(member, 'done', this.#liveIo());
      const replyUsage = replyPackets.length
        ? await this.#captureUsageForMember(member, { fresh: true })
        : undefined;
      const completedReplyText = replyPackets
        .map((p) => p.text)
        .filter(Boolean)
        .join('\n\n')
        .trim();
      for (const pkt of replyPackets) {
        if (peekDmCtx) {
          // DM 轮次绝不触发公开协作群 @提及或本地队友互 @，且协作群小弟强制镜像到私人主群
          const ids = await this.#transport.postAs(outboundMember, {
            style: pkt.style,
            text: pkt.text,
            replyTo: pkt.replyTo,
            usage: replyUsage,
          });
          postedIds.push(...ids);
          postedAny = true;
          continue;
        }
        const prepared = await this.#prepareOutboundMentions(member, pkt.text, pkt.replyTo);
        const ids = await this.#transport.postAs(member, {
          style: pkt.style,
          text: prepared.textForDiscord,
          mentionContent: prepared.mentionContent,
          allowedMentionIds: prepared.allowedMentionIds,
          replyTo: pkt.replyTo,
          usage: replyUsage,
        });
        postedIds.push(...ids);
        postedAny = true;
        if (prepared.localTargets.length && ids[0]) {
          await this.#dispatchLocalAgentMentions(member, prepared.localTargets, pkt.text, ids[0]);
        }
      }
      replyPackets = [];
      sawFinalReply = false;
      liveTouched = false;
      const doneItems = await this.#markPendingDone(member.id, '✅');
      let dmCtx = doneItems.find((d) => d.dmContext)?.dmContext;
      if (!dmCtx) {
        const stashed = this.#completedDmTurns.get(member.id);
        if (stashed?.length) {
          const now = Date.now();
          while (stashed.length) {
            const first = stashed.shift()!;
            if (now - first.at <= 60_000) {
              dmCtx = first.dm;
              break;
            }
          }
          if (!stashed.length) this.#completedDmTurns.delete(member.id);
        }
      }
      if (dmCtx && completedReplyText) {
        await this.#handleDmTurnCompleted(member, dmCtx, completedReplyText);
      }
      if (drainAfter && !this.#queuePaused.has(member.id) && this.#hasDeferredItem(member.id)) {
        await this.#drainNextDeferred(member);
      }
    };

    for (const entry of entries) {
      if (entry.role === 'user') {
        // 若同一批增量日志中上一轮已出最终答复、紧接着下一条消息出队，先收口上一轮避免串轮
        if (sawFinalReply) {
          await flushCompletedReplies(false);
        }
        sawTerminalResolution = true;
        pendingQuestionEntry = null;
        if (this.echoGuard.consumeIfEcho(paneStorageKey(member.paneId, member.nodeId), entry.text)) {
          const norm = normalizeEchoText(entry.text);
          const queue = this.#prunePendingQueue(member.id);
          const matched =
            queue.find((e) => e.stage !== 'seen' && e.normalizedText === norm) ??
            queue.find((e) => e.stage === 'sent');

          if (matched && matched.stage !== 'seen') {
            await this.#promotePendingToSeen(matched);
            this.#setCurrentPrompt(member.id, matched.prompt);
            const lm = this.#liveModeFor(member, matched.watching);
            if (!this.liveProgress.get(member.id)) {
              this.liveProgress.beginTurn(member.id, {
                active: lm.active,
                compact: lm.compact,
                viaReaction: matched.watching,
                prompt: matched.prompt,
              });
            } else {
              this.liveProgress.markThinking(member.id, lm.active, matched.prompt, lm.compact);
              if (matched.watching) {
                this.liveProgress.setWatching(member.id, true);
              }
            }
          } else {
            const existing =
              matched?.prompt ??
              this.#currentPrompt.get(member.id) ??
              this.registry.get(member.id)?.lastPrompt;
            const promptRef =
              existing ?? ({ text: entry.text, source: 'discord' } satisfies OutboundReplyRef);
            this.#setCurrentPrompt(member.id, promptRef);
            const lm = this.#liveModeFor(member, this.#isLiveWatching(member.id));
            this.liveProgress.markThinking(member.id, lm.active, promptRef, lm.compact);
          }
          liveTouched = true;
          continue;
        }
        // 跨 pane / 跨 Agent 的 tmux-dispatch / tmux-reply 协同消息归类为后台任务，绝不冒充老大终端发言
        const interAgentSummary = parseInterAgentTmuxSummary(
          entry.text,
          (paneId) => this.registry.findByPane(paneId, member.nodeId ?? '')?.alias,
        );
        if (interAgentSummary !== null) {
          const bgPrompt: OutboundReplyRef = { text: interAgentSummary, source: 'background' };
          this.#setCurrentPrompt(member.id, bgPrompt);
          const existingTurn = this.liveProgress.get(member.id);
          if (existingTurn && existingTurn.items.length === 0 && !existingTurn.prompt) {
            this.liveProgress.setPrompt(member.id, bgPrompt);
          } else {
            const lm = this.#liveModeFor(member);
            this.liveProgress.beginTurn(member.id, {
              active: lm.active,
              compact: lm.compact,
              prompt: bgPrompt,
            });
          }
          liveTouched = true;
          continue;
        }
        // 终端直接输入开启新一轮：优先复用刚由 user_prompt hook 建立的空实况卡，避免重复发卡
        const termPrompt: OutboundReplyRef = { text: entry.text, source: 'terminal' };
        this.#setCurrentPrompt(member.id, termPrompt);
        const existingTurn = this.liveProgress.get(member.id);
        if (existingTurn && existingTurn.items.length === 0 && !existingTurn.prompt) {
          this.liveProgress.setPrompt(member.id, termPrompt);
        } else {
          const lm = this.#liveModeFor(member);
          this.liveProgress.beginTurn(member.id, {
            active: lm.active,
            compact: lm.compact,
            prompt: termPrompt,
          });
        }
        liveTouched = true;
        const clipped = entry.text.length > 500 ? `${entry.text.slice(0, 499)}…` : entry.text;
        userEchoPackets.push({ style: 'user_echo', text: clipped });
        continue;
      }

      if (entry.role === 'background') {
        if (sawFinalReply) {
          await flushCompletedReplies(false);
        }
        const bgPrompt: OutboundReplyRef = { text: entry.text, source: 'background' };
        this.#setCurrentPrompt(member.id, bgPrompt);
        if (this.liveProgress.get(member.id)) {
          this.liveProgress.setPrompt(member.id, bgPrompt);
        }
        continue;
      }

      if (entry.role === 'question' && entry.questions?.length) {
        pendingQuestionEntry = { introText: entry.text.trim(), questions: entry.questions };
        continue;
      }

      if (
        entry.role === 'thinking' ||
        entry.role === 'tool' ||
        entry.role === 'tool_result' ||
        (entry.role === 'assistant' && entry.isFinal === false)
      ) {
        if (entry.role === 'tool_result') {
          sawTerminalResolution = true;
          // 同一批次里如果紧跟着 tool_result，说明终端已经把刚出现的提问答完了
          pendingQuestionEntry = null;
        }
        const lm = this.#liveModeFor(member, this.#isLiveWatching(member.id));
        const promptRef = await this.#ensurePrompt(member);
        this.liveProgress.recordEntries(member.id, [entry], lm.active, promptRef, lm.compact);
        liveTouched = true;
        continue;
      }

      if (entry.role !== 'assistant') continue;

      // assistant 最终答复
      sawFinalReply = true;
      sawTerminalResolution = true;
      pendingQuestionEntry = null;
      const replyTo = await this.#ensurePrompt(member);
      const prev = replyPackets[replyPackets.length - 1];
      if (prev) {
        prev.text = `${prev.text}\n\n${entry.text}`;
      } else {
        replyPackets.push({ style: 'reply', text: entry.text, replyTo });
      }
    }

    if (sawTerminalResolution) {
      await this.#resolvePendingQuestionsFromTerminal(member);
      await this.#resolvePendingPermissionsFromTerminal(member);
    }

    if (userEchoPackets.length) {
      if (member.scope === 'collab') {
        this.#collabAutoHops = 0;
        this.#collabUserAutoHops = 0;
        this.#localAutoHops.set('collab', 0);
      } else if (member.scope === 'group') {
        this.#localAutoHops.set('group', 0);
      }
    }
    for (const pkt of userEchoPackets) {
      const ids = await this.#transport.postAs(member, { style: pkt.style, text: pkt.text });
      postedIds.push(...ids);
      postedAny = true;
    }
    userEchoPackets = [];

    if (pendingQuestionEntry) {
      const opened = await this.#openQuestionCard(
        member,
        pendingQuestionEntry.introText,
        pendingQuestionEntry.questions,
      );
      if (opened) postedAny = true;
    }

    if (sawFinalReply) {
      await flushCompletedReplies(true);
    } else if (liveTouched) {
      await this.liveProgress.flush(member, this.#liveIo());
    }

    if (postedIds.length) {
      this.registry.recordMessages(member.id, postedIds);
    }
    if (postedAny || liveTouched) {
      this.registry.patch(member.id, { lastActiveAt: new Date().toISOString() });
    }
  }

  #setCurrentPrompt(memberId: string, prompt: OutboundReplyRef): void {
    this.#currentPrompt.set(memberId, prompt);
    this.registry.patch(memberId, { lastPrompt: prompt });
  }

  /**
   * 三级兜底获取本轮触发消息引用：
   *  1) 内存 #currentPrompt（最快，含 Discord 跳转链接）
   *  2) 持久化在 state.json 的 member.lastPrompt（防守护进程热重启丢失）
   *  3) 从原生 transcript 回捞最近一条用户提问（防半路入群或外部注入缺失）
   */
  async #ensurePrompt(member: Member): Promise<OutboundReplyRef | undefined> {
    const inMem = this.#currentPrompt.get(member.id);
    if (inMem) return inMem;

    const persisted = this.registry.get(member.id)?.lastPrompt ?? member.lastPrompt;
    if (persisted) {
      this.#currentPrompt.set(member.id, persisted);
      return persisted;
    }

    try {
      const { entries } = await this.#fetchHistoryForMember(member, 16);
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i]!;
        if (e.role === 'user' && e.text.trim()) {
          const interAgent = parseInterAgentTmuxSummary(
            e.text,
            (paneId) => this.registry.findByPane(paneId, member.nodeId ?? '')?.alias,
          );
          const recovered: OutboundReplyRef =
            interAgent !== null
              ? { text: interAgent, source: 'background' }
              : { text: e.text.trim(), source: 'terminal' };
          this.#setCurrentPrompt(member.id, recovered);
          return recovered;
        }
      }
    } catch {
      /* 忽略历史回捞异常 */
    }
    return undefined;
  }

  #formatDiscordPromptSummary(text: string, attachments: InboundAttachment[]): string {
    const clean = text.trim();
    if (!attachments.length) return clean;
    if (clean) return `${clean} [📎 ${attachments.length}个附件]`;
    const names = attachments
      .slice(0, 3)
      .map((a) => a.name)
      .join('、');
    return `[📎 附件：${names}${attachments.length > 3 ? ' 等' : ''}]`;
  }

  #liveModeFor(member: Member, viaReaction = false): { active: boolean; compact: boolean } {
    if (viaReaction || member.notifyMode === 'verbose') {
      return { active: true, compact: false };
    }
    if (member.notifyMode === 'reply') {
      return { active: true, compact: true };
    }
    return { active: false, compact: false };
  }

  #liveIo() {
    const route = (m: Member): Member => {
      const live = this.liveProgress.get(m.id);
      if (m.scope === 'collab' && (live?.privateMainOnly || Boolean(this.#peekDmContext(m.id)))) {
        return this.#privateMemberView(m);
      }
      return m;
    };
    return {
      postAs: (m: Member, msg: OutboundMessage) => this.#transport.postAs(route(m), msg),
      editAs: this.#transport.editAs
        ? (m: Member, id: string, msg: OutboundMessage) =>
            this.#transport.editAs!(route(m), id, msg)
        : undefined,
      deleteAs: this.#transport.deleteAs
        ? (m: Member, id: string) => this.#transport.deleteAs!(route(m), id)
        : undefined,
      recordMessages: (memberId: string, ids: string[]) =>
        this.registry.recordMessages(memberId, ids),
    };
  }

  #serializeMemberDelivery<T>(memberId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#memberDeliverChain.get(memberId) ?? Promise.resolve();
    const runNext = prev.catch(() => {}).then(fn);
    const tail = runNext.then(
      () => undefined,
      () => undefined,
    );
    this.#memberDeliverChain.set(memberId, tail);
    void tail.finally(() => {
      if (this.#memberDeliverChain.get(memberId) === tail) {
        this.#memberDeliverChain.delete(memberId);
      }
    });
    return runNext;
  }

  #prunePendingQueue(memberId: string, now = Date.now()): PendingTurn[] {
    const raw = this.#pendingQueue.get(memberId);
    if (!raw?.length) return [];
    const fresh = raw.filter((e) => now - e.createdAt < PENDING_STALE_MS);
    if (fresh.length) this.#pendingQueue.set(memberId, fresh);
    else this.#pendingQueue.delete(memberId);
    return fresh;
  }

  #isMemberBusy(memberId: string, now = Date.now()): boolean {
    if (this.liveProgress.isRunning(memberId, now)) return true;
    const q = this.#prunePendingQueue(memberId, now);
    if (q.some((e) => e.stage === 'sent' && now - e.createdAt < 60_000)) return true;
    const live = this.liveProgress.get(memberId);
    if (live && !live.interrupted && q.some((e) => e.stage === 'seen')) return true;
    return false;
  }

  #isLiveWatching(memberId: string): boolean {
    return Boolean(this.#pendingQueue.get(memberId)?.some((e) => e.stage !== 'queued' && e.watching));
  }

  getMemberQueueView(memberId: string): MemberQueueView | null {
    const member = this.registry.findByTarget(memberId);
    if (!member) return null;
    return {
      member,
      activePrompt: this.#currentPrompt.get(member.id) ?? member.lastPrompt,
      paused: this.#queuePaused.has(member.id),
      items: this.#getDeferredPreviews(member.id),
    };
  }

  #applyQueuedTextEdit(entry: PendingTurn, newCleanText: string): boolean {
    const trimmed = newCleanText.trim();
    const atts = entry.attachments ?? [];
    if (!trimmed && !atts.length) return false;

    if (entry.dmContext) {
      const { text: rawBody } = formatInboundWithAttachments(trimmed, atts);
      const wrapped = [
        `[Discord DM 访客 · ${entry.dmContext.guestName} (@${entry.dmContext.guestUsername}) · 交付模式:${entry.dmContext.deliveryMode === 'auto' ? '直接回复' : '草稿待老大审批'}]`,
        this.dmReception.getSystemHint(),
        '---',
        rawBody || '(访客发送了空消息)',
      ].join('\n');
      const summary = trimmed || `[${atts.length} 个附件]`;
      entry.editableText = trimmed;
      entry.deferredText = wrapped;
      entry.normalizedText = normalizeEchoText(wrapped);
      entry.dmContext.originalText = summary;
      entry.prompt = { ...entry.prompt, text: summary };
      return true;
    }

    const { text: nextText } = formatInboundWithAttachments(trimmed, atts);
    if (!nextText) return false;
    entry.editableText = trimmed;
    entry.deferredText = nextText;
    entry.normalizedText = normalizeEchoText(nextText);
    entry.prompt = {
      ...entry.prompt,
      text: this.#formatDiscordPromptSummary(trimmed, atts),
    };
    return true;
  }

  async handleInboundMessageDelete(ev: InboundMessageDelete): Promise<void> {
    if (!ev.messageId) return;
    const memberIds = [...this.#pendingQueue.keys()];
    for (const memberId of memberIds) {
      await this.#serializeMemberDelivery(memberId, async () => {
        const queue = this.#prunePendingQueue(memberId);
        const before = queue.length;
        const kept = queue.filter(
          (e) => !(e.stage === 'queued' && e.deferredText !== undefined && e.messageId === ev.messageId),
        );
        if (kept.length === before) return;
        if (kept.length) this.#pendingQueue.set(memberId, kept);
        else this.#pendingQueue.delete(memberId);
        if (!this.#hasDeferredItem(memberId)) this.#queuePaused.delete(memberId);
        const member = this.registry.get(memberId);
        if (member) {
          await this.#syncLiveQueueView(member);
          log.info('已随 Discord 删消息自动撤回排队条目', {
            alias: member.alias,
            messageId: ev.messageId,
            removed: before - kept.length,
          });
        }
      });
    }
  }

  async handleInboundMessageEdit(ev: InboundMessageEdit): Promise<void> {
    if (!ev.messageId) return;
    const memberIds = [...this.#pendingQueue.keys()];
    const isOwner = this.#cfg.allowedUsers.includes(ev.userId);
    let anyUpdated = false;
    for (const memberId of memberIds) {
      await this.#serializeMemberDelivery(memberId, async () => {
        const queue = this.#prunePendingQueue(memberId);
        const matched = queue.filter(
          (e) => e.stage === 'queued' && e.deferredText !== undefined && e.messageId === ev.messageId,
        );
        if (!matched.length) return;
        let memberUpdated = false;
        for (const entry of matched) {
          const allowed = isOwner || entry.dmContext?.guestUserId === ev.userId;
          if (!allowed) continue;
          let cleaned: string;
          if (entry.dmContext) {
            cleaned = ev.text.trim();
          } else {
            const resolved = resolveDiscordMentionTokens(ev.text, {
              stripRoleIds: entry.stripRoleIds ?? [],
              roleNames: ev.mentionNames?.roles,
              userNames: ev.mentionNames?.users,
            });
            const cutIn = FORCE_CUT_IN_RE.exec(resolved.trim());
            cleaned = cutIn ? (cutIn[1] ?? '').trim() : resolved.trim();
          }
          if (this.#applyQueuedTextEdit(entry, cleaned)) {
            memberUpdated = true;
            anyUpdated = true;
          }
        }
        if (memberUpdated) {
          const member = this.registry.get(memberId);
          if (member) {
            await this.#syncLiveQueueView(member);
            log.info('已随 Discord 编辑自动更新排队消息', {
              alias: member.alias,
              messageId: ev.messageId,
            });
          }
        }
      });
    }
    if (anyUpdated) {
      await this.#transport.react(ev.channelId, ev.messageId, '✏️');
    }
  }

  async handleQueueAction(args: {
    memberId: string;
    action: QueueActionKind;
    itemId?: string;
    text?: string;
  }): Promise<QueueActionResult> {
    const member = this.registry.findByTarget(args.memberId);
    if (!member) {
      return { ok: false, notice: '这位小弟已经退场了。', view: null };
    }

    if (args.action === 'refresh') {
      return { ok: true, notice: '', view: this.getMemberQueueView(member.id) };
    }

    return this.#serializeMemberDelivery(member.id, async () => {
      const queue = this.#prunePendingQueue(member.id);

      if (args.action === 'clear') {
        const removed = queue.filter((e) => e.stage === 'queued' && e.deferredText !== undefined);
        const kept = queue.filter((e) => !(e.stage === 'queued' && e.deferredText !== undefined));
        if (kept.length) this.#pendingQueue.set(member.id, kept);
        else this.#pendingQueue.delete(member.id);
        this.#queuePaused.delete(member.id);
        this.#clearDrainTimer(member.id);
        for (const item of removed) {
          await this.#transport.unreact?.(item.channelId, item.messageId, '⏳');
          await this.#transport.react(item.channelId, item.messageId, '🚫');
        }
        await this.#syncLiveQueueView(member);
        return {
          ok: true,
          notice: removed.length ? `🗑️ 已清空 ${removed.length} 条待发消息。` : '队列本来就是空的。',
          view: this.getMemberQueueView(member.id),
        };
      }

      if (args.action === 'cancel') {
        const idx = args.itemId
          ? queue.findIndex(
              (e) => e.stage === 'queued' && e.deferredText !== undefined && e.id === args.itemId,
            )
          : queue.findIndex((e) => e.stage === 'queued' && e.deferredText !== undefined);
        if (idx < 0) {
          return {
            ok: false,
            notice: '这条消息已经发出或被撤回了。',
            view: this.getMemberQueueView(member.id),
          };
        }
        const [removed] = queue.splice(idx, 1);
        if (queue.length) this.#pendingQueue.set(member.id, queue);
        else this.#pendingQueue.delete(member.id);
        if (!this.#hasDeferredItem(member.id)) this.#queuePaused.delete(member.id);
        if (removed) {
          await this.#transport.unreact?.(removed.channelId, removed.messageId, '⏳');
          await this.#transport.react(removed.channelId, removed.messageId, '🚫');
        }
        await this.#syncLiveQueueView(member);
        return {
          ok: true,
          notice: '↩️ 已撤回该条排队消息。',
          view: this.getMemberQueueView(member.id),
        };
      }

      if (args.action === 'edit') {
        const idx = args.itemId
          ? queue.findIndex(
              (e) => e.stage === 'queued' && e.deferredText !== undefined && e.id === args.itemId,
            )
          : queue.findIndex((e) => e.stage === 'queued' && e.deferredText !== undefined);
        if (idx < 0) {
          return {
            ok: false,
            notice: '这条消息已经发出或被撤回了。',
            view: this.getMemberQueueView(member.id),
          };
        }
        const entry = queue[idx]!;
        if (!this.#applyQueuedTextEdit(entry, args.text ?? '')) {
          return {
            ok: false,
            notice: '⚠️ 修改内容不能为空。',
            view: this.getMemberQueueView(member.id),
          };
        }
        if (entry.channelId && entry.messageId) {
          await this.#transport.react(entry.channelId, entry.messageId, '✏️');
        }
        await this.#syncLiveQueueView(member);
        return {
          ok: true,
          notice: '✏️ 已更新该条排队消息，本轮结束后将按新内容发送。',
          view: this.getMemberQueueView(member.id),
        };
      }

      if (args.action === 'promote') {
        const idx = queue.findIndex(
          (e) => e.stage === 'queued' && e.deferredText !== undefined && e.id === args.itemId,
        );
        const firstDeferredIdx = queue.findIndex(
          (e) => e.stage === 'queued' && e.deferredText !== undefined,
        );
        if (idx < 0 || firstDeferredIdx < 0) {
          return {
            ok: false,
            notice: '这条消息已经不在待发队列里了。',
            view: this.getMemberQueueView(member.id),
          };
        }
        if (idx !== firstDeferredIdx) {
          const [item] = queue.splice(idx, 1);
          if (item) queue.splice(firstDeferredIdx, 0, item);
          this.#pendingQueue.set(member.id, queue);
        }
        await this.#syncLiveQueueView(member);
        return {
          ok: true,
          notice: '⬆️ 已置顶到队头，本轮结束后将优先发送。',
          view: this.getMemberQueueView(member.id),
        };
      }

      if (
        args.action === 'send_enter' ||
        args.action === 'send_now' ||
        args.action === 'send_interrupt'
      ) {
        const idx = args.itemId
          ? queue.findIndex(
              (e) => e.stage === 'queued' && e.deferredText !== undefined && e.id === args.itemId,
            )
          : queue.findIndex((e) => e.stage === 'queued' && e.deferredText !== undefined);
        if (idx < 0) {
          return {
            ok: false,
            notice: '队列里没有待发消息了。',
            view: this.getMemberQueueView(member.id),
          };
        }
        const entry = queue[idx]!;
        const textToSend = entry.deferredText!;
        const wasBusy = this.#isMemberBusy(member.id);
        const isInterruptResend = args.action === 'send_interrupt' && wasBusy;
        if (isInterruptResend) {
          const check = await this.#verifyPresenceForMember(member);
          if (check !== 'ok') {
            return {
              ok: false,
              notice: `❌ 打断并重发失败：终端当前不可用（${check}）`,
              view: this.getMemberQueueView(member.id),
            };
          }
          try {
            await this.#sendRawKeysForMember(member, ['Escape']);
          } catch (err) {
            return {
              ok: false,
              notice: `❌ 打断当前轮失败：${err instanceof Error ? err.message : String(err)}`,
              view: this.getMemberQueueView(member.id),
            };
          }
          if (this.#questionDismissDelayMs > 0) {
            await new Promise((r) => setTimeout(r, this.#questionDismissDelayMs));
          }
        }
        const activeMember = await this.#ensureReplyModeForDiscord(member);
        const isImmediateSend = args.action === 'send_now' && wasBusy;
        const res = await injectToMember(activeMember, textToSend, {
          echoGuard: this.echoGuard,
          verifyPresence: (m) => this.#verifyPresenceForMember(m),
          sendKeysFn: (_paneId, t, opts) => this.#sendKeysForMember(activeMember, t, opts),
          immediate: isImmediateSend,
        });
        if (!res.ok) {
          return {
            ok: false,
            notice: `❌ 立即发送失败：${res.error}`,
            view: this.getMemberQueueView(activeMember.id),
          };
        }
        this.#queuePaused.delete(activeMember.id);
        this.#clearDrainTimer(activeMember.id);
        delete entry.deferredText;
        entry.stage = 'sent';
        entry.injectedAt = Date.now();
        // 移到未发出延迟条目之前
        queue.splice(idx, 1);
        const firstDeferredIdx = queue.findIndex(
          (e) => e.stage === 'queued' && e.deferredText !== undefined,
        );
        if (firstDeferredIdx >= 0) queue.splice(firstDeferredIdx, 0, entry);
        else queue.push(entry);
        this.#pendingQueue.set(activeMember.id, queue);

        await this.#transport.unreact?.(entry.channelId, entry.messageId, '⏳');
        await this.#transport.react(
          entry.channelId,
          entry.messageId,
          args.action === 'send_enter' ? '🚀' : '⚡',
        );

        if (!wasBusy || isInterruptResend) {
          this.#setCurrentPrompt(activeMember.id, entry.prompt);
          const lm = this.#liveModeFor(activeMember, entry.watching);
          this.liveProgress.beginTurn(activeMember.id, {
            active: lm.active,
            compact: lm.compact,
            viaReaction: entry.watching,
            prompt: entry.prompt,
            queuedItems: this.#getDeferredPreviews(activeMember.id),
            queuePaused: false,
          });
          if (lm.active) {
            await this.liveProgress.flush(activeMember, this.#liveIo(), { force: true });
          }
        } else {
          await this.#syncLiveQueueView(activeMember);
        }
        const notice =
          args.action === 'send_interrupt'
            ? wasBusy
              ? '✂️ 已先发 Esc 中断当前轮，并把这条消息重新发进终端！'
              : '🚀 已立即发进终端开始处理！'
            : args.action === 'send_enter'
              ? wasBusy
                ? member.providerId === 'agy'
                  ? '📥 已按回车输进终端（进入 agy 原生队列）！'
                  : '📥 已按回车输进终端！'
                : '🚀 已立即发进终端开始处理！'
              : wasBusy
                ? member.providerId === 'agy'
                  ? '⚡ 已用 Alt+M 立即插队发进终端！'
                  : '⚡ 已直接回车插队发进终端！'
                : '🚀 已立即发进终端开始处理！';
        return {
          ok: true,
          notice,
          view: this.getMemberQueueView(member.id),
        };
      }

      return { ok: false, notice: '未知队列操作。', view: this.getMemberQueueView(member.id) };
    });
  }

  #getDeferredPreviews(memberId: string): QueuedMessagePreview[] {
    return this.#prunePendingQueue(memberId)
      .filter((e) => e.stage === 'queued' && e.deferredText !== undefined)
      .map((e) => ({
        id: e.id,
        text: e.prompt.text,
        editableText: e.editableText ?? e.prompt.text,
        channelId: e.channelId,
        messageId: e.messageId,
        createdAt: e.createdAt,
      }));
  }

  #hasDeferredItem(memberId: string): boolean {
    return this.#prunePendingQueue(memberId).some(
      (e) => e.stage === 'queued' && e.deferredText !== undefined,
    );
  }

  async #syncLiveQueueView(member: Member): Promise<void> {
    const items = this.#getDeferredPreviews(member.id);
    const paused = this.#queuePaused.has(member.id);
    const state = this.liveProgress.setQueuedItems(member.id, items, { paused });
    if (state && (state.active || state.cardMessageId)) {
      await this.liveProgress.flush(member, this.#liveIo(), { force: true });
    }
  }

  #clearDrainTimer(memberId: string): void {
    const timer = this.#drainTimers.get(memberId);
    if (timer) {
      clearTimeout(timer);
      this.#drainTimers.delete(memberId);
    }
  }

  #scheduleDeferredDrain(member: Member, delayMs: number): void {
    this.#clearDrainTimer(member.id);
    const timer = setTimeout(() => {
      this.#drainTimers.delete(member.id);
      const latest = this.registry.get(member.id);
      if (latest) {
        void this.#drainNextDeferred(latest).catch((err) =>
          log.warn('自动放行待发队列失败', { alias: latest.alias, err: String(err) }),
        );
      }
    }, delayMs);
    timer.unref?.();
    this.#drainTimers.set(member.id, timer);
  }

  async #drainNextDeferred(member: Member): Promise<void> {
    await this.#serializeMemberDelivery(member.id, async () => {
      this.#clearDrainTimer(member.id);
      if (this.#queuePaused.has(member.id) || this.#isMemberBusy(member.id)) return;
      const queue = this.#prunePendingQueue(member.id);
      const entry = queue.find((e) => e.stage === 'queued' && e.deferredText !== undefined);
      if (!entry || entry.deferredText === undefined) return;
      if (member.nodeId && !this.#cluster?.isOnline(member.nodeId)) {
        // 远端节点离线期间保留在队列里，等节点重连后自动续发
        return;
      }

      const activeMember = await this.#ensureReplyModeForDiscord(member);
      const res = await injectToMember(activeMember, entry.deferredText, {
        echoGuard: this.echoGuard,
        verifyPresence: (m) => this.#verifyPresenceForMember(m),
        sendKeysFn: (_paneId, t, opts) => this.#sendKeysForMember(activeMember, t, opts),
      });
      if (!res.ok) {
        log.warn('自动发送排队消息失败', { alias: activeMember.alias, error: res.error });
        if (res.code !== 'send_failed' && res.code !== 'node_offline') {
          await this.dismissMember(activeMember.id, `💤 ${res.error}，自动回收`);
        }
        return;
      }

      delete entry.deferredText;
      entry.stage = 'sent';
      entry.injectedAt = Date.now();
      await this.#transport.unreact?.(entry.channelId, entry.messageId, '⏳');
      await this.#transport.react(entry.channelId, entry.messageId, '🚀');

      this.#setCurrentPrompt(activeMember.id, entry.prompt);
      const remaining = this.#getDeferredPreviews(activeMember.id);
      const lm = this.#liveModeFor(activeMember, entry.watching);
      this.liveProgress.beginTurn(activeMember.id, {
        active: lm.active,
        compact: lm.compact,
        viaReaction: entry.watching,
        prompt: entry.prompt,
        queuedItems: remaining,
        queuePaused: false,
        privateMainOnly: Boolean(entry.dmContext && activeMember.scope === 'collab'),
      });
      if (lm.active) {
        await this.liveProgress.flush(activeMember, this.#liveIo(), { force: true });
      }
      this.registry.patch(activeMember.id, { lastActiveAt: new Date().toISOString() });
    });
  }

  async #promotePendingToSeen(entry: PendingTurn): Promise<void> {
    const prev = entry.stage;
    if (prev === 'seen') return;
    entry.stage = 'seen';
    await this.#transport.react(entry.channelId, entry.messageId, '👀');
    if (prev === 'sent') {
      await this.#transport.unreact?.(entry.channelId, entry.messageId, '🚀');
      await this.#transport.unreact?.(entry.channelId, entry.messageId, '⚡');
    } else if (prev === 'queued') {
      await this.#transport.unreact?.(entry.channelId, entry.messageId, '⏳');
    }
  }

  async #onUserPromptHook(member: Member): Promise<void> {
    const queue = this.#prunePendingQueue(member.id);
    const head = queue[0];
    let promotedQueued = false;

    if (head?.stage === 'sent') {
      await this.#promotePendingToSeen(head);
    } else if (head?.stage === 'queued' && !this.liveProgress.isRunning(member.id)) {
      await this.#promotePendingToSeen(head);
      this.#setCurrentPrompt(member.id, head.prompt);
      const lm = this.#liveModeFor(member, head.watching);
      this.liveProgress.beginTurn(member.id, {
        active: lm.active,
        compact: lm.compact,
        viaReaction: head.watching,
        prompt: head.prompt,
      });
      promotedQueued = true;
    }

    const hasActiveTurn = Boolean(this.liveProgress.get(member.id));
    // 不在这里盲清 #currentPrompt：若只是子代理/后台任务唤醒，后续仍需沿用原问题引用；
    // 若确为本地终端新提问，下面 watcher.kick() 会在几毫秒内读到新的 USER_INPUT 并覆盖。
    if (!promotedQueued) {
      const lm = this.#liveModeFor(member, this.#isLiveWatching(member.id));
      this.liveProgress.markThinking(
        member.id,
        lm.active,
        hasActiveTurn ? this.#currentPrompt.get(member.id) : undefined,
        lm.compact,
      );
    }
    if (hasActiveTurn || promotedQueued) {
      await this.liveProgress.flush(member, this.#liveIo(), { force: true });
    }
  }

  async #markPendingDone(memberId: string, emoji: '✅' | '❌'): Promise<PendingTurn[]> {
    const queue = this.#prunePendingQueue(memberId);
    if (!queue.length) return [];

    const doneItems: PendingTurn[] = [];
    while (queue.length && queue[0]!.stage !== 'queued') {
      doneItems.push(queue.shift()!);
    }
    if (!doneItems.length) return [];

    if (queue.length) this.#pendingQueue.set(memberId, queue);
    else this.#pendingQueue.delete(memberId);

    const anyWatching = doneItems.some((p) => p.watching);
    if (anyWatching) {
      const m = this.registry.get(memberId);
      if (m?.nodeId) this.#syncNodeMembers(m.nodeId);
    }
    for (const p of doneItems) {
      await this.#transport.react(p.channelId, p.messageId, emoji);
      await this.#transport.unreact?.(p.channelId, p.messageId, '🚀');
      await this.#transport.unreact?.(p.channelId, p.messageId, '⚡');
      await this.#transport.unreact?.(p.channelId, p.messageId, '⏳');
      await this.#transport.unreact?.(p.channelId, p.messageId, '👀');
    }
    return doneItems;
  }

  getCollabTrustSnapshot(): CollabTrustSnapshot {
    this.#prunePendingCollabConfirms();
    const rooms = this.collabTrust.listRooms();
    const collabChannelId = this.#transport.getCollabChannelId?.() ?? rooms[0]?.channelId;
    const collabGuildId = this.#transport.getCollabGuildId?.() ?? rooms[0]?.guildId;
    const primaryRoom =
      (collabGuildId ? this.collabTrust.getRoom(collabGuildId) : undefined) ?? rooms[0];
    return {
      enabled: Boolean(collabChannelId || rooms.length > 0),
      collabChannelId,
      collabGuildId,
      collabAliasPrefix: primaryRoom?.aliasPrefix,
      collabRooms: rooms,
      policy: this.collabTrust.getPolicy(),
      autoHopCount: this.#collabAutoHops,
      userAutoHopCount: this.#collabUserAutoHops,
      pendingConfirmCount: this.#pendingCollabConfirms.size,
      trusted: this.collabTrust.listTrusted(),
      blocked: this.collabTrust.listBlocked(),
      collabMembers: this.registry.listByScope('collab'),
    };
  }

  async bindCollabChannel(args: {
    guildId?: string;
    channelId: string;
    aliasPrefix?: string;
  }): Promise<{ ok: boolean; notice: string; snapshot: CollabTrustSnapshot }> {
    if (!this.#transport.bindCollabChannel) {
      return {
        ok: false,
        notice: '❌ 当前传输层不支持动态绑定共享协作频道。',
        snapshot: this.getCollabTrustSnapshot(),
      };
    }

    const existingSameGuild = args.guildId
      ? this.collabTrust.getRoom(args.guildId)
      : this.collabTrust.getRoom();
    const switchingSameGuildChannel = Boolean(
      existingSameGuild && existingSameGuild.channelId !== args.channelId,
    );
    let recalledCount = 0;

    if (switchingSameGuildChannel && existingSameGuild) {
      const sameChannelMembers = this.registry
        .listByScope('collab')
        .filter(
          (m) =>
            m.collabChannelId === existingSameGuild.channelId ||
            (!m.collabChannelId && m.collabGuildId === existingSameGuild.guildId),
        );
      for (const m of sameChannelMembers) {
        const sw = await this.switchMemberScope(m.id, m.returnScope ?? 'group');
        if (sw.ok && sw.changed) recalledCount++;
      }
      for (const [cid, c] of [...this.#pendingCollabConfirms.entries()]) {
        if (c.sourceChannelId !== existingSameGuild.channelId) continue;
        if (c.cardMessageId) {
          await this.#transport.deleteMessage?.(c.sourceChannelId, c.cardMessageId).catch(() => {});
        }
        this.#pendingCollabConfirms.delete(cid);
      }
    }

    const res = await this.#transport.bindCollabChannel(args);
    if (!res.ok) {
      return {
        ok: false,
        notice: `❌ 绑定共享协作频道失败：${res.error}`,
        snapshot: this.getCollabTrustSnapshot(),
      };
    }

    const cleanPrefix = args.aliasPrefix?.trim() || undefined;
    this.collabTrust.setRoom({
      guildId: res.guildId,
      channelId: res.channelId,
      guildName: res.guildName,
      channelName: res.channelName,
      aliasPrefix: cleanPrefix,
    });
    this.#collabAutoHops = 0;
    this.#collabUserAutoHops = 0;

    const totalRooms = this.collabTrust.listRooms().length;
    const prefixHint = cleanPrefix ? `（前缀 \`${cleanPrefix}\`）` : '';
    const multiHint =
      totalRooms > 1 ? `\n🌐 当前共已接入 **${totalRooms}** 个协作服务器，派驻小弟时可自由选择目标服务器与频道。` : '';
    const recallHint =
      recalledCount > 0 ? `\n↩️ 已自动将本服原绑定频道的 ${recalledCount} 位小弟撤回。` : '';
    return {
      ok: true,
      notice:
        `✅ 已将 <#${res.channelId}>（**${res.guildName}** / \`#${res.channelName}\`）绑定为共享协作群${prefixHint}！热生效且重启自动保留。` +
        `\n💡 现在回主群点小弟卡片的「🏛️ 进议事厅」或敲 \`/collab join\` 即可派驻小弟。${multiHint}${recallHint}`,
      snapshot: this.getCollabTrustSnapshot(),
    };
  }

  async unbindCollabChannel(target?: {
    guildId?: string;
    channelId?: string;
  }): Promise<{ ok: boolean; notice: string; snapshot: CollabTrustSnapshot }> {
    const rooms = this.collabTrust.listRooms();
    const targetGuildId = target?.guildId?.trim();
    const targetChannelId = target?.channelId?.trim();

    if (targetGuildId || targetChannelId) {
      const matched = rooms.find(
        (r) =>
          (Boolean(targetGuildId) && r.guildId === targetGuildId) ||
          (Boolean(targetChannelId) && r.channelId === targetChannelId),
      );
      if (!matched) {
        return {
          ok: false,
          notice: 'ℹ️ 当前服务器尚未绑定为共享协作群。',
          snapshot: this.getCollabTrustSnapshot(),
        };
      }

      let recalledCount = 0;
      const inTargetMembers = this.registry
        .listByScope('collab')
        .filter(
          (m) => m.collabGuildId === matched.guildId || m.collabChannelId === matched.channelId,
        );
      for (const m of inTargetMembers) {
        const sw = await this.switchMemberScope(m.id, m.returnScope ?? 'group');
        if (sw.ok && sw.changed) recalledCount++;
      }
      for (const [cid, c] of [...this.#pendingCollabConfirms.entries()]) {
        if (c.sourceGuildId !== matched.guildId && c.sourceChannelId !== matched.channelId) {
          continue;
        }
        if (c.cardMessageId) {
          await this.#transport.deleteMessage?.(c.sourceChannelId, c.cardMessageId).catch(() => {});
        }
        this.#pendingCollabConfirms.delete(cid);
      }

      await this.#transport.unbindCollabChannel?.({
        guildId: matched.guildId,
        channelId: matched.channelId,
      });
      this.collabTrust.removeRoom({ guildId: matched.guildId, channelId: matched.channelId });
      const remaining = this.collabTrust.listRooms().length;
      if (remaining === 0) {
        this.#collabAutoHops = 0;
        this.#collabUserAutoHops = 0;
      }

      const label = matched.guildName
        ? `**${matched.guildName}** (<#${matched.channelId}>)`
        : `<#${matched.channelId}>`;
      const recallHint =
        recalledCount > 0 ? `（已自动撤回本服的 ${recalledCount} 位协作小弟）` : '';
      const remainHint =
        remaining > 0 ? `；其余 **${remaining}** 个已绑定协作服务器保持不受影响。` : '。';
      return {
        ok: true,
        notice: `🔌 已解绑协作服务器 ${label}${recallHint}${remainHint}`,
        snapshot: this.getCollabTrustSnapshot(),
      };
    }

    const curChannelId = this.#transport.getCollabChannelId?.() ?? rooms[0]?.channelId;
    if (!curChannelId && !rooms.length) {
      return {
        ok: false,
        notice: 'ℹ️ 当前尚未绑定共享协作频道。',
        snapshot: this.getCollabTrustSnapshot(),
      };
    }

    let recalledCount = 0;
    for (const m of this.registry.listByScope('collab')) {
      const sw = await this.switchMemberScope(m.id, m.returnScope ?? 'group');
      if (sw.ok && sw.changed) recalledCount++;
    }
    for (const c of [...this.#pendingCollabConfirms.values()]) {
      if (c.cardMessageId) {
        await this.#transport.deleteMessage?.(c.sourceChannelId, c.cardMessageId).catch(() => {});
      }
    }
    this.#pendingCollabConfirms.clear();
    this.#collabAutoHops = 0;
    this.#collabUserAutoHops = 0;

    await this.#transport.unbindCollabChannel?.();
    this.collabTrust.clearRoom();

    const recallHint =
      recalledCount > 0 ? `（已自动撤回 ${recalledCount} 位协作小弟）` : '';
    const scopeText =
      rooms.length > 1
        ? `全部 **${rooms.length}** 个共享协作服务器`
        : `共享协作频道 <#${curChannelId ?? rooms[0]!.channelId}>`;
    return {
      ok: true,
      notice: `🔌 已解绑${scopeText}${recallHint}。随时可在任意目标频道敲 \`/collab bind\` 重新绑定。`,
      snapshot: this.getCollabTrustSnapshot(),
    };
  }

  async handleCollabTrustAdd(
    peers: { id: string; kind: CollabPeerKind; discordId: string; label: string }[],
  ): Promise<{ ok: boolean; notice: string; snapshot: CollabTrustSnapshot }> {
    const added: string[] = [];
    for (const p of peers) {
      if (!p.id || !p.discordId) continue;
      const entry = this.collabTrust.trust(p, this.collabTrust.getPolicy().defaultTrustMode);
      added.push(`${entry.kind === 'user' ? '👤' : '🤖'} ${entry.label}`);
    }
    return {
      ok: added.length > 0,
      notice: added.length
        ? `✅ 已加入信任（自动互通）：${added.join('、')}`
        : '⚠️ 未选择任何可信任对象。',
      snapshot: this.getCollabTrustSnapshot(),
    };
  }

  async handleCollabTrustAction(args: {
    action:
      | 'toggle_mode'
      | 'remove'
      | 'unblock'
      | 'set_hops'
      | 'toggle_unknown'
      | 'reset_hops'
      | 'clear_confirms';
    peerId?: string;
    hops?: number;
  }): Promise<{ ok: boolean; notice: string; snapshot: CollabTrustSnapshot }> {
    switch (args.action) {
      case 'toggle_mode': {
        if (!args.peerId) {
          return { ok: false, notice: '缺少目标 ID。', snapshot: this.getCollabTrustSnapshot() };
        }
        const cur = this.collabTrust.listTrusted().find((p) => p.id === args.peerId);
        if (!cur) {
          return { ok: false, notice: '该信任记录已不存在。', snapshot: this.getCollabTrustSnapshot() };
        }
        const nextMode = cur.mode === 'auto' ? 'confirm' : 'auto';
        this.collabTrust.setPeerMode(cur.id, nextMode);
        return {
          ok: true,
          notice: `✅ **${cur.label}** 已切换为：${
            nextMode === 'auto' ? '🤝 自动互通' : '🛂 每次手动确认'
          }`,
          snapshot: this.getCollabTrustSnapshot(),
        };
      }
      case 'remove': {
        if (!args.peerId) {
          return { ok: false, notice: '缺少目标 ID。', snapshot: this.getCollabTrustSnapshot() };
        }
        const ok = this.collabTrust.revoke(args.peerId);
        return {
          ok,
          notice: ok ? '🗑️ 已撤销该来源的信任。' : '该信任记录已不存在。',
          snapshot: this.getCollabTrustSnapshot(),
        };
      }
      case 'unblock': {
        if (!args.peerId) {
          return { ok: false, notice: '缺少目标 ID。', snapshot: this.getCollabTrustSnapshot() };
        }
        const ok = this.collabTrust.unblock(args.peerId);
        return {
          ok,
          notice: ok ? '✅ 已移出忽略名单。' : '该忽略记录已不存在。',
          snapshot: this.getCollabTrustSnapshot(),
        };
      }
      case 'set_hops': {
        const hops = typeof args.hops === 'number' && Number.isInteger(args.hops) && args.hops >= 0 ? args.hops : 4;
        this.collabTrust.setMaxAutoHops(hops);
        return {
          ok: true,
          notice:
            hops === 0
              ? '♾️ 自动互通熔断已设为「不限轮数」。'
              : `✅ 自动互通连续熔断上限已设为 **${hops} 轮**。`,
          snapshot: this.getCollabTrustSnapshot(),
        };
      }
      case 'toggle_unknown': {
        const cur = this.collabTrust.getPolicy().unknownPolicy;
        const next = cur === 'confirm' ? 'ignore' : 'confirm';
        this.collabTrust.setUnknownPolicy(next);
        return {
          ok: true,
          notice:
            next === 'confirm'
              ? '🛂 未信任来源已切换为「弹确认卡」。'
              : '🔇 未信任来源已切换为「静默忽略」。',
          snapshot: this.getCollabTrustSnapshot(),
        };
      }
      case 'reset_hops': {
        this.#collabAutoHops = 0;
        this.#collabUserAutoHops = 0;
        this.#localAutoHops.clear();
        return {
          ok: true,
          notice: '🔄 已重置连续自动互通轮数计数。',
          snapshot: this.getCollabTrustSnapshot(),
        };
      }
      case 'clear_confirms': {
        const count = this.#pendingCollabConfirms.size;
        for (const c of [...this.#pendingCollabConfirms.values()]) {
          if (c.cardMessageId) {
            await this.#transport.deleteMessage?.(c.sourceChannelId, c.cardMessageId).catch(() => {});
          }
        }
        this.#pendingCollabConfirms.clear();
        return {
          ok: true,
          notice: count ? `🧹 已清空 ${count} 条待确认外部请求。` : '当前没有待确认请求。',
          snapshot: this.getCollabTrustSnapshot(),
        };
      }
    }
  }

  async handleCollabConfirmAction(args: {
    confirmId: string;
    action: CollabConfirmAction;
  }): Promise<{ ok: boolean; notice: string }> {
    this.#prunePendingCollabConfirms();
    const pending = this.#pendingCollabConfirms.get(args.confirmId);
    if (!pending) {
      return { ok: false, notice: '⚠️ 该确认请求已处理或已过期。' };
    }
    this.#pendingCollabConfirms.delete(args.confirmId);

    const activeTargets = pending.targetIds
      .map((id) => this.registry.get(id))
      .filter((m): m is Member => Boolean(m && m.scope === 'collab'));

    const senderLabel = pending.peer.personaName || pending.peer.displayName;
    const peerLabel = pending.peer.displayName;

    if (args.action === 'reject') {
      await this.#transport.react(pending.sourceChannelId, pending.sourceMessageId, '🚫');
      return { ok: true, notice: `❌ 已拒绝来自 **${senderLabel}** 的请求。` };
    }

    if (args.action === 'block') {
      this.collabTrust.block({ id: pending.peer.id, displayName: peerLabel });
      await this.#transport.react(pending.sourceChannelId, pending.sourceMessageId, '🚫');
      return { ok: true, notice: `🚫 已拒绝并忽略来源 **${peerLabel}**（可在 /collab trust 解除）。` };
    }

    const isHumanPeer = pending.peer.kind === 'user';
    if (args.action === 'trust_auto') {
      this.collabTrust.trust(pending.peer, 'auto');
      if (isHumanPeer) {
        if ((this.collabTrust.getPolicy().userMaxAutoHops ?? 0) > 0) {
          this.#collabUserAutoHops = 1;
        }
      } else {
        this.#collabAutoHops = 1;
      }
    } else if (args.action === 'trust_confirm') {
      this.collabTrust.trust(pending.peer, 'confirm');
    } else if (args.action === 'continue_hops') {
      if (isHumanPeer) {
        this.#collabUserAutoHops = 1;
      } else {
        this.#collabAutoHops = 1;
      }
      await this.#transport.unreact?.(pending.sourceChannelId, pending.sourceMessageId, '🛑');
    } else if (args.action === 'set_unlimited') {
      if (isHumanPeer) {
        this.collabTrust.setUserMaxAutoHops(0);
        this.#collabUserAutoHops = 0;
      } else {
        this.collabTrust.setMaxAutoHops(0);
        this.#collabAutoHops = 0;
      }
      await this.#transport.unreact?.(pending.sourceChannelId, pending.sourceMessageId, '🛑');
    }

    if (!activeTargets.length) {
      return { ok: false, notice: '⚠️ 目标小弟已离开协作群，消息未投递。' };
    }

    const readOnly = args.action === 'allow_ro';
    await this.#deliverExternalCollabMessage({
      peer: pending.peer,
      targets: activeTargets,
      text: pending.text,
      attachments: pending.attachments,
      channelId: pending.sourceChannelId,
      messageId: pending.sourceMessageId,
      guildId: pending.sourceGuildId,
      readOnly,
    });

    const targetNames = activeTargets.map((m) => `@${m.alias}`).join('、');
    switch (args.action) {
      case 'allow_ro':
        return { ok: true, notice: `👁️ 已按只读核对模式放行给 ${targetNames}。` };
      case 'trust_auto':
        return { ok: true, notice: `🤝 已永久信任 **${peerLabel}**（自动互通）并放行给 ${targetNames}。` };
      case 'trust_confirm':
        return { ok: true, notice: `🛂 已信任 **${peerLabel}**（每次手动确认）并放行给 ${targetNames}。` };
      case 'continue_hops':
        return { ok: true, notice: `▶️ 已重置轮数并放行给 ${targetNames}。` };
      case 'set_unlimited':
        return { ok: true, notice: `♾️ 已切换为不限自动轮数并放行给 ${targetNames}。` };
      case 'allow_once':
      default:
        return { ok: true, notice: `✅ 已放行给 ${targetNames}。` };
    }
  }

  async #handleExternalCollabInbound(ev: InboundMessage): Promise<void> {
    const peer = ev.senderPeer;
    if (!peer) return;

    const decision = routeInboundMessage(ev, this.registry, { allowCommands: false });
    if (decision.kind !== 'deliver') return;

    const collabTargets = decision.targets.filter((m) => m.scope === 'collab');
    if (!collabTargets.length) return;

    if (this.collabTrust.isBlocked(peer)) return;

    const trusted = this.collabTrust.findTrusted(peer);
    const policy = this.collabTrust.getPolicy();

    if (trusted && trusted.mode === 'auto') {
      if (peer.kind === 'user') {
        // 外部真人发言意味着人工介入，重置 Agent 间连续互调计数；真人自身仅在显式开启 userMaxAutoHops > 0 时才受限
        this.#collabAutoHops = 0;
        this.#localAutoHops.set('collab', 0);
        const userLimit = policy.userMaxAutoHops ?? 0;
        if (userLimit === 0 || this.#collabUserAutoHops < userLimit) {
          if (userLimit > 0) this.#collabUserAutoHops++;
          await this.#deliverExternalCollabMessage({
            peer,
            targets: collabTargets,
            text: decision.text,
            attachments: ev.attachments,
            channelId: ev.channelId,
            messageId: ev.messageId,
            guildId: ev.guildId,
            readOnly: false,
          });
          return;
        }
        await this.#transport.react(ev.channelId, ev.messageId, '🛑');
        await this.#openCollabConfirmCard({
          reason: 'hop_limit',
          peer,
          targets: collabTargets,
          text: decision.text,
          attachments: ev.attachments,
          sourceChannelId: ev.channelId,
          sourceMessageId: ev.messageId,
          sourceGuildId: ev.guildId,
          effectiveMaxHops: userLimit,
          effectiveHopCount: this.#collabUserAutoHops,
        });
        return;
      }

      if (policy.maxAutoHops === 0 || this.#collabAutoHops < policy.maxAutoHops) {
        this.#collabAutoHops++;
        await this.#deliverExternalCollabMessage({
          peer,
          targets: collabTargets,
          text: decision.text,
          attachments: ev.attachments,
          channelId: ev.channelId,
          messageId: ev.messageId,
          guildId: ev.guildId,
          readOnly: false,
        });
        return;
      }
      await this.#transport.react(ev.channelId, ev.messageId, '🛑');
      await this.#openCollabConfirmCard({
        reason: 'hop_limit',
        peer,
        targets: collabTargets,
        text: decision.text,
        attachments: ev.attachments,
        sourceChannelId: ev.channelId,
        sourceMessageId: ev.messageId,
        sourceGuildId: ev.guildId,
        effectiveMaxHops: policy.maxAutoHops,
        effectiveHopCount: this.#collabAutoHops,
      });
      return;
    }

    if (trusted && trusted.mode === 'confirm') {
      await this.#openCollabConfirmCard({
        reason: 'peer_confirm',
        peer,
        targets: collabTargets,
        text: decision.text,
        attachments: ev.attachments,
        sourceChannelId: ev.channelId,
        sourceMessageId: ev.messageId,
        sourceGuildId: ev.guildId,
      });
      return;
    }

    // 未信任来源
    if (policy.unknownPolicy === 'ignore') return;

    this.#prunePendingCollabConfirms();
    let pendingForPeer = 0;
    for (const c of this.#pendingCollabConfirms.values()) {
      if (c.peer.id === peer.id) pendingForPeer++;
    }
    if (pendingForPeer >= MAX_PENDING_CONFIRMS_PER_PEER) {
      log.debug('跳过超限的未信任确认请求（防刷屏）', { peerId: peer.id });
      return;
    }

    await this.#openCollabConfirmCard({
      reason: 'untrusted',
      peer,
      targets: collabTargets,
      text: decision.text,
      attachments: ev.attachments,
      sourceChannelId: ev.channelId,
      sourceMessageId: ev.messageId,
      sourceGuildId: ev.guildId,
    });
  }

  async #openCollabConfirmCard(args: {
    reason: CollabConfirmReason;
    peer: CollabPeerIdentity;
    targets: Member[];
    text: string;
    attachments: InboundAttachment[];
    sourceChannelId: string;
    sourceMessageId: string;
    sourceGuildId?: string;
    effectiveMaxHops?: number;
    effectiveHopCount?: number;
  }): Promise<void> {
    const confirmId = `cc_${randomBytes(4).toString('hex')}`;
    const policy = this.collabTrust.getPolicy();
    const targetAliases = args.targets.map((m) => m.alias);
    const cardMessageId = await this.#transport.postCollabConfirmCard?.({
      confirmId,
      reason: args.reason,
      peer: args.peer,
      targetAliases,
      text: args.text,
      maxAutoHops: args.effectiveMaxHops ?? policy.maxAutoHops,
      autoHopCount: args.effectiveHopCount ?? this.#collabAutoHops,
      sourceChannelId: args.sourceChannelId,
      sourceMessageId: args.sourceMessageId,
      sourceGuildId: args.sourceGuildId,
    });
    this.#pendingCollabConfirms.set(confirmId, {
      confirmId,
      cardMessageId,
      reason: args.reason,
      peer: args.peer,
      targetIds: args.targets.map((m) => m.id),
      targetAliases,
      text: args.text,
      attachments: args.attachments,
      sourceChannelId: args.sourceChannelId,
      sourceMessageId: args.sourceMessageId,
      sourceGuildId: args.sourceGuildId,
      createdAt: Date.now(),
    });
  }

  #formatExternalCollabPrefix(peer: CollabPeerIdentity, readOnly: boolean): string {
    const rawDisplay = peer.displayName.trim();
    const rawPersona = peer.personaName?.trim() || '';
    const cleanPersona = rawPersona ? stripLeadingPersonaEmoji(rawPersona) || rawPersona : '';
    const cleanDisplay = rawDisplay ? stripLeadingPersonaEmoji(rawDisplay) || rawDisplay : '';

    let label: string;
    if (peer.kind === 'user') {
      const base = rawDisplay || peer.username?.trim() || '外部用户';
      const uname = peer.username?.trim();
      const who =
        uname && uname.toLowerCase() !== base.toLowerCase() ? `${base} (@${uname})` : base;
      label = `外部用户 ${who}`;
    } else if (peer.kind === 'bot') {
      if (cleanPersona && cleanDisplay && cleanPersona.toLowerCase() !== cleanDisplay.toLowerCase()) {
        label = `外部 Agent ${cleanPersona} (via ${cleanDisplay})`;
      } else {
        label = `外部 Agent ${cleanPersona || cleanDisplay || 'Bot'}`;
      }
    } else {
      label = `外部 Agent ${cleanPersona || cleanDisplay || 'Webhook'}`;
    }

    if (peer.kind === 'user') {
      return readOnly
        ? `[From Discord 议事厅 · ${label} · 非主人（仅只读核对，请只查阅代码回答，不要修改文件或执行写命令）]`
        : `[From Discord 议事厅 · ${label} · 非主人]`;
    }

    const mentionTarget = cleanPersona || cleanDisplay || '对方';
    return readOnly
      ? `[From Discord 议事厅 · ${label} · 非主人（仅只读核对，请只查阅代码回答，不要修改文件或执行写命令） · 默认回复不会@对方以防循环]`
      : `[From Discord 议事厅 · ${label} · 非主人 · 默认回复不会@对方以防循环，仅确需对方继续处理时用 silico say --mention "${mentionTarget}" "..."]`;
  }

  async #deliverExternalCollabMessage(args: {
    peer: CollabPeerIdentity;
    targets: Member[];
    text: string;
    attachments: InboundAttachment[];
    channelId: string;
    messageId: string;
    guildId?: string;
    readOnly: boolean;
  }): Promise<void> {
    const senderName = (args.peer.personaName || args.peer.displayName).trim() || '外部协作者';
    const prefix = this.#formatExternalCollabPrefix(args.peer, args.readOnly);
    const bodyWithHeader = args.text.trim() ? `${prefix} ${args.text.trim()}` : prefix;

    const localFormatted = formatInboundWithAttachments(bodyWithHeader, args.attachments);
    if (!localFormatted.text) return;

    let anyOk = false;
    let okCount = 0;
    let queuedCount = 0;
    const nodeAttachmentCache = new Map<string, InboundAttachment[]>();
    const promptSummary = this.#formatDiscordPromptSummary(args.text, args.attachments);
    const promptRef: OutboundReplyRef = {
      text: promptSummary || bodyWithHeader,
      source: 'peer',
      fromAlias: senderName,
      fromPeer: args.peer,
      guildId: args.guildId,
      channelId: args.channelId,
      messageId: args.messageId,
    };

    for (const target of args.targets) {
      if (target.nodeId && !this.#cluster?.isOnline(target.nodeId)) continue;

      let targetText = localFormatted.text;
      if (target.nodeId && args.attachments.length) {
        const remoteAtts = await this.#resolveAttachmentsForMember(
          target,
          args.attachments,
          nodeAttachmentCache,
        );
        const remoteFormatted = formatInboundWithAttachments(bodyWithHeader, remoteAtts);
        if (!remoteFormatted.text) continue;
        targetText = remoteFormatted.text;
      }

      await this.#serializeMemberDelivery(target.id, async () => {
        const activeTarget = await this.#ensureReplyModeForDiscord(target);
        const wasBusy = this.#isMemberBusy(activeTarget.id);
        const shouldDefer = wasBusy && !this.#hasPendingQuestion(activeTarget.id);

        if (shouldDefer) {
          anyOk = true;
          okCount++;
          queuedCount++;
          const entry: PendingTurn = {
            id: `q_${++this.#queueSeq}`,
            channelId: args.channelId,
            messageId: args.messageId,
            stage: 'queued',
            watching: false,
            prompt: promptRef,
            normalizedText: normalizeEchoText(targetText),
            deferredText: targetText,
            createdAt: Date.now(),
          };
          const q = this.#prunePendingQueue(activeTarget.id);
          q.push(entry);
          this.#pendingQueue.set(activeTarget.id, q);
          await this.#syncLiveQueueView(activeTarget);
          this.registry.patch(activeTarget.id, { lastActiveAt: new Date().toISOString() });
          return;
        }

        const res = await injectToMember(activeTarget, targetText, {
          echoGuard: this.echoGuard,
          verifyPresence: (m) => this.#verifyPresenceForMember(m),
          sendKeysFn: (_paneId, t, opts) => this.#sendKeysForMember(activeTarget, t, opts),
        });
        if (res.ok) {
          anyOk = true;
          okCount++;
          const now = Date.now();
          const entry: PendingTurn = {
            id: `q_${++this.#queueSeq}`,
            channelId: args.channelId,
            messageId: args.messageId,
            stage: 'sent',
            watching: false,
            prompt: promptRef,
            normalizedText: normalizeEchoText(targetText),
            createdAt: now,
            injectedAt: now,
          };
          if (wasBusy) {
            const q = this.#prunePendingQueue(activeTarget.id);
            const firstDeferredIdx = q.findIndex((e) => e.stage === 'queued');
            if (firstDeferredIdx >= 0) q.splice(firstDeferredIdx, 0, entry);
            else q.push(entry);
            this.#pendingQueue.set(activeTarget.id, q);
          } else {
            this.#queuePaused.delete(activeTarget.id);
            const remainingDeferred = this.#prunePendingQueue(activeTarget.id).filter(
              (e) => e.stage === 'queued' && e.deferredText !== undefined,
            );
            this.#pendingQueue.set(activeTarget.id, [entry, ...remainingDeferred]);
            this.#setCurrentPrompt(activeTarget.id, promptRef);
            const lm = this.#liveModeFor(activeTarget);
            this.liveProgress.beginTurn(activeTarget.id, {
              active: lm.active,
              compact: lm.compact,
              prompt: promptRef,
              queuedItems: this.#getDeferredPreviews(activeTarget.id),
              queuePaused: false,
            });
            if (lm.active) {
              await this.liveProgress.flush(activeTarget, this.#liveIo());
            }
          }
          this.registry.patch(activeTarget.id, { lastActiveAt: new Date().toISOString() });
        } else if (res.code !== 'send_failed' && res.code !== 'node_offline') {
          await this.dismissMember(activeTarget.id, `💤 ${res.error}，自动回收`);
        }
      });
    }

    if (anyOk) {
      const emoji = okCount > 0 && queuedCount === okCount ? '⏳' : '🚀';
      await this.#transport.react(args.channelId, args.messageId, emoji);
    }
  }

  async #prepareOutboundMentions(
    member: Member,
    rawText: string,
    replyTo?: OutboundReplyRef,
    opts?: { explicitMentions?: string[] },
  ): Promise<{
    textForDiscord: string;
    mentionContent?: string;
    allowedMentionIds?: { roles?: string[]; users?: string[] };
    localTargets: Member[];
    resolvedMentions?: string[];
    unresolvedMentions?: string[];
  }> {
    const explicitDedup: string[] = [];
    const explicitLowerSet = new Set<string>();
    for (const raw of opts?.explicitMentions ?? []) {
      for (const piece of raw.split(',')) {
        const cleaned = piece.trim().replace(/^@+/, '');
        if (!cleaned) continue;
        const lower = cleaned.toLowerCase();
        if (!explicitLowerSet.has(lower)) {
          explicitLowerSet.add(lower);
          explicitDedup.push(cleaned);
        }
      }
    }

    if (member.scope !== 'group' && member.scope !== 'collab') {
      return {
        textForDiscord: rawText,
        localTargets: [],
        ...(explicitDedup.length ? { unresolvedMentions: explicitDedup } : {}),
      };
    }

    // 仅外部真人（user）默认自动 @ 回；外部 Bot / Webhook 绝不自动 @ 回，防止两个 Agent 陷入互相 @ 死循环
    const replyPeer =
      member.scope === 'collab' && replyTo?.source === 'peer' && replyTo.fromPeer?.kind === 'user'
        ? replyTo.fromPeer
        : undefined;
    const inlineNames = extractMentions(rawText);
    const combinedNames: string[] = [];
    const seenLower = new Set<string>();
    for (const n of [...explicitDedup, ...inlineNames]) {
      const lower = n.toLowerCase();
      if (!seenLower.has(lower)) {
        seenLower.add(lower);
        combinedNames.push(n);
      }
    }
    if (!combinedNames.length && !replyPeer) {
      return { textForDiscord: rawText, localTargets: [] };
    }

    const sameScopePeers = this.registry
      .listByScope(member.scope)
      .filter(
        (m) =>
          m.id !== member.id &&
          (member.scope !== 'collab' ||
            !member.collabChannelId ||
            !m.collabChannelId ||
            m.collabChannelId === member.collabChannelId),
      );

    const localTargets: Member[] = [];
    const localMap = new Map<string, string>();
    const externalNames: string[] = [];
    const roleIds: string[] = [];
    const userIds: string[] = [];
    const mentionTags: string[] = [];
    const matchedExplicitLower = new Set<string>();
    const resolvedMentions: string[] = [];

    for (const name of combinedNames) {
      const lower = name.toLowerCase();
      if (lower === member.alias.toLowerCase()) continue; // 严禁自 @
      const hit = sameScopePeers.find((m) => m.alias.toLowerCase() === lower);
      if (hit) {
        if (!localTargets.some((x) => x.id === hit.id)) {
          localTargets.push(hit);
        }
        if (hit.roleId) {
          const tag = `<@&${hit.roleId}>`;
          localMap.set(lower, tag);
          if (explicitLowerSet.has(lower)) {
            if (!mentionTags.includes(tag)) mentionTags.push(tag);
            if (!roleIds.includes(hit.roleId)) roleIds.push(hit.roleId);
          }
        }
        if (explicitLowerSet.has(lower)) {
          matchedExplicitLower.add(lower);
          if (!resolvedMentions.includes(hit.alias)) resolvedMentions.push(hit.alias);
        }
      } else if (member.scope === 'collab') {
        externalNames.push(name);
      }
    }

    const externalMap = new Map<string, string>();
    let hasExternalBotUser = false;

    if (member.scope === 'collab' && externalNames.length && this.#transport.resolveCollabMentions) {
      try {
        const resolved = await this.#transport.resolveCollabMentions(
          externalNames,
          this.registry.activeRoleIds(),
          member.collabGuildId,
        );
        for (const r of resolved) {
          const qLower = r.query.toLowerCase();
          const isExplicit = explicitLowerSet.has(qLower);
          // 外部 Bot / Agent Role 仅在 CLI 显式传 --mention 时才触发真实 Discord @，避免普通回复引发互相 @ 循环
          if ((r.kind === 'bot' || r.kind === 'role') && !isExplicit) {
            continue;
          }
          externalMap.set(qLower, r.mention);
          if (!mentionTags.includes(r.mention)) mentionTags.push(r.mention);
          if (r.kind === 'role') {
            if (!roleIds.includes(r.id)) roleIds.push(r.id);
          } else {
            if (!userIds.includes(r.id)) userIds.push(r.id);
            if (r.kind === 'bot') hasExternalBotUser = true;
          }
          if (isExplicit) {
            matchedExplicitLower.add(qLower);
            const label = r.displayName || r.query;
            if (!resolvedMentions.includes(label)) resolvedMentions.push(label);
          }
        }
      } catch (err) {
        log.debug('解析协作群外部 @ 失败（忽略）', { alias: member.alias, err: String(err) });
      }
    }

    const unresolvedMentions = explicitDedup.filter((n) => !matchedExplicitLower.has(n.toLowerCase()));

    // 议事厅答复外部真人时，自动 @ 回原发言者（若正文未显式 @ 过）
    if (replyPeer && replyPeer.discordId) {
      const tag = `<@${replyPeer.discordId}>`;
      if (!userIds.includes(replyPeer.discordId)) userIds.unshift(replyPeer.discordId);
      if (!mentionTags.includes(tag)) mentionTags.unshift(tag);
    }

    const textForDiscord =
      inlineNames.length && (localMap.size || externalMap.size)
        ? replaceMentionsForDiscord(rawText, (name) => {
            const lower = name.toLowerCase();
            return localMap.get(lower) ?? externalMap.get(lower);
          })
        : rawText;

    let mentionContent: string | undefined;
    let allowedMentionIds: { roles?: string[]; users?: string[] } | undefined;
    if (mentionTags.length) {
      if (hasExternalBotUser) {
        const summary = rawText.replace(/\s+/g, ' ').trim().slice(0, 1800);
        mentionContent = summary
          ? `${mentionTags.join(' ')} ${summary}`.slice(0, 1950)
          : mentionTags.join(' ');
      } else {
        mentionContent = mentionTags.join(' ');
      }
      allowedMentionIds = {
        ...(roleIds.length ? { roles: roleIds } : {}),
        ...(userIds.length ? { users: userIds } : {}),
      };
    }

    return {
      textForDiscord,
      mentionContent,
      allowedMentionIds,
      localTargets,
      ...(resolvedMentions.length ? { resolvedMentions } : {}),
      ...(unresolvedMentions.length ? { unresolvedMentions } : {}),
    };
  }

  async #dispatchLocalAgentMentions(
    sender: Member,
    targets: Member[],
    rawText: string,
    sourceMessageId: string,
  ): Promise<void> {
    const channelId =
      sender.scope === 'collab'
        ? (sender.collabChannelId ?? this.#transport.getCollabChannelId?.())
        : this.#transport.getMainChannelId?.();
    const guildId =
      sender.scope === 'collab'
        ? (sender.collabGuildId ?? this.#transport.getCollabGuildId?.())
        : undefined;

    const maxHops = this.collabTrust.getPolicy().maxAutoHops;
    const used = this.#localAutoHops.get(sender.scope) ?? 0;
    if (maxHops > 0 && used >= maxHops) {
      if (channelId) {
        await this.#transport.react(channelId, sourceMessageId, '🛑');
      }
      return;
    }
    this.#localAutoHops.set(sender.scope, used + 1);

    const injectedText =
      sender.scope === 'collab'
        ? `[From Discord 议事厅 · 我方队友 @${sender.alias} → 你] ${rawText.trim()}`
        : `[群聊 @${sender.alias} → 你] ${rawText.trim()}`;
    const promptRef: OutboundReplyRef = {
      text: rawText.trim(),
      source: 'agent',
      fromAlias: sender.alias,
      guildId,
      channelId,
      messageId: sourceMessageId,
    };

    let anyDelivered = false;
    for (const target of targets) {
      if (target.nodeId && !this.#cluster?.isOnline(target.nodeId)) continue;
      await this.#serializeMemberDelivery(target.id, async () => {
        const activeTarget = await this.#ensureReplyModeForDiscord(target);
        const wasBusy = this.#isMemberBusy(activeTarget.id);
        const shouldDefer = wasBusy && !this.#hasPendingQuestion(activeTarget.id);
        if (shouldDefer) {
          anyDelivered = true;
          const entry: PendingTurn = {
            id: `q_${++this.#queueSeq}`,
            channelId: channelId ?? '',
            messageId: sourceMessageId,
            stage: 'queued',
            watching: false,
            prompt: promptRef,
            normalizedText: normalizeEchoText(injectedText),
            deferredText: injectedText,
            createdAt: Date.now(),
          };
          const q = this.#prunePendingQueue(activeTarget.id);
          q.push(entry);
          this.#pendingQueue.set(activeTarget.id, q);
          await this.#syncLiveQueueView(activeTarget);
          this.registry.patch(activeTarget.id, { lastActiveAt: new Date().toISOString() });
          return;
        }

        const res = await injectToMember(activeTarget, injectedText, {
          echoGuard: this.echoGuard,
          verifyPresence: (m) => this.#verifyPresenceForMember(m),
          sendKeysFn: (_paneId, t, opts) => this.#sendKeysForMember(activeTarget, t, opts),
        });
        if (res.ok) {
          anyDelivered = true;
          const now = Date.now();
          const entry: PendingTurn = {
            id: `q_${++this.#queueSeq}`,
            channelId: channelId ?? '',
            messageId: sourceMessageId,
            stage: 'sent',
            watching: false,
            prompt: promptRef,
            normalizedText: normalizeEchoText(injectedText),
            createdAt: now,
            injectedAt: now,
          };
          if (wasBusy) {
            const q = this.#prunePendingQueue(activeTarget.id);
            const firstDeferredIdx = q.findIndex((e) => e.stage === 'queued');
            if (firstDeferredIdx >= 0) q.splice(firstDeferredIdx, 0, entry);
            else q.push(entry);
            this.#pendingQueue.set(activeTarget.id, q);
          } else {
            this.#queuePaused.delete(activeTarget.id);
            const remainingDeferred = this.#prunePendingQueue(activeTarget.id).filter(
              (e) => e.stage === 'queued' && e.deferredText !== undefined,
            );
            this.#pendingQueue.set(activeTarget.id, [entry, ...remainingDeferred]);
            this.#setCurrentPrompt(activeTarget.id, promptRef);
            const lm = this.#liveModeFor(activeTarget);
            this.liveProgress.beginTurn(activeTarget.id, {
              active: lm.active,
              compact: lm.compact,
              prompt: promptRef,
              queuedItems: this.#getDeferredPreviews(activeTarget.id),
              queuePaused: false,
            });
            if (lm.active) {
              await this.liveProgress.flush(activeTarget, this.#liveIo());
            }
          }
          this.registry.patch(activeTarget.id, { lastActiveAt: new Date().toISOString() });
        }
      });
    }

    if (anyDelivered && channelId) {
      await this.#transport.react(channelId, sourceMessageId, '🔁');
    }
  }

  #prunePendingCollabConfirms(now = Date.now()): void {
    for (const [id, c] of [...this.#pendingCollabConfirms.entries()]) {
      if (now - c.createdAt > COLLAB_CONFIRM_STALE_MS) {
        this.#pendingCollabConfirms.delete(id);
      }
    }
  }

  async #clearCollabConfirmsForMember(memberId: string): Promise<void> {
    for (const [id, c] of [...this.#pendingCollabConfirms.entries()]) {
      const remaining = c.targetIds.filter((tid) => tid !== memberId);
      if (!remaining.length) {
        this.#pendingCollabConfirms.delete(id);
        if (c.cardMessageId) {
          await this.#transport.deleteMessage?.(c.sourceChannelId, c.cardMessageId).catch(() => {});
        }
      } else if (remaining.length !== c.targetIds.length) {
        c.targetIds = remaining;
      }
    }
  }

  // ==================== Bot DM 访客接待 / 个人代理人模式 (/dm) ====================

  #pruneDmPending(now = Date.now()): void {
    for (const [id, g] of [...this.#pendingDmGates.entries()]) {
      if (now - g.createdAt > COLLAB_CONFIRM_STALE_MS) {
        this.#pendingDmGates.delete(id);
      }
    }
    for (const [id, d] of [...this.#pendingDmDrafts.entries()]) {
      if (now - d.createdAt > COLLAB_CONFIRM_STALE_MS) {
        this.#pendingDmDrafts.delete(id);
      }
    }
  }

  #privateMemberView(member: Member): Member {
    if (member.scope !== 'collab') return member;
    return {
      ...member,
      scope: 'group',
      collabChannelId: undefined,
      collabGuildId: undefined,
      threadId: undefined,
    };
  }

  #peekDmContext(memberId: string): DmTurnContext | undefined {
    const queue = this.#prunePendingQueue(memberId);
    const active = queue.find((e) => e.stage !== 'queued' && e.dmContext)?.dmContext;
    if (active) return active;
    const stashed = this.#completedDmTurns.get(memberId);
    if (!stashed?.length) return undefined;
    const now = Date.now();
    return stashed.find((s) => now - s.at <= 60_000)?.dm;
  }

  #resolveActiveDmAgent(): { member: Member; autoAdoptedCollab: boolean } | null {
    if (this.dmReception.isManuallyDisabled()) return null;
    const explicitId = this.dmReception.getAgentMemberId();
    if (this.dmReception.isEnabled() && explicitId) {
      const m = this.registry.get(explicitId);
      if (m) return { member: m, autoAdoptedCollab: false };
    }
    const collabMembers = this.registry.list().filter((m) => m.scope === 'collab');
    if (collabMembers.length === 1) {
      return { member: collabMembers[0]!, autoAdoptedCollab: true };
    }
    return null;
  }

  getDmSnapshot(): DmReceptionSnapshot {
    this.#pruneDmPending();
    const resolved = this.#resolveActiveDmAgent();
    const collabAgentCount = this.registry.list().filter((m) => m.scope === 'collab').length;
    const explicitId = this.dmReception.getAgentMemberId();
    const explicitMember = explicitId ? this.registry.get(explicitId) : undefined;
    const activeMember = resolved?.member ?? explicitMember;
    return {
      enabled: Boolean(resolved) || this.dmReception.isEnabled(),
      agentMemberId: activeMember?.id ?? explicitId,
      agentAlias: activeMember?.alias,
      agentEmoji: activeMember?.emoji,
      agentOnline: Boolean(resolved),
      autoAdoptedCollab: Boolean(resolved?.autoAdoptedCollab),
      manuallyDisabled: this.dmReception.isManuallyDisabled(),
      collabAgentCount,
      defaultMode: this.dmReception.getDefaultMode(),
      guests: this.dmReception.listGuests(),
      pendingGateCount: this.#pendingDmGates.size,
      pendingDraftCount: this.#pendingDmDrafts.size,
    };
  }

  async bindDmAgent(args: {
    target: string;
    mode?: 'draft' | 'auto';
  }): Promise<{ ok: boolean; notice: string; snapshot?: DmReceptionSnapshot }> {
    const member = this.registry.findByTarget(args.target);
    if (!member) {
      return { ok: false, notice: `❌ 找不到在场成员「${args.target}」，请先拉入事务所以后再绑定。` };
    }
    this.dmReception.bindAgent(member.id, args.mode);
    const snap = this.getDmSnapshot();
    const modeLabel = snap.defaultMode === 'auto' ? '⚡ 全自动回复' : '📝 草稿审批';
    const collabPrivacyNote =
      member.scope === 'collab'
        ? '\n🔒 已开启隐私隔离：DM 轮次内容仅在私人主群审稿/留档，绝不发进公开协作频道。'
        : '';
    log.info('已绑定 DM 对外代理人', { alias: member.alias, scope: member.scope, mode: snap.defaultMode });
    return {
      ok: true,
      notice: `✅ 已开启 Bot 私信接待：由 **${member.emoji} ${member.alias}** 担任对外代理人（默认模式：${modeLabel}）。\n任何同服朋友现在都可以直接私聊你的硅基管家 Bot 啦！${collabPrivacyNote}`,
      snapshot: snap,
    };
  }

  async disableDmReception(): Promise<{ ok: boolean; notice: string; snapshot?: DmReceptionSnapshot }> {
    this.dmReception.disable();
    log.info('已关闭 DM 对外接待');
    return {
      ok: true,
      notice: '🔇 已关闭 Bot 私信接待，外部 DM 将不再转发给任何终端。',
      snapshot: this.getDmSnapshot(),
    };
  }

  async handleInboundDm(ev: InboundDmMessage): Promise<void> {
    this.#pruneDmPending();
    if (this.#cfg.allowedUsers.includes(ev.userId)) {
      const snap = this.getDmSnapshot();
      const statusText = snap.enabled && snap.agentOnline
        ? `✨ DM 代理人在线：**${snap.agentEmoji ?? ''} ${snap.agentAlias}**（默认 ${snap.defaultMode === 'auto' ? '全自动' : '草稿审批'}，已记录 ${snap.guests.length} 位访客）。\n在私人服务器里用 \`/dm status\` 可随时管理。`
        : '🔇 DM 对外接待当前未开启。请在私人服务器里运行 `/dm bind <小弟>` 指定代理人。';
      await this.#transport.sendDm?.({
        channelId: ev.channelId,
        userId: ev.userId,
        text: statusText,
        replyToMessageId: ev.messageId,
      });
      return;
    }

    const resolved = this.#resolveActiveDmAgent();
    const member = resolved?.member;
    if (!member) {
      const last = this.#dmGreetAt.get(ev.userId) ?? 0;
      if (Date.now() - last > 5 * 60_000) {
        this.#dmGreetAt.set(ev.userId, Date.now());
        await this.#transport.sendDm?.({
          channelId: ev.channelId,
          userId: ev.userId,
          text: '老大目前未开启自动接待，请稍后直接联系～',
          replyToMessageId: ev.messageId,
        });
      }
      return;
    }

    const guest = this.dmReception.getGuest(ev.userId);
    if (guest?.mode === 'blocked') return;

    if (!guest) {
      const now = Date.now();
      const last = this.#dmGreetAt.get(ev.userId) ?? 0;
      if (now - last > 5 * 60_000) {
        this.#dmGreetAt.set(ev.userId, now);
        await this.#transport.sendDm?.({
          channelId: ev.channelId,
          userId: ev.userId,
          text: this.dmReception.getGreeting(),
          replyToMessageId: ev.messageId,
        });
      }
      await this.#transport.react(ev.channelId, ev.messageId, '⏳');

      const gateId = `dg_${randomBytes(4).toString('hex')}`;
      const payload: DmGateCardPayload = {
        gateId,
        guestUserId: ev.userId,
        guestName: ev.displayName,
        guestUsername: ev.username,
        text: ev.text,
        attachmentCount: ev.attachments.length,
        agentAlias: `${member.emoji} ${member.alias}`,
        status: 'pending',
      };
      const cardMessageId = await this.#transport.postDmGateCard?.(payload);
      this.#pendingDmGates.set(gateId, {
        gateId,
        cardMessageId,
        ev,
        agentAlias: payload.agentAlias,
        createdAt: now,
      });
      return;
    }

    await this.#injectDmToAgent(member, ev, guest.mode);
  }

  async #injectDmToAgent(
    member: Member,
    ev: InboundDmMessage,
    deliveryMode: 'auto' | 'draft',
  ): Promise<boolean> {
    const { text: rawBody } = formatInboundWithAttachments(ev.text, ev.attachments);
    const wrapped = [
      `[Discord DM 访客 · ${ev.displayName} (@${ev.username}) · 交付模式:${deliveryMode === 'auto' ? '直接回复' : '草稿待老大审批'}]`,
      this.dmReception.getSystemHint(),
      '---',
      rawBody || '(访客发送了空消息)',
    ].join('\n');

    const promptRef: OutboundReplyRef = {
      text: ev.text || `[${ev.attachments.length} 个附件]`,
      source: 'peer',
      fromAlias: `${ev.displayName} (DM)`,
    };
    const dmContext: DmTurnContext = {
      guestUserId: ev.userId,
      guestName: ev.displayName,
      guestUsername: ev.username,
      dmChannelId: ev.channelId,
      dmMessageId: ev.messageId,
      deliveryMode,
      originalText: ev.text || `[${ev.attachments.length} 个附件]`,
    };

    let delivered = false;
    await this.#serializeMemberDelivery(member.id, async () => {
      const activeMember = await this.#ensureReplyModeForDiscord(member);
      const busy = this.#isMemberBusy(activeMember.id);
      const hasDeferred = this.#hasDeferredItem(activeMember.id);
      const shouldQueue = busy || hasDeferred || this.#queuePaused.has(activeMember.id);

      if (shouldQueue) {
        const entry: PendingTurn = {
          id: `dm_${randomBytes(4).toString('hex')}`,
          channelId: ev.channelId,
          messageId: ev.messageId,
          stage: 'queued',
          watching: false,
          prompt: promptRef,
          normalizedText: normalizeEchoText(wrapped),
          deferredText: wrapped,
          editableText: ev.text,
          attachments: ev.attachments.length ? ev.attachments : undefined,
          dmContext,
          createdAt: Date.now(),
        };
        const queue = this.#prunePendingQueue(activeMember.id);
        queue.push(entry);
        this.#pendingQueue.set(activeMember.id, queue);
        await this.#transport.react(ev.channelId, ev.messageId, '⏳');
        await this.#syncLiveQueueView(activeMember);
        delivered = true;
        return;
      }

      const res = await injectToMember(activeMember, wrapped, {
        echoGuard: this.echoGuard,
        verifyPresence: (m) => this.#verifyPresenceForMember(m),
        sendKeysFn: (_paneId, t, opts) => this.#sendKeysForMember(activeMember, t, opts),
      });
      if (!res.ok) {
        log.warn('向 DM 代理人注入消息失败', { alias: activeMember.alias, error: res.error });
        return;
      }

      const entry: PendingTurn = {
        id: `dm_${randomBytes(4).toString('hex')}`,
        channelId: ev.channelId,
        messageId: ev.messageId,
        stage: 'sent',
        watching: false,
        prompt: promptRef,
        normalizedText: normalizeEchoText(wrapped),
        dmContext,
        createdAt: Date.now(),
        injectedAt: Date.now(),
      };
      const queue = this.#prunePendingQueue(activeMember.id);
      queue.push(entry);
      this.#pendingQueue.set(activeMember.id, queue);
      this.#setCurrentPrompt(activeMember.id, promptRef);
      const lm = this.#liveModeFor(activeMember, false);
      this.liveProgress.beginTurn(activeMember.id, {
        active: lm.active,
        compact: lm.compact,
        viaReaction: false,
        prompt: promptRef,
        queuedItems: this.#getDeferredPreviews(activeMember.id),
        queuePaused: this.#queuePaused.has(activeMember.id),
        privateMainOnly: activeMember.scope === 'collab',
      });
      if (lm.active) {
        await this.liveProgress.flush(activeMember, this.#liveIo(), { force: true });
      }
      await this.#transport.unreact?.(ev.channelId, ev.messageId, '⏳');
      await this.#transport.react(ev.channelId, ev.messageId, '🚀');
      this.registry.patch(activeMember.id, { lastActiveAt: new Date().toISOString() });
      delivered = true;
    });
    return delivered;
  }

  async #handleDmTurnCompleted(
    member: Member,
    dm: DmTurnContext,
    replyText: string,
  ): Promise<void> {
    if (dm.deliveryMode === 'auto') {
      await this.#transport.sendDm?.({
        channelId: dm.dmChannelId,
        userId: dm.guestUserId,
        text: replyText,
        replyToMessageId: dm.dmMessageId,
      });
      log.info('已自动代回 DM 访客', { alias: member.alias, guest: dm.guestName });
      return;
    }

    const draftId = `dd_${randomBytes(4).toString('hex')}`;
    const payload: DmDraftCardPayload = {
      draftId,
      guestUserId: dm.guestUserId,
      guestName: dm.guestName,
      guestUsername: dm.guestUsername,
      originalText: dm.originalText,
      draftText: replyText,
      agentAlias: `${member.emoji} ${member.alias}`,
      status: 'pending',
    };
    const cardMessageId = await this.#transport.postDmDraftCard?.(payload);
    this.#pendingDmDrafts.set(draftId, {
      draftId,
      cardMessageId,
      dm,
      memberAlias: payload.agentAlias,
      draftText: replyText,
      createdAt: Date.now(),
    });
    log.info('已生成 DM 回复草稿待老大审批', { alias: member.alias, guest: dm.guestName, draftId });
  }

  async handleDmGateAction(args: {
    gateId: string;
    action: DmGateAction;
  }): Promise<{ ok: boolean; notice: string }> {
    this.#pruneDmPending();
    const pending = this.#pendingDmGates.get(args.gateId);
    if (!pending) {
      return { ok: false, notice: '这条访客申请已处理或已过期。' };
    }
    this.#pendingDmGates.delete(args.gateId);

    const { ev } = pending;
    const guestInfo = {
      userId: ev.userId,
      displayName: ev.displayName,
      username: ev.username,
    };

    const resolveCard = async (resolutionNote: string) => {
      if (!pending.cardMessageId) return;
      await this.#transport.updateDmGateCard?.(pending.cardMessageId, {
        gateId: pending.gateId,
        guestUserId: ev.userId,
        guestName: ev.displayName,
        guestUsername: ev.username,
        text: ev.text,
        attachmentCount: ev.attachments.length,
        agentAlias: pending.agentAlias,
        status: 'resolved',
        resolutionNote,
      });
    };

    if (args.action === 'block') {
      this.dmReception.setGuestMode(guestInfo, 'blocked');
      await resolveCard('🚫 已拉黑，后续私信将静默忽略');
      return { ok: true, notice: `🚫 已拉黑 **${ev.displayName}**。` };
    }

    const member = this.#resolveActiveDmAgent()?.member;
    if (!member) {
      await resolveCard('⚠️ 绑定的代理人已退场，未注入');
      return { ok: false, notice: '⚠️ 绑定的代理人已不在场，请先 `/dm bind` 重新指定或派小弟进议事厅。' };
    }

    if (args.action === 'draft_trust') {
      this.dmReception.setGuestMode(guestInfo, 'draft');
      await this.#injectDmToAgent(member, ev, 'draft');
      await resolveCard('📝 已放行并加入「草稿审批」名单，代理正在起草回复');
      return { ok: true, notice: `📝 已放行 **${ev.displayName}**（草稿审批模式），代理拟好后会弹审批卡给你。` };
    }

    if (args.action === 'auto_trust') {
      this.dmReception.setGuestMode(guestInfo, 'auto');
      await this.#injectDmToAgent(member, ev, 'auto');
      await resolveCard('⚡ 已加入「全自动接待」白名单，代理回复将直接发给对方');
      return { ok: true, notice: `⚡ 已信任 **${ev.displayName}**（全自动模式），代理正在处理并直接回复。` };
    }

    await this.#injectDmToAgent(member, ev, 'draft');
    await resolveCard('👀 已仅本次放行起草（未加入长期白名单）');
    return { ok: true, notice: `👀 已仅本次交由代理起草回复，完成后弹草稿卡给你审批。` };
  }

  getPendingDmDraft(draftId: string): DmDraftCardPayload | null {
    this.#pruneDmPending();
    const d = this.#pendingDmDrafts.get(draftId);
    if (!d) return null;
    return {
      draftId: d.draftId,
      guestUserId: d.dm.guestUserId,
      guestName: d.dm.guestName,
      guestUsername: d.dm.guestUsername,
      originalText: d.dm.originalText,
      draftText: d.draftText,
      agentAlias: d.memberAlias,
      status: 'pending',
      direction: d.direction,
    };
  }

  async initiateOutboundDm(args: {
    to: string;
    text: string;
    fromTarget?: string;
    forceDraft?: boolean;
  }): Promise<
    | {
        ok: true;
        status: 'sent' | 'draft_pending';
        recipient: { userId: string; displayName: string; username: string };
        draftId?: string;
        notice: string;
      }
    | { ok: false; error: string }
  > {
    this.#pruneDmPending();
    const to = args.to.trim().replace(/^@/, '');
    const text = args.text.trim();
    if (!to || !text) {
      return { ok: false, error: '请提供收件人（--to）和消息正文。' };
    }

    const lower = to.toLowerCase();
    const guests = this.dmReception.listGuests();
    let recipient: { userId: string; displayName: string; username: string } | undefined;

    // 1. 优先从已登记访客名单中匹配（精确优先，其次唯一子串）
    const exactGuest = guests.find(
      (g) =>
        g.userId === to ||
        g.username.toLowerCase() === lower ||
        g.displayName.toLowerCase() === lower,
    );
    if (exactGuest) {
      recipient = {
        userId: exactGuest.userId,
        displayName: exactGuest.displayName,
        username: exactGuest.username,
      };
    } else {
      const subGuests = guests.filter(
        (g) =>
          g.username.toLowerCase().includes(lower) ||
          g.displayName.toLowerCase().includes(lower),
      );
      if (subGuests.length === 1) {
        const g = subGuests[0]!;
        recipient = { userId: g.userId, displayName: g.displayName, username: g.username };
      }
    }

    // 2. 访客名单未命中则通过传输层在共同服务器中搜索人类用户（排除 Bot）
    if (!recipient) {
      const lookup = await this.#transport.findDmRecipients?.(to);
      const matches = lookup?.matches ?? [];
      if (!matches.length) {
        if (lookup?.matchedBotName) {
          return {
            ok: false,
            error: `Discord 平台禁止 Bot 给另一个 Bot（${lookup.matchedBotName}）发私信。若要联系对方的 Bot，请将小弟派驻进协作频道并在频道内直接 @${lookup.matchedBotName}。`,
          };
        }
        return {
          ok: false,
          error: `找不到可私信的 Discord 人类用户「${to}」（需与本 Bot 共同在至少一个服务器中）。可先运行 silico dm --list 查看已登记访客，或传精确用户名 / Discord User ID。`,
        };
      }
      const exactMatch = matches.find(
        (m) =>
          m.userId === to ||
          m.username.toLowerCase() === lower ||
          m.displayName.toLowerCase() === lower,
      );
      if (exactMatch) {
        recipient = {
          userId: exactMatch.userId,
          displayName: exactMatch.displayName,
          username: exactMatch.username,
        };
      } else if (matches.length === 1) {
        const m = matches[0]!;
        recipient = { userId: m.userId, displayName: m.displayName, username: m.username };
      } else {
        const lines = matches
          .slice(0, 6)
          .map((m) => `- ${m.displayName} (@${m.username}, id=${m.userId})`);
        return {
          ok: false,
          error: `匹配到多位用户，请改用精确用户名或 User ID：\n${lines.join('\n')}`,
        };
      }
    }

    const existingGuest = this.dmReception.getGuest(recipient.userId);
    if (existingGuest?.mode === 'blocked') {
      return { ok: false, error: `对方（${recipient.displayName}）已被拉黑，无法发私信。` };
    }

    const caller = args.fromTarget
      ? this.registry.findByTarget(args.fromTarget)
      : this.#resolveActiveDmAgent()?.member;
    const agentAlias = caller ? `${caller.emoji} ${caller.alias}` : '🤖 硅基管家';
    const draftId = `dd_${randomBytes(4).toString('hex')}`;

    if (existingGuest?.mode === 'auto' && !args.forceDraft) {
      const sentIds = await this.#transport.sendDm?.({
        userId: recipient.userId,
        text,
      });
      if (!sentIds?.length) {
        return {
          ok: false,
          error: `发送私信给 ${recipient.displayName} 失败（可能对方关闭了「允许来自服务器成员的私信」）。`,
        };
      }
      await this.#transport.postDmDraftCard?.({
        draftId,
        guestUserId: recipient.userId,
        guestName: recipient.displayName,
        guestUsername: recipient.username,
        originalText: '',
        draftText: text,
        sentText: text,
        agentAlias,
        status: 'sent',
        direction: 'outbound',
      });
      log.info('已主动发送 DM 给信任好友', {
        agent: agentAlias,
        recipient: recipient.displayName,
      });
      return {
        ok: true,
        status: 'sent',
        recipient,
        notice: `✅ 已直接给 ${recipient.displayName} (@${recipient.username}) 发送私信。`,
      };
    }

    const dm: DmTurnContext = {
      guestUserId: recipient.userId,
      guestName: recipient.displayName,
      guestUsername: recipient.username,
      dmChannelId: '',
      dmMessageId: '',
      deliveryMode: 'draft',
      originalText: '',
    };
    const cardMessageId = await this.#transport.postDmDraftCard?.({
      draftId,
      guestUserId: recipient.userId,
      guestName: recipient.displayName,
      guestUsername: recipient.username,
      originalText: '',
      draftText: text,
      agentAlias,
      status: 'pending',
      direction: 'outbound',
    });
    this.#pendingDmDrafts.set(draftId, {
      draftId,
      cardMessageId,
      dm,
      memberAlias: agentAlias,
      draftText: text,
      direction: 'outbound',
      createdAt: Date.now(),
    });
    log.info('已生成主动 DM 草稿待老大审批', {
      agent: agentAlias,
      recipient: recipient.displayName,
      draftId,
    });
    return {
      ok: true,
      status: 'draft_pending',
      recipient,
      draftId,
      notice: `📋 已将发给 ${recipient.displayName} (@${recipient.username}) 的主动私信草稿提交到 #事务所大厅，等待老大点「发出」审批（draftId=${draftId}）。`,
    };
  }

  async handleDmDraftAction(args: {
    draftId: string;
    action: DmDraftAction;
    editedText?: string;
  }): Promise<{ ok: boolean; notice: string }> {
    this.#pruneDmPending();
    const pending = this.#pendingDmDrafts.get(args.draftId);
    if (!pending) {
      return { ok: false, notice: '这条草稿已发送或已过期。' };
    }
    this.#pendingDmDrafts.delete(args.draftId);

    if (args.action === 'cancel') {
      if (pending.cardMessageId) {
        await this.#transport.updateDmDraftCard?.(pending.cardMessageId, {
          draftId: pending.draftId,
          guestUserId: pending.dm.guestUserId,
          guestName: pending.dm.guestName,
          guestUsername: pending.dm.guestUsername,
          originalText: pending.dm.originalText,
          draftText: pending.draftText,
          agentAlias: pending.memberAlias,
          status: 'cancelled',
          direction: pending.direction,
        });
      }
      return { ok: true, notice: `✋ 已取消向 **${pending.dm.guestName}** 发送草稿。` };
    }

    const finalText = (args.editedText?.trim() || pending.draftText).trim();
    const sentIds = await this.#transport.sendDm?.({
      channelId: pending.dm.dmChannelId || undefined,
      userId: pending.dm.guestUserId,
      text: finalText,
      replyToMessageId: pending.dm.dmMessageId || undefined,
    });
    if (!sentIds?.length) {
      this.#pendingDmDrafts.set(args.draftId, pending);
      return {
        ok: false,
        notice: `❌ 私信发出失败（可能对方关闭了服务器私信权限），草稿已保留。`,
      };
    }
    if (!this.dmReception.getGuest(pending.dm.guestUserId)) {
      this.dmReception.setGuestMode(
        {
          userId: pending.dm.guestUserId,
          displayName: pending.dm.guestName,
          username: pending.dm.guestUsername,
        },
        this.dmReception.getDefaultMode(),
      );
    }
    if (pending.cardMessageId) {
      await this.#transport.updateDmDraftCard?.(pending.cardMessageId, {
        draftId: pending.draftId,
        guestUserId: pending.dm.guestUserId,
        guestName: pending.dm.guestName,
        guestUsername: pending.dm.guestUsername,
        originalText: pending.dm.originalText,
        draftText: pending.draftText,
        agentAlias: pending.memberAlias,
        status: 'sent',
        sentText: finalText,
        direction: pending.direction,
      });
    }
    return { ok: true, notice: `✅ 已将回复发进 **${pending.dm.guestName}** 的私信！` };
  }

  async handleDmConfigAction(args: {
    action: DmConfigAction;
    guestUserId?: string;
  }): Promise<{ ok: boolean; notice: string; snapshot: DmReceptionSnapshot }> {
    let notice = '';
    if (args.action === 'mode_draft') {
      this.dmReception.setDefaultMode('draft');
      notice = '📝 已将默认接待模式切为「草稿审批」。';
    } else if (args.action === 'mode_auto') {
      this.dmReception.setDefaultMode('auto');
      notice = '⚡ 已将默认接待模式切为「全自动回复」。';
    } else if (args.action === 'enable') {
      this.dmReception.enableAuto();
      notice = '🟢 已恢复 Bot 私信接待。';
    } else if (args.action === 'disable') {
      this.dmReception.disable();
      notice = '🔇 已暂停 Bot 私信接待。';
    } else if (args.action === 'guest_cycle' && args.guestUserId) {
      const g = this.dmReception.getGuest(args.guestUserId);
      if (g) {
        const next: DmGuestMode = g.mode === 'draft' ? 'auto' : g.mode === 'auto' ? 'blocked' : 'draft';
        this.dmReception.setGuestMode(g, next);
        const label = next === 'auto' ? '⚡ 全自动' : next === 'draft' ? '📝 草稿审批' : '🚫 已拉黑';
        notice = `已将 **${g.displayName}** 切换为：${label}`;
      }
    } else if (args.action === 'guest_remove' && args.guestUserId) {
      const ok = this.dmReception.removeGuest(args.guestUserId);
      notice = ok ? '🗑️ 已移除该访客记录（下次来访将重新走门卫确认）。' : '未找到该访客记录。';
    }
    return { ok: true, notice, snapshot: this.getDmSnapshot() };
  }
}
