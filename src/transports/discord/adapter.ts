/**
 * Discord 传输层适配器（ChatTransport 实现）。
 * 封装 1 Bot + 1 Application Webhook + 临时 Role（群聊）+ 专属 Thread（单聊）。
 */
import {
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  PermissionFlagsBits,
  Status,
  type Guild,
  type Message,
  type MessageReaction,
  type PartialMessageReaction,
  type PartialUser,
  type TextChannel,
  type User,
  type Webhook,
} from 'discord.js';
import { Agent as UndiciAgent, request as undiciRequest } from 'undici';
import {
  encodePaneRef,
  paneStorageKey,
  parsePaneRef,
  sanitizeNodeName,
} from '../../cluster/protocol.ts';
import { listLocalProviderIcons } from '../../core/avatars.ts';
import { isImageFile, pruneOldInboxMedia, saveInboundAttachment } from '../../core/media.ts';
import { extractExternalCollabText } from '../../core/mentions.ts';
import { logger } from '../../infra/logger.ts';
import type {
  AvatarAssetFile,
  ChatTransport,
  CollabChannelOption,
  CollabConfirmAction,
  CollabConfirmCardPayload,
  CollabPeerIdentity,
  DiscoveredPane,
  DmConfigAction,
  DmDraftAction,
  DmDraftCardPayload,
  DmGateAction,
  DmGateCardPayload,
  DmRecipientCandidate,
  DmRecipientLookupResult,
  InboundAttachment,
  Member,
  MemberScope,
  NotifyMode,
  OutboundMessage,
  PaneContextPreview,
  QueueActionKind,
  ResolvedCollabMention,
  SyncedAvatarAsset,
  TmuxPaneView,
  TransportHandlers,
} from '../types.ts';
import {
  syncDiscordAvatarAssetEntries,
  syncDiscordAvatarAssets,
  syncDiscordProviderIcons,
  type ProviderIconMap,
} from './avatars.ts';
import {
  AGENTS_FILTER_ID,
  AGENTS_MODAL_PREFIX,
  AGENTS_NAV_PREFIX,
  AGENTS_NODE_BTN_PREFIX,
  AGENTS_NODE_SELECT_ID,
  AGENTS_ROW_JOIN_PREFIX,
  AGENTS_ROW_LEAVE_PREFIX,
  AGENTS_ROW_PEEK_PREFIX,
  AGENTS_ROW_SCOPE_PREFIX,
  AGENTS_SELECT_PEEK_ID,
  ASK_CANCEL_PREFIX,
  ASK_CUSTOM_PREFIX,
  ASK_FORM_MODAL_PREFIX,
  ASK_FORM_PREFIX,
  ASK_MODAL_PREFIX,
  ASK_SELECT_PREFIX,
  ASK_SUBMIT_PREFIX,
  PERM_ACT_PREFIX,
  buildAgentsPanel,
  buildClosedV2Panel,
  buildCollabChannelPicker,
  buildCollabConfirmCard,
  buildCollabTrustPanel,
  buildCustomKeyModal,
  buildCustomSlashCommandModal,
  buildDismissRow,
  buildDmDraftCard,
  buildDmDraftEditModal,
  buildDmGateCard,
  buildDmStatusPanel,
  buildJoinModal,
  buildKeysPanel,
  buildMemberControlPanel,
  buildModePanel,
  buildPeekPanel,
  buildQueueEditModal,
  buildQueuePanel,
  buildQuestionCustomModal,
  buildQuestionFormModal,
  buildQuestionPromptView,
  buildTmuxNewSessionModal,
  buildTmuxNewWindowModal,
  buildTmuxPanel,
  buildTmuxRunModal,
  buildTmuxScreenPanel,
  COLLAB_CONFIRM_PREFIX,
  COLLAB_PICK_BTN_PREFIX,
  COLLAB_PICK_JOIN_BTN_PREFIX,
  COLLAB_PICK_JOIN_SELECT_PREFIX,
  COLLAB_PICK_SELECT_PREFIX,
  COLLAB_TRUST_BTN_PREFIX,
  COLLAB_TRUST_SELECT_ID,
  CTRL_MODE_PREFIX,
  CTRL_MODE_SELECT_PREFIX,
  CTRL_OPEN_PREFIX,
  DISMISS_BTN_PREFIX,
  DM_CFG_PREFIX,
  DM_DRAFT_MODAL_PREFIX,
  DM_DRAFT_PREFIX,
  DM_GATE_PREFIX,
  formatSwitchScopeResult,
  handleAutocomplete,
  handleSlashCommand,
  KEYS_CMD_CUSTOM_PREFIX,
  KEYS_CMD_MODAL_PREFIX,
  KEYS_CMD_SELECT_PREFIX,
  KEYS_CUSTOM_PREFIX,
  KEYS_EFFORT_PREFIX,
  KEYS_MODAL_PREFIX,
  KEYS_MODEL_PREFIX,
  KEYS_REFRESH_PREFIX,
  KEYS_SCREEN_PREFIX,
  KEYS_SEND_PREFIX,
  KEYS_SWITCH_ID,
  LIVE_ESC_PREFIX,
  LIVE_KEYS_PREFIX,
  LIVE_QACT_PREFIX,
  LIVE_QUEUE_PREFIX,
  LIVE_WATCH_PREFIX,
  MODE_SET_PREFIX,
  PEEK_CLOSE_ID,
  PEEK_JOIN_PREFIX,
  PEEK_PAGE_PREFIX,
  PEEK_REFRESH_PREFIX,
  PEEK_SCOPE_PREFIX,
  PEEK_VIEW_PREFIX,
  QUEUE_ACT_PREFIX,
  QUEUE_EDIT_MODAL_PREFIX,
  registerCollabGuildCommands,
  registerGuildCommands,
  SWITCH_SCOPE_BTN_PREFIX,
  TMUX_FILTER_ID,
  TMUX_NAV_PREFIX,
  TMUX_NEWSESS_BTN_PREFIX,
  TMUX_NEWSESS_MODAL_PREFIX,
  TMUX_NEWWIN_BTN_PREFIX,
  TMUX_NEWWIN_MODAL_PREFIX,
  TMUX_NODE_BTN_PREFIX,
  TMUX_NODE_SELECT_ID,
  TMUX_QUICK_NEWWIN_PREFIX,
  TMUX_QUICK_RUN_PREFIX,
  TMUX_QUICK_SELECT_PREFIX,
  TMUX_RUN_BTN_PREFIX,
  TMUX_RUN_MODAL_PREFIX,
  TMUX_SCREEN_CTRLC_PREFIX,
  TMUX_SCREEN_PREFIX,
  TMUX_SCREEN_REFRESH_PREFIX,
} from './commands.ts';
import { cleanDiscordMarkdown, splitDiscordMessage } from './format.ts';
import {
  cleanupOrphanGuildRoles,
  createMemberRole,
  deleteMemberRole,
  renameMemberRole,
} from './roles.ts';
import {
  archiveSoloThread,
  cleanupOrphanSoloChannels,
  createSoloChannel,
  createSoloThread,
  deleteSoloChannel,
  renameSoloChannel,
  renameSoloThread,
} from './threads.ts';
import {
  clearWebhookMessageComponents,
  deleteViaWebhook,
  editViaWebhook,
  ensureAppWebhook,
  sendViaWebhook,
  type WebhookOwnerProfile,
} from './webhook.ts';

const log = logger('discord');

export type DiscordAdapterOptions = {
  token: string;
  guildId: string;
  channelId: string;
  allowedUsers: string[];
  homeDir: string;
  nodeName?: string;
  collabGuildId?: string;
  collabChannelId?: string;
  collabAliasPrefix?: string;
};

async function downloadAttachment(
  homeDir: string,
  url: string,
  name: string,
): Promise<string | undefined> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      return saveInboundAttachment(homeDir, name, buf);
    } catch (err) {
      log.warn(`下载 Discord 附件失败（第 ${attempt}/2 次）`, { name, err: String(err) });
      if (attempt < 2) await new Promise((r) => setTimeout(r, 800));
    }
  }
  return undefined;
}

export class DiscordTransport implements ChatTransport {
  readonly id = 'discord';
  #opts: DiscordAdapterOptions;
  #localNodeName?: string;
  #restAgent: UndiciAgent;
  #keepAliveTimer?: NodeJS.Timeout;
  #client: Client;
  #guild?: Guild;
  #channel?: TextChannel;
  #webhook?: Webhook;
  /** 可选：共享协作频道（同服或跨服独立服务器）及专属 Webhook（支持同服/跨服多频道） */
  #collabGuild?: Guild;
  #collabChannel?: TextChannel;
  #collabWebhook?: Webhook;
  #collabAliasPrefix?: string;
  #collabGuilds = new Map<string, Guild>();
  #collabChannels = new Map<string, TextChannel>();
  #collabWebhooks = new Map<string, Webhook>();
  #collabAliasPrefixes = new Map<string, string>();
  /** 记录每个已绑定协作服务器的主绑定频道 ID（guildId → channelId） */
  #boundCollabChannelByGuild = new Map<string, string>();
  /** 本进程内已成功注册精简 /collab 指令的外部服务器 ID，避免多服启动或重复热绑触发 Discord 60s 限流 */
  #registeredCollabCommandGuilds = new Set<string>();
  /** 协作频道 Webhook ID → 归属 Bot 信息缓存（自动把外部 silico 实例的 Webhook 映射到其 Bot ID） */
  #collabWebhookOwners = new Map<string, { botId?: string; botName?: string; name: string }>();
  #collabWebhooksFetchedAt = new Map<string, number>();
  /** 单聊独立文字频道的专属 Application Webhook 缓存（channelId → Webhook） */
  #soloWebhooks = new Map<string, Webhook>();
  /** 老大（首位 allowedUser）的 Discord 昵称与头像缓存，用于 user_echo（终端同步）消息展示真实头像 */
  #ownerProfile?: WebhookOwnerProfile;
  #ownerProfileFetchedAt = 0;
  #handlers?: TransportHandlers;
  #allowedUsers: Set<string>;
  /** 记住每个用户最近一次 /collab trust 面板，重敲时自动清理旧面板 */
  #lastCollabTrustPanel = new Map<string, import('discord.js').ChatInputCommandInteraction>();
  /** 记住每个用户最近一次 /agents 面板（及当前筛选/页码），用于防刷屏与弹窗入群后自动原地刷新 */
  #lastAgentsPanel = new Map<
    string,
    { interaction: import('discord.js').ChatInputCommandInteraction; filter: string; page: number }
  >();
  /** 记住每个用户最近一次上下文预览弹窗，点另一行「上下文」时自动删掉旧预览防堆积 */
  #lastPeekPanel = new Map<string, import('discord.js').ButtonInteraction>();
  /** 记住每个用户最近一次 /mode 面板，重敲 /mode 时自动清理旧面板 */
  #lastModePanel = new Map<string, import('discord.js').ChatInputCommandInteraction>();
  /** 记住每个用户最近一次 /keys 遥控器面板，用于防堆积、实时画面自动刷新与弹窗提交后刷屏 */
  #lastKeysPanel = new Map<
    string,
    {
      interaction:
        | import('discord.js').ChatInputCommandInteraction
        | import('discord.js').ButtonInteraction;
      memberId: string;
      showScreen: boolean;
      hideMemberSwitcher?: boolean;
      liveTimer?: NodeJS.Timeout;
      lastScreenText?: string;
    }
  >();
  /** 记住每个用户最近一次 /tmux list 控制台面板，新建 session/window 后原地刷新 */
  #lastTmuxPanel = new Map<
    string,
    { interaction: import('discord.js').ChatInputCommandInteraction; filter: string; page: number }
  >();
  /** 记录每个 ephemeral 面板消息对应的原始创建者 interaction，确保点 [✖️ 关闭] 时能用原 token 真正删掉消息 */
  #ephemeralPanels = new Map<
    string,
    {
      interaction:
        | import('discord.js').ChatInputCommandInteraction
        | import('discord.js').ButtonInteraction
        | import('discord.js').ModalSubmitInteraction;
      isV2: boolean;
    }
  >();
  /** 各 Provider（claude / agy 等）已同步到 Discord Application Emojis 的品牌图标 */
  #providerIcons: ProviderIconMap = new Map();
  /** 面板快照缓存：翻页与切换筛选走单次 interaction.update()，免重复扫 tmux/ps 和双倍网络往返 */
  #cachedPanes?: { panes: DiscoveredPane[]; at: number };
  #cachedTmuxPanes?: { panes: TmuxPaneView[]; at: number };
  #cachedPeeks = new Map<string, { preview: PaneContextPreview; at: number }>();

  constructor(opts: DiscordAdapterOptions) {
    this.#opts = opts;
    this.#collabAliasPrefix = opts.collabAliasPrefix?.trim() || undefined;
    this.#localNodeName = opts.nodeName?.trim() ? sanitizeNodeName(opts.nodeName) : undefined;
    this.#allowedUsers = new Set(opts.allowedUsers);
    // 代理/TUN 环境下冷建连 TLS 到 discord.com 需 1.5~2.7s，容易触发 Discord 3 秒交互超时（10062）；
    // 拉长 keep-alive 并在空闲时保活同一连接池，使交互响应稳定保持在 ~250ms。
    this.#restAgent = new UndiciAgent({
      keepAliveTimeout: 60_000,
      keepAliveMaxTimeout: 300_000,
      connections: 8,
    });
    this.#client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.MessageContent,
      ],
      partials: [Partials.Message, Partials.Channel, Partials.Reaction],
      rest: {
        agent: this.#restAgent,
      },
    });
  }

  async start(handlers: TransportHandlers): Promise<void> {
    this.#handlers = handlers;

    this.#client.on(Events.MessageCreate, (msg) => {
      void this.#onMessage(msg).catch((err) => log.error('处理入站消息异常', err));
    });
    this.#client.on(Events.MessageUpdate, (oldMsg, newMsg) => {
      void this.#onMessageUpdate(oldMsg, newMsg).catch((err) =>
        log.error('处理编辑消息异常', err),
      );
    });
    this.#client.on(Events.MessageDelete, (msg) => {
      void this.#handlers?.onMessageDelete?.({
        channelId: msg.channelId,
        messageId: msg.id,
      }).catch((err) => log.error('处理删除消息异常', err));
    });
    this.#client.on(Events.MessageBulkDelete, (messages) => {
      for (const msg of messages.values()) {
        void this.#handlers?.onMessageDelete?.({
          channelId: msg.channelId,
          messageId: msg.id,
        }).catch((err) => log.error('处理批量删除消息异常', err));
      }
    });
    this.#client.on(Events.MessageReactionAdd, (reaction, user) => {
      void this.#onReaction(reaction, user, true).catch((err) =>
        log.error('处理添加反应异常', err),
      );
    });
    this.#client.on(Events.MessageReactionRemove, (reaction, user) => {
      void this.#onReaction(reaction, user, false).catch((err) =>
        log.error('处理移除反应异常', err),
      );
    });
    this.#client.on(Events.InteractionCreate, (interaction) => {
      void this.#onInteraction(interaction).catch((err) => log.error('处理交互事件异常', err));
    });
    this.#client.on(Events.ChannelDelete, (deleted) => {
      if (!this.#handlers) return;
      const solo = this.#handlers
        .listActiveMembers()
        .find((m) => m.scope === 'solo' && m.soloRoomKind === 'channel' && m.threadId === deleted.id);
      if (solo) {
        this.#soloWebhooks.delete(deleted.id);
        void this.#handlers.onDismissAction(solo.id).catch((err) =>
          log.warn('单聊频道被手动删除后自动退场失败', { alias: solo.alias, err: String(err) }),
        );
      }
    });
    this.#client.on(Events.GuildCreate, (newGuild) => {
      if (newGuild.id === this.#opts.guildId) return;
      void this.#ensureCollabGuildCommands(newGuild, 'warn', true);
    });
    this.#client.on(Events.Error, (err) => log.error('Discord Gateway 错误', err));
    this.#client.on(Events.Warn, (info) => log.warn('Discord Gateway 警告', info));
    this.#client.on(Events.ShardDisconnect, (event, shardId) =>
      log.warn('Discord Gateway 断连', { shardId, code: event.code, reason: event.reason }),
    );
    this.#client.on(Events.ShardReconnecting, (shardId) =>
      log.warn('Discord Gateway 正在重连...', { shardId }),
    );
    this.#client.on(Events.ShardResume, (shardId, replayedEvents) =>
      log.info('Discord Gateway 已恢复会话', { shardId, replayedEvents }),
    );
    this.#client.on(Events.ShardReady, (shardId) =>
      log.info('Discord Gateway Shard 就绪', { shardId }),
    );

    const readyPromise = new Promise<void>((resolve, reject) => {
      this.#client.once(Events.ClientReady, () => resolve());
      this.#client.once(Events.Error, reject);
    });

    await this.#client.login(this.#opts.token);
    await readyPromise;

    const guild = await this.#client.guilds.fetch(this.#opts.guildId);
    const channel = await guild.channels.fetch(this.#opts.channelId);
    if (!channel || !channel.isTextBased() || channel.isThread() || !('createWebhook' in channel)) {
      throw new Error(`频道 ${this.#opts.channelId} 不是标准文字频道`);
    }

    this.#guild = guild;
    this.#channel = channel as TextChannel;
    this.#webhook = await ensureAppWebhook(this.#channel, this.#client.user!.id);

    try {
      const providerFiles = listLocalProviderIcons({ homeDir: this.#opts.homeDir });
      this.#providerIcons = await syncDiscordProviderIcons(this.#client, providerFiles);
    } catch (err) {
      log.warn('同步 Provider 品牌图标失败（回退默认 emoji）', String(err));
    }

    try {
      await registerGuildCommands(guild);
      log.info('Discord Slash Commands 已注册', { guild: guild.name });
    } catch (err) {
      log.warn('注册 Slash Commands 失败（基础群聊仍可用）', String(err));
    }

    const initialRooms =
      handlers.getCollabRoomBindings?.() ??
      (() => {
        const single = handlers.getCollabRoomBinding?.();
        if (single?.channelId) return [single];
        if (this.#opts.collabChannelId) {
          return [
            {
              guildId: this.#opts.collabGuildId || guild.id,
              channelId: this.#opts.collabChannelId,
              aliasPrefix: this.#opts.collabAliasPrefix,
              boundAt: '',
            },
          ];
        }
        return [];
      })();
    for (const room of initialRooms) {
      const bound = await this.bindCollabChannel(room, { skipCommandRegister: true });
      if (!bound.ok) {
        log.warn('恢复共享协作频道绑定失败（主群不受影响）', {
          guildId: room.guildId,
          channelId: room.channelId,
          error: bound.error,
        });
      }
    }

    // 后台非阻塞刷新外部服务器的 `/collab` 指令（每服去重仅注册一次），避免多服或快速重启命中 Discord 60s 限流拖慢启动
    const externalGuilds = [...this.#client.guilds.cache.values()].filter((g) => g.id !== guild.id);
    if (externalGuilds.length) {
      void (async () => {
        for (const otherGuild of externalGuilds) {
          await this.#ensureCollabGuildCommands(otherGuild, 'debug');
        }
      })();
    }

    const pruned = pruneOldInboxMedia(this.#opts.homeDir);
    if (pruned > 0) log.info('已清理过期入站媒体目录', { count: pruned });

    this.#startRestKeepAlive();

    log.info('Discord 传输层就绪', {
      bot: this.#client.user?.tag,
      guild: guild.name,
      channel: `#${this.#channel.name}`,
    });
  }

  #startRestKeepAlive(): void {
    if (this.#keepAliveTimer) return;
    const warm = async () => {
      try {
        const res = await undiciRequest('https://discord.com/api/v10/gateway', {
          method: 'GET',
          dispatcher: this.#restAgent,
          headersTimeout: 8_000,
          bodyTimeout: 8_000,
        });
        await res.body.dump();
      } catch {
        /* 网络瞬时抖动忽略，下个周期自动重建热连接 */
      }
    };
    void warm();
    this.#keepAliveTimer = setInterval(() => void warm(), 20_000);
    this.#keepAliveTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.#keepAliveTimer) clearInterval(this.#keepAliveTimer);
    this.#keepAliveTimer = undefined;
    for (const userId of [...this.#lastKeysPanel.keys()]) {
      this.#stopKeysLiveRefresh(userId);
    }
    this.#lastKeysPanel.clear();
    await this.#client.destroy();
    await this.#restAgent.close().catch(() => {});
  }

  #stopKeysLiveRefresh(userId: string): void {
    const tracked = this.#lastKeysPanel.get(userId);
    if (tracked?.liveTimer) {
      clearInterval(tracked.liveTimer);
      tracked.liveTimer = undefined;
    }
  }

  #resolveKeysHideSwitcher(userId: string, msg?: { components?: unknown }): boolean {
    const tracked = this.#lastKeysPanel.get(userId);
    if (tracked && typeof tracked.hideMemberSwitcher === 'boolean') {
      return tracked.hideMemberSwitcher;
    }
    if (!msg?.components) return false;
    try {
      return !JSON.stringify(msg.components).includes(KEYS_SWITCH_ID);
    } catch {
      return false;
    }
  }

  #startKeysLiveRefresh(userId: string): void {
    this.#stopKeysLiveRefresh(userId);
    const initial = this.#lastKeysPanel.get(userId);
    if (!initial || !initial.showScreen) return;
    let ticks = 0;
    let inFlight = false;
    const timer = setInterval(() => {
      if (inFlight) return;
      const tracked = this.#lastKeysPanel.get(userId);
      if (!tracked || !tracked.showScreen || !this.#handlers) {
        this.#stopKeysLiveRefresh(userId);
        return;
      }
      inFlight = true;
      ticks++;
      const isLastTick = ticks >= 12;
      void (async () => {
        try {
          const view = await this.#handlers?.getMemberKeysView(tracked.memberId);
          if (!view) {
            this.#stopKeysLiveRefresh(userId);
            return;
          }
          const changed = view.screenTail !== tracked.lastScreenText;
          if (!changed && !isLastTick) return;
          tracked.lastScreenText = view.screenTail;
          const members = this.#handlers?.listActiveMembers() ?? [];
          await tracked.interaction.editReply(
            buildKeysPanel(view, {
              allMembers: members,
              providerIcons: this.#providerIcons,
              showScreen: true,
              liveAutoRefresh: !isLastTick,
              hideMemberSwitcher: Boolean(tracked.hideMemberSwitcher),
              ...(isLastTick
                ? { statusNote: '📺 实时刷新已满 30s 自动暂停（点「🔄 刷新」续时）' }
                : {}),
            }),
          );
          if (isLastTick) {
            this.#stopKeysLiveRefresh(userId);
          }
        } catch {
          this.#stopKeysLiveRefresh(userId);
        } finally {
          inFlight = false;
        }
      })();
    }, 2500);
    timer.unref?.();
    initial.liveTimer = timer;
  }

  #resolveGuild(member: Member): Guild {
    if (member.scope === 'collab') {
      const g =
        (member.collabGuildId ? this.#collabGuilds.get(member.collabGuildId) : undefined) ??
        this.#collabGuild;
      if (!g) throw new Error('尚未配置共享协作频道（COLLAB_CHANNEL_ID）');
      return g;
    }
    return this.#requireGuild();
  }

  async #ensureCollabChannel(
    channelId?: string,
    guildId?: string,
  ): Promise<{ guild: Guild; channel: TextChannel; webhook: Webhook; aliasPrefix?: string }> {
    const targetChannelId = channelId?.trim() || this.#collabChannel?.id;
    if (!targetChannelId) {
      throw new Error('尚未配置共享协作频道（COLLAB_CHANNEL_ID）');
    }
    if (targetChannelId === this.#opts.channelId) {
      throw new Error('不能把私人主群 #warroom 用作共享议事厅频道');
    }

    const cachedCh = this.#collabChannels.get(targetChannelId);
    const cachedWh = this.#collabWebhooks.get(targetChannelId);
    if (cachedCh && cachedWh) {
      const guild = this.#collabGuilds.get(cachedCh.guildId) ?? cachedCh.guild;
      this.#collabGuilds.set(guild.id, guild);
      return {
        guild,
        channel: cachedCh,
        webhook: cachedWh,
        aliasPrefix: this.#collabAliasPrefixes.get(guild.id),
      };
    }

    const targetGuild =
      (guildId ? this.#collabGuilds.get(guildId) : undefined) ??
      (guildId ? await this.#client.guilds.fetch(guildId).catch(() => null) : null) ??
      this.#collabGuild;
    const fetchedCh =
      (targetGuild ? await targetGuild.channels.fetch(targetChannelId).catch(() => null) : null) ??
      (await this.#client.channels.fetch(targetChannelId).catch(() => null));
    if (
      !fetchedCh ||
      !fetchedCh.isTextBased() ||
      fetchedCh.isThread() ||
      !('createWebhook' in fetchedCh) ||
      !('guild' in fetchedCh)
    ) {
      throw new Error(`议事厅频道 ${targetChannelId} 不存在或不是标准文字频道`);
    }
    if (!this.#client.user) {
      throw new Error('Bot 尚未登录就绪');
    }
    const textCh = fetchedCh as TextChannel;
    const guild = textCh.guild;
    const webhook = await ensureAppWebhook(textCh, this.#client.user.id);
    this.#collabGuilds.set(guild.id, guild);
    this.#collabChannels.set(textCh.id, textCh);
    this.#collabWebhooks.set(textCh.id, webhook);
    await this.#refreshCollabWebhookOwners(textCh);
    return {
      guild,
      channel: textCh,
      webhook,
      aliasPrefix: this.#collabAliasPrefixes.get(guild.id),
    };
  }

  async #resolveWebhook(member: Member): Promise<Webhook> {
    if (member.scope === 'collab') {
      const chId = member.collabChannelId ?? this.#collabChannel?.id;
      const cached = chId ? this.#collabWebhooks.get(chId) : undefined;
      if (cached) return cached;
      if (chId) {
        const ensured = await this.#ensureCollabChannel(chId, member.collabGuildId);
        return ensured.webhook;
      }
      if (!this.#collabWebhook) throw new Error('尚未配置共享协作频道（COLLAB_CHANNEL_ID）');
      return this.#collabWebhook;
    }
    if (member.scope === 'solo' && member.soloRoomKind === 'channel' && member.threadId) {
      const cached = this.#soloWebhooks.get(member.threadId);
      if (cached) return cached;
      const guild = this.#requireGuild();
      const ch = await guild.channels.fetch(member.threadId).catch(() => null);
      if (ch && ch.isTextBased() && !ch.isThread() && 'createWebhook' in ch && this.#client.user) {
        const wh = await ensureAppWebhook(ch as TextChannel, this.#client.user.id);
        this.#soloWebhooks.set(member.threadId, wh);
        return wh;
      }
      throw new Error(`单聊频道 ${member.threadId} 已不存在`);
    }
    return this.#requireWebhook();
  }

  #hasCollabEnabled(): boolean {
    return Boolean(this.#collabChannel || this.#collabChannels.size > 0 || this.#collabGuilds.size > 0);
  }

  getMainChannelId(): string {
    return this.#opts.channelId;
  }

  getCollabChannelId(): string | undefined {
    return this.#collabChannel?.id;
  }

  getCollabGuildId(): string | undefined {
    return this.#collabGuild?.id;
  }

  async listCollabChannels(): Promise<CollabChannelOption[]> {
    const counts = new Map<string, number>();
    for (const m of this.#handlers?.listActiveMembers() ?? []) {
      if (m.scope === 'collab' && m.collabChannelId) {
        counts.set(m.collabChannelId, (counts.get(m.collabChannelId) ?? 0) + 1);
      }
    }

    const orderedGuilds: Guild[] = [];
    const seenGuilds = new Set<string>();
    if (this.#collabGuild) {
      orderedGuilds.push(this.#collabGuild);
      seenGuilds.add(this.#collabGuild.id);
    }
    for (const g of this.#collabGuilds.values()) {
      if (!seenGuilds.has(g.id)) {
        orderedGuilds.push(g);
        seenGuilds.add(g.id);
      }
    }

    const options: CollabChannelOption[] = [];
    const seenCh = new Set<string>();
    const mainGuildId = this.#guild?.id ?? this.#opts.guildId;

    for (const guild of orderedGuilds) {
      if (guild.id === mainGuildId) {
        // 同服协作模式：只列出显式绑定的协作频道，绝不暴露私人主群或单聊频道
        for (const ch of this.#collabChannels.values()) {
          if (ch.guildId !== guild.id || ch.id === this.#opts.channelId || seenCh.has(ch.id)) {
            continue;
          }
          seenCh.add(ch.id);
          options.push({
            guildId: guild.id,
            guildName: guild.name,
            channelId: ch.id,
            channelName: ch.name,
            activeCount: counts.get(ch.id) ?? 0,
            isDefault:
              this.#boundCollabChannelByGuild.get(guild.id) === ch.id ||
              ch.id === this.#collabChannel?.id,
          });
        }
        continue;
      }

      // 独立外部议事厅服务器：自动列出 Bot 有权发言与建 Webhook 的全部标准文字频道（按侧栏顺序）
      const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
      let channels = [...guild.channels.cache.values()];
      if (!channels.length) {
        const fetched = await guild.channels.fetch().catch(() => null);
        if (fetched) {
          channels = [...fetched.values()].filter((c): c is NonNullable<typeof c> => Boolean(c));
        }
      }
      const textChannels = channels
        .filter((ch): ch is TextChannel => {
          if (ch.type !== ChannelType.GuildText) return false;
          if (!me) return true;
          const perms = ch.permissionsFor(me);
          return Boolean(
            perms?.has(PermissionFlagsBits.ViewChannel) &&
              perms?.has(PermissionFlagsBits.SendMessages) &&
              perms?.has(PermissionFlagsBits.ManageWebhooks),
          );
        })
        .sort((a, b) => a.rawPosition - b.rawPosition);

      for (const ch of textChannels) {
        if (seenCh.has(ch.id)) continue;
        seenCh.add(ch.id);
        options.push({
          guildId: guild.id,
          guildName: guild.name,
          channelId: ch.id,
          channelName: ch.name,
          activeCount: counts.get(ch.id) ?? 0,
          isDefault:
            this.#boundCollabChannelByGuild.get(guild.id) === ch.id ||
            ch.id === this.#collabChannel?.id,
        });
      }
    }

    return options;
  }

  async #ensureCollabGuildCommands(
    guild: Guild,
    logLevel: 'debug' | 'warn' = 'warn',
    logOnSuccess = false,
  ): Promise<void> {
    if (this.#registeredCollabCommandGuilds.has(guild.id)) return;
    try {
      await registerCollabGuildCommands(guild);
      this.#registeredCollabCommandGuilds.add(guild.id);
      if (logOnSuccess) {
        log.info('Bot 加入新服务器，已自动注册 /collab 指令（可直接敲 /collab bind）', {
          guild: guild.name,
          guildId: guild.id,
        });
      }
    } catch (err) {
      if (logLevel === 'debug') {
        log.debug('在附加服务器注册 /collab 指令失败（忽略）', {
          guild: guild.name,
          err: String(err),
        });
      } else {
        log.warn('在独立协作服务器注册 /collab 指令失败', {
          guild: guild.name,
          err: String(err),
        });
      }
    }
  }

  async bindCollabChannel(
    args: {
      guildId?: string;
      channelId: string;
      aliasPrefix?: string;
    },
    opts?: { skipCommandRegister?: boolean },
  ): Promise<
    | { ok: true; guildId: string; channelId: string; guildName: string; channelName: string }
    | { ok: false; error: string }
  > {
    const channelId = args.channelId.trim();
    if (!channelId) return { ok: false, error: '频道 ID 不能为空。' };
    if (channelId === this.#opts.channelId) {
      return {
        ok: false,
        error: '不能把私人主群 #warroom 直接绑定为共享协作群，请在单独的协作频道里执行 `/collab bind`。',
      };
    }

    try {
      const mainGuild = this.#requireGuild();
      const targetGuildId = args.guildId?.trim() || mainGuild.id;
      const collabGuild =
        targetGuildId === mainGuild.id
          ? mainGuild
          : await this.#client.guilds.fetch(targetGuildId);
      const collabCh = await collabGuild.channels.fetch(channelId);
      if (
        !collabCh ||
        !collabCh.isTextBased() ||
        collabCh.isThread() ||
        !('createWebhook' in collabCh)
      ) {
        return {
          ok: false,
          error: '目标频道不是标准文字频道（请在普通文字频道执行 `/collab bind`）。',
        };
      }
      if (!this.#client.user) {
        return { ok: false, error: 'Bot 尚未登录就绪。' };
      }

      const textCh = collabCh as TextChannel;
      const webhook = await ensureAppWebhook(textCh, this.#client.user.id);
      const prevBoundChId = this.#boundCollabChannelByGuild.get(collabGuild.id);
      if (prevBoundChId && prevBoundChId !== textCh.id && collabGuild.id === mainGuild.id) {
        this.#collabChannels.delete(prevBoundChId);
        this.#collabWebhooks.delete(prevBoundChId);
        this.#collabWebhooksFetchedAt.delete(prevBoundChId);
      }
      this.#collabGuild = collabGuild;
      this.#collabChannel = textCh;
      this.#collabWebhook = webhook;
      const cleanPrefix = args.aliasPrefix?.trim() || undefined;
      this.#collabAliasPrefix = cleanPrefix;
      this.#boundCollabChannelByGuild.set(collabGuild.id, textCh.id);
      this.#collabGuilds.set(collabGuild.id, collabGuild);
      this.#collabChannels.set(textCh.id, textCh);
      this.#collabWebhooks.set(textCh.id, webhook);
      if (cleanPrefix) {
        this.#collabAliasPrefixes.set(collabGuild.id, cleanPrefix);
      } else {
        this.#collabAliasPrefixes.delete(collabGuild.id);
      }
      await this.#refreshCollabWebhookOwners(textCh);

      if (collabGuild.id !== mainGuild.id && !opts?.skipCommandRegister) {
        await this.#ensureCollabGuildCommands(collabGuild, 'warn');
      }

      log.info('共享协作频道已热绑定', {
        guild: collabGuild.name,
        channel: `#${textCh.name}`,
        crossGuild: collabGuild.id !== mainGuild.id,
        aliasPrefix: this.#collabAliasPrefix,
      });
      return {
        ok: true,
        guildId: collabGuild.id,
        channelId: textCh.id,
        guildName: collabGuild.name,
        channelName: textCh.name,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async unbindCollabChannel(target?: { guildId?: string; channelId?: string }): Promise<void> {
    const targetGuildId =
      target?.guildId?.trim() ||
      (target?.channelId ? this.#collabChannels.get(target.channelId.trim())?.guildId : undefined);
    const targetChannelId = target?.channelId?.trim();

    if (!targetGuildId && !targetChannelId) {
      this.#collabGuild = undefined;
      this.#collabChannel = undefined;
      this.#collabWebhook = undefined;
      this.#collabAliasPrefix = undefined;
      this.#boundCollabChannelByGuild.clear();
      this.#collabGuilds.clear();
      this.#collabChannels.clear();
      this.#collabWebhooks.clear();
      this.#collabAliasPrefixes.clear();
      this.#collabWebhookOwners.clear();
      this.#collabWebhooksFetchedAt.clear();
      log.info('已解绑全部共享协作频道');
      return;
    }

    if (targetGuildId) {
      this.#collabGuilds.delete(targetGuildId);
      this.#collabAliasPrefixes.delete(targetGuildId);
      this.#boundCollabChannelByGuild.delete(targetGuildId);
    }
    for (const [chId, ch] of [...this.#collabChannels.entries()]) {
      if (
        (targetGuildId && ch.guildId === targetGuildId) ||
        (targetChannelId && chId === targetChannelId)
      ) {
        this.#collabChannels.delete(chId);
        this.#collabWebhooks.delete(chId);
        this.#collabWebhooksFetchedAt.delete(chId);
      }
    }

    // 回退主协作指针到剩余的第一个已绑定服务器（若全部解绑则清空）
    const nextEntry = this.#boundCollabChannelByGuild.entries().next().value as
      | [string, string]
      | undefined;
    if (nextEntry) {
      const [nextGuildId, nextChId] = nextEntry;
      this.#collabGuild = this.#collabGuilds.get(nextGuildId);
      this.#collabChannel = this.#collabChannels.get(nextChId);
      this.#collabWebhook = this.#collabWebhooks.get(nextChId);
      this.#collabAliasPrefix = this.#collabAliasPrefixes.get(nextGuildId);
    } else {
      const fallbackCh = this.#collabChannels.values().next().value as TextChannel | undefined;
      this.#collabChannel = fallbackCh;
      this.#collabGuild = fallbackCh ? this.#collabGuilds.get(fallbackCh.guildId) : undefined;
      this.#collabWebhook = fallbackCh ? this.#collabWebhooks.get(fallbackCh.id) : undefined;
      this.#collabAliasPrefix = fallbackCh
        ? this.#collabAliasPrefixes.get(fallbackCh.guildId)
        : undefined;
    }
    log.info('已解绑指定共享协作服务器', {
      guildId: targetGuildId,
      channelId: targetChannelId,
      remainingGuilds: this.#collabGuilds.size,
    });
  }

  #isSameGuildCollab(): boolean {
    return Boolean(this.#guild && this.#collabGuilds.has(this.#guild.id));
  }

  async #ownersHaveMentionEveryone(): Promise<boolean> {
    if (!this.#guild || !this.#channel) return false;
    for (const uid of this.#allowedUsers) {
      const gm = await this.#guild.members.fetch(uid).catch(() => null);
      if (!gm) return false;
      const perms = this.#channel.permissionsFor(gm);
      if (
        !perms?.has(PermissionFlagsBits.MentionEveryone) &&
        !perms?.has(PermissionFlagsBits.Administrator)
      ) {
        return false;
      }
    }
    return this.#allowedUsers.size > 0;
  }

  async #refreshCollabWebhookOwners(targetChannel?: TextChannel): Promise<void> {
    const ch = targetChannel ?? this.#collabChannel;
    if (!ch) return;
    try {
      const hooks = await ch.fetchWebhooks();
      for (const wh of hooks.values()) {
        const botId = wh.owner?.id ?? wh.applicationId ?? undefined;
        this.#collabWebhookOwners.set(wh.id, {
          botId,
          botName: wh.owner?.username ?? undefined,
          name: wh.name,
        });
      }
      this.#collabWebhooksFetchedAt.set(ch.id, Date.now());
    } catch (err) {
      log.debug('拉取协作频道 Webhook 列表失败（忽略）', String(err));
    }
  }

  #isOwnWebhookId(webhookId: string | null | undefined): boolean {
    if (!webhookId) return false;
    if (this.#webhook?.id === webhookId) return true;
    if (this.#collabWebhook?.id === webhookId) return true;
    for (const wh of this.#collabWebhooks.values()) {
      if (wh.id === webhookId) return true;
    }
    for (const wh of this.#soloWebhooks.values()) {
      if (wh.id === webhookId) return true;
    }
    return false;
  }

  #isCollabChannelId(channelId: string): boolean {
    if (this.#collabChannels.has(channelId)) return true;
    if (this.#collabChannel?.id === channelId) return true;
    return Boolean(
      this.#handlers
        ?.listActiveMembers()
        .some((m) => m.scope === 'collab' && m.collabChannelId === channelId),
    );
  }

  async #resolveExternalPeer(msg: Message): Promise<CollabPeerIdentity> {
    if (msg.webhookId) {
      let info = this.#collabWebhookOwners.get(msg.webhookId);
      const lastFetched = this.#collabWebhooksFetchedAt.get(msg.channelId) ?? 0;
      if (!info && Date.now() - lastFetched > 15_000) {
        const ch =
          this.#collabChannels.get(msg.channelId) ??
          (!msg.channel.isThread() && 'fetchWebhooks' in msg.channel
            ? (msg.channel as TextChannel)
            : undefined);
        await this.#refreshCollabWebhookOwners(ch);
        info = this.#collabWebhookOwners.get(msg.webhookId);
      }
      if (info?.botId) {
        return {
          id: `bot:${info.botId}`,
          kind: 'bot',
          discordId: info.botId,
          displayName: info.botName || info.name || msg.author.username,
          personaName: msg.author.username,
        };
      }
      return {
        id: `webhook:${msg.webhookId}`,
        kind: 'webhook',
        discordId: msg.webhookId,
        displayName: msg.author.username,
        personaName: msg.author.username,
      };
    }

    if (msg.author.bot) {
      return {
        id: `bot:${msg.author.id}`,
        kind: 'bot',
        discordId: msg.author.id,
        displayName: msg.member?.displayName || msg.author.displayName || msg.author.username,
      };
    }

    return {
      id: `user:${msg.author.id}`,
      kind: 'user',
      discordId: msg.author.id,
      displayName: msg.member?.displayName || msg.author.displayName || msg.author.username,
      username: msg.author.username,
    };
  }

  async resolveCollabMentions(
    names: string[],
    excludeRoleIds: Set<string>,
    guildId?: string,
  ): Promise<ResolvedCollabMention[]> {
    const targetGuild =
      (guildId ? this.#collabGuilds.get(guildId) : undefined) ?? this.#collabGuild;
    if (!targetGuild || !names.length) return [];
    const results: ResolvedCollabMention[] = [];
    const roles = targetGuild.roles.cache;
    const members = targetGuild.members.cache;
    const myBotId = this.#client.user?.id;

    for (const query of names) {
      const lower = query.toLowerCase();
      // 1. 优先匹配协作服务器的外部 Role（如外部 silico 实例创建的 @后端 Role）
      const roleHit = roles.find(
        (r) =>
          !r.managed &&
          r.id !== targetGuild.roles.everyone.id &&
          !excludeRoleIds.has(r.id) &&
          r.name.toLowerCase() === lower,
      );
      if (roleHit) {
        results.push({
          query,
          kind: 'role',
          id: roleHit.id,
          mention: `<@&${roleHit.id}>`,
          displayName: roleHit.name,
        });
        continue;
      }

      // 2. 匹配协作服务器里的成员或第三方 Bot（缓存优先，不命中则轻量按名查询）
      let memberHit = members.find(
        (gm) =>
          gm.id !== myBotId &&
          (gm.displayName.toLowerCase() === lower ||
            gm.user.username.toLowerCase() === lower ||
            (gm.user.globalName?.toLowerCase() === lower)),
      );
      if (!memberHit) {
        const fetched = await targetGuild.members
          .fetch({ query, limit: 5 })
          .catch(() => null);
        memberHit = fetched?.find(
          (gm) =>
            gm.id !== myBotId &&
            (gm.displayName.toLowerCase() === lower ||
              gm.user.username.toLowerCase() === lower ||
              (gm.user.globalName?.toLowerCase() === lower)),
        );
      }
      if (memberHit) {
        results.push({
          query,
          kind: memberHit.user.bot ? 'bot' : 'user',
          id: memberHit.id,
          mention: `<@${memberHit.id}>`,
          displayName: memberHit.displayName,
        });
      }
    }
    return results;
  }

  async postCollabConfirmCard(payload: CollabConfirmCardPayload): Promise<string | undefined> {
    let ch =
      (payload.sourceChannelId ? this.#collabChannels.get(payload.sourceChannelId) : undefined) ??
      this.#collabChannel;
    if (!ch && payload.sourceChannelId) {
      const fetched = await this.#client.channels.fetch(payload.sourceChannelId).catch(() => null);
      if (fetched && fetched.isTextBased() && !fetched.isThread() && 'send' in fetched) {
        ch = fetched as TextChannel;
      }
    }
    if (!ch) return undefined;
    try {
      const card = buildCollabConfirmCard(payload);
      const sent = await ch.send(card);
      return sent.id;
    } catch (err) {
      log.warn('发送协作确认卡片失败', { confirmId: payload.confirmId, err: String(err) });
      return undefined;
    }
  }

  async deleteMessage(channelId: string, messageId: string): Promise<void> {
    try {
      const ch = await this.#client.channels.fetch(channelId);
      if (!ch || !ch.isTextBased() || !('messages' in ch)) return;
      const msg = await ch.messages.fetch(messageId).catch(() => null);
      if (msg) await msg.delete().catch(() => {});
    } catch {
      /* 消息可能已删除，忽略 */
    }
  }

  async spawnPersona(
    member: Member,
    opts?: { switchedFrom?: MemberScope },
  ): Promise<{
    roleId?: string;
    threadId?: string;
    soloRoomKind?: 'channel' | 'thread';
    joinMessageId?: string;
  }> {
    let guild: Guild;
    let channel: TextChannel;
    let webhook: Webhook;
    let collabPrefix: string | undefined;
    if (member.scope === 'collab') {
      const ensured = await this.#ensureCollabChannel(member.collabChannelId, member.collabGuildId);
      guild = ensured.guild;
      channel = ensured.channel;
      webhook = ensured.webhook;
      collabPrefix = ensured.aliasPrefix;
    } else {
      guild = this.#resolveGuild(member);
      channel = this.#requireChannel();
      webhook = this.#requireWebhook();
    }
    const collabEnabled = this.#hasCollabEnabled();

    let roleId: string | undefined;
    let threadId: string | undefined;
    let soloRoomKind: 'channel' | 'thread' | undefined;

    if (member.scope === 'solo') {
      const soloChannel = await createSoloChannel(
        guild,
        member,
        this.#localNodeName,
        this.#isSameGuildCollab()
          ? { privateForUsers: [...this.#allowedUsers], botUserId: this.#client.user?.id }
          : undefined,
      );
      if (soloChannel && this.#client.user) {
        try {
          webhook = await ensureAppWebhook(soloChannel, this.#client.user.id);
          this.#soloWebhooks.set(soloChannel.id, webhook);
          threadId = soloChannel.id;
          soloRoomKind = 'channel';
        } catch (err) {
          log.warn('单聊独立频道创建 Webhook 失败，删除该频道并降级为子区', {
            alias: member.alias,
            err: String(err),
          });
          await deleteSoloChannel(guild, soloChannel.id, 'fallback to thread').catch(() => {});
          webhook = this.#requireWebhook();
        }
      }
      if (!threadId) {
        threadId = await createSoloThread(channel, member, this.#localNodeName);
        soloRoomKind = 'thread';
      }
    } else if (member.scope === 'collab') {
      const roleName = collabPrefix ? `${collabPrefix}${member.alias}` : member.alias;
      roleId = await createMemberRole(guild, member, { mentionable: true, roleName });
    } else {
      const hideFromPeers = this.#isSameGuildCollab() && (await this.#ownersHaveMentionEveryone());
      roleId = await createMemberRole(guild, member, { mentionable: !hideFromPeers });
    }

    const tempMember: Member = { ...member, roleId, threadId, soloRoomKind };
    const lines = [`📁 \`${member.cwd}\``];
    if (member.task) lines.push(`🎯 任务：${member.task}`);
    if (member.scope === 'collab') {
      const returnHint = member.returnScope === 'solo' ? '「💬 退回单聊」' : '「🏠 退回事务所」';
      lines.push(
        roleId
          ? `🏛️ 已进入议事厅：直接 **Reply** 我或提及 <@&${roleId}> 即可协作；随时可点下方${returnHint}或「🚪 退出群聊」。`
          : `🏛️ 已进入议事厅：直接 **Reply** 我或输入 \`@${member.alias}\` 即可协作；随时可点下方${returnHint}或「🚪 退出群聊」。`,
      );
    } else if (member.scope === 'group') {
      lines.push(
        roleId
          ? `💬 直接 **Reply** 我或提及 <@&${roleId}> 即可下达指令。`
          : `💬 直接 **Reply** 我或输入 \`@${member.alias}\` 即可下达指令。`,
      );
    } else if (soloRoomKind === 'channel') {
      lines.push(
        collabEnabled
          ? '💬 专属单聊频道：直接打字即注入终端，点下方「转群聊」可回主群、「进议事厅」可进入共享议事厅，发 `/end`（或 `结束` / `退下`）可随时收工并清理本频道。'
          : '💬 专属单聊频道：直接打字即注入终端，发 `/group`（或点下方「转群聊」）可回主群，发 `/end`（或 `结束` / `退下`）可随时收工并清理本频道。',
      );
    } else {
      lines.push(
        collabEnabled
          ? '💬 专属单聊子区：直接打字即注入终端，点下方「转群聊」可回主群、「进议事厅」可进入共享议事厅，发 `/end`（或 `结束` / `退下`）可随时收工。（给 Bot 身份组开启「管理频道」权限后将自动升级为独立频道）'
          : '💬 专属单聊子区：直接打字即注入终端，发 `/group` 可回主群，发 `/end`（或 `结束` / `退下`）可随时收工。（给 Bot 身份组开启「管理频道」权限后将自动升级为独立频道）',
      );
    }

    const effectiveNode = member.nodeId || this.#localNodeName;
    const nodeTag = effectiveNode ? ` (${effectiveNode})` : '';
    const title =
      opts?.switchedFrom && member.scope === 'collab'
        ? `🏛️ 已进入议事厅 · ${member.displayName}${nodeTag}`
        : opts?.switchedFrom === 'collab' && member.scope === 'solo'
          ? `💬 已退回专属单聊 · ${member.displayName}${nodeTag}`
          : opts?.switchedFrom && member.scope === 'solo'
            ? `💬 已转入专属单聊 · ${member.displayName}${nodeTag}`
            : opts?.switchedFrom && member.scope === 'group'
              ? `👥 已转回主群 · ${member.displayName}${nodeTag}`
              : member.scope === 'collab'
                ? `🏛️ 加入了议事厅 · ${member.displayName}${nodeTag}`
                : `🟢 加入了作战室 · ${member.displayName}${nodeTag}`;

    const ids = await sendViaWebhook(
      webhook,
      tempMember,
      {
        style: 'system',
        accentColor: member.scope === 'collab' ? 0x58a6ff : 0x3fb950,
        title,
        text: lines.join('\n'),
      },
      [buildDismissRow(tempMember, { collabEnabled })],
      this.#providerIcons,
    );
    return { roleId, threadId, soloRoomKind, joinMessageId: ids[0] };
  }

  async renamePersona(member: Member, oldAlias: string): Promise<string[]> {
    const guild = this.#resolveGuild(member);
    const webhook = await this.#resolveWebhook(member);
    const collabEnabled = this.#hasCollabEnabled();

    if (member.scope === 'solo') {
      if (member.soloRoomKind === 'channel') {
        await renameSoloChannel(guild, member.threadId, member, this.#localNodeName);
      } else {
        await renameSoloThread(guild, member.threadId, member, this.#localNodeName);
      }
    } else {
      const guildPrefix =
        member.scope === 'collab' ? this.#collabAliasPrefixes.get(guild.id) : undefined;
      const roleName = guildPrefix ? `${guildPrefix}${member.alias}` : member.alias;
      await renameMemberRole(guild, member.roleId, roleName);
    }

    if (member.joinMessageId) {
      await webhook
        .editMessage(member.joinMessageId, {
          threadId:
            member.scope === 'solo' && member.soloRoomKind !== 'channel'
              ? member.threadId
              : undefined,
          components: [buildDismissRow(member, { collabEnabled })],
          withComponents: true,
        })
        .catch(() => {});
    }

    const mention = member.scope !== 'solo' && member.roleId ? `（<@&${member.roleId}>）` : '';
    return sendViaWebhook(
      webhook,
      member,
      {
        style: 'system',
        accentColor: 0xa371f7,
        title: '🏷️ 已更名',
        text: `**${oldAlias}** → **${member.alias}**${mention}`,
      },
      undefined,
      this.#providerIcons,
    );
  }

  async dismissPersona(
    member: Member,
    reasonText: string,
  ): Promise<{ roleDeleted: boolean; soloChannelDeleted?: boolean }> {
    const guild = this.#resolveGuild(member);

    if (member.scope === 'solo' && member.soloRoomKind === 'channel') {
      if (member.threadId) this.#soloWebhooks.delete(member.threadId);
      const soloChannelDeleted = await deleteSoloChannel(guild, member.threadId, reasonText);
      return { roleDeleted: true, soloChannelDeleted };
    }

    const webhook = await this.#resolveWebhook(member);
    await clearWebhookMessageComponents(webhook, member);
    try {
      await sendViaWebhook(
        webhook,
        member,
        {
          style: 'system',
          accentColor: 0x6e7681,
          title: member.scope === 'collab' ? '👋 已离开协作群' : '👋 已退出作战室',
          text: reasonText,
        },
        undefined,
        this.#providerIcons,
      );
    } catch (err) {
      log.debug('发送退场提示失败（忽略）', { alias: member.alias, err: String(err) });
    }

    if (member.scope === 'solo') {
      await archiveSoloThread(guild, member.threadId);
      return { roleDeleted: true };
    }
    const roleDeleted = await deleteMemberRole(guild, member.roleId);
    return { roleDeleted };
  }

  async retireOldScopePersona(
    oldMember: Member,
    newMember: Member,
  ): Promise<{ roleDeleted: boolean; soloChannelDeleted?: boolean }> {
    const guild = this.#resolveGuild(oldMember);

    if (oldMember.scope === 'solo' && oldMember.soloRoomKind === 'channel') {
      if (oldMember.threadId) this.#soloWebhooks.delete(oldMember.threadId);
      const soloChannelDeleted = await deleteSoloChannel(
        guild,
        oldMember.threadId,
        `silico switched ${oldMember.alias} solo -> ${newMember.scope}`,
      );
      return { roleDeleted: true, soloChannelDeleted };
    }

    const webhook = await this.#resolveWebhook(oldMember);
    await clearWebhookMessageComponents(webhook, oldMember);
    try {
      const noticeMsg =
        newMember.scope === 'collab'
          ? {
              style: 'system' as const,
              accentColor: 0x58a6ff,
              title: '🏛️ 已进入议事厅',
              text: `已移至共享议事厅${newMember.collabChannelId || this.#collabChannel ? ` <#${newMember.collabChannelId ?? this.#collabChannel!.id}>` : ''}。`,
            }
          : oldMember.scope === 'collab'
            ? newMember.scope === 'solo'
              ? {
                  style: 'system' as const,
                  accentColor: 0x6e7681,
                  title: '👋 已离开议事厅',
                  text: `已离开共享协作群。`,
                }
              : {
                  style: 'system' as const,
                  accentColor: 0x6e7681,
                  title: '🏠 已退回私人事务所',
                  text: `已离开议事厅。`,
                }
            : oldMember.scope === 'group'
              ? {
                  style: 'system' as const,
                  accentColor: 0x58a6ff,
                  title: '💬 已转入专属单聊',
                  text: `已移至专属单聊${newMember.threadId ? ` <#${newMember.threadId}>` : ''}，点击频道链接直接继续对话。`,
                }
              : {
                  style: 'system' as const,
                  accentColor: 0x58a6ff,
                  title: '👥 已转回主群',
                  text: `已移回主群 <#${this.#opts.channelId}>，本子区即将归档。`,
                };
      await sendViaWebhook(webhook, oldMember, noticeMsg, undefined, this.#providerIcons);
    } catch (err) {
      log.debug('发送房间切换提示失败（忽略）', { alias: oldMember.alias, err: String(err) });
    }

    if (oldMember.scope === 'solo') {
      await archiveSoloThread(guild, oldMember.threadId);
      return { roleDeleted: true };
    }
    const roleDeleted = await deleteMemberRole(guild, oldMember.roleId);
    return { roleDeleted };
  }

  async #resolveOwnerProfile(): Promise<WebhookOwnerProfile | undefined> {
    const ownerId = this.#opts.allowedUsers[0];
    if (!ownerId) return undefined;
    const now = Date.now();
    if (this.#ownerProfile && now - this.#ownerProfileFetchedAt < 600_000) {
      return this.#ownerProfile;
    }
    try {
      if (this.#guild) {
        const gm = await this.#guild.members.fetch(ownerId);
        this.#ownerProfile = {
          name: gm.displayName,
          avatarUrl: gm.displayAvatarURL({ extension: 'png', size: 256 }),
        };
        this.#ownerProfileFetchedAt = now;
        return this.#ownerProfile;
      }
    } catch {
      /* 降级到 client.users.fetch */
    }
    try {
      const u = await this.#client.users.fetch(ownerId);
      this.#ownerProfile = {
        name: u.displayName || u.username,
        avatarUrl: u.displayAvatarURL({ extension: 'png', size: 256 }),
      };
      this.#ownerProfileFetchedAt = now;
      return this.#ownerProfile;
    } catch {
      return this.#ownerProfile;
    }
  }

  async postAs(member: Member, msg: OutboundMessage): Promise<string[]> {
    const webhook = await this.#resolveWebhook(member);
    const guildId =
      member.scope === 'collab'
        ? (member.collabGuildId ?? this.#collabGuild?.id ?? this.#opts.guildId)
        : this.#opts.guildId;
    const ownerProfile = msg.style === 'user_echo' ? await this.#resolveOwnerProfile() : undefined;
    return sendViaWebhook(
      webhook,
      member,
      msg,
      undefined,
      this.#providerIcons,
      guildId,
      ownerProfile,
      this.#hasCollabEnabled(),
    );
  }

  async editAs(member: Member, messageId: string, msg: OutboundMessage): Promise<boolean> {
    const webhook = await this.#resolveWebhook(member);
    const guildId =
      member.scope === 'collab'
        ? (member.collabGuildId ?? this.#collabGuild?.id ?? this.#opts.guildId)
        : this.#opts.guildId;
    return editViaWebhook(
      webhook,
      member,
      messageId,
      msg,
      this.#providerIcons,
      guildId,
      this.#hasCollabEnabled(),
    );
  }

  async deleteAs(member: Member, messageId: string): Promise<boolean> {
    const webhook = await this.#resolveWebhook(member);
    return deleteViaWebhook(webhook, member, messageId);
  }

  async react(targetChannelOrThreadId: string, messageId: string, emoji: string): Promise<void> {
    try {
      const ch = await this.#client.channels.fetch(targetChannelOrThreadId);
      if (!ch || !ch.isTextBased()) return;
      const msg = await ch.messages.fetch(messageId);
      await msg.react(emoji);
    } catch (err) {
      log.debug('贴 reaction 失败（忽略）', { messageId, emoji, err: String(err) });
    }
  }

  async unreact(targetChannelOrThreadId: string, messageId: string, emoji: string): Promise<void> {
    try {
      const botId = this.#client.user?.id;
      if (!botId) return;
      const ch = await this.#client.channels.fetch(targetChannelOrThreadId);
      if (!ch || !ch.isTextBased()) return;
      const msg = await ch.messages.fetch(messageId);
      await msg.reactions.resolve(emoji)?.users.remove(botId);
    } catch (err) {
      log.debug('移除自身 reaction 失败（忽略）', { messageId, emoji, err: String(err) });
    }
  }

  async replyNotice(targetChannelOrThreadId: string, messageId: string, text: string): Promise<void> {
    try {
      const ch = await this.#client.channels.fetch(targetChannelOrThreadId);
      if (!ch || !ch.isTextBased() || !('send' in ch)) return;
      await ch.send({
        content: text,
        reply: { messageReference: messageId, failIfNotExists: false },
      });
    } catch (err) {
      log.warn('回复提示失败', { messageId, err: String(err) });
    }
  }

  async sendDm(args: {
    channelId?: string;
    userId?: string;
    text: string;
    replyToMessageId?: string;
  }): Promise<string[]> {
    const cleaned = cleanDiscordMarkdown(args.text);
    const chunks = splitDiscordMessage(cleaned, 1950);
    if (!chunks.length) return [];

    let dmChannel: { send: (opts: unknown) => Promise<{ id: string }> } | null = null;
    if (args.channelId) {
      const fetched = await this.#client.channels.fetch(args.channelId).catch(() => null);
      if (fetched && fetched.isTextBased() && 'send' in fetched) {
        dmChannel = fetched as unknown as { send: (opts: unknown) => Promise<{ id: string }> };
      }
    }
    if (!dmChannel && args.userId) {
      const user = await this.#client.users.fetch(args.userId).catch(() => null);
      if (user) {
        const created = await user.createDM().catch(() => null);
        if (created) {
          dmChannel = created as unknown as { send: (opts: unknown) => Promise<{ id: string }> };
        }
      }
    }
    if (!dmChannel) {
      log.warn('无法定位 DM 频道，跳过发送私信', {
        channelId: args.channelId,
        userId: args.userId,
      });
      return [];
    }

    const sentIds: string[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      try {
        const sent = await dmChannel.send({
          content: chunk,
          ...(i === 0 && args.replyToMessageId
            ? { reply: { messageReference: args.replyToMessageId, failIfNotExists: false } }
            : {}),
        });
        sentIds.push(sent.id);
      } catch (err) {
        log.warn('发送 DM 失败', {
          channelId: args.channelId,
          userId: args.userId,
          err: String(err),
        });
        break;
      }
    }
    return sentIds;
  }

  async findDmRecipients(query: string): Promise<DmRecipientLookupResult> {
    const clean = query.trim().replace(/^@/, '');
    if (!clean) return { matches: [] };
    const myBotId = this.#client.user?.id;

    if (/^\d{17,20}$/.test(clean)) {
      const user = await this.#client.users.fetch(clean).catch(() => null);
      if (!user || user.id === myBotId) return { matches: [] };
      if (user.bot) {
        return { matches: [], matchedBotName: user.displayName || user.username };
      }
      return {
        matches: [
          {
            userId: user.id,
            displayName: user.displayName || user.username,
            username: user.username,
            source: 'guild',
          },
        ],
      };
    }

    const lower = clean.toLowerCase();
    const guilds: Guild[] = [];
    const seenGuildIds = new Set<string>();
    if (this.#collabGuild) {
      guilds.push(this.#collabGuild);
      seenGuildIds.add(this.#collabGuild.id);
    }
    for (const g of this.#client.guilds.cache.values()) {
      if (!seenGuildIds.has(g.id)) {
        guilds.push(g);
        seenGuildIds.add(g.id);
      }
    }

    const byUserId = new Map<string, DmRecipientCandidate>();
    let matchedBotName: string | undefined;

    for (const guild of guilds) {
      const pool = new Map(guild.members.cache);
      const searched = await guild.members.search({ query: clean, limit: 10 }).catch(() => null);
      if (searched) {
        for (const [id, gm] of searched) pool.set(id, gm);
      }

      for (const gm of pool.values()) {
        if (gm.id === myBotId) continue;
        const names = [gm.displayName, gm.user.globalName, gm.user.username]
          .filter((n): n is string => Boolean(n))
          .map((n) => n.toLowerCase());
        const matched = names.some((n) => n.includes(lower));
        if (!matched) continue;

        if (gm.user.bot) {
          if (!matchedBotName) matchedBotName = gm.displayName || gm.user.username;
          continue;
        }
        if (this.#allowedUsers.has(gm.id)) continue;
        if (!byUserId.has(gm.id)) {
          byUserId.set(gm.id, {
            userId: gm.id,
            displayName: gm.displayName || gm.user.globalName || gm.user.username,
            username: gm.user.username,
            guildName: guild.name,
            source: 'guild',
          });
        }
      }
    }

    const rank = (c: DmRecipientCandidate): number => {
      const dn = c.displayName.toLowerCase();
      const un = c.username.toLowerCase();
      if (dn === lower || un === lower) return 0;
      if (dn.startsWith(lower) || un.startsWith(lower)) return 1;
      return 2;
    };
    const matches = [...byUserId.values()].sort((a, b) => rank(a) - rank(b));
    return { matches, ...(matchedBotName ? { matchedBotName } : {}) };
  }

  async postDmGateCard(payload: DmGateCardPayload): Promise<string | undefined> {
    const ch = this.#channel;
    if (!ch) return undefined;
    try {
      const sent = await ch.send(buildDmGateCard(payload));
      return sent.id;
    } catch (err) {
      log.warn('发送 DM 访客门卫卡失败', String(err));
      return undefined;
    }
  }

  async updateDmGateCard(messageId: string, payload: DmGateCardPayload): Promise<void> {
    const ch = this.#channel;
    if (!ch) return;
    try {
      const msg = await ch.messages.fetch(messageId);
      await msg.edit(buildDmGateCard(payload));
    } catch (err) {
      log.debug('更新 DM 访客门卫卡失败（忽略）', String(err));
    }
  }

  async postDmDraftCard(payload: DmDraftCardPayload): Promise<string | undefined> {
    const ch = this.#channel;
    if (!ch) return undefined;
    try {
      const sent = await ch.send(buildDmDraftCard(payload));
      return sent.id;
    } catch (err) {
      log.warn('发送 DM 草稿审批卡失败', String(err));
      return undefined;
    }
  }

  async updateDmDraftCard(messageId: string, payload: DmDraftCardPayload): Promise<void> {
    const ch = this.#channel;
    if (!ch) return;
    try {
      const msg = await ch.messages.fetch(messageId);
      await msg.edit(buildDmDraftCard(payload));
    } catch (err) {
      log.debug('更新 DM 草稿审批卡失败（忽略）', String(err));
    }
  }

  async syncSoloRoomName(member: Member): Promise<void> {
    if (member.scope !== 'solo' || !member.threadId) return;
    const guild = this.#requireGuild();
    if (member.soloRoomKind === 'channel') {
      await renameSoloChannel(guild, member.threadId, member, this.#localNodeName);
    } else {
      await renameSoloThread(guild, member.threadId, member, this.#localNodeName);
    }
  }

  async cleanupOrphanRoles(
    activeRoleIds: Set<string>,
    knownRoleIds: Set<string>,
  ): Promise<string[]> {
    const guilds: Guild[] = [this.#requireGuild()];
    const seen = new Set<string>([guilds[0]!.id]);
    for (const g of this.#collabGuilds.values()) {
      if (!seen.has(g.id)) {
        guilds.push(g);
        seen.add(g.id);
      }
    }
    return cleanupOrphanGuildRoles(guilds, activeRoleIds, knownRoleIds);
  }

  async cleanupOrphanSoloChannels(
    activeChannelIds: Set<string>,
    knownChannelIds: Set<string>,
  ): Promise<string[]> {
    const guild = this.#requireGuild();
    return cleanupOrphanSoloChannels(guild, activeChannelIds, knownChannelIds);
  }

  async syncAvatarAssets(files: AvatarAssetFile[]): Promise<string[]> {
    return syncDiscordAvatarAssets(this.#client, files);
  }

  async syncAvatarAssetEntries(files: AvatarAssetFile[]): Promise<SyncedAvatarAsset[]> {
    return syncDiscordAvatarAssetEntries(this.#client, files);
  }

  getConnectionHealth(): { status: string; pingMs?: number } {
    const rawStatus = this.#client.ws.status;
    const statusName = typeof Status[rawStatus] === 'string' ? Status[rawStatus].toLowerCase() : String(rawStatus);
    const ping = this.#client.ws.ping;
    return {
      status: statusName,
      ...(Number.isFinite(ping) && ping >= 0 ? { pingMs: Math.round(ping) } : {}),
    };
  }

  #collectMentionNames(msg: Message): { roles: Record<string, string>; users: Record<string, string> } {
    const roles: Record<string, string> = {};
    const users: Record<string, string> = {};
    for (const [id, r] of msg.mentions.roles) {
      roles[id] = r.name;
    }
    if (msg.guild) {
      for (const [id, r] of msg.guild.roles.cache) {
        if (!roles[id]) roles[id] = r.name;
      }
    }
    for (const [id, u] of msg.mentions.users) {
      const gm = msg.guild?.members.cache.get(id);
      users[id] = gm?.displayName || u.displayName || u.username;
    }
    return { roles, users };
  }

  async #onMessageUpdate(
    oldMsg: Message | import('discord.js').PartialMessage,
    newMsg: Message | import('discord.js').PartialMessage,
  ): Promise<void> {
    if (!this.#handlers?.onMessageEdit) return;
    const resolved = newMsg.partial ? await newMsg.fetch().catch(() => null) : newMsg;
    if (!resolved) return;
    if (
      resolved.author.id === this.#client.user?.id ||
      this.#isOwnWebhookId(resolved.webhookId) ||
      resolved.author.bot
    ) {
      return;
    }
    if (!oldMsg.partial && oldMsg.content === resolved.content) return;
    await this.#handlers.onMessageEdit({
      userId: resolved.author.id,
      channelId: resolved.channelId,
      messageId: resolved.id,
      text: resolved.content ?? '',
      mentionNames: this.#collectMentionNames(resolved),
    });
  }

  async #onMessage(msg: Message): Promise<void> {
    if (!this.#handlers) return;
    // 永远忽略自己 Bot 及自己名下的任何 Webhook，杜绝自循环
    if (msg.author.id === this.#client.user?.id || this.#isOwnWebhookId(msg.webhookId)) {
      return;
    }

    // Bot 私信（DM）：无 guildId，交由 DM 接待代理人管线处理
    if (!msg.guildId) {
      if (msg.author.bot) return;
      const rawText = (msg.content ?? '').trim();
      const attachments: InboundAttachment[] = [];
      for (const att of msg.attachments.values()) {
        const contentType = att.contentType ?? undefined;
        const localPath = await downloadAttachment(this.#opts.homeDir, att.url, att.name);
        attachments.push({
          name: att.name,
          url: att.url,
          contentType,
          isImage: isImageFile(att.name, contentType),
          localPath,
        });
      }
      if (!rawText && !attachments.length) return;
      await this.#handlers.onDmMessage?.({
        userId: msg.author.id,
        displayName: msg.author.displayName || msg.author.username,
        username: msg.author.username,
        channelId: msg.channelId,
        messageId: msg.id,
        text: rawText,
        attachments,
      });
      return;
    }

    const isCollabChannel = this.#isCollabChannelId(msg.channelId);
    if (isCollabChannel) {
      const isOwner = !msg.author.bot && !msg.webhookId && this.#allowedUsers.has(msg.author.id);
      const mentionNames = this.#collectMentionNames(msg);
      const senderPeer = isOwner ? undefined : await this.#resolveExternalPeer(msg);
      const rawText = isOwner
        ? (msg.content ?? '')
        : extractExternalCollabText(
            msg.content ?? '',
            msg.embeds.map((e) => ({
              authorName: e.author?.name ?? undefined,
              title: e.title ?? undefined,
              description: e.description ?? undefined,
            })),
          );

      const attachments: InboundAttachment[] = [];
      for (const att of msg.attachments.values()) {
        const contentType = att.contentType ?? undefined;
        const localPath = await downloadAttachment(this.#opts.homeDir, att.url, att.name);
        attachments.push({
          name: att.name,
          url: att.url,
          contentType,
          isImage: isImageFile(att.name, contentType),
          localPath,
        });
      }

      if (!rawText && !attachments.length) return;

      await this.#handlers.onUserMessage({
        userId: msg.author.id,
        channelId: msg.channelId,
        isCollab: true,
        guildId: msg.guildId ?? this.#collabGuild?.id,
        senderPeer,
        mentionNames,
        messageId: msg.id,
        replyToMessageId: msg.reference?.messageId ?? undefined,
        mentionedRoleIds: [...msg.mentions.roles.keys()],
        text: rawText,
        attachments,
      });
      return;
    }

    if (msg.author.bot || msg.webhookId) return;

    const isMainChannel = msg.channelId === this.#opts.channelId;
    const isChildThread = msg.channel.isThread() && msg.channel.parentId === this.#opts.channelId;
    const isSoloChannel =
      !isMainChannel &&
      !isChildThread &&
      this.#handlers
        .listActiveMembers()
        .some((m) => m.scope === 'solo' && m.soloRoomKind === 'channel' && m.threadId === msg.channelId);
    if (!isMainChannel && !isChildThread && !isSoloChannel) return;

    const attachments: InboundAttachment[] = [];
    for (const att of msg.attachments.values()) {
      const contentType = att.contentType ?? undefined;
      const localPath = await downloadAttachment(this.#opts.homeDir, att.url, att.name);
      attachments.push({
        name: att.name,
        url: att.url,
        contentType,
        isImage: isImageFile(att.name, contentType),
        localPath,
      });
    }

    // 如果当前消息本身没带附件，但 Reply 了一条带图消息（如先发图再 Reply @小弟 看下这张图），顺手把引用消息的图一起带过去
    if (!attachments.length && msg.reference?.messageId) {
      try {
        const refMsg = await msg.fetchReference();
        if (refMsg.attachments.size) {
          for (const att of refMsg.attachments.values()) {
            const contentType = att.contentType ?? undefined;
            if (!isImageFile(att.name, contentType)) continue;
            const localPath = await downloadAttachment(this.#opts.homeDir, att.url, att.name);
            attachments.push({
              name: att.name,
              url: att.url,
              contentType,
              isImage: true,
              localPath,
            });
          }
        }
      } catch {
        /* 原消息可能已删除，忽略 */
      }
    }

    await this.#handlers.onUserMessage({
      userId: msg.author.id,
      channelId: isSoloChannel ? msg.channelId : this.#opts.channelId,
      threadId: isChildThread || isSoloChannel ? msg.channelId : undefined,
      guildId: this.#opts.guildId,
      mentionNames: this.#collectMentionNames(msg),
      messageId: msg.id,
      replyToMessageId: msg.reference?.messageId ?? undefined,
      mentionedRoleIds: [...msg.mentions.roles.keys()],
      text: msg.content ?? '',
      attachments,
    });
  }

  #trackEphemeralPanel(
    messageId: string,
    interaction:
      | import('discord.js').ChatInputCommandInteraction
      | import('discord.js').ButtonInteraction
      | import('discord.js').ModalSubmitInteraction,
    isV2: boolean,
  ): void {
    this.#ephemeralPanels.set(messageId, { interaction, isV2 });
    if (this.#ephemeralPanels.size > 60) {
      const oldest = this.#ephemeralPanels.keys().next().value;
      if (oldest) this.#ephemeralPanels.delete(oldest);
    }
  }

  #overlayLiveMembers(panes: DiscoveredPane[]): DiscoveredPane[] {
    if (!this.#handlers) return panes;
    const byPane = new Map(
      this.#handlers.listActiveMembers().map((m) => [paneStorageKey(m.paneId, m.nodeId), m]),
    );
    return panes
      .map((p) => {
        const m = byPane.get(paneStorageKey(p.paneId, p.nodeId));
        return {
          ...p,
          alreadyJoined: Boolean(m),
          memberId: m?.id,
          memberAlias: m?.alias,
          memberScope: m?.scope,
        };
      })
      .sort((a, b) => {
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

  #getFreshCachePanes(): DiscoveredPane[] | null {
    if (!this.#cachedPanes) return null;
    if (Date.now() - this.#cachedPanes.at > 60_000) return null;
    return this.#overlayLiveMembers(this.#cachedPanes.panes);
  }

  async #fetchAndCachePanes(): Promise<DiscoveredPane[]> {
    const panes = await this.#handlers!.listDiscoverablePanes();
    this.#cachedPanes = { panes, at: Date.now() };
    return panes;
  }

  #getFreshCacheTmuxPanes(): TmuxPaneView[] | null {
    if (!this.#cachedTmuxPanes) return null;
    if (Date.now() - this.#cachedTmuxPanes.at > 60_000) return null;
    return this.#cachedTmuxPanes.panes;
  }

  async #fetchAndCacheTmuxPanes(): Promise<TmuxPaneView[]> {
    const panes = (await this.#handlers!.listTmuxPanes?.('all')) ?? [];
    this.#cachedTmuxPanes = { panes, at: Date.now() };
    return panes;
  }

  #resolveNodeLabel(nodeKey: string): string {
    const nodes = this.#handlers?.listClusterNodes?.() ?? [];
    if (nodeKey === 'local') {
      return nodes.find((n) => n.local)?.nodeId ?? '本机';
    }
    return nodeKey;
  }

  async #fetchAndCachePeek(paneRef: string): Promise<PaneContextPreview | null> {
    const { paneId, nodeId } = parsePaneRef(paneRef);
    const cacheKey = encodePaneRef(paneId, nodeId);
    const preview = await this.#handlers!.peekPaneContext(paneId, nodeId);
    if (preview) {
      const now = Date.now();
      this.#cachedPeeks.delete(cacheKey);
      this.#cachedPeeks.set(cacheKey, { preview, at: now });
      for (const [k, v] of this.#cachedPeeks.entries()) {
        if (now - v.at > 60_000 || this.#cachedPeeks.size > 30) {
          this.#cachedPeeks.delete(k);
        }
      }
    } else {
      this.#cachedPeeks.delete(cacheKey);
    }
    return preview;
  }

  async #onReaction(
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser,
    added: boolean,
  ): Promise<void> {
    if (!this.#handlers?.onReaction) return;
    if (user.bot || user.id === this.#client.user?.id) return;
    if (!this.#allowedUsers.has(user.id)) return;

    const emoji = reaction.emoji.name ?? '';
    if (!emoji) return;

    await this.#handlers.onReaction({
      userId: user.id,
      channelId: reaction.message.channelId,
      messageId: reaction.message.id,
      emoji,
      added,
    });
  }

  async #onInteraction(interaction: import('discord.js').Interaction): Promise<void> {
    if (!this.#handlers) return;

    if (interaction.isAutocomplete()) {
      if (!this.#allowedUsers.has(interaction.user.id)) {
        await interaction.respond([]).catch(() => {});
        return;
      }
      await handleAutocomplete(interaction, this.#handlers).catch((err) =>
        log.warn('Autocomplete 处理失败', String(err)),
      );
      return;
    }

    if (!this.#allowedUsers.has(interaction.user.id)) {
      if (interaction.isRepliable()) {
        await interaction
          .reply({ content: '⛔ 仅允许白名单里的碳基老大操作。', flags: MessageFlags.Ephemeral })
          .catch(() => {});
      }
      return;
    }

    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === 'agents') {
        const prev = this.#lastAgentsPanel.get(interaction.user.id);
        if (prev) {
          void prev.interaction.deleteReply().catch(() => {});
        }
        this.#lastAgentsPanel.set(interaction.user.id, { interaction, filter: 'all', page: 1 });
        const wrappedHandlers: TransportHandlers = {
          ...this.#handlers,
          listDiscoverablePanes: () => this.#fetchAndCachePanes(),
        };
        await handleSlashCommand(interaction, wrappedHandlers, {
          clearMessages: (args) => this.#clearChannelMessages(args),
          providerIcons: this.#providerIcons,
          mainGuildId: this.#opts.guildId,
          mainChannelId: this.#opts.channelId,
          collabEnabled: this.#hasCollabEnabled(),
          collabChannelId:
            (interaction.guildId
              ? this.#boundCollabChannelByGuild.get(interaction.guildId)
              : undefined) ?? this.#collabChannel?.id,
          collabGuildIds: new Set(this.#collabGuilds.keys()),
          onPanelSent: (msgId, isV2) => this.#trackEphemeralPanel(msgId, interaction, isV2),
        }).catch(async (err) => {
          log.error('Slash Command 执行失败', err);
          const text = `❌ 执行失败：${err instanceof Error ? err.message : String(err)}`;
          if (interaction.deferred || interaction.replied) {
            await interaction.editReply(text).catch(() => {});
          } else {
            await interaction
              .reply({ content: text, flags: MessageFlags.Ephemeral })
              .catch(() => {});
          }
        });
        return;
      }
      if (interaction.commandName === 'tmux' && interaction.options.getSubcommand(false) === 'list') {
        const prev = this.#lastTmuxPanel.get(interaction.user.id);
        if (prev) {
          void prev.interaction.deleteReply().catch(() => {});
        }
        const nodeOpt = interaction.options.getString('node') ?? undefined;
        const initFilter = nodeOpt && nodeOpt !== 'all' ? `${nodeOpt}|all` : 'local|all';
        this.#lastTmuxPanel.set(interaction.user.id, { interaction, filter: initFilter, page: 1 });
        const wrappedHandlers: TransportHandlers = {
          ...this.#handlers,
          listTmuxPanes: () => this.#fetchAndCacheTmuxPanes(),
        };
        await handleSlashCommand(interaction, wrappedHandlers, {
          clearMessages: (args) => this.#clearChannelMessages(args),
          providerIcons: this.#providerIcons,
          mainGuildId: this.#opts.guildId,
          mainChannelId: this.#opts.channelId,
          collabEnabled: this.#hasCollabEnabled(),
          collabChannelId:
            (interaction.guildId
              ? this.#boundCollabChannelByGuild.get(interaction.guildId)
              : undefined) ?? this.#collabChannel?.id,
          collabGuildIds: new Set(this.#collabGuilds.keys()),
          onPanelSent: (msgId, isV2) => this.#trackEphemeralPanel(msgId, interaction, isV2),
        }).catch(async (err) => {
          log.error('Slash Command 执行失败', err);
          const text = `❌ 执行失败：${err instanceof Error ? err.message : String(err)}`;
          if (interaction.deferred || interaction.replied) {
            await interaction.editReply(text).catch(() => {});
          } else {
            await interaction
              .reply({ content: text, flags: MessageFlags.Ephemeral })
              .catch(() => {});
          }
        });
        return;
      }
      if (interaction.commandName === 'mode') {
        const prev = this.#lastModePanel.get(interaction.user.id);
        if (prev) {
          void prev.deleteReply().catch(() => {});
        }
        this.#lastModePanel.set(interaction.user.id, interaction);
      }
      if (interaction.commandName === 'keys' && !interaction.options.getString('key')) {
        this.#stopKeysLiveRefresh(interaction.user.id);
        const prev = this.#lastKeysPanel.get(interaction.user.id);
        if (prev) {
          void prev.interaction.deleteReply().catch(() => {});
        }
        const members = this.#handlers.listActiveMembers();
        const explicitTarget = interaction.options.getString('target') ?? undefined;
        const roomSolo = members.find((m) => m.scope === 'solo' && m.threadId === interaction.channelId);
        const matched = explicitTarget
          ? members.find(
              (m) =>
                m.alias.toLowerCase() === explicitTarget.toLowerCase() ||
                m.paneId === explicitTarget ||
                encodePaneRef(m.paneId, m.nodeId) === explicitTarget ||
                m.id === explicitTarget,
            )
          : (roomSolo ?? members[0]);
        if (matched) {
          this.#lastKeysPanel.set(interaction.user.id, {
            interaction,
            memberId: matched.id,
            showScreen: false,
            hideMemberSwitcher: Boolean(roomSolo && !explicitTarget),
          });
        }
      }
      if (interaction.commandName === 'collab' && interaction.options.getSubcommand(false) === 'trust') {
        const prev = this.#lastCollabTrustPanel.get(interaction.user.id);
        if (prev) {
          void prev.deleteReply().catch(() => {});
        }
        this.#lastCollabTrustPanel.set(interaction.user.id, interaction);
      }
      await handleSlashCommand(interaction, this.#handlers, {
        clearMessages: (args) => this.#clearChannelMessages(args),
        providerIcons: this.#providerIcons,
        mainGuildId: this.#opts.guildId,
        mainChannelId: this.#opts.channelId,
        collabEnabled: this.#hasCollabEnabled(),
        collabChannelId:
          (interaction.guildId
            ? this.#boundCollabChannelByGuild.get(interaction.guildId)
            : undefined) ?? this.#collabChannel?.id,
        collabGuildIds: new Set(this.#collabGuilds.keys()),
        onPanelSent: (msgId, isV2) => this.#trackEphemeralPanel(msgId, interaction, isV2),
      }).catch(async (err) => {
        log.error('Slash Command 执行失败', err);
        const text = `❌ 执行失败：${err instanceof Error ? err.message : String(err)}`;
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply(text).catch(() => {});
        } else {
          await interaction
            .reply({ content: text, flags: MessageFlags.Ephemeral })
            .catch(() => {});
        }
      });
      return;
    }

    // DM 访客门卫卡按钮（仅白名单老大可点）
    if (interaction.isButton() && interaction.customId.startsWith(DM_GATE_PREFIX)) {
      const rest = interaction.customId.slice(DM_GATE_PREFIX.length);
      const sep = rest.indexOf(':');
      const action = (sep >= 0 ? rest.slice(0, sep) : rest) as DmGateAction;
      const gateId = sep >= 0 ? rest.slice(sep + 1) : '';
      let acked = false;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        acked = true;
      } catch (err) {
        log.warn('DM 门卫按钮 deferReply 超时，仍继续处理', String(err));
      }
      const res = await this.#handlers.onDmGateAction?.({ gateId, action });
      if (acked) {
        await interaction.editReply(res?.notice || '⚠️ 该访客请求已处理或已过期。').catch(() => {});
      }
      return;
    }

    // DM 回复草稿审批卡按钮：[✅ 发出] / [✏️ 改两句再发] / [✋ 取消]
    if (interaction.isButton() && interaction.customId.startsWith(DM_DRAFT_PREFIX)) {
      const rest = interaction.customId.slice(DM_DRAFT_PREFIX.length);
      const sep = rest.indexOf(':');
      const action = (sep >= 0 ? rest.slice(0, sep) : rest) as DmDraftAction;
      const draftId = sep >= 0 ? rest.slice(sep + 1) : '';
      if (action === 'edit') {
        const draft = this.#handlers.getPendingDmDraft?.(draftId);
        if (!draft || draft.status !== 'pending') {
          await interaction
            .reply({ content: '⚠️ 该草稿已处理或已过期。', flags: MessageFlags.Ephemeral })
            .catch(() => {});
          return;
        }
        await interaction
          .showModal(buildDmDraftEditModal(draftId, draft.draftText))
          .catch((err) => log.warn('弹出 DM 草稿编辑框失败', String(err)));
        return;
      }
      let acked = false;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        acked = true;
      } catch (err) {
        log.warn('DM 草稿按钮 deferReply 超时，仍继续处理', String(err));
      }
      const res = await this.#handlers.onDmDraftAction?.({ draftId, action });
      if (acked) {
        await interaction.editReply(res?.notice || '⚠️ 该草稿已处理或已过期。').catch(() => {});
      }
      return;
    }

    // DM 回复草稿编辑 Modal 提交
    if (interaction.isModalSubmit() && interaction.customId.startsWith(DM_DRAFT_MODAL_PREFIX)) {
      const draftId = interaction.customId.slice(DM_DRAFT_MODAL_PREFIX.length);
      const editedText = interaction.fields.getTextInputValue('text').trim();
      let acked = false;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        acked = true;
      } catch (err) {
        log.warn('DM 草稿弹窗 deferReply 超时，仍继续发送', String(err));
      }
      const res = await this.#handlers.onDmDraftAction?.({
        draftId,
        action: 'edit',
        editedText,
      });
      if (acked) {
        await interaction.editReply(res?.notice || '⚠️ 该草稿已处理或已过期。').catch(() => {});
      }
      return;
    }

    // /dm status 配置管理面板按钮
    if (interaction.isButton() && interaction.customId.startsWith(DM_CFG_PREFIX)) {
      const rest = interaction.customId.slice(DM_CFG_PREFIX.length);
      const sep = rest.indexOf(':');
      const action = (sep >= 0 ? rest.slice(0, sep) : rest) as DmConfigAction;
      const guestUserId = sep >= 0 ? rest.slice(sep + 1) : undefined;
      try {
        await interaction.deferUpdate();
        const res = await this.#handlers.onDmConfigAction?.({ action, guestUserId });
        if (res) {
          await interaction.editReply(buildDmStatusPanel(res.snapshot, res.notice));
        }
      } catch (err) {
        log.warn('更新 /dm 配置面板失败', String(err));
      }
      return;
    }

    // 协作群外部消息待确认卡片按钮（仅白名单老大可点）
    if (interaction.isButton() && interaction.customId.startsWith(COLLAB_CONFIRM_PREFIX)) {
      const rest = interaction.customId.slice(COLLAB_CONFIRM_PREFIX.length);
      const sep = rest.indexOf(':');
      const action = (sep >= 0 ? rest.slice(0, sep) : rest) as CollabConfirmAction;
      const confirmId = sep >= 0 ? rest.slice(sep + 1) : '';
      try {
        await interaction.deferUpdate();
        const res = await this.#handlers.onCollabConfirmAction?.({ confirmId, action });
        const deleted = await interaction.message
          .delete()
          .then(() => true)
          .catch(() => false);
        if (!deleted) {
          await interaction
            .editReply({
              content: res?.notice || '✅ 已处理。',
              embeds: [],
              components: [],
            })
            .catch(() => {});
        } else if (res?.notice) {
          await interaction
            .followUp({ content: res.notice, flags: MessageFlags.Ephemeral })
            .catch(() => {});
        }
      } catch (err) {
        log.warn('处理协作确认按钮失败', String(err));
      }
      return;
    }

    // /collab trust 面板按钮（切自动/每次确认、撤销信任、解除忽略、设熔断轮数、切未信任策略、重置/清理）
    if (interaction.isButton() && interaction.customId.startsWith(COLLAB_TRUST_BTN_PREFIX)) {
      const rest = interaction.customId.slice(COLLAB_TRUST_BTN_PREFIX.length);
      try {
        await interaction.deferUpdate();
        let res: Awaited<ReturnType<NonNullable<TransportHandlers['onCollabTrustAction']>>> | undefined;
        if (rest.startsWith('mode:')) {
          res = await this.#handlers.onCollabTrustAction?.({
            action: 'toggle_mode',
            peerId: rest.slice(5),
          });
        } else if (rest.startsWith('rm:')) {
          res = await this.#handlers.onCollabTrustAction?.({
            action: 'remove',
            peerId: rest.slice(3),
          });
        } else if (rest.startsWith('unblock:')) {
          res = await this.#handlers.onCollabTrustAction?.({
            action: 'unblock',
            peerId: rest.slice(8),
          });
        } else if (rest.startsWith('hops:')) {
          res = await this.#handlers.onCollabTrustAction?.({
            action: 'set_hops',
            hops: Number(rest.slice(5)),
          });
        } else if (rest === 'unk') {
          res = await this.#handlers.onCollabTrustAction?.({ action: 'toggle_unknown' });
        } else if (rest === 'reset') {
          res = await this.#handlers.onCollabTrustAction?.({ action: 'reset_hops' });
        } else if (rest === 'clear') {
          res = await this.#handlers.onCollabTrustAction?.({ action: 'clear_confirms' });
        } else if (rest === 'unbind') {
          const u = await this.#handlers.onCollabUnbind?.();
          if (u?.snapshot) {
            res = { ok: u.ok, notice: u.notice, snapshot: u.snapshot };
          }
        }
        if (res) {
          await interaction.editReply(
            buildCollabTrustPanel(res.snapshot, { statusNote: res.notice }),
          );
        }
      } catch (err) {
        log.warn('更新 /collab trust 面板失败', String(err));
      }
      return;
    }

    // /collab trust 原生用户/机器人下拉选择器（自动识别 user vs bot）
    if (interaction.isUserSelectMenu() && interaction.customId === COLLAB_TRUST_SELECT_ID) {
      try {
        await interaction.deferUpdate();
        const myBotId = this.#client.user?.id;
        const peers = [...interaction.users.values()]
          .filter((u) => u.id !== myBotId && !this.#allowedUsers.has(u.id))
          .map((u) => {
            const gm = interaction.guild?.members.cache.get(u.id);
            const label = gm?.displayName || u.displayName || u.username;
            return {
              id: `${u.bot ? 'bot' : 'user'}:${u.id}`,
              kind: (u.bot ? 'bot' : 'user') as 'bot' | 'user',
              discordId: u.id,
              label,
            };
          });
        const res = await this.#handlers.onCollabTrustAdd?.(peers);
        if (res) {
          await interaction.editReply(
            buildCollabTrustPanel(res.snapshot, { statusNote: res.notice }),
          );
        }
      } catch (err) {
        log.warn('添加协作信任对象失败', String(err));
      }
      return;
    }

    // 交互提问卡片：弹出原生 Modal 表单（所有题目在客户端本地一次选完，提交时只发 1 次请求）
    if (interaction.isButton() && interaction.customId.startsWith(ASK_FORM_PREFIX)) {
      const askId = interaction.customId.slice(ASK_FORM_PREFIX.length);
      const prompt = this.#handlers.getPendingQuestion?.(askId);
      if (!prompt || prompt.status !== 'pending') {
        await interaction
          .reply({ content: '⚠️ 该提问已处理或已过期。', flags: MessageFlags.Ephemeral })
          .catch(() => {});
        return;
      }
      await interaction
        .showModal(buildQuestionFormModal(prompt))
        .catch((err) => log.warn('弹出选择回答表单失败', String(err)));
      return;
    }

    // 兼容旧版交互提问卡片：提交选择
    if (interaction.isButton() && interaction.customId.startsWith(ASK_SUBMIT_PREFIX)) {
      const askId = interaction.customId.slice(ASK_SUBMIT_PREFIX.length);
      try {
        await interaction.deferUpdate();
        const res = await this.#handlers.onQuestionSubmit?.({ askId });
        if (res && !res.ok) {
          await interaction
            .followUp({ content: `⚠️ ${res.error}`, flags: MessageFlags.Ephemeral })
            .catch(() => {});
        }
      } catch (err) {
        log.warn('提交提问选择失败', String(err));
      }
      return;
    }

    // 交互提问卡片：弹出自定义回答输入框
    if (interaction.isButton() && interaction.customId.startsWith(ASK_CUSTOM_PREFIX)) {
      const askId = interaction.customId.slice(ASK_CUSTOM_PREFIX.length);
      await interaction
        .showModal(buildQuestionCustomModal(askId))
        .catch((err) => log.warn('弹出自定义回答弹窗失败', String(err)));
      return;
    }

    // 交互提问卡片：跳过（发送 Esc）
    if (interaction.isButton() && interaction.customId.startsWith(ASK_CANCEL_PREFIX)) {
      const askId = interaction.customId.slice(ASK_CANCEL_PREFIX.length);
      try {
        await interaction.deferUpdate();
        const res = await this.#handlers.onQuestionSubmit?.({ askId, cancel: true });
        if (res && !res.ok) {
          await interaction
            .followUp({ content: `⚠️ ${res.error}`, flags: MessageFlags.Ephemeral })
            .catch(() => {});
        }
      } catch (err) {
        log.warn('跳过提问失败', String(err));
      }
      return;
    }

    // 终端授权弹窗卡片：[✅ 允许] [❌ 拒绝] [🔄 刷新]
    if (interaction.isButton() && interaction.customId.startsWith(PERM_ACT_PREFIX)) {
      const rest = interaction.customId.slice(PERM_ACT_PREFIX.length);
      const sep = rest.indexOf(':');
      const action = rest.slice(0, sep) as 'allow' | 'deny' | 'refresh';
      const permId = rest.slice(sep + 1);
      if (permId && (action === 'allow' || action === 'deny' || action === 'refresh')) {
        try {
          await interaction.deferUpdate();
          const res = await this.#handlers.onPermissionAction?.({ permId, action });
          if (!res || !res.ok) {
            await interaction
              .followUp({
                content: `⚠️ ${res ? res.error : '该授权请求已失效。'}`,
                flags: MessageFlags.Ephemeral,
              })
              .catch(() => {});
          }
        } catch (err) {
          log.warn('处理终端授权按钮失败', String(err));
        }
      }
      return;
    }

    // 实况卡片底部快捷急停：[✋ Esc 中断]
    if (interaction.isButton() && interaction.customId.startsWith(LIVE_ESC_PREFIX)) {
      const memberId = interaction.customId.slice(LIVE_ESC_PREFIX.length);
      let acked = false;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        acked = true;
      } catch (err) {
        log.warn('实况急停 deferReply 超时，仍继续发送 Esc', String(err));
      }
      const res = await this.#handlers.onSendKeyAction({
        target: memberId,
        keySpec: 'esc',
        waitCaptureMs: 0,
      });
      if (acked) {
        const qView = res.ok ? this.#handlers.getMemberQueueView?.(memberId) : null;
        const queueHint =
          qView && qView.items.length > 0
            ? `\n⏸️ 待发队列中还有 **${qView.items.length} 条** 已暂停，可点实况卡上的「📋 队列」放行或清空。`
            : '';
        await interaction
          .editReply(
            res.ok
              ? `⏹️ 已向 **${res.member.alias}** 发送 \`Esc\` 中断。${queueHint}`
              : `❌ ${res.error}`,
          )
          .catch(() => {});
      }
      return;
    }

    // 实况卡片底部展开/收起过程：[👀 看过程] / [🙈 收起]
    if (interaction.isButton() && interaction.customId.startsWith(LIVE_WATCH_PREFIX)) {
      const rest = interaction.customId.slice(LIVE_WATCH_PREFIX.length);
      const sep = rest.indexOf(':');
      const mode = sep >= 0 ? rest.slice(0, sep) : 'on';
      const memberId = sep >= 0 ? rest.slice(sep + 1) : rest;
      try {
        await interaction.deferUpdate();
        const res = await this.#handlers.onToggleLiveWatch?.({
          memberId,
          expand: mode === 'on',
        });
        if (res && !res.ok && res.notice) {
          await interaction
            .followUp({ content: res.notice, flags: MessageFlags.Ephemeral })
            .catch(() => {});
        }
      } catch (err) {
        log.warn('切换实况卡片过程展开失败', String(err));
      }
      return;
    }

    // 实况卡片底部队列入口：[📋 队列 (N)] → 弹出私密待发队列管理面板
    if (interaction.isButton() && interaction.customId.startsWith(LIVE_QUEUE_PREFIX)) {
      const memberId = interaction.customId.slice(LIVE_QUEUE_PREFIX.length);
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const view = this.#handlers.getMemberQueueView?.(memberId);
        if (!view) {
          await interaction.editReply('这位小弟已经退场了。');
          return;
        }
        await interaction.editReply(buildQueuePanel(view, { guildId: this.#opts.guildId }));
      } catch (err) {
        log.warn('打开待发队列面板失败', String(err));
      }
      return;
    }

    // 实况卡片底部快捷排队操作：[📥 输进终端 #1] / [⚡ 立即发 #1] / [✏️ 改 #1] / [↩️ 撤回 #1]
    if (interaction.isButton() && interaction.customId.startsWith(LIVE_QACT_PREFIX)) {
      const rest = interaction.customId.slice(LIVE_QACT_PREFIX.length);
      const sep = rest.indexOf(':');
      const action = (sep >= 0 ? rest.slice(0, sep) : rest) as QueueActionKind;
      const memberId = sep >= 0 ? rest.slice(sep + 1) : '';
      if (action === 'edit') {
        const view = this.#handlers.getMemberQueueView?.(memberId);
        const first = view?.items[0];
        if (!first) {
          await interaction
            .reply({ content: '⚠️ 队列里没有可编辑的消息了。', flags: MessageFlags.Ephemeral })
            .catch(() => {});
          return;
        }
        await interaction
          .showModal(
            buildQueueEditModal('live', memberId, first.id, first.editableText ?? first.text, 1),
          )
          .catch((err) => log.warn('弹出排队编辑框失败', String(err)));
        return;
      }
      let acked = false;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        acked = true;
      } catch (err) {
        log.warn('实况快捷发队列 deferReply 超时，仍继续发送', String(err));
      }
      const res = await this.#handlers.onQueueAction?.({ memberId, action });
      if (acked) {
        await interaction.editReply(res?.notice || '❌ 当前队列操作不可用。').catch(() => {});
      }
      return;
    }

    // 私密队列面板按钮：输进终端 / 立即插队发 / 编辑 / 置顶 / 撤回单条 / 清空 / 刷新
    if (interaction.isButton() && interaction.customId.startsWith(QUEUE_ACT_PREFIX)) {
      const rest = interaction.customId.slice(QUEUE_ACT_PREFIX.length);
      const parts = rest.split(':');
      const action = parts[0] as QueueActionKind;
      const memberId = parts[1] ?? '';
      const itemId = parts[2];
      if (action === 'edit') {
        const view = this.#handlers.getMemberQueueView?.(memberId);
        const idx = view?.items.findIndex((it) => it.id === itemId) ?? -1;
        const item = idx >= 0 ? view?.items[idx] : undefined;
        if (!item) {
          await interaction
            .reply({ content: '⚠️ 这条消息已经发出或被撤回了。', flags: MessageFlags.Ephemeral })
            .catch(() => {});
          return;
        }
        await interaction
          .showModal(
            buildQueueEditModal(
              'panel',
              memberId,
              item.id,
              item.editableText ?? item.text,
              idx + 1,
            ),
          )
          .catch((err) => log.warn('弹出队列编辑框失败', String(err)));
        return;
      }
      try {
        await interaction.deferUpdate();
        const res = await this.#handlers.onQueueAction?.({ memberId, action, itemId });
        if (!res) return;
        if (!res.view) {
          await interaction.editReply({ content: res.notice || '这位小弟已经退场了。', embeds: [], components: [] });
          return;
        }
        await interaction.editReply({
          content: '',
          ...buildQueuePanel(res.view, { guildId: this.#opts.guildId, notice: res.notice }),
        });
      } catch (err) {
        log.warn('处理队列管理操作失败', String(err));
      }
      return;
    }

    // 排队消息编辑 Modal 提交
    if (interaction.isModalSubmit() && interaction.customId.startsWith(QUEUE_EDIT_MODAL_PREFIX)) {
      const rest = interaction.customId.slice(QUEUE_EDIT_MODAL_PREFIX.length);
      const [source, memberId = '', itemId = ''] = rest.split(':');
      const newText = interaction.fields.getTextInputValue('text').trim();
      try {
        if (source === 'panel' && interaction.isFromMessage()) {
          await interaction.deferUpdate();
          const res = await this.#handlers.onQueueAction?.({
            memberId,
            action: 'edit',
            itemId,
            text: newText,
          });
          if (!res) return;
          if (!res.view) {
            await interaction.editReply({
              content: res.notice || '这位小弟已经退场了。',
              embeds: [],
              components: [],
            });
            return;
          }
          await interaction.editReply({
            content: '',
            ...buildQueuePanel(res.view, { guildId: this.#opts.guildId, notice: res.notice }),
          });
        } else {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const res = await this.#handlers.onQueueAction?.({
            memberId,
            action: 'edit',
            itemId,
            text: newText,
          });
          await interaction.editReply(res?.notice || '❌ 修改失败。').catch(() => {});
        }
      } catch (err) {
        log.warn('提交排队消息编辑失败', String(err));
      }
      return;
    }

    // 实况卡片底部快捷入口：[🎮 遥控] → 弹出专属 /keys 面板
    if (interaction.isButton() && interaction.customId.startsWith(LIVE_KEYS_PREFIX)) {
      const memberId = interaction.customId.slice(LIVE_KEYS_PREFIX.length);
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        this.#stopKeysLiveRefresh(interaction.user.id);
        const prev = this.#lastKeysPanel.get(interaction.user.id);
        if (prev) {
          void prev.interaction.deleteReply().catch(() => {});
        }
        const view = await this.#handlers.getMemberKeysView(memberId);
        if (!view) {
          await interaction.editReply('这位小弟已经退场了。');
          return;
        }
        this.#lastKeysPanel.set(interaction.user.id, {
          interaction,
          memberId: view.member.id,
          showScreen: false,
          hideMemberSwitcher: true,
          lastScreenText: view.screenTail,
        });
        const members = this.#handlers.listActiveMembers();
        const sent = await interaction.editReply(
          buildKeysPanel(view, {
            allMembers: members,
            providerIcons: this.#providerIcons,
            hideMemberSwitcher: true,
          }),
        );
        this.#trackEphemeralPanel(sent.id, interaction, true);
      } catch (err) {
        log.warn('打开按键遥控面板失败', String(err));
      }
      return;
    }

    // /keys 遥控器：一键切换思考强度（低/中/高/超高/最大）
    if (interaction.isButton() && interaction.customId.startsWith(KEYS_EFFORT_PREFIX)) {
      const rest = interaction.customId.slice(KEYS_EFFORT_PREFIX.length);
      const sep = rest.indexOf(':');
      const memberId = rest.slice(0, sep);
      const effort = rest.slice(sep + 1);
      try {
        await interaction.deferUpdate();
        const res = await this.#handlers.onSwitchEffortAction?.({ target: memberId, effort });
        if (!res || !res.ok) {
          await interaction
            .followUp({
              content: `⚠️ ${res ? res.error : '暂不支持切换思考强度。'}`,
              flags: MessageFlags.Ephemeral,
            })
            .catch(() => {});
          return;
        }
        const tracked = this.#lastKeysPanel.get(interaction.user.id);
        const showScreen = Boolean(tracked?.showScreen);
        const hideMemberSwitcher = this.#resolveKeysHideSwitcher(interaction.user.id, interaction.message);
        if (tracked) tracked.lastScreenText = res.view.screenTail;
        const members = this.#handlers.listActiveMembers();
        await interaction.editReply(
          buildKeysPanel(res.view, {
            allMembers: members,
            providerIcons: this.#providerIcons,
            statusNote: res.summary,
            showScreen,
            liveAutoRefresh: showScreen,
            hideMemberSwitcher,
          }),
        );
        if (showScreen) this.#startKeysLiveRefresh(interaction.user.id);
      } catch (err) {
        log.warn('遥控切换思考强度失败', String(err));
      }
      return;
    }

    // /keys 遥控器按键点击：发键 → 等 350ms → 原地刷新终端小屏
    if (interaction.isButton() && interaction.customId.startsWith(KEYS_SEND_PREFIX)) {
      const rest = interaction.customId.slice(KEYS_SEND_PREFIX.length);
      const sep = rest.indexOf(':');
      const memberId = rest.slice(0, sep);
      const keySpec = rest.slice(sep + 1);
      try {
        await interaction.deferUpdate();
        const res = await this.#handlers.onSendKeyAction({
          target: memberId,
          keySpec,
          waitCaptureMs: 350,
        });
        if (!res.ok) {
          await interaction.followUp({ content: `❌ ${res.error}`, flags: MessageFlags.Ephemeral }).catch(() => {});
          return;
        }
        const tracked = this.#lastKeysPanel.get(interaction.user.id);
        const showScreen = Boolean(tracked?.showScreen);
        const hideMemberSwitcher = this.#resolveKeysHideSwitcher(interaction.user.id, interaction.message);
        if (tracked) tracked.lastScreenText = res.screenTail;
        const members = this.#handlers.listActiveMembers();
        const desc = res.description ? `（${res.description}）` : '';
        await interaction.editReply(
          buildKeysPanel(
            {
              member: res.member,
              shortcuts: res.shortcuts,
              slashCommands: res.slashCommands,
              screenTail: res.screenTail,
              modelState: res.modelState,
              usage: res.usage,
            },
            {
              allMembers: members,
              providerIcons: this.#providerIcons,
              statusNote: `⌨️ 刚刚发送：${res.display}${desc}`,
              showScreen,
              liveAutoRefresh: showScreen,
              hideMemberSwitcher,
            },
          ),
        );
        if (showScreen) this.#startKeysLiveRefresh(interaction.user.id);
      } catch (err) {
        log.warn('遥控发送按键失败', String(err));
      }
      return;
    }

    // /keys 遥控器：开关实时画面（开启后每 2.5s 自动刷新，持续 30s）
    if (interaction.isButton() && interaction.customId.startsWith(KEYS_SCREEN_PREFIX)) {
      const rest = interaction.customId.slice(KEYS_SCREEN_PREFIX.length);
      const sep = rest.lastIndexOf(':');
      const memberId = rest.slice(0, sep);
      const enable = rest.slice(sep + 1) === '1';
      try {
        await interaction.deferUpdate();
        const view = await this.#handlers.getMemberKeysView(memberId);
        if (!view) {
          await interaction
            .followUp({ content: '⚠️ 该小弟已退场。', flags: MessageFlags.Ephemeral })
            .catch(() => {});
          return;
        }
        const hideMemberSwitcher = this.#resolveKeysHideSwitcher(interaction.user.id, interaction.message);
        let tracked = this.#lastKeysPanel.get(interaction.user.id);
        if (!tracked) {
          tracked = {
            interaction,
            memberId: view.member.id,
            showScreen: enable,
            hideMemberSwitcher,
            lastScreenText: view.screenTail,
          };
          this.#lastKeysPanel.set(interaction.user.id, tracked);
        } else {
          tracked.memberId = view.member.id;
          tracked.showScreen = enable;
          tracked.hideMemberSwitcher = hideMemberSwitcher;
          tracked.lastScreenText = view.screenTail;
        }
        const members = this.#handlers.listActiveMembers();
        await interaction.editReply(
          buildKeysPanel(view, {
            allMembers: members,
            providerIcons: this.#providerIcons,
            showScreen: enable,
            liveAutoRefresh: enable,
            hideMemberSwitcher,
            statusNote: enable
              ? '📺 已开启实时画面（每 2.5s 自动刷新，持续 30s）'
              : '🙈 已隐藏实时画面',
          }),
        );
        if (enable) this.#startKeysLiveRefresh(interaction.user.id);
        else this.#stopKeysLiveRefresh(interaction.user.id);
      } catch (err) {
        log.warn('切换遥控实时画面失败', String(err));
      }
      return;
    }

    // /keys 遥控器刷屏
    if (interaction.isButton() && interaction.customId.startsWith(KEYS_REFRESH_PREFIX)) {
      const memberId = interaction.customId.slice(KEYS_REFRESH_PREFIX.length);
      try {
        await interaction.deferUpdate();
        const view = await this.#handlers.getMemberKeysView(memberId);
        if (!view) {
          await interaction.followUp({ content: '⚠️ 该小弟已退场。', flags: MessageFlags.Ephemeral }).catch(() => {});
          return;
        }
        const tracked = this.#lastKeysPanel.get(interaction.user.id);
        const showScreen = Boolean(tracked?.showScreen);
        const hideMemberSwitcher = this.#resolveKeysHideSwitcher(interaction.user.id, interaction.message);
        if (tracked) tracked.lastScreenText = view.screenTail;
        const members = this.#handlers.listActiveMembers();
        await interaction.editReply(
          buildKeysPanel(view, {
            allMembers: members,
            providerIcons: this.#providerIcons,
            statusNote: showScreen ? '🔄 已刷新画面并续时自动刷新 30s' : '🔄 已刷新状态',
            showScreen,
            liveAutoRefresh: showScreen,
            hideMemberSwitcher,
          }),
        );
        if (showScreen) this.#startKeysLiveRefresh(interaction.user.id);
      } catch (err) {
        log.warn('刷新遥控屏幕失败', String(err));
      }
      return;
    }

    // /keys 遥控器：弹出自定义按键弹窗
    if (interaction.isButton() && interaction.customId.startsWith(KEYS_CUSTOM_PREFIX)) {
      const memberId = interaction.customId.slice(KEYS_CUSTOM_PREFIX.length);
      const m = this.#handlers.listActiveMembers().find((x) => x.id === memberId);
      await interaction
        .showModal(buildCustomKeyModal(memberId, m?.alias ?? memberId))
        .catch((err) => log.warn('弹出自定义按键弹窗失败', String(err)));
      return;
    }

    // /keys 遥控器：弹出自定义 /命令 弹窗
    if (interaction.isButton() && interaction.customId.startsWith(KEYS_CMD_CUSTOM_PREFIX)) {
      const memberId = interaction.customId.slice(KEYS_CMD_CUSTOM_PREFIX.length);
      const m = this.#handlers.listActiveMembers().find((x) => x.id === memberId);
      await interaction
        .showModal(buildCustomSlashCommandModal(memberId, m?.alias ?? memberId))
        .catch((err) => log.warn('弹出自定义命令弹窗失败', String(err)));
      return;
    }

    // 消息卡片底部快捷入口：[⚙️ 控制] → 弹出小弟控制合集面板
    if (interaction.isButton() && interaction.customId.startsWith(CTRL_OPEN_PREFIX)) {
      const memberId = interaction.customId.slice(CTRL_OPEN_PREFIX.length);
      const m = this.#handlers.listActiveMembers().find((x) => x.id === memberId);
      if (!m) {
        await interaction
          .reply({ content: '这位小弟已经退场了。', flags: MessageFlags.Ephemeral })
          .catch(() => {});
        return;
      }
      try {
        const panel = buildMemberControlPanel(m, {
          collabEnabled: this.#hasCollabEnabled(),
          providerIcons: this.#providerIcons,
        });
        await interaction.reply({
          components: panel.components,
          flags: MessageFlags.Ephemeral | panel.flags,
        });
        const sent = await interaction.fetchReply().catch(() => null);
        if (sent) this.#trackEphemeralPanel(sent.id, interaction, true);
      } catch (err) {
        log.warn('打开小弟控制面板失败', String(err));
      }
      return;
    }

    // 控制面板内一键切换推送级别
    if (interaction.isButton() && interaction.customId.startsWith(CTRL_MODE_PREFIX)) {
      const rest = interaction.customId.slice(CTRL_MODE_PREFIX.length);
      const sep = rest.lastIndexOf(':');
      const memberId = rest.slice(0, sep);
      const level = rest.slice(sep + 1) as NotifyMode;
      if (memberId && (level === 'reply' || level === 'verbose' || level === 'quiet')) {
        try {
          await this.#handlers.onModeCommand({ target: memberId, mode: level });
          const updated = this.#handlers.listActiveMembers().find((x) => x.id === memberId);
          if (!updated) {
            await interaction.update({ content: '这位小弟已经退场了。', components: [] }).catch(() => {});
            return;
          }
          const panel = buildMemberControlPanel(updated, {
            collabEnabled: this.#hasCollabEnabled(),
            providerIcons: this.#providerIcons,
            statusNote: `✅ 推送模式已切换为 \`${level}\``,
          });
          await interaction.update({ components: panel.components, flags: panel.flags });
        } catch (err) {
          log.warn('控制面板切换推送级别失败', String(err));
        }
      }
      return;
    }

    // /mode 可视化面板一键切换推送级别（单次 interaction.update，秒切）
    if (interaction.isButton() && interaction.customId.startsWith(MODE_SET_PREFIX)) {
      const rest = interaction.customId.slice(MODE_SET_PREFIX.length);
      const sep = rest.lastIndexOf(':');
      const memberId = rest.slice(0, sep);
      const level = rest.slice(sep + 1) as NotifyMode;
      if (memberId && (level === 'reply' || level === 'verbose' || level === 'quiet')) {
        try {
          await this.#handlers.onModeCommand({ target: memberId, mode: level });
          const members = this.#handlers.listActiveMembers();
          const roomSolo = members.find(
            (m) => m.scope === 'solo' && m.threadId === interaction.channelId,
          );
          await interaction.update(
            buildModePanel(members, {
              providerIcons: this.#providerIcons,
              filterTarget: roomSolo?.id === memberId ? roomSolo.id : undefined,
            }),
          );
        } catch (err) {
          log.warn('切换推送级别失败', String(err));
        }
      }
      return;
    }

    // /tmux 顶部机器切换按钮
    if (interaction.isButton() && interaction.customId.startsWith(TMUX_NODE_BTN_PREFIX)) {
      const nodeKey = interaction.customId.slice(TMUX_NODE_BTN_PREFIX.length) || 'local';
      const filter = `${nodeKey}|all`;
      try {
        const tracked = this.#lastTmuxPanel.get(interaction.user.id);
        if (tracked) {
          tracked.filter = filter;
          tracked.page = 1;
        }
        const nodes = this.#handlers.listClusterNodes?.() ?? [];
        const quickCommands = this.#handlers.listTmuxQuickCommands?.() ?? [];
        const cached = this.#getFreshCacheTmuxPanes();
        if (cached) {
          const panel = buildTmuxPanel(cached, { nodes, filter, page: 1, quickCommands });
          await interaction.update({ components: panel.components, flags: panel.flags });
          return;
        }
        await interaction.deferUpdate();
        const panes = await this.#fetchAndCacheTmuxPanes();
        const panel = buildTmuxPanel(panes, { nodes, filter, page: 1, quickCommands });
        await interaction.editReply({ components: panel.components, flags: panel.flags });
      } catch (err) {
        log.warn('切换 /tmux 机器节点失败', String(err));
      }
      return;
    }

    // /tmux 翻页 / 刷新
    if (interaction.isButton() && interaction.customId.startsWith(TMUX_NAV_PREFIX)) {
      const parts = interaction.customId.slice(TMUX_NAV_PREFIX.length).split(':');
      const slot = parts[0] ?? 'ref';
      const page = Number(parts[1]) || 1;
      const filter = parts.slice(2).join(':') || 'local|all';
      try {
        const tracked = this.#lastTmuxPanel.get(interaction.user.id);
        if (tracked) {
          tracked.filter = filter;
          tracked.page = page;
        }
        const nodes = this.#handlers.listClusterNodes?.() ?? [];
        const quickCommands = this.#handlers.listTmuxQuickCommands?.() ?? [];
        const cached = slot !== 'ref' ? this.#getFreshCacheTmuxPanes() : null;
        if (cached) {
          const panel = buildTmuxPanel(cached, { nodes, filter, page, quickCommands });
          await interaction.update({ components: panel.components, flags: panel.flags });
          return;
        }
        await interaction.deferUpdate();
        const panes = await this.#fetchAndCacheTmuxPanes();
        const panel = buildTmuxPanel(panes, { nodes, filter, page, quickCommands });
        await interaction.editReply({ components: panel.components, flags: panel.flags });
      } catch (err) {
        log.warn('更新 /tmux 面板失败', String(err));
      }
      return;
    }

    // /tmux 行内按钮：看屏（弹出实时截屏面板）
    if (interaction.isButton() && interaction.customId.startsWith(TMUX_SCREEN_PREFIX)) {
      const paneRef = interaction.customId.slice(TMUX_SCREEN_PREFIX.length);
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const res = await this.#handlers.tmuxCaptureScreen?.({ paneId: paneRef });
        if (!res || !res.ok) {
          await interaction.editReply(`❌ ${res ? res.error : '无法读取终端屏幕'}`);
          return;
        }
        const quickCommands = this.#handlers.listTmuxQuickCommands?.() ?? [];
        const sent = await interaction.editReply(
          buildTmuxScreenPanel(res.pane, res.screenTail, { quickCommands }),
        );
        this.#trackEphemeralPanel(sent.id, interaction, false);
      } catch (err) {
        log.warn('查看 tmux 屏幕失败', String(err));
      }
      return;
    }

    // /tmux 截屏面板：原地刷新屏幕
    if (interaction.isButton() && interaction.customId.startsWith(TMUX_SCREEN_REFRESH_PREFIX)) {
      const paneRef = interaction.customId.slice(TMUX_SCREEN_REFRESH_PREFIX.length);
      try {
        await interaction.deferUpdate();
        const res = await this.#handlers.tmuxCaptureScreen?.({ paneId: paneRef });
        if (!res || !res.ok) {
          await interaction
            .followUp({ content: `❌ ${res ? res.error : '刷新失败'}`, flags: MessageFlags.Ephemeral })
            .catch(() => {});
          return;
        }
        const quickCommands = this.#handlers.listTmuxQuickCommands?.() ?? [];
        await interaction.editReply(
          buildTmuxScreenPanel(res.pane, res.screenTail, {
            statusNote: '🔄 已刷新终端屏幕',
            quickCommands,
          }),
        );
      } catch (err) {
        log.warn('刷新 tmux 屏幕失败', String(err));
      }
      return;
    }

    // /tmux 截屏面板：发送 Ctrl+C 并刷新屏幕
    if (interaction.isButton() && interaction.customId.startsWith(TMUX_SCREEN_CTRLC_PREFIX)) {
      const paneRef = interaction.customId.slice(TMUX_SCREEN_CTRLC_PREFIX.length);
      try {
        await interaction.deferUpdate();
        const res = await this.#handlers.tmuxSendRawKey?.({ paneId: paneRef, keys: ['C-c'] });
        if (!res || !res.ok) {
          await interaction
            .followUp({ content: `❌ ${res ? res.error : '发送失败'}`, flags: MessageFlags.Ephemeral })
            .catch(() => {});
          return;
        }
        const quickCommands = this.#handlers.listTmuxQuickCommands?.() ?? [];
        await interaction.editReply(
          buildTmuxScreenPanel(res.pane, res.screenTail, {
            statusNote: '⏹️ 已发送 `Ctrl+C`',
            quickCommands,
          }),
        );
      } catch (err) {
        log.warn('发送 Ctrl+C 失败', String(err));
      }
      return;
    }

    // /tmux 截屏面板：一键运行已配置的常用命令
    if (interaction.isButton() && interaction.customId.startsWith(TMUX_QUICK_RUN_PREFIX)) {
      const rest = interaction.customId.slice(TMUX_QUICK_RUN_PREFIX.length);
      const sep = rest.indexOf(':');
      const idx = Number(sep >= 0 ? rest.slice(0, sep) : -1);
      const paneRef = sep >= 0 ? rest.slice(sep + 1) : '';
      const quickCommands = this.#handlers.listTmuxQuickCommands?.() ?? [];
      const cmd = Number.isInteger(idx) && idx >= 0 ? quickCommands[idx] : undefined;
      try {
        await interaction.deferUpdate();
        if (!cmd) {
          await interaction
            .followUp({
              content: '⚠️ 该常用命令已变更或不存在，请点「刷新」后重试。',
              flags: MessageFlags.Ephemeral,
            })
            .catch(() => {});
          return;
        }
        const { paneId, nodeId } = parsePaneRef(paneRef);
        const res = await this.#handlers.tmuxRunCommand?.({
          paneId,
          nodeId,
          command: cmd.command,
          waitMs: 1200,
        });
        if (!res || !res.ok) {
          await interaction
            .followUp({
              content: `❌ 运行失败：${res ? res.error : '未启用 tmux 控制'}`,
              flags: MessageFlags.Ephemeral,
            })
            .catch(() => {});
          return;
        }
        await interaction.editReply(
          buildTmuxScreenPanel(res.pane, res.screenTail, {
            statusNote: `⚡ 已一键运行：\`${cmd.command.slice(0, 120)}\``,
            quickCommands,
          }),
        );
      } catch (err) {
        log.warn('一键运行 tmux 常用命令失败', String(err));
      }
      return;
    }

    // /tmux 控制台：一键在当前 Session 新开 Window 并运行常用命令
    if (interaction.isButton() && interaction.customId.startsWith(TMUX_QUICK_NEWWIN_PREFIX)) {
      const rest = interaction.customId.slice(TMUX_QUICK_NEWWIN_PREFIX.length);
      const firstSep = rest.indexOf(':');
      const secondSep = firstSep >= 0 ? rest.indexOf(':', firstSep + 1) : -1;
      const idx = Number(firstSep >= 0 ? rest.slice(0, firstSep) : -1);
      const nodeKey =
        firstSep >= 0 && secondSep >= 0 ? rest.slice(firstSep + 1, secondSep) : 'local';
      const session = secondSep >= 0 ? rest.slice(secondSep + 1) : '';
      const quickCommands = this.#handlers.listTmuxQuickCommands?.() ?? [];
      const cmd = Number.isInteger(idx) && idx >= 0 ? quickCommands[idx] : undefined;
      let acked = false;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        acked = true;
      } catch (err) {
        log.warn('一键新开 Window deferReply 超时，仍继续执行', String(err));
      }
      if (!cmd || !session) {
        if (acked) {
          await interaction
            .editReply('⚠️ 该常用命令或目标 Session 已不存在，请刷新 `/tmux` 面板重试。')
            .catch(() => {});
        }
        return;
      }
      const res = await this.#handlers.tmuxNewWindow?.({
        nodeId: nodeKey === 'local' ? undefined : nodeKey,
        session,
        windowName: cmd.label.slice(0, 32),
        cwd: cmd.cwd,
        command: cmd.command,
        waitMs: 1200,
      });
      if (acked) {
        if (!res || !res.ok) {
          await interaction
            .editReply(`❌ 一键启动失败：${res ? res.error : '未启用 tmux 控制'}`)
            .catch(() => {});
        } else {
          const sent = await interaction
            .editReply(
              buildTmuxScreenPanel(res.pane, res.screenTail, {
                statusNote: `⚡ 已在 **${res.pane.nodeLabel}** 的 \`${res.pane.session}\` 一键新开 \`${res.pane.windowName}\` 并运行 \`${cmd.command.slice(0, 100)}\``,
                quickCommands,
              }),
            )
            .catch(() => null);
          if (sent) this.#trackEphemeralPanel(sent.id, interaction, false);
        }
      }
      const tracked = this.#lastTmuxPanel.get(interaction.user.id);
      if (res?.ok && tracked) {
        const nodes = this.#handlers.listClusterNodes?.() ?? [];
        const panes = await this.#fetchAndCacheTmuxPanes().catch(() => null);
        if (panes) {
          const panel = buildTmuxPanel(panes, {
            nodes,
            filter: `${nodeKey}|s:${res.pane.session}`,
            page: 1,
            quickCommands,
          });
          tracked.filter = panel.filterToken;
          tracked.page = 1;
          await tracked.interaction
            .editReply({ components: panel.components, flags: panel.flags })
            .catch(() => {});
        }
      }
      return;
    }

    // /tmux：弹出执行命令弹窗
    if (interaction.isButton() && interaction.customId.startsWith(TMUX_RUN_BTN_PREFIX)) {
      const paneRef = interaction.customId.slice(TMUX_RUN_BTN_PREFIX.length);
      await interaction
        .showModal(buildTmuxRunModal(paneRef))
        .catch((err) => log.warn('弹出执行命令弹窗失败', String(err)));
      return;
    }

    // /tmux：弹出新建 Session 弹窗
    if (interaction.isButton() && interaction.customId.startsWith(TMUX_NEWSESS_BTN_PREFIX)) {
      const nodeKey = interaction.customId.slice(TMUX_NEWSESS_BTN_PREFIX.length) || 'local';
      await interaction
        .showModal(buildTmuxNewSessionModal(nodeKey, this.#resolveNodeLabel(nodeKey)))
        .catch((err) => log.warn('弹出新建 Session 弹窗失败', String(err)));
      return;
    }

    // /tmux：弹出新建 Window 弹窗
    if (interaction.isButton() && interaction.customId.startsWith(TMUX_NEWWIN_BTN_PREFIX)) {
      const rest = interaction.customId.slice(TMUX_NEWWIN_BTN_PREFIX.length);
      const sep = rest.indexOf(':');
      const nodeKey = (sep >= 0 ? rest.slice(0, sep) : rest) || 'local';
      const defaultSession = sep >= 0 ? rest.slice(sep + 1) : '';
      await interaction
        .showModal(
          buildTmuxNewWindowModal(nodeKey, this.#resolveNodeLabel(nodeKey), defaultSession),
        )
        .catch((err) => log.warn('弹出新建 Window 弹窗失败', String(err)));
      return;
    }

    // /agents 顶部机器切换按钮（命中缓存单次 interaction.update，自动重置为该机器全部 session）
    if (interaction.isButton() && interaction.customId.startsWith(AGENTS_NODE_BTN_PREFIX)) {
      const nodeKey = interaction.customId.slice(AGENTS_NODE_BTN_PREFIX.length) || 'all';
      const filter = nodeKey === 'all' ? 'all' : `${nodeKey}|all`;
      try {
        const tracked = this.#lastAgentsPanel.get(interaction.user.id);
        if (tracked) {
          tracked.filter = filter;
          tracked.page = 1;
        }
        const cached = this.#getFreshCachePanes();
        if (cached) {
          await interaction.update(
            buildAgentsPanel(cached, {
              filter,
              page: 1,
              providerIcons: this.#providerIcons,
              collabEnabled: this.#hasCollabEnabled(),
            }),
          );
          return;
        }
        await interaction.deferUpdate();
        const panes = await this.#fetchAndCachePanes();
        await interaction.editReply(
          buildAgentsPanel(panes, {
            filter,
            page: 1,
            providerIcons: this.#providerIcons,
            collabEnabled: this.#hasCollabEnabled(),
          }),
        );
      } catch (err) {
        log.warn('切换 /agents 机器节点失败', String(err));
      }
      return;
    }

    // /agents Components V2 翻页 / 刷新（翻页命中内存缓存直接单次 interaction.update，省一半网络往返与全量 tmux 扫描）
    if (interaction.isButton() && interaction.customId.startsWith(AGENTS_NAV_PREFIX)) {
      const parts = interaction.customId.slice(AGENTS_NAV_PREFIX.length).split(':');
      const slot = parts[0] ?? 'ref';
      const page = Number(parts[1]) || 1;
      const filter = parts.slice(2).join(':') || 'all';
      try {
        const tracked = this.#lastAgentsPanel.get(interaction.user.id);
        if (tracked) {
          tracked.filter = filter;
          tracked.page = page;
        }
        const cached = slot !== 'ref' ? this.#getFreshCachePanes() : null;
        if (cached) {
          await interaction.update(
            buildAgentsPanel(cached, {
              filter,
              page,
              providerIcons: this.#providerIcons,
              collabEnabled: this.#hasCollabEnabled(),
            }),
          );
          return;
        }
        await interaction.deferUpdate();
        const panes = await this.#fetchAndCachePanes();
        await interaction.editReply(
          buildAgentsPanel(panes, {
            filter,
            page,
            providerIcons: this.#providerIcons,
            collabEnabled: this.#hasCollabEnabled(),
          }),
        );
      } catch (err) {
        log.warn('更新 /agents 面板失败', String(err));
      }
      return;
    }

    // /agents 行内按钮：查看上下文（保留上方 /agents 列表，自动替掉旧预览防堆积）
    if (interaction.isButton() && interaction.customId.startsWith(AGENTS_ROW_PEEK_PREFIX)) {
      const paneId = interaction.customId.slice(AGENTS_ROW_PEEK_PREFIX.length);
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const prevPeek = this.#lastPeekPanel.get(interaction.user.id);
        if (prevPeek) {
          void prevPeek.deleteReply().catch(() => {});
        }
        this.#lastPeekPanel.set(interaction.user.id, interaction);

        const cachedPanes = this.#getFreshCachePanes();
        const [preview, allPanes] = await Promise.all([
          this.#fetchAndCachePeek(paneId),
          cachedPanes ? Promise.resolve(cachedPanes) : this.#fetchAndCachePanes(),
        ]);
        if (!preview) {
          await interaction.editReply(`⚠️ 找不到运行中的 pane \`${paneId}\`。`);
          return;
        }
        const sent = await interaction.editReply(
          buildPeekPanel(preview, {
            allPanes,
            providerIcons: this.#providerIcons,
            collabEnabled: this.#hasCollabEnabled(),
          }),
        );
        this.#trackEphemeralPanel(sent.id, interaction, false);
      } catch (err) {
        log.warn('查看上下文预览失败', String(err));
      }
      return;
    }

    // /agents 行内按钮：拉入群聊 / 开单聊 / 进议事厅（议事厅先选频道，再弹赐名弹窗）
    if (interaction.isButton() && interaction.customId.startsWith(AGENTS_ROW_JOIN_PREFIX)) {
      const rest = interaction.customId.slice(AGENTS_ROW_JOIN_PREFIX.length);
      const sep = rest.indexOf(':');
      const rawScope = rest.slice(0, sep);
      const scope: MemberScope =
        rawScope === 'solo' ? 'solo' : rawScope === 'collab' ? 'collab' : 'group';
      const paneId = rest.slice(sep + 1);
      if (scope === 'collab') {
        await this.#openCollabChannelPicker(interaction, { mode: 'join', paneRef: paneId });
        return;
      }
      await interaction.showModal(buildJoinModal(scope, paneId)).catch((err) => {
        log.warn('弹赐名弹窗失败（请重试）', String(err));
      });
      return;
    }

    // /agents 行内按钮：原地切换群聊 ↔ 单聊 / 协作群并刷新当前页
    if (interaction.isButton() && interaction.customId.startsWith(AGENTS_ROW_SCOPE_PREFIX)) {
      const parts = interaction.customId.slice(AGENTS_ROW_SCOPE_PREFIX.length).split(':');
      const targetScope: MemberScope =
        parts[0] === 's' ? 'solo' : parts[0] === 'c' ? 'collab' : 'group';
      const memberId = parts[1] ?? '';
      const page = Number(parts[2]) || 1;
      const filter = parts.slice(3).join(':') || 'all';
      if (!this.#handlers.onSwitchScopeCommand || !memberId) {
        await interaction
          .reply({ content: '❌ 当前版本未启用房间切换能力。', flags: MessageFlags.Ephemeral })
          .catch(() => {});
        return;
      }
      if (targetScope === 'collab') {
        await this.#openCollabChannelPicker(interaction, { mode: 'switch', memberId });
        return;
      }
      const cur = this.#handlers.listActiveMembers().find((m) => m.id === memberId);
      const isInDeletedSoloRoom =
        targetScope !== 'solo' && cur?.scope === 'solo' && cur.threadId === interaction.channelId;

      if (isInDeletedSoloRoom) {
        let acked = false;
        try {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          acked = true;
        } catch (err) {
          log.warn('行内切群聊 deferReply 超时，仍继续切换', String(err));
        }
        let repliedBeforeRetire = false;
        const res = await this.#handlers.onSwitchScopeCommand({
          target: memberId,
          targetScope,
          channelId: interaction.channelId,
          retireDelayMs: cur?.soloRoomKind === 'channel' ? 800 : 0,
          beforeRetireOld: async (nextMember) => {
            if (!acked) return;
            repliedBeforeRetire = true;
            await interaction
              .editReply(
                cur?.soloRoomKind === 'channel'
                  ? `👥 **${nextMember.alias}** 已转回 <#${this.#opts.channelId}>，本单聊频道即将清理…`
                  : `👥 **${nextMember.alias}** 已转回 <#${this.#opts.channelId}>（本子区即将归档）。`,
              )
              .catch(() => {});
          },
        });
        if (acked && !repliedBeforeRetire) {
          await interaction.editReply(formatSwitchScopeResult(res)).catch(() => {});
        }
        return;
      }

      let acked = false;
      try {
        await interaction.deferUpdate();
        acked = true;
      } catch (err) {
        log.warn('行内切换房间 deferUpdate 超时，仍继续切换', String(err));
      }
      const res = await this.#handlers.onSwitchScopeCommand({
        target: memberId,
        targetScope,
        channelId: interaction.channelId,
      });
      if (acked) {
        const panes = await this.#fetchAndCachePanes();
        await interaction
          .editReply(
            buildAgentsPanel(panes, {
              filter,
              page,
              providerIcons: this.#providerIcons,
              collabEnabled: this.#hasCollabEnabled(),
            }),
          )
          .catch(() => {});
        await interaction
          .followUp({ content: formatSwitchScopeResult(res), flags: MessageFlags.Ephemeral })
          .catch(() => {});
      }
      return;
    }

    // /agents 行内按钮：原地让小弟退下并刷新当前页
    if (interaction.isButton() && interaction.customId.startsWith(AGENTS_ROW_LEAVE_PREFIX)) {
      const parts = interaction.customId.slice(AGENTS_ROW_LEAVE_PREFIX.length).split(':');
      const memberId = parts[0] ?? '';
      const page = Number(parts[1]) || 1;
      const filter = parts.slice(2).join(':') || 'all';
      let acked = false;
      try {
        await interaction.deferUpdate();
        acked = true;
      } catch (err) {
        log.warn('行内退下 deferUpdate 超时，仍继续执行退场', String(err));
      }
      if (memberId) {
        await this.#handlers.onDismissAction(memberId);
      }
      if (acked) {
        const panes = await this.#fetchAndCachePanes();
        await interaction
          .editReply(
            buildAgentsPanel(panes, {
              filter,
              page,
              providerIcons: this.#providerIcons,
              collabEnabled: this.#hasCollabEnabled(),
            }),
          )
          .catch(() => {});
      }
      return;
    }

    if (interaction.isButton() && interaction.customId === PEEK_CLOSE_ID) {
      const msgId = interaction.message.id;
      const origin = this.#ephemeralPanels.get(msgId);
      this.#ephemeralPanels.delete(msgId);
      const trackedKeys = this.#lastKeysPanel.get(interaction.user.id);
      if (trackedKeys && (!origin || origin.interaction.id === trackedKeys.interaction.id)) {
        this.#stopKeysLiveRefresh(interaction.user.id);
        this.#lastKeysPanel.delete(interaction.user.id);
      }

      // 优先使用创建该 ephemeral 面板的原始 interaction token 真正删除消息（按钮自身的 token 无法直接删原 ephemeral 消息）
      await interaction.deferUpdate().catch(() => {});
      let deleted = false;
      if (origin) {
        try {
          await origin.interaction.deleteReply();
          deleted = true;
        } catch (err) {
          log.debug('使用原始 interaction 删除面板失败，回退收起提示', String(err));
        }
      }
      if (!deleted) {
        try {
          const isV2 =
            origin?.isV2 ?? interaction.message.flags.has(MessageFlags.IsComponentsV2);
          if (isV2) {
            await interaction.editReply(buildClosedV2Panel());
          } else {
            await interaction.editReply({
              content: '-# ✖️ 面板已关闭',
              embeds: [],
              components: [],
            });
          }
        } catch (err) {
          log.debug('收起已关闭面板失败（忽略）', String(err));
        }
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith(PEEK_SCOPE_PREFIX)) {
      const parts = interaction.customId.slice(PEEK_SCOPE_PREFIX.length).split(':');
      const targetScope: MemberScope =
        parts[0] === 's' ? 'solo' : parts[0] === 'c' ? 'collab' : 'group';
      const memberId = parts[1] ?? '';
      const paneRef = parts.slice(2).join(':');
      if (!this.#handlers.onSwitchScopeCommand || !memberId) {
        await interaction
          .reply({ content: '❌ 当前版本未启用房间切换能力。', flags: MessageFlags.Ephemeral })
          .catch(() => {});
        return;
      }
      if (targetScope === 'collab') {
        await this.#openCollabChannelPicker(interaction, { mode: 'switch', memberId });
        return;
      }
      const cur = this.#handlers.listActiveMembers().find((m) => m.id === memberId);
      const isInDeletedSoloRoom =
        targetScope !== 'solo' && cur?.scope === 'solo' && cur.threadId === interaction.channelId;

      if (isInDeletedSoloRoom) {
        let acked = false;
        try {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          acked = true;
        } catch (err) {
          log.warn('预览切群聊 deferReply 超时，仍继续切换', String(err));
        }
        let repliedBeforeRetire = false;
        const res = await this.#handlers.onSwitchScopeCommand({
          target: memberId,
          targetScope,
          channelId: interaction.channelId,
          retireDelayMs: cur?.soloRoomKind === 'channel' ? 800 : 0,
          beforeRetireOld: async (nextMember) => {
            if (!acked) return;
            repliedBeforeRetire = true;
            await interaction
              .editReply(
                cur?.soloRoomKind === 'channel'
                  ? `👥 **${nextMember.alias}** 已转回 <#${this.#opts.channelId}>，本单聊频道即将清理…`
                  : `👥 **${nextMember.alias}** 已转回 <#${this.#opts.channelId}>（本子区即将归档）。`,
              )
              .catch(() => {});
          },
        });
        if (acked && !repliedBeforeRetire) {
          await interaction.editReply(formatSwitchScopeResult(res)).catch(() => {});
        }
        return;
      }

      let acked = false;
      try {
        await interaction.deferUpdate();
        acked = true;
      } catch (err) {
        log.warn('预览切换房间 deferUpdate 超时，仍继续切换', String(err));
      }
      const res = await this.#handlers.onSwitchScopeCommand({
        target: memberId,
        targetScope,
        channelId: interaction.channelId,
      });
      if (acked) {
        const parsedRef = parsePaneRef(paneRef);
        const [preview, allPanes] = await Promise.all([
          this.#handlers.peekPaneContext(parsedRef.paneId, parsedRef.nodeId),
          this.#fetchAndCachePanes(),
        ]);
        if (preview) {
          await interaction
            .editReply(
              buildPeekPanel(preview, {
                allPanes,
                providerIcons: this.#providerIcons,
                collabEnabled: this.#hasCollabEnabled(),
              }),
            )
            .catch(() => {});
        }
        await interaction
          .followUp({ content: formatSwitchScopeResult(res), flags: MessageFlags.Ephemeral })
          .catch(() => {});
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith(PEEK_JOIN_PREFIX)) {
      const rest = interaction.customId.slice(PEEK_JOIN_PREFIX.length);
      const sep = rest.indexOf(':');
      const rawScope = rest.slice(0, sep);
      const scope: MemberScope =
        rawScope === 'solo' ? 'solo' : rawScope === 'collab' ? 'collab' : 'group';
      const paneId = rest.slice(sep + 1);
      if (scope === 'collab') {
        await this.#openCollabChannelPicker(interaction, { mode: 'join', paneRef: paneId });
        return;
      }
      await interaction.showModal(buildJoinModal(scope, paneId)).catch((err) => {
        log.warn('从上下文预览弹赐名弹窗失败', String(err));
      });
      return;
    }

    if (
      interaction.isButton() &&
      (interaction.customId.startsWith(PEEK_PAGE_PREFIX) ||
        interaction.customId.startsWith(PEEK_REFRESH_PREFIX) ||
        interaction.customId.startsWith(PEEK_VIEW_PREFIX))
    ) {
      const isRefresh = interaction.customId.startsWith(PEEK_REFRESH_PREFIX);
      let view: 'turns' | 'screen' = 'turns';
      let page: number | undefined;
      let paneId = '';

      if (interaction.customId.startsWith(PEEK_PAGE_PREFIX)) {
        // cd:peek:page:<slot>:<num|last>:<paneId>
        const parts = interaction.customId.slice(PEEK_PAGE_PREFIX.length).split(':');
        const pageStr = parts[1] ?? 'last';
        paneId = parts.slice(2).join(':');
        page = pageStr === 'last' ? undefined : Number(pageStr) || 1;
      } else if (isRefresh) {
        // cd:peek:refresh:<turns|screen>:<page>:<paneId>
        const parts = interaction.customId.slice(PEEK_REFRESH_PREFIX.length).split(':');
        view = parts[0] === 'screen' ? 'screen' : 'turns';
        page = parts[1] ? Number(parts[1]) || undefined : undefined;
        paneId = parts[2] ?? parts[1] ?? '';
      } else {
        // cd:peek:view:<turns|screen>:<paneId>
        const rest = interaction.customId.slice(PEEK_VIEW_PREFIX.length);
        const sep = rest.indexOf(':');
        view = rest.slice(0, sep) === 'screen' ? 'screen' : 'turns';
        paneId = rest.slice(sep + 1);
      }

      try {
        const parsedRef = parsePaneRef(paneId);
        const cacheKey = encodePaneRef(parsedRef.paneId, parsedRef.nodeId);
        const cachedPeek = !isRefresh ? this.#cachedPeeks.get(cacheKey) : undefined;
        const cachedPanes = !isRefresh ? this.#getFreshCachePanes() : null;
        if (cachedPeek && Date.now() - cachedPeek.at <= 60_000 && cachedPanes) {
          await interaction.update(
            buildPeekPanel(cachedPeek.preview, {
              view,
              page,
              allPanes: cachedPanes,
              providerIcons: this.#providerIcons,
              collabEnabled: this.#hasCollabEnabled(),
            }),
          );
          return;
        }

        await interaction.deferUpdate();
        const [preview, allPanes] = await Promise.all([
          this.#fetchAndCachePeek(cacheKey),
          this.#fetchAndCachePanes(),
        ]);
        if (!preview) {
          await interaction.editReply({
            content: `⚠️ pane \`${paneId}\` 已离线。`,
            embeds: [],
            components: [],
          });
          return;
        }
        await interaction.editReply(
          buildPeekPanel(preview, {
            view,
            page,
            allPanes,
            providerIcons: this.#providerIcons,
            collabEnabled: this.#hasCollabEnabled(),
          }),
        );
      } catch (err) {
        log.warn('更新上下文预览失败', String(err));
      }
      return;
    }

    if (interaction.isStringSelectMenu()) {
      // 交互提问卡片（支持多选，因此要在单选 selected 校验前处理 interaction.values）
      if (interaction.customId.startsWith(ASK_SELECT_PREFIX)) {
        const rest = interaction.customId.slice(ASK_SELECT_PREFIX.length);
        const sep = rest.lastIndexOf(':');
        const askId = rest.slice(0, sep);
        const questionIndex = Number(rest.slice(sep + 1));
        const optionIndices = interaction.values.map((v) => Number(v)).filter((n) => Number.isFinite(n));
        try {
          const res = await this.#handlers.onQuestionSelect?.({
            askId,
            questionIndex,
            optionIndices,
          });
          if (!res || !res.ok) {
            await interaction
              .reply({
                content: `⚠️ ${res ? res.error : '该提问已失效。'}`,
                flags: MessageFlags.Ephemeral,
              })
              .catch(() => {});
            return;
          }
          await interaction.update(
            buildQuestionPromptView(res.member, res.prompt, this.#providerIcons),
          );
        } catch (err) {
          log.warn('更新提问选项失败', String(err));
        }
        return;
      }

      const selected = interaction.values[0];
      if (!selected) return;

      // 控制面板：下拉切换回复模式（过程 / 答复 / 静音）
      if (interaction.customId.startsWith(CTRL_MODE_SELECT_PREFIX)) {
        const memberId = interaction.customId.slice(CTRL_MODE_SELECT_PREFIX.length);
        const level = selected as NotifyMode;
        if (memberId && (level === 'reply' || level === 'verbose' || level === 'quiet')) {
          try {
            await this.#handlers.onModeCommand({ target: memberId, mode: level });
            const updated = this.#handlers.listActiveMembers().find((x) => x.id === memberId);
            if (!updated) {
              await interaction
                .update({ content: '这位小弟已经退场了。', components: [] })
                .catch(() => {});
              return;
            }
            const panel = buildMemberControlPanel(updated, {
              collabEnabled: this.#hasCollabEnabled(),
              providerIcons: this.#providerIcons,
              statusNote: `✅ 回复模式已切换为 \`${level}\``,
            });
            await interaction.update({ components: panel.components, flags: panel.flags });
          } catch (err) {
            log.warn('控制面板下拉切换回复模式失败', String(err));
          }
        }
        return;
      }

      // /keys 遥控器：下拉执行 Agent 斜杠命令（/compact、/new、/clear 等）
      if (interaction.customId.startsWith(KEYS_CMD_SELECT_PREFIX)) {
        const memberId = interaction.customId.slice(KEYS_CMD_SELECT_PREFIX.length);
        try {
          await interaction.deferUpdate();
          const res = await this.#handlers.onRunSlashCommandAction?.({
            target: memberId,
            command: selected,
          });
          const members = this.#handlers.listActiveMembers();
          if (!res || !res.ok) {
            await interaction
              .followUp({
                content: `⚠️ ${res ? res.error : '暂不支持执行 Agent 命令。'}`,
                flags: MessageFlags.Ephemeral,
              })
              .catch(() => {});
            return;
          }
          const tracked = this.#lastKeysPanel.get(interaction.user.id);
          const showScreen = Boolean(tracked?.showScreen);
          const hideMemberSwitcher = this.#resolveKeysHideSwitcher(interaction.user.id, interaction.message);
          if (tracked) tracked.lastScreenText = res.view.screenTail;
          await interaction.editReply(
            buildKeysPanel(res.view, {
              allMembers: members,
              providerIcons: this.#providerIcons,
              statusNote: res.summary,
              showScreen,
              liveAutoRefresh: showScreen,
              hideMemberSwitcher,
            }),
          );
          if (showScreen) this.#startKeysLiveRefresh(interaction.user.id);
        } catch (err) {
          log.warn('遥控执行 Agent 命令失败', String(err));
        }
        return;
      }

      // /keys 遥控器：下拉切换模型
      if (interaction.customId.startsWith(KEYS_MODEL_PREFIX)) {
        const memberId = interaction.customId.slice(KEYS_MODEL_PREFIX.length);
        try {
          await interaction.deferUpdate();
          const res = await this.#handlers.onSwitchModelAction?.({
            target: memberId,
            familyId: selected,
          });
          const members = this.#handlers.listActiveMembers();
          const tracked = this.#lastKeysPanel.get(interaction.user.id);
          const showScreen = Boolean(tracked?.showScreen);
          const hideMemberSwitcher = this.#resolveKeysHideSwitcher(interaction.user.id, interaction.message);
          if (!res || !res.ok) {
            await interaction
              .followUp({
                content: `⚠️ ${res ? res.error : '暂不支持切换模型。'}`,
                flags: MessageFlags.Ephemeral,
              })
              .catch(() => {});
            // 恢复下拉框视觉状态回真实当前模型，避免停留在被拦截的选项上
            const view = await this.#handlers.getMemberKeysView(memberId).catch(() => null);
            if (view) {
              if (tracked) tracked.lastScreenText = view.screenTail;
              await interaction
                .editReply(
                  buildKeysPanel(view, {
                    allMembers: members,
                    providerIcons: this.#providerIcons,
                    showScreen,
                    liveAutoRefresh: showScreen,
                    hideMemberSwitcher,
                  }),
                )
                .catch(() => {});
            }
            return;
          }
          if (tracked) tracked.lastScreenText = res.view.screenTail;
          await interaction.editReply(
            buildKeysPanel(res.view, {
              allMembers: members,
              providerIcons: this.#providerIcons,
              statusNote: res.summary,
              showScreen,
              liveAutoRefresh: showScreen,
              hideMemberSwitcher,
            }),
          );
          if (showScreen) this.#startKeysLiveRefresh(interaction.user.id);
        } catch (err) {
          log.warn('遥控切换模型失败', String(err));
        }
        return;
      }

      // /keys 遥控器顶部切换小弟
      if (interaction.customId === KEYS_SWITCH_ID) {
        try {
          await interaction.deferUpdate();
          const view = await this.#handlers.getMemberKeysView(selected);
          if (!view) {
            await interaction
              .followUp({ content: '⚠️ 该小弟已退场。', flags: MessageFlags.Ephemeral })
              .catch(() => {});
            return;
          }
          const tracked = this.#lastKeysPanel.get(interaction.user.id);
          const showScreen = Boolean(tracked?.showScreen);
          if (tracked) {
            tracked.memberId = view.member.id;
            tracked.lastScreenText = view.screenTail;
          }
          const members = this.#handlers.listActiveMembers();
          await interaction.editReply(
            buildKeysPanel(view, {
              allMembers: members,
              providerIcons: this.#providerIcons,
              showScreen,
              liveAutoRefresh: showScreen,
            }),
          );
          if (showScreen) this.#startKeysLiveRefresh(interaction.user.id);
        } catch (err) {
          log.warn('切换遥控小弟失败', String(err));
        }
        return;
      }

      // /tmux 顶部机器切换下拉框（4 台以上机器时启用）
      if (interaction.customId === TMUX_NODE_SELECT_ID) {
        const filter = `${selected}|all`;
        try {
          const tracked = this.#lastTmuxPanel.get(interaction.user.id);
          if (tracked) {
            tracked.filter = filter;
            tracked.page = 1;
          }
          const nodes = this.#handlers.listClusterNodes?.() ?? [];
          const quickCommands = this.#handlers.listTmuxQuickCommands?.() ?? [];
          const cached = this.#getFreshCacheTmuxPanes();
          if (cached) {
            const panel = buildTmuxPanel(cached, { nodes, filter, page: 1, quickCommands });
            await interaction.update({ components: panel.components, flags: panel.flags });
            return;
          }
          await interaction.deferUpdate();
          const panes = await this.#fetchAndCacheTmuxPanes();
          const panel = buildTmuxPanel(panes, { nodes, filter, page: 1, quickCommands });
          await interaction.editReply({ components: panel.components, flags: panel.flags });
        } catch (err) {
          log.warn('切换 /tmux 机器节点失败', String(err));
        }
        return;
      }

      // /tmux 按 session 筛选下拉框
      if (interaction.customId === TMUX_FILTER_ID) {
        try {
          const tracked = this.#lastTmuxPanel.get(interaction.user.id);
          if (tracked) {
            tracked.filter = selected;
            tracked.page = 1;
          }
          const nodes = this.#handlers.listClusterNodes?.() ?? [];
          const quickCommands = this.#handlers.listTmuxQuickCommands?.() ?? [];
          const cached = this.#getFreshCacheTmuxPanes();
          if (cached) {
            const panel = buildTmuxPanel(cached, {
              nodes,
              filter: selected,
              page: 1,
              quickCommands,
            });
            await interaction.update({ components: panel.components, flags: panel.flags });
            return;
          }
          await interaction.deferUpdate();
          const panes = await this.#fetchAndCacheTmuxPanes();
          const panel = buildTmuxPanel(panes, {
            nodes,
            filter: selected,
            page: 1,
            quickCommands,
          });
          await interaction.editReply({ components: panel.components, flags: panel.flags });
        } catch (err) {
          log.warn('切换 /tmux session 筛选失败', String(err));
        }
        return;
      }

      // /tmux 截屏面板：更多常用命令下拉选择
      if (interaction.customId.startsWith(TMUX_QUICK_SELECT_PREFIX)) {
        const paneRef = interaction.customId.slice(TMUX_QUICK_SELECT_PREFIX.length);
        const idx = Number(selected);
        const quickCommands = this.#handlers.listTmuxQuickCommands?.() ?? [];
        const cmd = Number.isInteger(idx) && idx >= 0 ? quickCommands[idx] : undefined;
        try {
          await interaction.deferUpdate();
          if (!cmd) {
            await interaction
              .followUp({
                content: '⚠️ 该常用命令已变更或不存在，请刷新面板后重试。',
                flags: MessageFlags.Ephemeral,
              })
              .catch(() => {});
            return;
          }
          const { paneId, nodeId } = parsePaneRef(paneRef);
          const res = await this.#handlers.tmuxRunCommand?.({
            paneId,
            nodeId,
            command: cmd.command,
            waitMs: 1200,
          });
          if (!res || !res.ok) {
            await interaction
              .followUp({
                content: `❌ 运行失败：${res ? res.error : '未启用 tmux 控制'}`,
                flags: MessageFlags.Ephemeral,
              })
              .catch(() => {});
            return;
          }
          await interaction.editReply(
            buildTmuxScreenPanel(res.pane, res.screenTail, {
              statusNote: `⚡ 已一键运行：\`${cmd.command.slice(0, 120)}\``,
              quickCommands,
            }),
          );
        } catch (err) {
          log.warn('下拉运行 tmux 常用命令失败', String(err));
        }
        return;
      }

      // /agents 顶部机器切换下拉框（4 台以上机器时启用）
      if (interaction.customId === AGENTS_NODE_SELECT_ID) {
        const filter = selected === 'all' ? 'all' : `${selected}|all`;
        try {
          const tracked = this.#lastAgentsPanel.get(interaction.user.id);
          if (tracked) {
            tracked.filter = filter;
            tracked.page = 1;
          }
          const cached = this.#getFreshCachePanes();
          if (cached) {
            await interaction.update(
              buildAgentsPanel(cached, {
                filter,
                page: 1,
                providerIcons: this.#providerIcons,
                collabEnabled: this.#hasCollabEnabled(),
              }),
            );
            return;
          }
          await interaction.deferUpdate();
          const panes = await this.#fetchAndCachePanes();
          await interaction.editReply(
            buildAgentsPanel(panes, {
              filter,
              page: 1,
              providerIcons: this.#providerIcons,
              collabEnabled: this.#hasCollabEnabled(),
            }),
          );
        } catch (err) {
          log.warn('切换 /agents 机器节点失败', String(err));
        }
        return;
      }

      // /agents 顶部按 session 筛选（命中缓存直接单次 interaction.update）
      if (interaction.customId === AGENTS_FILTER_ID) {
        try {
          const tracked = this.#lastAgentsPanel.get(interaction.user.id);
          if (tracked) {
            tracked.filter = selected;
            tracked.page = 1;
          }
          const cached = this.#getFreshCachePanes();
          if (cached) {
            await interaction.update(
              buildAgentsPanel(cached, {
                filter: selected,
                page: 1,
                providerIcons: this.#providerIcons,
                collabEnabled: this.#hasCollabEnabled(),
              }),
            );
            return;
          }
          await interaction.deferUpdate();
          const panes = await this.#fetchAndCachePanes();
          await interaction.editReply(
            buildAgentsPanel(panes, {
              filter: selected,
              page: 1,
              providerIcons: this.#providerIcons,
              collabEnabled: this.#hasCollabEnabled(),
            }),
          );
        } catch (err) {
          log.warn('切换 /agents 筛选失败', String(err));
        }
        return;
      }

      if (interaction.customId === AGENTS_SELECT_PEEK_ID) {
        try {
          // 在上下文预览内切换查看另一个 Agent，原地覆盖当前预览卡片
          await interaction.deferUpdate();
          const cachedPanes = this.#getFreshCachePanes();
          const [preview, allPanes] = await Promise.all([
            this.#fetchAndCachePeek(selected),
            cachedPanes ? Promise.resolve(cachedPanes) : this.#fetchAndCachePanes(),
          ]);
          if (!preview) {
            await interaction.editReply({
              content: `⚠️ 找不到运行中的 pane \`${selected}\`。`,
              embeds: [],
              components: [],
            });
            return;
          }
          await interaction.editReply(
            buildPeekPanel(preview, {
              allPanes,
              providerIcons: this.#providerIcons,
              collabEnabled: this.#hasCollabEnabled(),
            }),
          );
        } catch (err) {
          log.warn('查看上下文预览失败', String(err));
        }
        return;
      }
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith(ASK_FORM_MODAL_PREFIX)) {
      const askId = interaction.customId.slice(ASK_FORM_MODAL_PREFIX.length);
      let acked = false;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        acked = true;
      } catch (err) {
        log.warn('选择回答表单 deferReply 超时，仍继续提交', String(err));
      }
      const selections: Record<number, number[]> = {};
      for (let i = 0; i < 5; i++) {
        const key = `q_${i}`;
        if (!interaction.fields.fields.has(key)) continue;
        try {
          const vals = interaction.fields.getStringSelectValues(key);
          selections[i] = vals.map((v) => Number(v)).filter((n) => Number.isFinite(n));
        } catch {
          /* ignore */
        }
      }
      let note: string | undefined;
      if (interaction.fields.fields.has('note')) {
        try {
          note = interaction.fields.getTextInputValue('note').trim() || undefined;
        } catch {
          /* ignore */
        }
      }
      const res = await this.#handlers.onQuestionSubmit?.({ askId, selections, note });
      if (acked) {
        if (res?.ok) {
          await interaction.deleteReply().catch(() => {});
        } else {
          await interaction
            .editReply(`❌ ${res ? res.error : '提交失败'}`)
            .catch(() => {});
        }
      }
      return;
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith(ASK_MODAL_PREFIX)) {
      const askId = interaction.customId.slice(ASK_MODAL_PREFIX.length);
      const customText = interaction.fields.getTextInputValue('answer').trim();
      let acked = false;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        acked = true;
      } catch (err) {
        log.warn('自定义回答弹窗 deferReply 超时，仍继续提交', String(err));
      }
      const res = await this.#handlers.onQuestionSubmit?.({ askId, customText });
      if (acked) {
        await interaction
          .editReply(res?.ok ? '✅ 已提交自定义回答。' : `❌ ${res ? res.error : '提交失败'}`)
          .catch(() => {});
      }
      return;
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith(KEYS_CMD_MODAL_PREFIX)) {
      const memberId = interaction.customId.slice(KEYS_CMD_MODAL_PREFIX.length);
      const rawCommand = interaction.fields.getTextInputValue('command').trim();
      let acked = false;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        acked = true;
      } catch (err) {
        log.warn('自定义命令弹窗 deferReply 超时，仍继续发送', String(err));
      }
      const res = await this.#handlers.onRunSlashCommandAction?.({
        target: memberId,
        command: rawCommand,
      });
      if (acked) {
        await interaction
          .editReply(
            res?.ok
              ? `${res.summary} → **${res.member.alias}**`
              : `❌ ${res ? res.error : '暂不支持执行 Agent 命令。'}`,
          )
          .catch(() => {});
      }
      const tracked = this.#lastKeysPanel.get(interaction.user.id);
      if (res?.ok && tracked && tracked.memberId === res.member.id) {
        const members = this.#handlers.listActiveMembers();
        const showScreen = Boolean(tracked.showScreen);
        tracked.lastScreenText = res.view.screenTail;
        await tracked.interaction
          .editReply(
            buildKeysPanel(res.view, {
              allMembers: members,
              providerIcons: this.#providerIcons,
              statusNote: res.summary,
              showScreen,
              liveAutoRefresh: showScreen,
              hideMemberSwitcher: Boolean(tracked.hideMemberSwitcher),
            }),
          )
          .catch(() => {});
        if (showScreen) this.#startKeysLiveRefresh(interaction.user.id);
      }
      return;
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith(KEYS_MODAL_PREFIX)) {
      const memberId = interaction.customId.slice(KEYS_MODAL_PREFIX.length);
      const rawKeys = interaction.fields.getTextInputValue('keys').trim();
      let acked = false;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        acked = true;
      } catch (err) {
        log.warn('自定义按键弹窗 deferReply 超时，仍继续发送', String(err));
      }
      const res = await this.#handlers.onSendKeyAction({
        target: memberId,
        keySpec: rawKeys,
        waitCaptureMs: 350,
      });
      if (acked) {
        const desc = res.ok && res.description ? `（${res.description}）` : '';
        await interaction
          .editReply(
            res.ok
              ? `⌨️ 已向 **${res.member.alias}** 发送 \`${res.display}\`${desc}。`
              : `❌ ${res.error}`,
          )
          .catch(() => {});
      }
      // 顺手原地刷新用户打开的 /keys 面板屏幕
      const tracked = this.#lastKeysPanel.get(interaction.user.id);
      if (res.ok && tracked && tracked.memberId === res.member.id) {
        const members = this.#handlers.listActiveMembers();
        const desc = res.description ? `（${res.description}）` : '';
        const showScreen = Boolean(tracked.showScreen);
        tracked.lastScreenText = res.screenTail;
        await tracked.interaction
          .editReply(
            buildKeysPanel(
              {
                member: res.member,
                shortcuts: res.shortcuts,
                slashCommands: res.slashCommands,
                screenTail: res.screenTail,
                modelState: res.modelState,
              },
              {
                allMembers: members,
                providerIcons: this.#providerIcons,
                statusNote: `⌨️ 刚刚发送：${res.display}${desc}`,
                showScreen,
                liveAutoRefresh: showScreen,
                hideMemberSwitcher: Boolean(tracked.hideMemberSwitcher),
              },
            ),
          )
          .catch(() => {});
        if (showScreen) this.#startKeysLiveRefresh(interaction.user.id);
      }
      return;
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith(TMUX_NEWSESS_MODAL_PREFIX)) {
      const nodeKey = interaction.customId.slice(TMUX_NEWSESS_MODAL_PREFIX.length) || 'local';
      const name = interaction.fields.getTextInputValue('name').trim();
      const windowName = interaction.fields.getTextInputValue('window').trim() || undefined;
      const cwd = interaction.fields.getTextInputValue('cwd').trim() || undefined;
      const command = interaction.fields.getTextInputValue('command').trim() || undefined;
      let acked = false;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        acked = true;
      } catch (err) {
        log.warn('新建 Session 弹窗 deferReply 超时', String(err));
      }
      const res = await this.#handlers.tmuxNewSession?.({
        nodeId: nodeKey === 'local' ? undefined : nodeKey,
        name,
        windowName,
        cwd,
        command,
      });
      if (acked) {
        if (!res || !res.ok) {
          await interaction
            .editReply(`❌ 新建 session 失败：${res ? res.error : '未启用 tmux 控制'}`)
            .catch(() => {});
        } else {
          const quickCommands = this.#handlers.listTmuxQuickCommands?.() ?? [];
          const sent = await interaction
            .editReply(
              buildTmuxScreenPanel(res.pane, res.screenTail, {
                statusNote: `✅ 已在 **${res.pane.nodeLabel}** 新建 session \`${res.pane.session}\`${
                  command ? ` 并执行 \`${command}\`` : ''
                }`,
                quickCommands,
              }),
            )
            .catch(() => null);
          if (sent) this.#trackEphemeralPanel(sent.id, interaction, false);
        }
      }
      const tracked = this.#lastTmuxPanel.get(interaction.user.id);
      if (res?.ok && tracked) {
        const nodes = this.#handlers.listClusterNodes?.() ?? [];
        const quickCommands = this.#handlers.listTmuxQuickCommands?.() ?? [];
        const panes = await this.#fetchAndCacheTmuxPanes().catch(() => null);
        if (panes) {
          const panel = buildTmuxPanel(panes, {
            nodes,
            filter: `${nodeKey}|s:${res.pane.session}`,
            page: 1,
            quickCommands,
          });
          tracked.filter = panel.filterToken;
          tracked.page = 1;
          await tracked.interaction
            .editReply({ components: panel.components, flags: panel.flags })
            .catch(() => {});
        }
      }
      return;
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith(TMUX_NEWWIN_MODAL_PREFIX)) {
      const nodeKey = interaction.customId.slice(TMUX_NEWWIN_MODAL_PREFIX.length) || 'local';
      const session = interaction.fields.getTextInputValue('session').trim();
      const windowName = interaction.fields.getTextInputValue('window').trim() || undefined;
      const cwd = interaction.fields.getTextInputValue('cwd').trim() || undefined;
      const command = interaction.fields.getTextInputValue('command').trim() || undefined;
      let acked = false;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        acked = true;
      } catch (err) {
        log.warn('新建 Window 弹窗 deferReply 超时', String(err));
      }
      const res = await this.#handlers.tmuxNewWindow?.({
        nodeId: nodeKey === 'local' ? undefined : nodeKey,
        session,
        windowName,
        cwd,
        command,
      });
      if (acked) {
        if (!res || !res.ok) {
          await interaction
            .editReply(`❌ 新建 window 失败：${res ? res.error : '未启用 tmux 控制'}`)
            .catch(() => {});
        } else {
          const quickCommands = this.#handlers.listTmuxQuickCommands?.() ?? [];
          const sent = await interaction
            .editReply(
              buildTmuxScreenPanel(res.pane, res.screenTail, {
                statusNote: `✅ 已在 **${res.pane.nodeLabel}** 的 \`${res.pane.session}\` 新建 window \`${res.pane.windowName}\`${
                  command ? ` 并执行 \`${command}\`` : ''
                }`,
                quickCommands,
              }),
            )
            .catch(() => null);
          if (sent) this.#trackEphemeralPanel(sent.id, interaction, false);
        }
      }
      const tracked = this.#lastTmuxPanel.get(interaction.user.id);
      if (res?.ok && tracked) {
        const nodes = this.#handlers.listClusterNodes?.() ?? [];
        const quickCommands = this.#handlers.listTmuxQuickCommands?.() ?? [];
        const panes = await this.#fetchAndCacheTmuxPanes().catch(() => null);
        if (panes) {
          const panel = buildTmuxPanel(panes, {
            nodes,
            filter: `${nodeKey}|s:${res.pane.session}`,
            page: 1,
            quickCommands,
          });
          tracked.filter = panel.filterToken;
          tracked.page = 1;
          await tracked.interaction
            .editReply({ components: panel.components, flags: panel.flags })
            .catch(() => {});
        }
      }
      return;
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith(TMUX_RUN_MODAL_PREFIX)) {
      const paneRef = interaction.customId.slice(TMUX_RUN_MODAL_PREFIX.length);
      const command = interaction.fields.getTextInputValue('command').trim();
      let acked = false;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        acked = true;
      } catch (err) {
        log.warn('执行命令弹窗 deferReply 超时', String(err));
      }
      const res = await this.#handlers.tmuxRunCommand?.({
        paneId: paneRef,
        command,
        waitMs: 1000,
      });
      if (acked) {
        if (!res || !res.ok) {
          await interaction
            .editReply(`❌ 执行命令失败：${res ? res.error : '未启用 tmux 控制'}`)
            .catch(() => {});
        } else {
          const quickCommands = this.#handlers.listTmuxQuickCommands?.() ?? [];
          const sent = await interaction
            .editReply(
              buildTmuxScreenPanel(res.pane, res.screenTail, {
                statusNote: `⚡ 已发送命令：\`${command.slice(0, 120)}\``,
                quickCommands,
              }),
            )
            .catch(() => null);
          if (sent) this.#trackEphemeralPanel(sent.id, interaction, false);
        }
      }
      return;
    }

    // 议事厅频道选择器：按钮点击（已有小弟切入所选频道）
    if (interaction.isButton() && interaction.customId.startsWith(COLLAB_PICK_BTN_PREFIX)) {
      const rest = interaction.customId.slice(COLLAB_PICK_BTN_PREFIX.length);
      const sep = rest.indexOf(':');
      const memberId = rest.slice(0, sep);
      const channelId = rest.slice(sep + 1);
      if (memberId && channelId) {
        await this.#executePickedCollabSwitch(interaction, memberId, channelId);
      }
      return;
    }

    // 议事厅频道选择器：按钮点击（未入群小弟选定频道 → 弹赐名框）
    if (interaction.isButton() && interaction.customId.startsWith(COLLAB_PICK_JOIN_BTN_PREFIX)) {
      const rest = interaction.customId.slice(COLLAB_PICK_JOIN_BTN_PREFIX.length);
      const sep = rest.indexOf(':');
      const channelId = rest.slice(0, sep);
      const paneRef = rest.slice(sep + 1);
      if (channelId && paneRef) {
        await interaction.showModal(buildJoinModal('collab', paneRef, channelId)).catch((err) => {
          log.warn('议事厅选频道后弹赐名弹窗失败', String(err));
        });
      }
      return;
    }

    // 议事厅频道选择器：下拉框选择（已有小弟 / 未入群小弟）
    if (interaction.isStringSelectMenu() && interaction.customId.startsWith(COLLAB_PICK_SELECT_PREFIX)) {
      const memberId = interaction.customId.slice(COLLAB_PICK_SELECT_PREFIX.length);
      const channelId = interaction.values[0];
      if (memberId && channelId) {
        await this.#executePickedCollabSwitch(interaction, memberId, channelId);
      }
      return;
    }

    if (interaction.isStringSelectMenu() && interaction.customId.startsWith(COLLAB_PICK_JOIN_SELECT_PREFIX)) {
      const paneRef = interaction.customId.slice(COLLAB_PICK_JOIN_SELECT_PREFIX.length);
      const channelId = interaction.values[0];
      if (channelId && paneRef) {
        await interaction.showModal(buildJoinModal('collab', paneRef, channelId)).catch((err) => {
          log.warn('议事厅下拉选频道后弹赐名弹窗失败', String(err));
        });
      }
      return;
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith(AGENTS_MODAL_PREFIX)) {
      const rest = interaction.customId.slice(AGENTS_MODAL_PREFIX.length);
      const sep = rest.indexOf(':');
      const rawScope = rest.slice(0, sep);
      let scope: MemberScope = 'group';
      let collabChannelId: string | undefined;
      let collabGuildId: string | undefined;
      if (rawScope === 'solo') {
        scope = 'solo';
      } else if (rawScope === 'collab' || rawScope.startsWith('collab@')) {
        scope = 'collab';
        if (rawScope.startsWith('collab@')) {
          collabChannelId = rawScope.slice('collab@'.length) || undefined;
        }
      }
      const paneRef = rest.slice(sep + 1);
      const { paneId, nodeId } = parsePaneRef(paneRef);
      const alias = interaction.fields.getTextInputValue('alias').trim();
      const task = interaction.fields.getTextInputValue('task').trim() || undefined;

      let acked = false;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        acked = true;
      } catch (err) {
        log.warn('赐名弹窗 deferReply 超时，仍继续执行入群', String(err));
      }
      if (scope === 'collab' && collabChannelId) {
        collabGuildId =
          this.#collabChannels.get(collabChannelId)?.guildId ??
          (await this.listCollabChannels()).find((c) => c.channelId === collabChannelId)?.guildId ??
          this.#collabGuild?.id;
      }
      const msg = await this.#handlers.onJoinCommand({
        paneId,
        nodeId,
        scope,
        alias,
        task,
        collabChannelId,
        collabGuildId,
      });
      if (acked) {
        await interaction.editReply(msg).catch(() => {});
      }
      // 顺手原地刷新用户打开的 /agents 面板状态
      const tracked = this.#lastAgentsPanel.get(interaction.user.id);
      if (tracked) {
        const panes = await this.#fetchAndCachePanes().catch(() => null);
        if (panes) {
          await tracked.interaction
            .editReply(
              buildAgentsPanel(panes, {
                filter: tracked.filter,
                page: tracked.page,
                providerIcons: this.#providerIcons,
                collabEnabled: this.#hasCollabEnabled(),
              }),
            )
            .catch(() => {});
        }
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith(SWITCH_SCOPE_BTN_PREFIX)) {
      const rest = interaction.customId.slice(SWITCH_SCOPE_BTN_PREFIX.length);
      const sep = rest.indexOf(':');
      const code = rest.slice(0, sep);
      const targetScope: MemberScope = code === 's' ? 'solo' : code === 'c' ? 'collab' : 'group';
      const memberId = rest.slice(sep + 1);
      if (!this.#handlers.onSwitchScopeCommand || !memberId) {
        await interaction
          .reply({ content: '❌ 当前版本未启用房间切换能力。', flags: MessageFlags.Ephemeral })
          .catch(() => {});
        return;
      }
      if (targetScope === 'collab') {
        await this.#openCollabChannelPicker(interaction, { mode: 'switch', memberId });
        return;
      }
      let acked = false;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        acked = true;
      } catch (err) {
        log.warn('房间切换按钮 deferReply 超时，仍继续执行', String(err));
      }
      const cur = this.#handlers.listActiveMembers().find((m) => m.id === memberId);
      const isInDeletedSoloRoom =
        targetScope !== 'solo' && cur?.scope === 'solo' && cur.threadId === interaction.channelId;
      let repliedBeforeRetire = false;
      const res = await this.#handlers.onSwitchScopeCommand({
        target: memberId,
        targetScope,
        channelId: interaction.channelId,
        retireDelayMs: isInDeletedSoloRoom && cur?.soloRoomKind === 'channel' ? 800 : 0,
        beforeRetireOld: isInDeletedSoloRoom
          ? async (nextMember) => {
              if (!acked) return;
              repliedBeforeRetire = true;
              await interaction
                .editReply(
                  cur?.soloRoomKind === 'channel'
                    ? `👥 **${nextMember.alias}** 已转回 <#${this.#opts.channelId}>，本单聊频道即将清理…`
                    : `👥 **${nextMember.alias}** 已转回 <#${this.#opts.channelId}>（本子区即将归档）。`,
                )
                .catch(() => {});
            }
          : undefined,
      });
      if (acked && !repliedBeforeRetire) {
        await interaction.editReply(formatSwitchScopeResult(res)).catch(() => {});
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith(DISMISS_BTN_PREFIX)) {
      const memberId = interaction.customId.slice(DISMISS_BTN_PREFIX.length);
      let acked = false;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        acked = true;
      } catch (err) {
        // 代理/网络抖动超过 Discord 3 秒交互窗口时会报 10062 Unknown interaction；
        // 仍继续执行退场动作，确保用户点按钮一定生效，不把 daemon 打崩。
        log.warn('按钮 deferReply 超时，仍继续执行退场', String(err));
      }
      const msg = await this.#handlers.onDismissAction(memberId);
      if (acked) {
        await interaction.editReply(msg).catch(() => {});
      }
    }
  }

  async #openCollabChannelPicker(
    interaction: import('discord.js').ButtonInteraction,
    args: { mode: 'switch'; memberId: string } | { mode: 'join'; paneRef: string },
  ): Promise<void> {
    if (!this.#handlers) return;
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    } catch (err) {
      log.warn('议事厅频道选择器 deferReply 失败', String(err));
      return;
    }
    const channels = await this.listCollabChannels();
    if (!channels.length) {
      await interaction
        .editReply('⚠️ 尚未绑定议事厅频道，请先在议事厅文字频道里执行 `/collab bind`。')
        .catch(() => {});
      return;
    }
    let picker;
    if (args.mode === 'switch') {
      const member = this.#handlers.listActiveMembers().find((m) => m.id === args.memberId);
      if (!member) {
        await interaction.editReply('⚠️ 该小弟已不在场。').catch(() => {});
        return;
      }
      picker = buildCollabChannelPicker({
        mode: 'switch',
        memberId: member.id,
        memberAlias: member.alias,
        channels,
      });
    } else {
      picker = buildCollabChannelPicker({
        mode: 'join',
        paneRef: args.paneRef,
        channels,
      });
    }
    const sent = await interaction.editReply(picker).catch(() => null);
    if (sent) {
      this.#trackEphemeralPanel(sent.id, interaction, false);
    }
  }

  async #executePickedCollabSwitch(
    interaction:
      | import('discord.js').ButtonInteraction
      | import('discord.js').StringSelectMenuInteraction,
    memberId: string,
    channelId: string,
  ): Promise<void> {
    if (!this.#handlers?.onSwitchScopeCommand) {
      await interaction
        .reply({ content: '❌ 当前版本未启用房间切换能力。', flags: MessageFlags.Ephemeral })
        .catch(() => {});
      return;
    }
    let acked = false;
    try {
      await interaction.deferUpdate();
      acked = true;
    } catch (err) {
      log.warn('议事厅频道选择 deferUpdate 超时，仍继续切换', String(err));
    }

    const cur = this.#handlers.listActiveMembers().find((m) => m.id === memberId);
    const guildId =
      this.#collabChannels.get(channelId)?.guildId ??
      (await this.listCollabChannels()).find((c) => c.channelId === channelId)?.guildId ??
      this.#collabGuild?.id;
    const isInDeletedSoloRoom = cur?.scope === 'solo' && cur.threadId === interaction.channelId;

    let repliedBeforeRetire = false;
    const res = await this.#handlers.onSwitchScopeCommand({
      target: memberId,
      targetScope: 'collab',
      channelId: interaction.channelId,
      collabChannelId: channelId,
      collabGuildId: guildId,
      retireDelayMs: isInDeletedSoloRoom && cur?.soloRoomKind === 'channel' ? 800 : 0,
      beforeRetireOld: isInDeletedSoloRoom
        ? async (nextMember) => {
            if (!acked) return;
            repliedBeforeRetire = true;
            await interaction
              .editReply({
                content:
                  cur?.soloRoomKind === 'channel'
                    ? `🏛️ **${nextMember.alias}** 已进入议事厅 <#${channelId}>，本单聊频道即将清理…`
                    : `🏛️ **${nextMember.alias}** 已进入议事厅 <#${channelId}>（本子区即将归档）。`,
                components: [],
              })
              .catch(() => {});
          }
        : undefined,
    });
    if (acked && !repliedBeforeRetire) {
      await interaction
        .editReply({ content: formatSwitchScopeResult(res), components: [] })
        .catch(() => {});
    }
    const tracked = this.#lastAgentsPanel.get(interaction.user.id);
    if (tracked) {
      const panes = await this.#fetchAndCachePanes().catch(() => null);
      if (panes) {
        await tracked.interaction
          .editReply(
            buildAgentsPanel(panes, {
              filter: tracked.filter,
              page: tracked.page,
              providerIcons: this.#providerIcons,
              collabEnabled: this.#hasCollabEnabled(),
            }),
          )
          .catch(() => {});
      }
    }
  }

  async #clearChannelMessages(args: {
    channelId: string;
    count: number;
    all: boolean;
  }): Promise<string> {
    const ch = await this.#client.channels.fetch(args.channelId);
    if (!ch || !ch.isTextBased() || !('messages' in ch)) {
      return '❌ 当前频道不支持清空消息。';
    }

    const me = this.#guild?.members.me ?? (await this.#guild?.members.fetchMe().catch(() => null));
    const canManageMessages = Boolean(
      me && 'permissionsFor' in ch && ch.permissionsFor(me)?.has(PermissionFlagsBits.ManageMessages),
    );
    const botId = this.#client.user?.id;
    const webhook = this.#soloWebhooks.get(args.channelId) ?? this.#webhook;
    const isThread = ch.isThread();

    let remaining = Math.max(1, Math.min(args.count, 1000));
    let deleted = 0;
    let skippedUserMsgs = 0;
    let beforeId: string | undefined;

    while (remaining > 0) {
      const fetchLimit = Math.min(100, remaining);
      const batch = await ch.messages.fetch({
        limit: fetchLimit,
        ...(beforeId ? { before: beforeId } : {}),
      });
      if (!batch.size) break;

      const list = [...batch.values()];
      beforeId = list[list.length - 1]?.id;

      if (canManageMessages) {
        const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000 + 60_000;
        const recent = list.filter((m) => m.createdTimestamp > cutoff);
        const old = list.filter((m) => m.createdTimestamp <= cutoff);

        if (recent.length >= 2 && 'bulkDelete' in ch) {
          const bulk = await ch.bulkDelete(recent, true);
          deleted += bulk.size;
        } else {
          for (const m of recent) {
            await m.delete().then(() => {
              deleted++;
            }).catch(() => {});
          }
        }
        for (const m of old) {
          await m.delete().then(() => {
            deleted++;
          }).catch(() => {});
        }
        remaining -= list.length;
        if (!args.all && list.length < fetchLimit) break;
        if (batch.size < 100 && args.all) break;
        continue;
      }

      // 降级模式（无 ManageMessages 权限）：仍可删除 Bot 自己与本应用 Webhook 发出的消息
      for (const m of list) {
        if (botId && m.author.id === botId) {
          await m.delete().then(() => {
            deleted++;
          }).catch(() => {});
        } else if (webhook && m.webhookId === webhook.id) {
          await webhook
            .deleteMessage(m.id, isThread ? ch.id : undefined)
            .then(() => {
              deleted++;
            })
            .catch(() => {});
        } else {
          skippedUserMsgs++;
        }
      }
      remaining -= list.length;
      if (batch.size < fetchLimit) break;
    }

    if (!canManageMessages && skippedUserMsgs > 0) {
      return (
        `🧹 已清空 **${deleted}** 条小弟/Bot 消息（跳过 ${skippedUserMsgs} 条你自己发的消息）。\n` +
        `💡 若要一键连你的消息也清空：去 Discord **服务器设置 → 身份组 → 硅基管家** 打开 **「管理消息 (Manage Messages)」** 权限即可（不用重拉 Bot）。`
      );
    }
    return `🧹 已清空当前频道 **${deleted}** 条消息（在场小弟不受影响）。`;
  }

  #requireGuild(): Guild {
    if (!this.#guild) throw new Error('DiscordTransport 尚未启动');
    return this.#guild;
  }

  #requireChannel(): TextChannel {
    if (!this.#channel) throw new Error('DiscordTransport 尚未启动');
    return this.#channel;
  }

  #requireWebhook(): Webhook {
    if (!this.#webhook) throw new Error('DiscordTransport 尚未启动');
    return this.#webhook;
  }
}
