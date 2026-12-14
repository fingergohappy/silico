/**
 * IM / 聊天平台传输适配器契约。
 *
 * 铁律：src/core/ 绝不 import discord.js 等具体平台 SDK，
 * 未来切换或扩展 Slack / Mattermost 只需在 src/transports/<name>/ 实现本接口。
 */

import type {
  AgentSlashCommand,
  ModelStateSnapshot,
  PromptQuestion,
  ProviderShortcut,
} from '../providers/types.ts';

export type MemberScope = 'group' | 'solo' | 'collab';
export type NotifyMode = 'reply' | 'verbose' | 'quiet';

export type Member = {
  id: string;
  alias: string;
  providerId: string;
  displayName: string;
  emoji: string;
  roleColor: number;
  avatarUrl?: string;
  scope: MemberScope;
  notifyMode: NotifyMode;
  task?: string;
  /** 所属集群节点 ID：缺省表示主 Hub 本机，远端节点为节点名（如 'mbp'） */
  nodeId?: string;
  paneId: string;
  panePid: number;
  paneTty: string;
  /** 所在 tmux session 名（精确匹配 /tmux kill，避免依赖 paneDisplay 子串误伤） */
  paneSession?: string;
  paneDisplay: string;
  cwd: string;
  sessionId?: string;
  transcriptPath?: string;
  /** 平台侧身份凭证：群聊为临时 Role ID，单聊为专属独立频道或子区 ID */
  roleId?: string;
  threadId?: string;
  /** 单聊房间形态：'channel' 为独立文字频道（退场自动删除），'thread' 为子区（缺管理频道权限时自动降级） */
  soloRoomKind?: 'channel' | 'thread';
  /** 仅 scope === 'collab' 时存在：所在协作频道与服务器 ID */
  collabChannelId?: string;
  collabGuildId?: string;
  /** 仅 scope === 'collab' 时记录：进入议事厅前的来源形态（'solo' 或 'group'），退回时自动还原 */
  returnScope?: 'group' | 'solo';
  joinMessageId?: string;
  /** 最近一轮触发本小弟响应的老大原消息引用（持久化防重启或半路唤醒丢失） */
  lastPrompt?: OutboundReplyRef;
  joinedAt: string;
  lastActiveAt: string;
};

export type OutboundFile = {
  /** 二选一：本机磁盘文件路径，或内存内容 */
  path?: string;
  content?: string | Buffer;
  name: string;
};

export type OutboundStyle = 'reply' | 'user_echo' | 'tool' | 'system' | 'error';

export type QuestionPromptPayload = {
  askId: string;
  questions: PromptQuestion[];
  /** 每题当前已选中的选项索引（0-based） */
  selections: Record<number, number[]>;
  status: 'pending' | 'submitted' | 'resolved_terminal' | 'cancelled';
  /** 提交或自定义回复的摘要文案 */
  summaryText?: string;
};

export type PermissionPromptAction = 'allow' | 'deny' | 'refresh';

export type PermissionPromptPayload = {
  permId: string;
  memberId: string;
  summary: string;
  screenTail?: string;
  status: 'pending' | 'approved' | 'denied' | 'resolved_terminal';
  resolutionText?: string;
};

export type OutboundReplyRef = {
  /** 触发本轮进展/答复的原始消息内容 */
  text: string;
  /** 消息来源：Discord 群/单聊、本地终端输入、交互选择题回答、本地队友互 @、协作群外部来源或后台任务/定时任务/子任务回报 */
  source: 'discord' | 'terminal' | 'question' | 'agent' | 'peer' | 'background';
  /** 来源展示名（source === 'agent' | 'peer' 时用于显示「来自 @xxx」） */
  fromAlias?: string;
  /** 仅 source === 'peer' 时记录外部协作者身份，供议事厅答复时自动 @ 回去 */
  fromPeer?: CollabPeerIdentity;
  /** 仅来自 Discord 时存在：用于生成点击直达原消息的链接（跨服协作群会带对应 guildId） */
  guildId?: string;
  channelId?: string;
  messageId?: string;
};

export type QueuedMessagePreview = {
  id: string;
  text: string;
  /** 可直接预填到编辑弹窗的原始正文（不含内部附件路径或 DM 包装头） */
  editableText?: string;
  channelId?: string;
  messageId?: string;
  createdAt: number;
};

export type MemberQueueView = {
  member: Member;
  activePrompt?: OutboundReplyRef;
  paused: boolean;
  items: QueuedMessagePreview[];
};

export type QueueActionKind =
  | 'send_enter'
  | 'send_now'
  | 'send_interrupt'
  | 'edit'
  | 'promote'
  | 'cancel'
  | 'clear'
  | 'refresh';

export type QueueActionResult = {
  ok: boolean;
  notice: string;
  view: MemberQueueView | null;
};

export type UsageWindowSnapshot = {
  /** 剩余百分比 0..100 */
  remainingPct: number;
  /** 重置倒计时（如 '2h33m'、'5d15h'） */
  resetIn?: string;
};

export type UsageSnapshot = {
  /** 上下文已用百分比 0..100（统一口径：已用%，越高越接近上限） */
  contextUsedPct?: number;
  /** 可选上下文 token 展示（如 '330k/1M'） */
  contextTokens?: string;
  /** 5 小时窗口额度 */
  fiveHour?: UsageWindowSnapshot;
  /** 7 天 / 周窗口额度 */
  weekly?: UsageWindowSnapshot;
};

export type SwitchScopeResult =
  | {
      ok: true;
      member: Member;
      changed: boolean;
      oldScope: MemberScope;
      mainChannelId?: string;
      collabChannelId?: string;
    }
  | { ok: false; error: string };

export type OutboundMessage = {
  text?: string;
  /** 消息视觉样式：由传输层渲染成对应卡片配色与抬头，避免同群多条消息粘成一团 */
  style?: OutboundStyle;
  /** 可选卡片抬头（如「👤 我（终端输入）」「🟢 加入了作战室」） */
  title?: string;
  /** 可选卡片底部状态栏 */
  footer?: string;
  /** 可选覆盖卡片色条 */
  accentColor?: number;
  /** 可选：标记本条过程卡片或正式答复所响应的老大原消息 */
  replyTo?: OutboundReplyRef;
  /** 可选快捷按钮行为：live_controls = 实况卡片底部挂 [⏹️ Esc][🎮 遥控]（有排队时附 [📋 队列 (N)]）；queue_only = 仅挂 [📋 队列 (N)]；clear = 清空按钮 */
  quickActions?: 'live_controls' | 'queue_only' | 'clear';
  /** 当前小弟待发队列条数（供实况卡片渲染 [📋 队列 (N)] 按钮） */
  queuedCount?: number;
  /** 可选：实况卡片上直接挂 [👀 看过程] / [🙈 收起] 切换按钮 */
  watchToggle?: 'expand' | 'collapse';
  /** 可选：来自 ask_question / AskUserQuestion 的交互选择题卡片 */
  questionPrompt?: QuestionPromptPayload;
  /** 可选：来自权限弹窗 Hook 的交互授权卡片（附终端截屏与 允许/拒绝/刷新/遥控 按钮） */
  permissionPrompt?: PermissionPromptPayload;
  /** 支持一次随消息发送最多 10 个图片/文件附件 */
  files?: OutboundFile[];
  /** 可选：本轮回复结束时采到的上下文与额度快照（供卡片 Footer 紧凑展示） */
  usage?: UsageSnapshot;
  /** 可选：Webhook 顶层 content（用于发送真实 Discord `<@&roleId>` / `<@userId>` mention，让外部 Bot/用户收到通知） */
  mentionContent?: string;
  /** 可选：精确控制顶层 content 允许触发的 mention IDs，防止误触发 @everyone */
  allowedMentionIds?: { roles?: string[]; users?: string[] };
};

export type CollabPeerKind = 'user' | 'bot' | 'webhook';

export type CollabPeerIdentity = {
  /** 稳定键：'user:<userId>' | 'bot:<botUserId>' | 'webhook:<webhookId>' */
  id: string;
  kind: CollabPeerKind;
  discordId: string;
  displayName: string;
  /** 仅 kind === 'user' 时可选记录 Discord 账号名（如 sam），便于区分展示昵称 */
  username?: string;
  /** 若通过 Webhook 发言，记录具体马甲显示名（如「🟠 后端」） */
  personaName?: string;
};

export type TrustedPeerMode = 'auto' | 'confirm';

export type TrustedPeer = {
  id: string;
  kind: CollabPeerKind;
  discordId: string;
  label: string;
  mode: TrustedPeerMode;
  addedAt: string;
};

export type BlockedPeer = {
  id: string;
  label: string;
  blockedAt: string;
};

export type CollabPolicy = {
  /** Agent 间连续自动互 @ 熔断上限：默认 4；0 表示关闭/不限轮数 */
  maxAutoHops: number;
  /** 外部已信任真人连续自动 @ 熔断上限：默认 0（关闭/不限轮数） */
  userMaxAutoHops?: number;
  /** 未信任来源触发时的策略：'confirm' 弹确认卡（默认）| 'ignore' 静默忽略 */
  unknownPolicy: 'confirm' | 'ignore';
  /** 新点信任时的默认放行模式（默认 'auto'） */
  defaultTrustMode: TrustedPeerMode;
};

export type CollabRoomBinding = {
  guildId: string;
  channelId: string;
  guildName?: string;
  channelName?: string;
  aliasPrefix?: string;
  boundAt: string;
};

export type CollabTrustSnapshot = {
  enabled: boolean;
  collabChannelId?: string;
  collabGuildId?: string;
  collabAliasPrefix?: string;
  collabRooms?: CollabRoomBinding[];
  policy: CollabPolicy;
  autoHopCount: number;
  userAutoHopCount?: number;
  pendingConfirmCount: number;
  trusted: TrustedPeer[];
  blocked: BlockedPeer[];
  collabMembers: Member[];
};

export type CollabConfirmReason = 'untrusted' | 'peer_confirm' | 'hop_limit';

export type CollabConfirmCardPayload = {
  confirmId: string;
  reason: CollabConfirmReason;
  peer: CollabPeerIdentity;
  targetAliases: string[];
  text: string;
  maxAutoHops: number;
  autoHopCount: number;
  sourceChannelId: string;
  sourceMessageId: string;
  sourceGuildId?: string;
};

export type CollabConfirmAction =
  | 'allow_once'
  | 'allow_ro'
  | 'trust_auto'
  | 'trust_confirm'
  | 'continue_hops'
  | 'set_unlimited'
  | 'reject'
  | 'block';

export type ResolvedCollabMention = {
  query: string;
  kind: 'role' | 'user' | 'bot';
  id: string;
  mention: string;
  displayName: string;
};

export type InboundAttachment = {
  name: string;
  url: string;
  contentType?: string;
  isImage: boolean;
  localPath?: string;
};

export type InboundMessage = {
  userId: string;
  channelId: string;
  /** 若消息发在子区（Thread）中，这里为子区 ID；主群消息则 undefined */
  threadId?: string;
  /** 若消息来自共享协作频道，为 true */
  isCollab?: boolean;
  /** 所在 Discord Server ID（跨服协作群与主服不同） */
  guildId?: string;
  /** 若来自外部用户 / 外部 Bot / 外部 Webhook，记录归一化后的对端身份 */
  senderPeer?: CollabPeerIdentity;
  /** 可选：Discord Role/User ID → 可读名称映射，用于把非路由目标的 `<@&id>`/`<@id>` 翻译成人话 */
  mentionNames?: { roles: Record<string, string>; users: Record<string, string> };
  messageId: string;
  replyToMessageId?: string;
  mentionedRoleIds: string[];
  text: string;
  attachments: InboundAttachment[];
};

export type InboundReaction = {
  userId: string;
  channelId: string;
  messageId: string;
  emoji: string;
  added: boolean;
};

export type InboundMessageEdit = {
  userId: string;
  channelId: string;
  messageId: string;
  text: string;
  mentionNames?: { roles: Record<string, string>; users: Record<string, string> };
};

export type InboundMessageDelete = {
  channelId: string;
  messageId: string;
};

export type DiscoveredPane = {
  /** 所属集群节点 ID（缺省为本机 Hub，远端如 'mbp'） */
  nodeId?: string;
  /** 节点展示名（如 'ffl' / 'mbp'） */
  nodeLabel?: string;
  paneId: string;
  panePid: number;
  paneTty: string;
  session: string;
  windowName: string;
  display: string;
  cwd: string;
  providerId: string;
  providerLabel: string;
  emoji: string;
  roleColor?: number;
  alreadyJoined: boolean;
  memberId?: string;
  memberAlias?: string;
  memberScope?: MemberScope;
  memberReturnScope?: 'group' | 'solo';
};

export type CollabChannelOption = {
  guildId: string;
  guildName: string;
  channelId: string;
  channelName: string;
  activeCount?: number;
  isDefault?: boolean;
};

export type PaneContextPreview = {
  pane: DiscoveredPane;
  /** 若该 pane 已有明确绑定的原生会话，给出最近几轮对话摘要 */
  recentTurns: { role: 'user' | 'assistant'; text: string }[];
  /** 实时终端屏幕尾部内容（tmux capture-pane） */
  screenTail: string;
};

export type MemberKeysView = {
  member: Member;
  shortcuts: readonly ProviderShortcut[];
  slashCommands?: readonly AgentSlashCommand[];
  screenTail: string;
  modelState?: ModelStateSnapshot;
  usage?: UsageSnapshot;
};

export type SendKeyResult =
  | {
      ok: true;
      member: Member;
      display: string;
      description?: string;
      shortcuts: readonly ProviderShortcut[];
      slashCommands?: readonly AgentSlashCommand[];
      screenTail: string;
      modelState?: ModelStateSnapshot;
      usage?: UsageSnapshot;
    }
  | { ok: false; error: string };

export type SwitchModelResult =
  | {
      ok: true;
      member: Member;
      summary: string;
      view: MemberKeysView;
    }
  | { ok: false; error: string };

export type ClusterNodeSummary = {
  nodeId: string;
  online: boolean;
  local?: boolean;
};

export type TmuxQuickCommand = {
  /** 展示在按钮上的短名（如 agy、cl、clt、拉代码） */
  label: string;
  /** 实际发送到 tmux pane 的命令 */
  command: string;
  /** 可选按钮图标（默认 ⚡） */
  emoji?: string;
  /** 可选默认工作目录（一键新开 Window 时生效） */
  cwd?: string;
};

export type TmuxPaneView = {
  paneId: string;
  nodeId?: string;
  nodeLabel: string;
  session: string;
  window: number;
  windowName: string;
  index: number;
  fg: string;
  cwd: string;
  display: string;
  alreadyJoined: boolean;
  memberId?: string;
  memberAlias?: string;
};

export type TmuxActionResult =
  | { ok: true; pane: TmuxPaneView; screenTail?: string }
  | { ok: false; error: string };

export type TransportHandlers = {
  onUserMessage(ev: InboundMessage): Promise<void>;
  onMessageEdit?(ev: InboundMessageEdit): Promise<void>;
  onMessageDelete?(ev: InboundMessageDelete): Promise<void>;
  onReaction?(ev: InboundReaction): Promise<void>;
  onJoinCommand(args: {
    paneId: string;
    nodeId?: string;
    scope: MemberScope;
    alias?: string;
    task?: string;
    collabChannelId?: string;
    collabGuildId?: string;
  }): Promise<string>;
  onLeaveCommand(args: {
    target?: string;
    all?: boolean;
    channelId?: string;
    reason?: string;
  }): Promise<string>;
  onRenameCommand(args: { target: string; newName: string }): Promise<string>;
  onSwitchScopeCommand?(args: {
    target?: string;
    targetScope: MemberScope;
    channelId?: string;
    collabChannelId?: string;
    collabGuildId?: string;
    beforeRetireOld?: (nextMember: Member) => Promise<void>;
    retireDelayMs?: number;
  }): Promise<SwitchScopeResult>;
  onModeCommand(args: { target: string; mode: NotifyMode }): Promise<string>;
  onHistoryCommand(args: { target: string; limit: number }): Promise<string>;
  onAllCommand(args: { userId: string; text: string }): Promise<string>;
  onDismissAction(memberId: string): Promise<string>;
  getMemberKeysView(target: string): Promise<MemberKeysView | null>;
  onSendKeyAction(args: {
    target: string;
    keySpec: string;
    waitCaptureMs?: number;
  }): Promise<SendKeyResult>;
  onSwitchModelAction?(args: {
    target: string;
    familyId: string;
  }): Promise<SwitchModelResult>;
  onSwitchEffortAction?(args: {
    target: string;
    effort: string;
  }): Promise<SwitchModelResult>;
  onRunSlashCommandAction?(args: {
    target: string;
    command: string;
  }): Promise<SwitchModelResult>;
  getPendingQuestion?(askId: string): QuestionPromptPayload | null;
  onQuestionSelect?(args: {
    askId: string;
    questionIndex: number;
    optionIndices: number[];
  }): Promise<
    { ok: true; member: Member; prompt: QuestionPromptPayload } | { ok: false; error: string }
  >;
  onQuestionSubmit?(args: {
    askId: string;
    selections?: Record<number, number[]>;
    note?: string;
    customText?: string;
    cancel?: boolean;
  }): Promise<
    { ok: true; member: Member; prompt: QuestionPromptPayload } | { ok: false; error: string }
  >;
  onPermissionAction?(args: {
    permId: string;
    action: PermissionPromptAction;
  }): Promise<
    | { ok: true; member: Member; prompt: PermissionPromptPayload; notice?: string }
    | { ok: false; error: string }
  >;
  listDiscoverablePanes(): Promise<DiscoveredPane[]>;
  peekPaneContext(paneId: string, nodeId?: string): Promise<PaneContextPreview | null>;
  listActiveMembers(): Member[];
  /** 可选：并发采集所有在场小弟的上下文与额度快照（供 /crew 总览展示） */
  getMembersUsageMap?(): Promise<Record<string, UsageSnapshot>>;
  listClusterNodes?(): ClusterNodeSummary[];
  listTmuxQuickCommands?(): TmuxQuickCommand[];
  listTmuxPanes?(nodeId?: string): Promise<TmuxPaneView[]>;
  tmuxNewSession?(args: {
    nodeId?: string;
    name: string;
    windowName?: string;
    cwd?: string;
    command?: string;
    waitMs?: number;
  }): Promise<TmuxActionResult>;
  tmuxNewWindow?(args: {
    nodeId?: string;
    session: string;
    windowName?: string;
    cwd?: string;
    command?: string;
    waitMs?: number;
  }): Promise<TmuxActionResult>;
  tmuxRunCommand?(args: {
    paneId: string;
    nodeId?: string;
    command: string;
    waitMs?: number;
  }): Promise<TmuxActionResult>;
  tmuxCaptureScreen?(args: {
    paneId: string;
    nodeId?: string;
    lines?: number;
  }): Promise<TmuxActionResult>;
  tmuxSendRawKey?(args: {
    paneId: string;
    nodeId?: string;
    keys: string[];
    waitMs?: number;
  }): Promise<TmuxActionResult>;
  tmuxKill?(args: {
    nodeId?: string;
    kind: 'pane' | 'session';
    target: string;
  }): Promise<{ ok: true; summary: string } | { ok: false; error: string }>;
  getMemberQueueView?(memberId: string): MemberQueueView | null;
  onQueueAction?(args: {
    memberId: string;
    action: QueueActionKind;
    itemId?: string;
    text?: string;
  }): Promise<QueueActionResult>;
  onToggleLiveWatch?(args: {
    memberId: string;
    expand: boolean;
  }): Promise<{ ok: boolean; notice?: string }>;
  getCollabTrustSnapshot?(): CollabTrustSnapshot;
  getCollabRoomBinding?(): CollabRoomBinding | undefined;
  getCollabRoomBindings?(): CollabRoomBinding[];
  onCollabBind?(args: {
    guildId?: string;
    channelId: string;
    aliasPrefix?: string;
  }): Promise<{ ok: boolean; notice: string; snapshot?: CollabTrustSnapshot }>;
  onCollabUnbind?(args?: {
    guildId?: string;
    channelId?: string;
  }): Promise<{ ok: boolean; notice: string; snapshot?: CollabTrustSnapshot }>;
  onCollabConfirmAction?(args: {
    confirmId: string;
    action: CollabConfirmAction;
  }): Promise<{ ok: boolean; notice: string }>;
  onCollabTrustAdd?(
    peers: { id: string; kind: CollabPeerKind; discordId: string; label: string }[],
  ): Promise<{ ok: boolean; notice: string; snapshot: CollabTrustSnapshot }>;
  onCollabTrustAction?(args: {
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
  }): Promise<{ ok: boolean; notice: string; snapshot: CollabTrustSnapshot }>;
  onDmMessage?(ev: InboundDmMessage): Promise<void>;
  onDmBind?(args: {
    target: string;
    mode?: 'draft' | 'auto';
  }): Promise<{ ok: boolean; notice: string; snapshot?: DmReceptionSnapshot }>;
  onDmDisable?(): Promise<{ ok: boolean; notice: string; snapshot?: DmReceptionSnapshot }>;
  getDmSnapshot?(): DmReceptionSnapshot;
  onDmGateAction?(args: {
    gateId: string;
    action: DmGateAction;
  }): Promise<{ ok: boolean; notice: string }>;
  getPendingDmDraft?(draftId: string): DmDraftCardPayload | null;
  onDmDraftAction?(args: {
    draftId: string;
    action: DmDraftAction;
    editedText?: string;
  }): Promise<{ ok: boolean; notice: string }>;
  onDmConfigAction?(args: {
    action: DmConfigAction;
    guestUserId?: string;
  }): Promise<{ ok: boolean; notice: string; snapshot: DmReceptionSnapshot }>;
  getHealthSummary(): Promise<{
    members: number;
    panes: number;
    uptimeSec: number;
    nodes?: ClusterNodeSummary[];
    transport?: { status: string; pingMs?: number };
  }>;
};

export type DmGuestMode = 'auto' | 'draft' | 'blocked';

export type DmGuestRecord = {
  userId: string;
  displayName: string;
  username: string;
  mode: DmGuestMode;
  updatedAt: string;
};

export type DmReceptionSnapshot = {
  enabled: boolean;
  agentMemberId?: string;
  agentAlias?: string;
  agentEmoji?: string;
  agentOnline: boolean;
  autoAdoptedCollab?: boolean;
  manuallyDisabled?: boolean;
  collabAgentCount?: number;
  defaultMode: 'draft' | 'auto';
  guests: DmGuestRecord[];
  pendingGateCount: number;
  pendingDraftCount: number;
};

export type InboundDmMessage = {
  userId: string;
  displayName: string;
  username: string;
  channelId: string;
  messageId: string;
  text: string;
  attachments: InboundAttachment[];
};

export type DmGateAction = 'draft_trust' | 'auto_trust' | 'once_draft' | 'block';
export type DmDraftAction = 'send' | 'edit' | 'cancel';
export type DmConfigAction =
  | 'mode_draft'
  | 'mode_auto'
  | 'enable'
  | 'disable'
  | 'refresh'
  | 'guest_cycle'
  | 'guest_remove';

export type DmRecipientCandidate = {
  userId: string;
  displayName: string;
  username: string;
  guildName?: string;
  source: 'guest' | 'guild';
};

export type DmRecipientLookupResult = {
  matches: DmRecipientCandidate[];
  matchedBotName?: string;
};

export type DmGateCardPayload = {
  gateId: string;
  guestUserId: string;
  guestName: string;
  guestUsername: string;
  text: string;
  attachmentCount: number;
  agentAlias: string;
  status: 'pending' | 'resolved';
  resolutionNote?: string;
};

export type DmDraftCardPayload = {
  draftId: string;
  guestUserId: string;
  guestName: string;
  guestUsername: string;
  originalText: string;
  draftText: string;
  agentAlias: string;
  status: 'pending' | 'sent' | 'cancelled';
  sentText?: string;
  direction?: 'reply' | 'outbound';
};

export type AvatarAssetFile = {
  /** 稳定标识（通常为不含扩展名的文件名，如 agy-01-wave / claude-01-book） */
  key: string;
  /** 本机图片文件绝对路径 */
  path: string;
};

export type SyncedAvatarAsset = {
  key: string;
  url: string;
};

export interface ChatTransport {
  readonly id: string;
  start(handlers: TransportHandlers): Promise<void>;
  stop(): Promise<void>;
  spawnPersona(
    member: Member,
    opts?: { switchedFrom?: MemberScope },
  ): Promise<{
    roleId?: string;
    threadId?: string;
    soloRoomKind?: 'channel' | 'thread';
    joinMessageId?: string;
  }>;
  renamePersona(member: Member, oldAlias: string): Promise<string[]>;
  dismissPersona(
    member: Member,
    reasonText: string,
  ): Promise<{ roleDeleted: boolean; soloChannelDeleted?: boolean }>;
  /** 可选：释放旧房间身份（群聊→单聊删旧 Role 并留传送门；单聊→群聊删旧单聊频道/归档子区），不发「已退出作战室」文案。 */
  retireOldScopePersona?(
    oldMember: Member,
    newMember: Member,
  ): Promise<{ roleDeleted: boolean; soloChannelDeleted?: boolean }>;
  /** 可选：对账并同步单聊频道/子区名称（补齐本机主机名前缀，已一致时零 API 调用）。 */
  syncSoloRoomName?(member: Member): Promise<void>;
  /** 可选：返回主群频道 ID（供跨房跳转提示渲染 <#channelId> 链接）。 */
  getMainChannelId?(): string;
  /** 可选：返回共享协作频道 ID（未配置时返回 undefined）。 */
  getCollabChannelId?(): string | undefined;
  /** 可选：返回共享协作频道所在服务器 ID。 */
  getCollabGuildId?(): string | undefined;
  /** 可选：在运行期热绑定共享协作频道（支持同服或跨服独立服务器）。 */
  bindCollabChannel?(args: {
    guildId?: string;
    channelId: string;
    aliasPrefix?: string;
  }): Promise<
    | { ok: true; guildId: string; channelId: string; guildName: string; channelName: string }
    | { ok: false; error: string }
  >;
  /** 可选：在运行期热解绑共享协作频道（传 target 时仅解绑该服务器/频道，缺省解绑全部）。 */
  unbindCollabChannel?(target?: { guildId?: string; channelId?: string }): Promise<void>;
  /** 可选：列出当前所有可选的共享议事厅文字频道（用于进议事厅频道选择器）。 */
  listCollabChannels?(): Promise<CollabChannelOption[]>;
  /** 可选：按名称在协作频道所在服务器中解析外部可提及目标（Role / 成员 / 外部 Bot）。 */
  resolveCollabMentions?(
    names: string[],
    excludeRoleIds: Set<string>,
    guildId?: string,
  ): Promise<ResolvedCollabMention[]>;
  /** 可选：在协作频道发送仅老大可点的外部消息确认卡片，返回消息 ID。 */
  postCollabConfirmCard?(payload: CollabConfirmCardPayload): Promise<string | undefined>;
  /** 可选：直接通过 Bot DM 给访客发送私信回复（自动分片），返回消息 ID 列表。 */
  sendDm?(args: {
    channelId?: string;
    userId?: string;
    text: string;
    replyToMessageId?: string;
  }): Promise<string[]>;
  /** 可选：在 Bot 所在的共同服务器中按名字或 ID 搜索可私信的人类成员（排除 Bot）。 */
  findDmRecipients?(query: string): Promise<DmRecipientLookupResult>;
  /** 可选：在老大私人主群发送 DM 陌生访客门卫确认卡，返回消息 ID。 */
  postDmGateCard?(payload: DmGateCardPayload): Promise<string | undefined>;
  /** 可选：更新已发出的 DM 访客门卫卡状态。 */
  updateDmGateCard?(messageId: string, payload: DmGateCardPayload): Promise<void>;
  /** 可选：在老大私人主群发送 DM 回复草稿审批卡，返回消息 ID。 */
  postDmDraftCard?(payload: DmDraftCardPayload): Promise<string | undefined>;
  /** 可选：更新已发出的 DM 草稿审批卡状态。 */
  updateDmDraftCard?(messageId: string, payload: DmDraftCardPayload): Promise<void>;
  /** 可选：删除 Bot 自己发出的指定消息（如已处理完的确认卡片）。 */
  deleteMessage?(channelId: string, messageId: string): Promise<void>;
  postAs(member: Member, msg: OutboundMessage): Promise<string[]>;
  /** 可选：原地编辑小弟发出的某条消息卡片（用于单张实时进展卡片滚动刷新） */
  editAs?(member: Member, messageId: string, msg: OutboundMessage): Promise<boolean>;
  /** 可选：删除小弟发出的某条临时卡片消息（用于 reply 模式「处理中…」卡片在回复落地前自动清理） */
  deleteAs?(member: Member, messageId: string): Promise<boolean>;
  react(targetChannelOrThreadId: string, messageId: string, emoji: string): Promise<void>;
  unreact?(targetChannelOrThreadId: string, messageId: string, emoji: string): Promise<void>;
  replyNotice(targetChannelOrThreadId: string, messageId: string, text: string): Promise<void>;
  /** 清理残留的孤儿临时 Role，返回已确认删除（或已不存在）的 roleId 列表 */
  cleanupOrphanRoles(activeRoleIds: Set<string>, knownRoleIds: Set<string>): Promise<string[]>;
  /** 可选：清理残留的孤儿独立单聊频道，返回已确认删除（或已不存在）的 channelId 列表 */
  cleanupOrphanSoloChannels?(
    activeChannelIds: Set<string>,
    knownChannelIds: Set<string>,
  ): Promise<string[]>;
  /** 可选：将本机头像库文件托管到平台 CDN，返回永久公网直链 */
  syncAvatarAssets?(files: AvatarAssetFile[]): Promise<string[]>;
  /** 可选：将本机头像库文件托管到平台 CDN，返回带 key 标识的永久直链（用于按 provider 匹配专属头像池） */
  syncAvatarAssetEntries?(files: AvatarAssetFile[]): Promise<SyncedAvatarAsset[]>;
  /** 可选：返回传输层实时连接状态与心跳延迟（供 /health 与 doctor 诊断） */
  getConnectionHealth?(): { status: string; pingMs?: number };
}
