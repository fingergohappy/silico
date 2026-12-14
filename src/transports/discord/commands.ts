/**
 * Guild 级 Slash Commands 注册与交互处理（秒级生效，带实时 Autocomplete）。
 */
import { homedir } from 'node:os';
import { basename } from 'node:path';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ContainerBuilder,
  EmbedBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type Guild,
  type MessageActionRowComponentBuilder,
} from 'discord.js';
import { encodePaneRef, parsePaneRef } from '../../cluster/protocol.ts';
import { formatUsageCompact, formatUsageDetailLine } from '../../core/usage.ts';
import type { ProviderShortcut } from '../../providers/types.ts';
import type {
  ClusterNodeSummary,
  CollabChannelOption,
  CollabConfirmCardPayload,
  CollabTrustSnapshot,
  DiscoveredPane,
  DmDraftCardPayload,
  DmGateCardPayload,
  DmReceptionSnapshot,
  Member,
  MemberKeysView,
  MemberQueueView,
  MemberScope,
  NotifyMode,
  PaneContextPreview,
  PermissionPromptPayload,
  QuestionPromptPayload,
  SwitchScopeResult,
  TmuxPaneView,
  TmuxQuickCommand,
  TransportHandlers,
  UsageSnapshot,
} from '../types.ts';
import type { ProviderIconMap } from './avatars.ts';
import { cleanDiscordMarkdown } from './format.ts';

export const DISMISS_BTN_PREFIX = 'cd:dismiss:';
export const SWITCH_SCOPE_BTN_PREFIX = 'cd:scope:';
export const COLLAB_PICK_BTN_PREFIX = 'cd:cpk:m:';
export const COLLAB_PICK_SELECT_PREFIX = 'cd:cpk:ms:';
export const COLLAB_PICK_JOIN_BTN_PREFIX = 'cd:cpk:j:';
export const COLLAB_PICK_JOIN_SELECT_PREFIX = 'cd:cpk:js:';
export const AGENTS_FILTER_ID = 'cd:agents:filter';
export const AGENTS_NODE_BTN_PREFIX = 'cd:agents:node:';
export const AGENTS_NODE_SELECT_ID = 'cd:agents:nodesel';
export const AGENTS_NAV_PREFIX = 'cd:agents:nav:';
export const AGENTS_ROW_PEEK_PREFIX = 'cd:agents:peek:';
export const AGENTS_ROW_JOIN_PREFIX = 'cd:agents:join:';
export const AGENTS_ROW_LEAVE_PREFIX = 'cd:agents:leave:';
export const AGENTS_ROW_SCOPE_PREFIX = 'cd:ag:sc:';
export const AGENTS_SELECT_PEEK_ID = 'cd:agents:select:peek';
export const AGENTS_MODAL_PREFIX = 'cd:agents:modal:';
export const PEEK_JOIN_PREFIX = 'cd:peek:join:';
export const PEEK_SCOPE_PREFIX = 'cd:peek:sc:';
export const PEEK_REFRESH_PREFIX = 'cd:peek:refresh:';
export const PEEK_VIEW_PREFIX = 'cd:peek:view:';
export const PEEK_PAGE_PREFIX = 'cd:peek:page:';
export const PEEK_CLOSE_ID = 'cd:peek:close';
export const MODE_SET_PREFIX = 'cd:mode:set:';
export const KEYS_SEND_PREFIX = 'cd:keys:send:';
export const KEYS_CUSTOM_PREFIX = 'cd:keys:custom:';
export const KEYS_MODAL_PREFIX = 'cd:keys:modal:';
export const KEYS_REFRESH_PREFIX = 'cd:keys:refresh:';
export const KEYS_SWITCH_ID = 'cd:keys:switch';
export const KEYS_MODEL_PREFIX = 'cd:keys:model:';
export const KEYS_EFFORT_PREFIX = 'cd:keys:effort:';
export const KEYS_CMD_SELECT_PREFIX = 'cd:keys:cmd:';
export const KEYS_CMD_CUSTOM_PREFIX = 'cd:keys:cmdc:';
export const KEYS_CMD_MODAL_PREFIX = 'cd:keys:cmdm:';
export const KEYS_SCREEN_PREFIX = 'cd:keys:scr:';
export const CTRL_OPEN_PREFIX = 'cd:ctrl:open:';
export const CTRL_MODE_PREFIX = 'cd:ctrl:mode:';
export const CTRL_MODE_SELECT_PREFIX = 'cd:ctrl:msel:';
export const LIVE_ESC_PREFIX = 'cd:live:esc:';
export const LIVE_KEYS_PREFIX = 'cd:live:keys:';
export const LIVE_WATCH_PREFIX = 'cd:live:watch:';
export const LIVE_QUEUE_PREFIX = 'cd:live:queue:';
export const LIVE_QACT_PREFIX = 'cd:live:qact:';
export const QUEUE_ACT_PREFIX = 'cd:q:';
export const QUEUE_EDIT_MODAL_PREFIX = 'cd:qm:';
export const ASK_FORM_PREFIX = 'cd:ask:form:';
export const ASK_FORM_MODAL_PREFIX = 'cd:ask:fmodal:';
export const ASK_SELECT_PREFIX = 'cd:ask:sel:';
export const ASK_SUBMIT_PREFIX = 'cd:ask:submit:';
export const ASK_CUSTOM_PREFIX = 'cd:ask:custom:';
export const ASK_CANCEL_PREFIX = 'cd:ask:cancel:';
export const ASK_MODAL_PREFIX = 'cd:ask:modal:';
export const PERM_ACT_PREFIX = 'cd:perm:';
export const TMUX_NODE_BTN_PREFIX = 'cd:tmux:node:';
export const TMUX_NODE_SELECT_ID = 'cd:tmux:nodesel';
export const TMUX_FILTER_ID = 'cd:tmux:filter';
export const TMUX_NAV_PREFIX = 'cd:tmux:nav:';
export const TMUX_SCREEN_PREFIX = 'cd:tmux:scr:';
export const TMUX_SCREEN_REFRESH_PREFIX = 'cd:tmux:sref:';
export const TMUX_SCREEN_CTRLC_PREFIX = 'cd:tmux:ctrlc:';
export const TMUX_RUN_BTN_PREFIX = 'cd:tmux:run:';
export const TMUX_RUN_MODAL_PREFIX = 'cd:tmux:runm:';
export const TMUX_QUICK_RUN_PREFIX = 'cd:tmux:qrun:';
export const TMUX_QUICK_SELECT_PREFIX = 'cd:tmux:qsel:';
export const TMUX_QUICK_NEWWIN_PREFIX = 'cd:tmux:qnwin:';
export const TMUX_NEWSESS_BTN_PREFIX = 'cd:tmux:nsess:';
export const TMUX_NEWSESS_MODAL_PREFIX = 'cd:tmux:nsessm:';
export const TMUX_NEWWIN_BTN_PREFIX = 'cd:tmux:nwin:';
export const TMUX_NEWWIN_MODAL_PREFIX = 'cd:tmux:nwinm:';
export const COLLAB_CONFIRM_PREFIX = 'cd:cc:';
export const COLLAB_TRUST_SELECT_ID = 'cd:ct:add';
export const COLLAB_TRUST_BTN_PREFIX = 'cd:ct:';
export const DM_GATE_PREFIX = 'cd:dm:gate:';
export const DM_DRAFT_PREFIX = 'cd:dm:draft:';
export const DM_DRAFT_MODAL_PREFIX = 'cd:dm:dmodal:';
export const DM_CFG_PREFIX = 'cd:dm:cfg:';

function formatScopeLabel(scope?: MemberScope): string {
  if (scope === 'solo') return '单聊';
  if (scope === 'collab') return '议事厅';
  return '群聊';
}

export function collabReturnMeta(returnScope?: 'group' | 'solo'): {
  code: 's' | 'g';
  label: string;
  emoji: string;
} {
  if (returnScope === 'solo') {
    return { code: 's', label: '退回单聊', emoji: '💬' };
  }
  return { code: 'g', label: '退回事务所', emoji: '🏠' };
}

const MODE_LABELS: Record<NotifyMode, string> = {
  reply: '💬 仅答复 (reply)',
  verbose: '🔍 实时过程 (verbose)',
  quiet: '🔇 静音 (quiet)',
};

const MODE_SHORT: Record<NotifyMode, string> = {
  reply: '仅答复',
  verbose: '实时过程',
  quiet: '静音',
};

const AGENTS_PAGE_SIZE = 4;
const PEEK_PAGE_SIZE = 6;

const HOME_DIR = homedir();

function shortDir(cwd: string): string {
  const clean = cwd.replace(/\/+$/, '');
  if (!clean) return '/';
  if (clean === HOME_DIR) return '~';
  return basename(clean) || '/';
}

function tildePath(cwd: string): string {
  if (!cwd) return '/';
  if (cwd === HOME_DIR) return '~';
  if (cwd.startsWith(`${HOME_DIR}/`)) return `~${cwd.slice(HOME_DIR.length)}`;
  return cwd;
}

/** 按「(节点名 ·) session名 · window名 · paneId」顺序格式化。 */
export function formatPaneCoord(
  p: Pick<DiscoveredPane, 'nodeId' | 'session' | 'windowName' | 'paneId'>,
): string {
  const base = `${p.session} · ${p.windowName} · ${p.paneId}`;
  return p.nodeId ? `${p.nodeId} · ${base}` : base;
}

function providerMention(
  providerId: string,
  fallbackEmoji: string,
  icons?: ProviderIconMap,
): string {
  return icons?.get(providerId.toLowerCase())?.mention ?? fallbackEmoji;
}

function providerSelectEmoji(
  providerId: string,
  fallbackEmoji: string,
  icons?: ProviderIconMap,
): string | { id: string } {
  const icon = icons?.get(providerId.toLowerCase());
  return icon ? { id: icon.id } : fallbackEmoji;
}

function encodeAgentsFilter(filter: string): string {
  return filter.slice(0, 50);
}

function parseAgentsFilter(raw?: string): { node: string; session: string } {
  const clean = raw?.trim();
  if (!clean || clean === 'all') return { node: 'all', session: 'all' };
  const bar = clean.indexOf('|');
  if (bar >= 0) {
    return {
      node: clean.slice(0, bar) || 'all',
      session: clean.slice(bar + 1) || 'all',
    };
  }
  if (clean === 'joined') return { node: 'all', session: 'joined' };
  if (clean === 'n:local') return { node: 'local', session: 'all' };
  if (clean.startsWith('n:')) return { node: clean.slice(2) || 'all', session: 'all' };
  if (clean.startsWith('s:')) return { node: 'all', session: clean };
  return { node: 'all', session: 'all' };
}

function formatAgentsFilterToken(node: string, session: string): string {
  if (!node || node === 'all') return encodeAgentsFilter(session || 'all');
  return encodeAgentsFilter(`${node}|${session || 'all'}`);
}

/**
 * 使用 Discord Components V2 渲染 `/agents` 交互面板（兼顾手机窄屏与桌面端）：
 *  - 多机集群时：第 1 行独立的机器切换栏（≤3 台直接快捷按钮一键切，≥4 台自动用下拉框），第 2 行永远保留独立的 tmux session 筛选下拉框（联动当前所选机器）
 *  - 每条卡片带品牌图标 + 副标题目录 + 单行紧凑按钮（[👁️ 查看] [+ 群聊] [+ 单聊] 或 [👁️ 查看] [🚪 退下]），条间细线分隔
 *  - 每页 4 条，最坏总组件数 ≤ 40 上限，且 customId 全域唯一
 */
export function buildAgentsPanel(
  panes: DiscoveredPane[],
  opts: {
    filter?: string;
    page?: number;
    providerIcons?: ProviderIconMap;
    collabEnabled?: boolean;
  } = {},
): {
  components: ContainerBuilder[];
  flags: MessageFlags.IsComponentsV2;
} {
  const joinedCount = panes.filter((p) => p.alreadyJoined).length;
  const hasRemoteNodes = panes.some((p) => Boolean(p.nodeId));
  const localNodeLabel = panes.find((p) => !p.nodeId)?.nodeLabel || '本机';

  // 1. 统计各机器数量（集群模式下展示独立机器切换栏）
  const nodeCounts = new Map<string, number>();
  for (const p of panes) {
    const nKey = p.nodeId ?? 'local';
    nodeCounts.set(nKey, (nodeCounts.get(nKey) ?? 0) + 1);
  }
  const nodeEntries = hasRemoteNodes
    ? [...nodeCounts.entries()].sort((a, b) => {
        if (a[0] === 'local') return -1;
        if (b[0] === 'local') return 1;
        return a[0].localeCompare(b[0], undefined, { numeric: true });
      })
    : [];

  const parsedFilter = parseAgentsFilter(opts.filter);
  const validNodes = new Set<string>(['all', ...nodeEntries.map(([k]) => k)]);
  const activeNode =
    hasRemoteNodes && validNodes.has(parsedFilter.node) ? parsedFilter.node : 'all';

  // 先按机器过滤出当前机器下的 panes，再统计该机器的 session 下拉项
  const nodeScopedPanes =
    activeNode === 'all'
      ? panes
      : activeNode === 'local'
        ? panes.filter((p) => !p.nodeId)
        : panes.filter((p) => p.nodeId === activeNode);

  const scopedJoinedCount = nodeScopedPanes.filter((p) => p.alreadyJoined).length;
  const qualifySessionWithNode = hasRemoteNodes && activeNode === 'all';

  const sessionCounts = new Map<string, { nodeId?: string; session: string; count: number }>();
  for (const p of nodeScopedPanes) {
    const nKey = p.nodeId ?? 'local';
    const sKey = qualifySessionWithNode ? `${nKey}/${p.session}` : p.session;
    const prev = sessionCounts.get(sKey);
    if (prev) prev.count++;
    else sessionCounts.set(sKey, { nodeId: p.nodeId, session: p.session, count: 1 });
  }

  const maxSessionSlots = Math.max(1, 25 - 1 - (scopedJoinedCount > 0 ? 1 : 0));
  const sessions = [...sessionCounts.entries()]
    .sort((a, b) => {
      const aRemote = a[1].nodeId ? 1 : 0;
      const bRemote = b[1].nodeId ? 1 : 0;
      if (aRemote !== bRemote) return aRemote - bRemote;
      return a[0].localeCompare(b[0], undefined, { numeric: true });
    })
    .slice(0, maxSessionSlots);

  // 校验并规范化 session 筛选值
  const validSessions = new Set<string>(['all', ...(scopedJoinedCount ? ['joined'] : [])]);
  for (const [sKey] of sessions) validSessions.add(encodeAgentsFilter(`s:${sKey}`));
  const activeSession = validSessions.has(parsedFilter.session) ? parsedFilter.session : 'all';
  const filterToken = formatAgentsFilterToken(activeNode, activeSession);

  const filtered = nodeScopedPanes.filter((p) => {
    if (activeSession === 'joined') return p.alreadyJoined;
    if (activeSession.startsWith('s:')) {
      const expected = qualifySessionWithNode
        ? encodeAgentsFilter(`s:${p.nodeId ?? 'local'}/${p.session}`)
        : encodeAgentsFilter(`s:${p.session}`);
      return expected === activeSession;
    }
    return true;
  });

  const pageSize = opts.collabEnabled ? 3 : AGENTS_PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.max(1, Math.min(totalPages, opts.page ?? 1));
  const start = (page - 1) * pageSize;
  const slice = filtered.slice(start, start + pageSize);

  const container = new ContainerBuilder().setAccentColor(0x5865f2);

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      hasRemoteNodes
        ? `### 🌐 集群 Agent · ${panes.length} 个（在场 ${joinedCount}）`
        : `### 🖥️ 本机 Agent · ${panes.length} 个（在场 ${joinedCount}）`,
    ),
  );

  // 多机集群第 1 行：独立机器切换（≤3 台直接快捷按钮一键切，≥4 台下拉框，确保组件数 ≤ 40）
  if (hasRemoteNodes && nodeEntries.length > 0) {
    if (nodeEntries.length <= 3) {
      const nodeRow = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${AGENTS_NODE_BTN_PREFIX}all`)
          .setLabel(`全部 (${panes.length})`)
          .setEmoji('🌐')
          .setStyle(activeNode === 'all' ? ButtonStyle.Primary : ButtonStyle.Secondary)
          .setDisabled(activeNode === 'all'),
      );
      for (const [nKey, count] of nodeEntries) {
        const isLocal = nKey === 'local';
        const isCur = activeNode === nKey;
        const label = isLocal ? `${localNodeLabel} (${count})` : `${nKey} (${count})`;
        nodeRow.addComponents(
          new ButtonBuilder()
            .setCustomId(`${AGENTS_NODE_BTN_PREFIX}${nKey}`)
            .setLabel(label.slice(0, 80))
            .setEmoji(isLocal ? '🖥️' : '💻')
            .setStyle(isCur ? ButtonStyle.Primary : ButtonStyle.Secondary)
            .setDisabled(isCur),
        );
      }
      container.addActionRowComponents(nodeRow);
    } else {
      const nodeOptions = [
        {
          label: `全部机器（${panes.length}）`,
          value: 'all',
          emoji: '🌐',
          default: activeNode === 'all',
        },
        ...nodeEntries.slice(0, 24).map(([nKey, count]) => {
          const isLocal = nKey === 'local';
          return {
            label: `${isLocal ? `${localNodeLabel}（本机）` : nKey}（${count}）`.slice(0, 100),
            value: nKey,
            emoji: isLocal ? '🖥️' : '💻',
            default: activeNode === nKey,
          };
        }),
      ];
      container.addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(AGENTS_NODE_SELECT_ID)
            .setPlaceholder('🌐 选择机器节点…')
            .addOptions(nodeOptions),
        ),
      );
    }
  }

  // 第 2 行（单机时为第 1 行）：永远保留独立的 tmux session 筛选下拉框（联动当前所选机器）
  if (nodeScopedPanes.length) {
    const scopeName =
      activeNode === 'all'
        ? '全部 Agent'
        : activeNode === 'local'
          ? `${localNodeLabel} 全部 Session`
          : `${activeNode} 全部 Session`;
    const filterOptions: {
      label: string;
      value: string;
      emoji: string;
      default?: boolean;
    }[] = [
      {
        label: `${scopeName}（${nodeScopedPanes.length}）`.slice(0, 100),
        value: formatAgentsFilterToken(activeNode, 'all'),
        emoji: '📋',
        default: activeSession === 'all',
      },
    ];
    if (scopedJoinedCount > 0) {
      filterOptions.push({
        label: `已在作战室（${scopedJoinedCount}）`,
        value: formatAgentsFilterToken(activeNode, 'joined'),
        emoji: '🟢',
        default: activeSession === 'joined',
      });
    }
    for (const [sKey, meta] of sessions) {
      const sessionCode = encodeAgentsFilter(`s:${sKey}`);
      const sessLabel = qualifySessionWithNode
        ? `${meta.nodeId ?? localNodeLabel} · ${meta.session}（${meta.count}）`
        : `${meta.session}（${meta.count}）`;
      filterOptions.push({
        label: sessLabel.slice(0, 100),
        value: formatAgentsFilterToken(activeNode, sessionCode),
        emoji: '📂',
        default: activeSession === sessionCode,
      });
    }

    container.addActionRowComponents(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(AGENTS_FILTER_ID)
          .setPlaceholder('📂 按 tmux session 筛选…')
          .addOptions(filterOptions.slice(0, 25)),
      ),
    );
  }

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
  );

  if (!slice.length) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        hasRemoteNodes || activeSession !== 'all'
          ? '当前筛选条件下没有检测到运行中的 Agent。'
          : '本机 tmux 里当前没有检测到运行中的 Agent。',
      ),
    );
  } else {
    for (let i = 0; i < slice.length; i++) {
      const p = slice[i]!;
      if (i > 0) {
        container.addSeparatorComponents(
          new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
        );
      }

      const icon = providerMention(p.providerId, p.emoji, opts.providerIcons);
      const paneRef = encodePaneRef(p.paneId, p.nodeId);
      const nodePrefix =
        hasRemoteNodes && activeNode === 'all' && !activeSession.startsWith('s:')
          ? p.nodeId
            ? `💻 \`${p.nodeId}\` `
            : `🖥️ \`${p.nodeLabel || localNodeLabel}\` `
          : '';
      const coord = activeSession.startsWith('s:')
        ? `${nodePrefix}**${p.windowName}** \`${p.paneId}\``
        : `${nodePrefix}**${p.session} · ${p.windowName}** \`${p.paneId}\``;
      const metaLine = p.alreadyJoined
        ? `-# 🟢 **${p.memberAlias}**（${formatScopeLabel(p.memberScope)}） · 📁 ${shortDir(p.cwd)}`
        : `-# 📁 ${shortDir(p.cwd)}`;

      container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(`${icon} ${coord}\n${metaLine}`),
      );

      const btnRow = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${AGENTS_ROW_PEEK_PREFIX}${paneRef}`)
          .setLabel('查看')
          .setEmoji('👀')
          .setStyle(ButtonStyle.Secondary),
      );

      if (p.alreadyJoined && p.memberId) {
        if (p.memberScope === 'collab') {
          const ret = collabReturnMeta(p.memberReturnScope);
          btnRow.addComponents(
            new ButtonBuilder()
              .setCustomId(`${AGENTS_ROW_SCOPE_PREFIX}${ret.code}:${p.memberId}:${page}:${filterToken}`)
              .setLabel(ret.label)
              .setEmoji(ret.emoji)
              .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
              .setCustomId(`${AGENTS_ROW_LEAVE_PREFIX}${p.memberId}:${page}:${filterToken}`)
              .setLabel('退出群聊')
              .setEmoji('🚪')
              .setStyle(ButtonStyle.Danger),
          );
        } else {
          const toSolo = p.memberScope !== 'solo';
          btnRow.addComponents(
            new ButtonBuilder()
              .setCustomId(
                `${AGENTS_ROW_SCOPE_PREFIX}${toSolo ? 's' : 'g'}:${p.memberId}:${page}:${filterToken}`,
              )
              .setLabel(toSolo ? '转单聊' : '转群聊')
              .setEmoji(toSolo ? '💬' : '👥')
              .setStyle(toSolo ? ButtonStyle.Primary : ButtonStyle.Secondary),
          );
          if (opts.collabEnabled) {
            btnRow.addComponents(
              new ButtonBuilder()
                .setCustomId(`${AGENTS_ROW_SCOPE_PREFIX}c:${p.memberId}:${page}:${filterToken}`)
                .setLabel('进议事厅')
                .setEmoji('🏛️')
                .setStyle(ButtonStyle.Secondary),
            );
          }
          btnRow.addComponents(
            new ButtonBuilder()
              .setCustomId(`${AGENTS_ROW_LEAVE_PREFIX}${p.memberId}:${page}:${filterToken}`)
              .setLabel('退下')
              .setEmoji('🚪')
              .setStyle(ButtonStyle.Danger),
          );
        }
      } else {
        btnRow.addComponents(
          new ButtonBuilder()
            .setCustomId(`${AGENTS_ROW_JOIN_PREFIX}group:${paneRef}`)
            .setLabel('+ 群聊')
            .setStyle(ButtonStyle.Primary),
          new ButtonBuilder()
            .setCustomId(`${AGENTS_ROW_JOIN_PREFIX}solo:${paneRef}`)
            .setLabel('+ 单聊')
            .setStyle(ButtonStyle.Secondary),
        );
        if (opts.collabEnabled) {
          btnRow.addComponents(
            new ButtonBuilder()
              .setCustomId(`${AGENTS_ROW_JOIN_PREFIX}collab:${paneRef}`)
              .setLabel('+ 议事厅')
              .setStyle(ButtonStyle.Secondary),
          );
        }
      }

      container.addActionRowComponents(btnRow);
    }
  }

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
  );

  const navRow = new ActionRowBuilder<MessageActionRowComponentBuilder>();
  if (totalPages > 1) {
    navRow.addComponents(
      new ButtonBuilder()
        .setCustomId(`${AGENTS_NAV_PREFIX}prev:${Math.max(1, page - 1)}:${filterToken}`)
        .setEmoji('◀️')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page <= 1),
      new ButtonBuilder()
        .setCustomId(`${AGENTS_NAV_PREFIX}cur:${page}:${filterToken}`)
        .setLabel(`${page}/${totalPages}`)
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(true),
      new ButtonBuilder()
        .setCustomId(`${AGENTS_NAV_PREFIX}next:${Math.min(totalPages, page + 1)}:${filterToken}`)
        .setEmoji('▶️')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page >= totalPages),
    );
  }
  const refBtn = new ButtonBuilder()
    .setCustomId(`${AGENTS_NAV_PREFIX}ref:${page}:${filterToken}`)
    .setEmoji('🔄')
    .setStyle(ButtonStyle.Secondary);
  if (totalPages <= 1) refBtn.setLabel('刷新');
  navRow.addComponents(
    refBtn,
    new ButtonBuilder()
      .setCustomId(PEEK_CLOSE_ID)
      .setLabel('关闭')
      .setEmoji('✖️')
      .setStyle(ButtonStyle.Secondary),
  );
  container.addActionRowComponents(navRow);

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
  };
}

const TMUX_PAGE_SIZE = 4;

/**
 * 渲染 `/tmux list` 多机 tmux 控制台（Components V2，最坏 ≤ 38 组件）：
 *  - 第 1 行（多机时）：机器切换按钮（`ffl` / `mbp` / ...），当前机器一目了然
 *  - 第 2 行：当前机器的 session 筛选下拉框
 *  - 主体：每页 4 个 pane（含普通 zsh / node / Agent），每行配 [👁️ 看屏] [⌨️ 执行]
 *  - 底部：一键 [➕ 新建 Session] [🪟 新建 Window] + 翻页 / 刷新 / 关闭
 */
export function buildTmuxPanel(
  allPanes: TmuxPaneView[],
  opts: {
    nodes?: ClusterNodeSummary[];
    filter?: string;
    page?: number;
    quickCommands?: TmuxQuickCommand[];
  } = {},
): {
  components: ContainerBuilder[];
  flags: MessageFlags.IsComponentsV2;
  activeNodeKey: string;
  filterToken: string;
} {
  const localLabel =
    opts.nodes?.find((n) => n.local)?.nodeId ??
    allPanes.find((p) => !p.nodeId)?.nodeLabel ??
    'local';

  // 统计各在线机器的 pane 数（即使某台机器当前 0 个 session 也保留切换入口，方便新建首个 session）
  const nodeMap = new Map<string, { label: string; isLocal: boolean; count: number }>();
  nodeMap.set('local', { label: localLabel, isLocal: true, count: 0 });
  for (const n of opts.nodes ?? []) {
    if (n.local) {
      nodeMap.set('local', { label: n.nodeId, isLocal: true, count: 0 });
    } else if (n.online) {
      nodeMap.set(n.nodeId, { label: n.nodeId, isLocal: false, count: 0 });
    }
  }
  for (const p of allPanes) {
    const key = p.nodeId ?? 'local';
    const prev = nodeMap.get(key);
    if (prev) prev.count++;
    else nodeMap.set(key, { label: p.nodeLabel, isLocal: !p.nodeId, count: 1 });
  }

  const nodeEntries = [...nodeMap.entries()].sort((a, b) => {
    if (a[0] === 'local') return -1;
    if (b[0] === 'local') return 1;
    return a[0].localeCompare(b[0], undefined, { numeric: true });
  });
  const hasMultipleNodes = nodeEntries.length > 1;

  const parsed = parseAgentsFilter(opts.filter);
  const activeNodeKey =
    parsed.node !== 'all' && nodeMap.has(parsed.node) ? parsed.node : 'local';
  const activeNodeMeta = nodeMap.get(activeNodeKey)!;

  const nodePanes = allPanes.filter((p) => (p.nodeId ?? 'local') === activeNodeKey);
  const sessionCounts = new Map<string, number>();
  for (const p of nodePanes) {
    sessionCounts.set(p.session, (sessionCounts.get(p.session) ?? 0) + 1);
  }
  const sessions = [...sessionCounts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))
    .slice(0, 24);

  const validSessions = new Set<string>(['all', ...sessions.map(([s]) => encodeAgentsFilter(`s:${s}`))]);
  const activeSession = validSessions.has(parsed.session) ? parsed.session : 'all';
  const filterToken = formatAgentsFilterToken(activeNodeKey, activeSession);
  const activeSessionName = activeSession.startsWith('s:') ? activeSession.slice(2) : '';

  const filtered = activeSession.startsWith('s:')
    ? nodePanes.filter((p) => encodeAgentsFilter(`s:${p.session}`) === activeSession)
    : nodePanes;

  const quickCommands = (opts.quickCommands ?? []).slice(0, 5);
  const pageSize = quickCommands.length > 0 ? 3 : TMUX_PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.max(1, Math.min(totalPages, opts.page ?? 1));
  const start = (page - 1) * pageSize;
  const slice = filtered.slice(start, start + pageSize);

  const container = new ContainerBuilder().setAccentColor(0x2da44e);
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      `### 🛠️ tmux 控制台 · ${activeNodeMeta.isLocal ? '🖥️' : '💻'} **${activeNodeMeta.label}**（${sessions.length} session · ${nodePanes.length} pane）`,
    ),
  );

  // 第 1 行（多机时）：机器切换
  if (hasMultipleNodes) {
    if (nodeEntries.length <= 3) {
      const nodeRow = new ActionRowBuilder<MessageActionRowComponentBuilder>();
      for (const [nKey, meta] of nodeEntries) {
        const isCur = nKey === activeNodeKey;
        nodeRow.addComponents(
          new ButtonBuilder()
            .setCustomId(`${TMUX_NODE_BTN_PREFIX}${nKey}`)
            .setLabel(`${meta.label} (${meta.count})`.slice(0, 80))
            .setEmoji(meta.isLocal ? '🖥️' : '💻')
            .setStyle(isCur ? ButtonStyle.Primary : ButtonStyle.Secondary)
            .setDisabled(isCur),
        );
      }
      container.addActionRowComponents(nodeRow);
    } else {
      container.addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(TMUX_NODE_SELECT_ID)
            .setPlaceholder('🌐 选择机器节点…')
            .addOptions(
              nodeEntries.slice(0, 25).map(([nKey, meta]) => ({
                label: `${meta.isLocal ? `${meta.label}（本机）` : meta.label}（${meta.count}）`.slice(
                  0,
                  100,
                ),
                value: nKey,
                emoji: meta.isLocal ? '🖥️' : '💻',
                default: nKey === activeNodeKey,
              })),
            ),
        ),
      );
    }
  }

  // 第 2 行：当前机器的 session 筛选下拉框
  if (sessions.length) {
    const sessOpts = [
      {
        label: `${activeNodeMeta.label} 全部 Session（${nodePanes.length}）`.slice(0, 100),
        value: formatAgentsFilterToken(activeNodeKey, 'all'),
        emoji: '📋',
        default: activeSession === 'all',
      },
      ...sessions.map(([s, count]) => {
        const code = encodeAgentsFilter(`s:${s}`);
        return {
          label: `${s}（${count}）`.slice(0, 100),
          value: formatAgentsFilterToken(activeNodeKey, code),
          emoji: '📂',
          default: activeSession === code,
        };
      }),
    ];
    container.addActionRowComponents(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(TMUX_FILTER_ID)
          .setPlaceholder('📂 按 tmux session 筛选…')
          .addOptions(sessOpts.slice(0, 25)),
      ),
    );
  }

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
  );

  if (!slice.length) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `**${activeNodeMeta.label}** 当前没有运行中的 tmux pane，点下方「➕ 新建 Session」即可开一个。`,
      ),
    );
  } else {
    for (let i = 0; i < slice.length; i++) {
      const p = slice[i]!;
      if (i > 0) {
        container.addSeparatorComponents(
          new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
        );
      }
      const paneRef = encodePaneRef(p.paneId, p.nodeId);
      const coord = activeSession.startsWith('s:')
        ? `**${p.windowName}** \`${p.paneId}\``
        : `**${p.session} · ${p.windowName}** \`${p.paneId}\``;
      const joinedTag = p.alreadyJoined ? ` · 🟢 ${p.memberAlias}` : '';
      container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `${coord} · \`${p.fg || 'sh'}\`${joinedTag}\n-# 📁 ${shortDir(p.cwd)}`,
        ),
      );
      container.addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`${TMUX_SCREEN_PREFIX}${paneRef}`)
            .setLabel('看屏')
            .setEmoji('👀')
            .setStyle(ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(`${TMUX_RUN_BTN_PREFIX}${paneRef}`)
            .setLabel('执行命令')
            .setEmoji('🚀')
            .setStyle(ButtonStyle.Primary),
        ),
      );
    }
  }

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
  );

  // 新建操作栏：在当前所选机器上快速建 Session / Window
  const defaultSessForModal = activeSessionName || sessions[0]?.[0] || '';
  const createRow = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${TMUX_NEWSESS_BTN_PREFIX}${activeNodeKey}`)
      .setLabel('新建 Session')
      .setEmoji('➕')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`${TMUX_NEWWIN_BTN_PREFIX}${activeNodeKey}:${defaultSessForModal.slice(0, 40)}`)
      .setLabel('新建 Window')
      .setEmoji('🪟')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(sessions.length === 0),
  );
  container.addActionRowComponents(createRow);

  if (quickCommands.length > 0) {
    const quickRow = new ActionRowBuilder<MessageActionRowComponentBuilder>();
    for (let i = 0; i < quickCommands.length; i++) {
      const cmd = quickCommands[i]!;
      quickRow.addComponents(
        new ButtonBuilder()
          .setCustomId(
            `${TMUX_QUICK_NEWWIN_PREFIX}${i}:${activeNodeKey}:${defaultSessForModal.slice(0, 40)}`,
          )
          .setLabel(`新开 ${cmd.label}`.slice(0, 80))
          .setEmoji(cmd.emoji || '⚡')
          .setStyle(ButtonStyle.Primary)
          .setDisabled(sessions.length === 0),
      );
    }
    container.addActionRowComponents(quickRow);
  }

  const navRow = new ActionRowBuilder<MessageActionRowComponentBuilder>();
  if (totalPages > 1) {
    navRow.addComponents(
      new ButtonBuilder()
        .setCustomId(`${TMUX_NAV_PREFIX}prev:${Math.max(1, page - 1)}:${filterToken}`)
        .setEmoji('◀️')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page <= 1),
      new ButtonBuilder()
        .setCustomId(`${TMUX_NAV_PREFIX}cur:${page}:${filterToken}`)
        .setLabel(`${page}/${totalPages}`)
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(true),
      new ButtonBuilder()
        .setCustomId(`${TMUX_NAV_PREFIX}next:${Math.min(totalPages, page + 1)}:${filterToken}`)
        .setEmoji('▶️')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page >= totalPages),
    );
  }
  const refBtn = new ButtonBuilder()
    .setCustomId(`${TMUX_NAV_PREFIX}ref:${page}:${filterToken}`)
    .setEmoji('🔄')
    .setStyle(ButtonStyle.Secondary);
  if (totalPages <= 1) refBtn.setLabel('刷新');
  navRow.addComponents(
    refBtn,
    new ButtonBuilder()
      .setCustomId(PEEK_CLOSE_ID)
      .setLabel('关闭')
      .setEmoji('✖️')
      .setStyle(ButtonStyle.Secondary),
  );
  container.addActionRowComponents(navRow);

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    activeNodeKey,
    filterToken,
  };
}

/** 渲染单个 tmux pane 实时截屏 + 快捷执行/中断/一键拉进作战室按钮。 */
export function buildTmuxScreenPanel(
  pane: TmuxPaneView,
  screenTail: string | undefined,
  opts: { statusNote?: string; quickCommands?: TmuxQuickCommand[] } = {},
): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
} {
  const paneRef = encodePaneRef(pane.paneId, pane.nodeId);
  const safeScreen = (screenTail || '(终端屏幕为空)').replace(/```/g, "'''").slice(-3200);
  const lines = [
    ...(opts.statusNote ? [opts.statusNote] : []),
    `📁 \`${pane.cwd}\` · 前台进程：\`${pane.fg || 'sh'}\`${
      pane.alreadyJoined ? ` · 🟢 已入群（**${pane.memberAlias}**）` : ''
    }`,
    `\`\`\`text\n${safeScreen}\n\`\`\``,
  ];

  const embed = new EmbedBuilder()
    .setColor(0x2da44e)
    .setAuthor({
      name: `${pane.nodeId ? '💻' : '🖥️'} ${pane.nodeLabel} · ${pane.session} · ${pane.windowName} · ${pane.paneId}`,
    })
    .setDescription(lines.join('\n').slice(0, 4090));

  const row1 = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${TMUX_SCREEN_REFRESH_PREFIX}${paneRef}`)
      .setLabel('刷新')
      .setEmoji('🔄')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`${TMUX_RUN_BTN_PREFIX}${paneRef}`)
      .setLabel('执行命令')
      .setEmoji('🚀')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`${TMUX_SCREEN_CTRLC_PREFIX}${paneRef}`)
      .setLabel('Ctrl+C')
      .setEmoji('✋')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(PEEK_CLOSE_ID)
      .setLabel('关闭')
      .setEmoji('✖️')
      .setStyle(ButtonStyle.Secondary),
  );

  const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [row1];
  const quickCommands = opts.quickCommands ?? [];
  if (quickCommands.length > 0) {
    const quickBtnRow = new ActionRowBuilder<MessageActionRowComponentBuilder>();
    for (let i = 0; i < Math.min(quickCommands.length, 5); i++) {
      const cmd = quickCommands[i]!;
      quickBtnRow.addComponents(
        new ButtonBuilder()
          .setCustomId(`${TMUX_QUICK_RUN_PREFIX}${i}:${paneRef}`)
          .setLabel(cmd.label.slice(0, 80))
          .setEmoji(cmd.emoji || '⚡')
          .setStyle(ButtonStyle.Primary),
      );
    }
    components.push(quickBtnRow);

    if (quickCommands.length > 5) {
      components.push(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(`${TMUX_QUICK_SELECT_PREFIX}${paneRef}`)
            .setPlaceholder('⚡ 更多常用命令一键运行…')
            .addOptions(
              quickCommands.slice(5, 25).map((cmd, offset) => ({
                label: cmd.label.slice(0, 100),
                description: cmd.command.slice(0, 100),
                value: String(5 + offset),
                emoji: cmd.emoji || '⚡',
              })),
            ),
        ),
      );
    }
  }
  if (!pane.alreadyJoined) {
    components.push(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${AGENTS_ROW_JOIN_PREFIX}group:${paneRef}`)
          .setLabel('+ 拉入群聊')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`${AGENTS_ROW_JOIN_PREFIX}solo:${paneRef}`)
          .setLabel('+ 开单聊频道')
          .setStyle(ButtonStyle.Success),
      ),
    );
  }
  return { embeds: [embed], components };
}

export function buildTmuxNewSessionModal(nodeKey: string, nodeLabel: string): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`${TMUX_NEWSESS_MODAL_PREFIX}${nodeKey}`)
    .setTitle(`新建 tmux Session (${nodeLabel})`.slice(0, 45));

  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(
      new TextInputBuilder()
        .setCustomId('name')
        .setLabel('Session 名称')
        .setPlaceholder('例如：dev、work、ios')
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setMaxLength(64),
    ),
    new ActionRowBuilder<TextInputBuilder>().addComponents(
      new TextInputBuilder()
        .setCustomId('window')
        .setLabel('首个 Window 名称（可选）')
        .setPlaceholder('例如：agy、main、shell')
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setMaxLength(64),
    ),
    new ActionRowBuilder<TextInputBuilder>().addComponents(
      new TextInputBuilder()
        .setCustomId('cwd')
        .setLabel('工作目录（可选，支持 ~）')
        .setPlaceholder('例如：~/code/mycode/project（留空默认 ~）')
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setMaxLength(200),
    ),
    new ActionRowBuilder<TextInputBuilder>().addComponents(
      new TextInputBuilder()
        .setCustomId('command')
        .setLabel('启动命令（可选）')
        .setPlaceholder('例如：agy、cl、codex、npm run dev')
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setMaxLength(300),
    ),
  );
  return modal;
}

export function buildTmuxNewWindowModal(
  nodeKey: string,
  nodeLabel: string,
  defaultSession?: string,
): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`${TMUX_NEWWIN_MODAL_PREFIX}${nodeKey}`)
    .setTitle(`新建 tmux Window (${nodeLabel})`.slice(0, 45));

  const sessInput = new TextInputBuilder()
    .setCustomId('session')
    .setLabel('目标 Session 名称')
    .setPlaceholder('例如：work、dev、agents')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(64);
  if (defaultSession?.trim()) sessInput.setValue(defaultSession.trim().slice(0, 64));

  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(sessInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(
      new TextInputBuilder()
        .setCustomId('window')
        .setLabel('新 Window 名称（可选）')
        .setPlaceholder('例如：agy、claude、codex、logs')
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setMaxLength(64),
    ),
    new ActionRowBuilder<TextInputBuilder>().addComponents(
      new TextInputBuilder()
        .setCustomId('cwd')
        .setLabel('工作目录（可选，留空继承该 Session 目录）')
        .setPlaceholder('例如：~/code/mycode/project')
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setMaxLength(200),
    ),
    new ActionRowBuilder<TextInputBuilder>().addComponents(
      new TextInputBuilder()
        .setCustomId('command')
        .setLabel('启动命令（可选）')
        .setPlaceholder('例如：agy、cl、codex、git status')
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setMaxLength(300),
    ),
  );
  return modal;
}

export function buildTmuxRunModal(paneRef: string): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`${TMUX_RUN_MODAL_PREFIX}${paneRef}`)
    .setTitle(`在 ${paneRef} 执行命令`.slice(0, 45));

  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(
      new TextInputBuilder()
        .setCustomId('command')
        .setLabel('要发送到终端执行的命令')
        .setPlaceholder('例如：git status、agy、cl、codex、npm test')
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true)
        .setMaxLength(1000),
    ),
  );
  return modal;
}

export function buildPeekPanel(
  preview: PaneContextPreview,
  opts: {
    view?: 'turns' | 'screen';
    page?: number;
    allPanes?: DiscoveredPane[];
    providerIcons?: ProviderIconMap;
    collabEnabled?: boolean;
  } = {},
): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
} {
  const { pane, recentTurns, screenTail } = preview;
  const view = opts.view ?? 'turns';
  const statusLine = pane.alreadyJoined
    ? `🟢 已在作战室：**${pane.memberAlias}**（${formatScopeLabel(pane.memberScope)}）`
    : '⚪ 尚未加入作战室';

  const totalTurns = recentTurns.length;
  const hasTurns = totalTurns > 0;
  const showTurns = view === 'turns' && hasTurns;
  const totalPages = Math.max(1, Math.ceil(totalTurns / PEEK_PAGE_SIZE));
  // 默认落到最新一页（末页）
  const rawPage = opts.page ?? totalPages;
  const page = Math.max(1, Math.min(totalPages, rawPage));
  const startIdx = (page - 1) * PEEK_PAGE_SIZE;
  const pageTurns = recentTurns.slice(startIdx, startIdx + PEEK_PAGE_SIZE);

  const agentColor =
    pane.roleColor ??
    (pane.providerId === 'claude' ? 0xfb6f5f : pane.providerId === 'codex' ? 0x10a37f : 0x58a6ff);
  const providerIcon = opts.providerIcons?.get(pane.providerId.toLowerCase());
  const iconMention = providerMention(pane.providerId, pane.emoji, opts.providerIcons);
  const agentName = pane.memberAlias ?? pane.providerLabel;

  const headerEmbed = new EmbedBuilder()
    .setAuthor({
      name: `${pane.providerLabel} · ${formatPaneCoord(pane)}`,
      ...(providerIcon?.url ? { iconURL: providerIcon.url } : {}),
    })
    .setColor(pane.alreadyJoined ? 0x3fb950 : 0x5865f2)
    .setDescription(
      [
        `📁 \`${pane.cwd}\``,
        `状态：${statusLine}`,
        showTurns
          ? `📜 原生对话 第 **${page}/${totalPages}** 页（共 ${totalTurns} 条 · 绿色缩进 = 我，彩条左对齐 = ${iconMention} ${agentName}）`
          : hasTurns
            ? '🖥️ 当前显示实时终端屏幕尾部'
            : '⚠️ 暂未定位到原生会话文件，回退显示实时终端屏幕尾部',
      ].join('\n'),
    );

  const embeds: EmbedBuilder[] = [headerEmbed];

  if (showTurns) {
    const perCardMax = Math.min(720, Math.floor(4600 / Math.max(1, pageTurns.length)));
    for (let i = 0; i < pageTurns.length; i++) {
      const turn = pageTurns[i]!;
      const seq = startIdx + i + 1;
      const isUser = turn.role === 'user';
      const cleanedTurn = cleanDiscordMarkdown(turn.text);
      const rawBody =
        cleanedTurn.length > perCardMax
          ? `${cleanedTurn.slice(0, perCardMax - 1).trimEnd()}…`
          : cleanedTurn;
      // Discord 客户端不支持气泡右对齐；用「绿条 + 引用缩进」vs「彩条 + 顶格左对齐」拉开视觉层级
      const body = isUser
        ? (rawBody || '(空消息)')
            .split('\n')
            .map((l) => `> ${l}`)
            .join('\n')
        : rawBody || '(空消息)';

      embeds.push(
        new EmbedBuilder()
          .setColor(isUser ? 0x3fb950 : agentColor)
          .setAuthor({
            name: isUser ? `👤 我  ·  #${seq}` : `${agentName}  ·  #${seq}`,
            ...(!isUser && providerIcon?.url ? { iconURL: providerIcon.url } : {}),
          })
          .setDescription(body),
      );
    }
  } else {
    const safeScreen = (screenTail || '(屏幕为空)').replace(/```/g, "'''").slice(-2600);
    embeds.push(
      new EmbedBuilder()
        .setColor(0x4e5058)
        .setAuthor({ name: '🖥️ 终端当前屏幕（尾部）' })
        .setDescription(`\`\`\`text\n${safeScreen}\n\`\`\``),
    );
  }

  const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [];
  const paneRef = encodePaneRef(pane.paneId, pane.nodeId);

  // Row 1：分页栏（仅对话视图显示，支持 ⏮ ◀ 🔄页码 ▶ ⏭）
  if (showTurns) {
    const isFirst = page <= 1;
    const isLast = page >= totalPages;
    components.push(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${PEEK_PAGE_PREFIX}first:1:${paneRef}`)
          .setEmoji('⏮️')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(isFirst),
        new ButtonBuilder()
          .setCustomId(`${PEEK_PAGE_PREFIX}prev:${Math.max(1, page - 1)}:${paneRef}`)
          .setEmoji('◀️')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(isFirst),
        new ButtonBuilder()
          .setCustomId(`${PEEK_REFRESH_PREFIX}turns:${page}:${paneRef}`)
          .setLabel(`${page}/${totalPages}`)
          .setEmoji('🔄')
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(`${PEEK_PAGE_PREFIX}next:${Math.min(totalPages, page + 1)}:${paneRef}`)
          .setEmoji('▶️')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(isLast),
        new ButtonBuilder()
          .setCustomId(`${PEEK_PAGE_PREFIX}last:last:${paneRef}`)
          .setEmoji('⏭️')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(isLast),
      ),
    );
  }

  // Row 2：动作栏（拉入主群 / 开单聊 / 进议事厅 / 退下 / 切视图）
  const actionRow = new ActionRowBuilder<MessageActionRowComponentBuilder>();
  let collabBtn: ButtonBuilder | undefined;
  if (!pane.alreadyJoined) {
    actionRow.addComponents(
      new ButtonBuilder()
        .setCustomId(`${PEEK_JOIN_PREFIX}group:${paneRef}`)
        .setLabel('拉入主群')
        .setEmoji('➕')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`${PEEK_JOIN_PREFIX}solo:${paneRef}`)
        .setLabel('开单聊频道')
        .setEmoji('💬')
        .setStyle(ButtonStyle.Success),
    );
    if (opts.collabEnabled) {
      collabBtn = new ButtonBuilder()
        .setCustomId(`${PEEK_JOIN_PREFIX}collab:${paneRef}`)
        .setLabel('进议事厅')
        .setEmoji('🏛️')
        .setStyle(ButtonStyle.Secondary);
    }
  } else if (pane.memberId) {
    if (pane.memberScope === 'collab') {
      const ret = collabReturnMeta(pane.memberReturnScope);
      actionRow.addComponents(
        new ButtonBuilder()
          .setCustomId(`${PEEK_SCOPE_PREFIX}${ret.code}:${pane.memberId}:${paneRef}`)
          .setLabel(ret.label)
          .setEmoji(ret.emoji)
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`${DISMISS_BTN_PREFIX}${pane.memberId}`)
          .setLabel('退出群聊')
          .setEmoji('🚪')
          .setStyle(ButtonStyle.Danger),
      );
    } else {
      const toSolo = pane.memberScope !== 'solo';
      actionRow.addComponents(
        new ButtonBuilder()
          .setCustomId(`${PEEK_SCOPE_PREFIX}${toSolo ? 's' : 'g'}:${pane.memberId}:${paneRef}`)
          .setLabel(toSolo ? '转单聊' : '转群聊')
          .setEmoji(toSolo ? '💬' : '👥')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`${DISMISS_BTN_PREFIX}${pane.memberId}`)
          .setLabel(`让 ${pane.memberAlias} 退下`)
          .setEmoji('🚪')
          .setStyle(ButtonStyle.Danger),
      );
      if (opts.collabEnabled) {
        collabBtn = new ButtonBuilder()
          .setCustomId(`${PEEK_SCOPE_PREFIX}c:${pane.memberId}:${paneRef}`)
          .setLabel('进议事厅')
          .setEmoji('🏛️')
          .setStyle(ButtonStyle.Secondary);
      }
    }
  }

  if (hasTurns) {
    actionRow.addComponents(
      new ButtonBuilder()
        .setCustomId(`${PEEK_VIEW_PREFIX}${showTurns ? 'screen' : 'turns'}:${paneRef}`)
        .setLabel(showTurns ? '看实时终端' : '看对话记录')
        .setEmoji(showTurns ? '🖥️' : '📜')
        .setStyle(ButtonStyle.Secondary),
    );
  }

  if (!showTurns) {
    actionRow.addComponents(
      new ButtonBuilder()
        .setCustomId(`${PEEK_REFRESH_PREFIX}screen:1:${paneRef}`)
        .setLabel('刷新')
        .setEmoji('🔄')
        .setStyle(ButtonStyle.Secondary),
    );
  }

  actionRow.addComponents(
    new ButtonBuilder()
      .setCustomId(PEEK_CLOSE_ID)
      .setLabel('关闭预览')
      .setEmoji('✖️')
      .setStyle(ButtonStyle.Secondary),
  );

  if (collabBtn && actionRow.components.length < 5) {
    actionRow.addComponents(collabBtn);
    collabBtn = undefined;
  }

  components.push(actionRow);
  if (collabBtn) {
    components.push(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(collabBtn),
    );
  }

  // Row 3：快速切换看另一个 Agent，原地覆盖当前卡片，不产生多余消息
  if (opts.allPanes?.length) {
    const switchOptions = opts.allPanes.slice(0, 25).map((p) => {
      const optRef = encodePaneRef(p.paneId, p.nodeId);
      const isCur = optRef === paneRef;
      const tag = isCur
        ? ' [当前]'
        : p.alreadyJoined
          ? ` [${p.memberAlias}]`
          : '';
      return {
        label: `${formatPaneCoord(p)}${tag}`.slice(0, 100),
        description: `${p.providerLabel} · ${tildePath(p.cwd)}`.slice(0, 100),
        value: optRef,
        emoji: providerSelectEmoji(p.providerId, p.emoji, opts.providerIcons),
        default: isCur,
      };
    });
    components.push(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(AGENTS_SELECT_PEEK_ID)
          .setPlaceholder('👁️ 切换查看其他 Agent 上下文（原地覆盖）')
          .addOptions(switchOptions),
      ),
    );
  }

  return { embeds, components };
}

export function buildJoinModal(
  scope: MemberScope,
  paneRef: string,
  collabChannelId?: string,
): ModalBuilder {
  const { nodeId, paneId } = parsePaneRef(paneRef);
  const label = nodeId ? `${nodeId}@${paneId}` : paneId;
  const scopeToken =
    scope === 'collab' && collabChannelId ? `collab@${collabChannelId}` : scope;
  const modal = new ModalBuilder()
    .setCustomId(`${AGENTS_MODAL_PREFIX}${scopeToken}:${paneRef}`)
    .setTitle(
      (scope === 'solo'
        ? `💬 给单聊小弟赐名 (${label})`
        : scope === 'collab'
          ? `🏛️ 给议事厅小弟赐名 (${label})`
          : `🎩 给进群小弟赐名 (${label})`).slice(0, 45),
    );

  const nameInput = new TextInputBuilder()
    .setCustomId('alias')
    .setLabel('小弟名字（群里 @ 和展示用的名字）')
    .setPlaceholder('例如：阿强、前端、修登录、小助手')
    .setStyle(TextInputStyle.Short)
    .setMaxLength(32)
    .setRequired(true);

  const taskInput = new TextInputBuilder()
    .setCustomId('task')
    .setLabel('任务备注（可选）')
    .setPlaceholder('例如：修 auth token 过期问题')
    .setStyle(TextInputStyle.Short)
    .setMaxLength(120)
    .setRequired(false);

  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(nameInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(taskInput),
  );
  return modal;
}

export function formatSwitchScopeResult(res: SwitchScopeResult): string {
  if (!res.ok) return `❌ 切换失败：${res.error}`;
  const m = res.member;
  if (!res.changed) {
    if (m.scope === 'solo') {
      return `ℹ️ **${m.alias}** 已经在单聊中${m.threadId ? `（<#${m.threadId}>）` : ''}。`;
    }
    if (m.scope === 'collab') {
      const ch = m.collabChannelId ?? res.collabChannelId;
      return `ℹ️ **${m.alias}** 已经在共享协作群中${ch ? `（<#${ch}>）` : ''}。`;
    }
    return `ℹ️ **${m.alias}** 已经在主群中${res.mainChannelId ? `（<#${res.mainChannelId}>）` : ''}。`;
  }
  if (m.scope === 'solo') {
    if (res.oldScope === 'collab') {
      return `💬 **${m.alias}** 已退回专属单聊${m.threadId ? ` <#${m.threadId}>` : ''}（保留原代号与会话上下文）。`;
    }
    return `💬 **${m.alias}** 已转入专属单聊${m.threadId ? ` <#${m.threadId}>` : ''}（保留原代号、实时进度与待发队列）。`;
  }
  if (m.scope === 'collab') {
    const ch = m.collabChannelId ?? res.collabChannelId;
    const roleHint = m.roleId ? `（<@&${m.roleId}>）` : '';
    if (res.oldScope === 'collab') {
      return `🏛️ **${m.alias}** 已切换至议事厅频道${ch ? ` <#${ch}>` : ''}${roleHint}。`;
    }
    return `🏛️ **${m.alias}** 已进入议事厅${ch ? ` <#${ch}>` : ''}${roleHint}（切入前的私人历史不会同步过去）。`;
  }
  const roleHint = m.roleId ? `（<@&${m.roleId}>）` : '';
  return `🏠 **${m.alias}** 已退回主群${res.mainChannelId ? ` <#${res.mainChannelId}>` : ''}${roleHint}。`;
}

export function buildDismissRow(
  member: Member,
  opts?: { collabEnabled?: boolean },
): ActionRowBuilder<ButtonBuilder> {
  if (member.scope === 'collab') {
    const ret = collabReturnMeta(member.returnScope);
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}${ret.code}:${member.id}`)
        .setLabel(ret.label)
        .setEmoji(ret.emoji)
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`${DISMISS_BTN_PREFIX}${member.id}`)
        .setLabel('退出群聊')
        .setEmoji('🚪')
        .setStyle(ButtonStyle.Secondary),
    );
  }
  const toSolo = member.scope !== 'solo';
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}${toSolo ? 's' : 'g'}:${member.id}`)
      .setLabel(toSolo ? '转单聊' : '转群聊')
      .setEmoji(toSolo ? '💬' : '👥')
      .setStyle(ButtonStyle.Primary),
  );
  if (opts?.collabEnabled) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}c:${member.id}`)
        .setLabel('进议事厅')
        .setEmoji('🏛️')
        .setStyle(ButtonStyle.Secondary),
    );
  }
  row.addComponents(
    new ButtonBuilder()
      .setCustomId(`${DISMISS_BTN_PREFIX}${member.id}`)
      .setLabel(`让 ${member.alias} 退下`)
      .setEmoji('🚪')
      .setStyle(ButtonStyle.Secondary),
  );
  return row;
}

/** 渲染协作群外部消息待确认卡片（仅白名单老大可点按钮）。 */
export function buildCollabConfirmCard(payload: CollabConfirmCardPayload): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
} {
  const peerIcon = payload.peer.kind === 'user' ? '👤' : '🤖';
  const senderDesc =
    payload.peer.personaName && payload.peer.personaName !== payload.peer.displayName
      ? `${peerIcon} **${payload.peer.personaName}**（来自 \`${payload.peer.displayName}\`）`
      : `${peerIcon} **${payload.peer.displayName}**`;
  const targetsDesc = payload.targetAliases.map((a) => `\`@${a}\``).join('、');
  const jumpUrl =
    payload.sourceGuildId && payload.sourceChannelId && payload.sourceMessageId
      ? `https://discord.com/channels/${payload.sourceGuildId}/${payload.sourceChannelId}/${payload.sourceMessageId}`
      : undefined;
  const bodyClipped =
    payload.text.length > 760 ? `${payload.text.slice(0, 759)}…` : payload.text || '（仅附件）';

  let title: string;
  let color: number;
  let hint: string;
  if (payload.reason === 'hop_limit') {
    const isHuman = payload.peer.kind === 'user';
    title = isHuman
      ? `🛑 外部真人连续 @ 已达 ${payload.autoHopCount}/${payload.maxAutoHops} 轮上限 → ${payload.targetAliases.join('、')}`
      : `🛑 Agent 自动互通已达 ${payload.autoHopCount}/${payload.maxAutoHops} 轮上限 → ${payload.targetAliases.join('、')}`;
    color = 0xf0b132;
    hint = isHuman
      ? '已达到外部真人连续 @ 上限（可在 .env 中调整 COLLAB_USER_HOP_LIMIT_ENABLED / COLLAB_USER_MAX_HOPS）；点「放行并再续」可重置计数继续。'
      : '为防止两台 Agent 无限互 @ 烧额度已暂停；点「放行并再续」可重置计数继续，或切换为不限轮数。';
  } else if (payload.reason === 'peer_confirm') {
    title = `🛂 待确认（已信任 · 手动确认模式）→ ${payload.targetAliases.join('、')}`;
    color = 0x58a6ff;
    hint = '该来源当前处于「每次手动确认」模式，仅老大可操作。';
  } else {
    title = `🛂 外部请求待确认 → ${payload.targetAliases.join('、')}`;
    color = 0xf0b132;
    hint = '该来源尚未加入信任名单，不会自动注入你的终端（仅老大可操作）。';
  }

  const lines = [
    `来源：${senderDesc}`,
    `目标：${targetsDesc}${jumpUrl ? ` · [查看原消息](${jumpUrl})` : ''}`,
    '',
    `>>> ${bodyClipped}`,
  ];

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(title.slice(0, 256))
    .setDescription(lines.join('\n').slice(0, 4000))
    .setFooter({ text: hint });

  const cid = payload.confirmId;
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];

  if (payload.reason === 'hop_limit') {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${COLLAB_CONFIRM_PREFIX}continue_hops:${cid}`)
          .setLabel(`放行并再续 ${payload.maxAutoHops} 轮`)
          .setEmoji('▶️')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`${COLLAB_CONFIRM_PREFIX}allow_once:${cid}`)
          .setLabel('仅放行本次')
          .setEmoji('✅')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`${COLLAB_CONFIRM_PREFIX}allow_ro:${cid}`)
          .setLabel('只读放行')
          .setEmoji('👀')
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(`${COLLAB_CONFIRM_PREFIX}set_unlimited:${cid}`)
          .setLabel('切换不限轮数')
          .setEmoji('♾️')
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(`${COLLAB_CONFIRM_PREFIX}reject:${cid}`)
          .setLabel('停止')
          .setEmoji('❌')
          .setStyle(ButtonStyle.Danger),
      ),
    );
  } else if (payload.reason === 'peer_confirm') {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${COLLAB_CONFIRM_PREFIX}allow_once:${cid}`)
          .setLabel('放行')
          .setEmoji('✅')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`${COLLAB_CONFIRM_PREFIX}allow_ro:${cid}`)
          .setLabel('只读放行')
          .setEmoji('👀')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`${COLLAB_CONFIRM_PREFIX}trust_auto:${cid}`)
          .setLabel('改回自动互通')
          .setEmoji('🤝')
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(`${COLLAB_CONFIRM_PREFIX}reject:${cid}`)
          .setLabel('拒绝')
          .setEmoji('❌')
          .setStyle(ButtonStyle.Danger),
      ),
    );
  } else {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${COLLAB_CONFIRM_PREFIX}allow_once:${cid}`)
          .setLabel('放行一次')
          .setEmoji('✅')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`${COLLAB_CONFIRM_PREFIX}allow_ro:${cid}`)
          .setLabel('只读放行')
          .setEmoji('👀')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`${COLLAB_CONFIRM_PREFIX}trust_auto:${cid}`)
          .setLabel('信任并自动互通')
          .setEmoji('🤝')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`${COLLAB_CONFIRM_PREFIX}reject:${cid}`)
          .setLabel('拒绝')
          .setEmoji('❌')
          .setStyle(ButtonStyle.Danger),
      ),
    );
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${COLLAB_CONFIRM_PREFIX}trust_confirm:${cid}`)
          .setLabel('信任（每次确认）')
          .setEmoji('🛂')
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(`${COLLAB_CONFIRM_PREFIX}block:${cid}`)
          .setLabel('忽略此来源')
          .setEmoji('🚫')
          .setStyle(ButtonStyle.Secondary),
      ),
    );
  }

  return { embeds: [embed], components: rows };
}

/** 使用 Components V2 渲染 `/collab trust` 私密信任与熔断管理面板（总组件数严格 ≤ 40）。 */
export function buildCollabTrustPanel(
  snapshot: CollabTrustSnapshot,
  opts?: { statusNote?: string },
): {
  components: ContainerBuilder[];
  flags: MessageFlags.IsComponentsV2;
} {
  const container = new ContainerBuilder().setAccentColor(0x5865f2);
  const hopDesc =
    snapshot.policy.maxAutoHops === 0
      ? '关闭（不限）'
      : `${snapshot.autoHopCount}/${snapshot.policy.maxAutoHops} 轮`;
  const userMax = snapshot.policy.userMaxAutoHops ?? 0;
  const userHopDesc =
    userMax === 0 ? '关闭（不限）' : `${snapshot.userAutoHopCount ?? 0}/${userMax} 轮`;
  const unkDesc =
    snapshot.policy.unknownPolicy === 'confirm' ? '🛂 弹确认卡' : '🔇 静默忽略';
  const rooms = snapshot.collabRooms ?? [];
  const chDesc =
    rooms.length > 1
      ? rooms
          .map(
            (r) =>
              `${r.guildName ? `${r.guildName} ` : ''}<#${r.channelId}>${r.aliasPrefix ? `（前缀 \`${r.aliasPrefix}\`）` : ''}`,
          )
          .join('、')
      : snapshot.collabChannelId
        ? `${rooms[0]?.guildName ? `${rooms[0].guildName} ` : ''}<#${snapshot.collabChannelId}>${snapshot.collabAliasPrefix ? `（前缀 \`${snapshot.collabAliasPrefix}\`）` : ''}`
        : '未绑定（在目标协作频道直接敲 `/collab bind` 即可热绑定，免改 .env）';
  const memberList = snapshot.collabMembers.length
    ? snapshot.collabMembers.map((m) => `\`@${m.alias}\``).join('、')
    : '暂无（用 `/collab join` 或点卡片「🤝 派入协作群」）';

  const headerLines = [
    `### 🤝 协作群与信任管理`,
    `-# 频道：${chDesc} · 派驻小弟：${memberList}`,
    `-# Agent 熔断：**${hopDesc}** · 外部真人熔断：**${userHopDesc}** · 未信任：**${unkDesc}** · 待确认：${snapshot.pendingConfirmCount}`,
  ];
  if (opts?.statusNote) {
    headerLines.push(`> ${opts.statusNote}`);
  }
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerLines.join('\n')));

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
  );

  // 原生 Discord 用户/机器人选择器（免抄 18 位 ID）
  container.addActionRowComponents(
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new UserSelectMenuBuilder()
        .setCustomId(COLLAB_TRUST_SELECT_ID)
        .setPlaceholder('➕ 点选朋友或朋友的 Bot 加入信任（支持多选）…')
        .setMinValues(1)
        .setMaxValues(5),
    ),
  );

  // 熔断轮数 + 未信任策略快捷切换栏
  const curHops = snapshot.policy.maxAutoHops;
  container.addActionRowComponents(
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${COLLAB_TRUST_BTN_PREFIX}hops:4`)
        .setLabel('4 轮')
        .setStyle(curHops === 4 ? ButtonStyle.Primary : ButtonStyle.Secondary)
        .setDisabled(curHops === 4),
      new ButtonBuilder()
        .setCustomId(`${COLLAB_TRUST_BTN_PREFIX}hops:8`)
        .setLabel('8 轮')
        .setStyle(curHops === 8 ? ButtonStyle.Primary : ButtonStyle.Secondary)
        .setDisabled(curHops === 8),
      new ButtonBuilder()
        .setCustomId(`${COLLAB_TRUST_BTN_PREFIX}hops:16`)
        .setLabel('16 轮')
        .setStyle(curHops === 16 ? ButtonStyle.Primary : ButtonStyle.Secondary)
        .setDisabled(curHops === 16),
      new ButtonBuilder()
        .setCustomId(`${COLLAB_TRUST_BTN_PREFIX}hops:0`)
        .setLabel('不限')
        .setEmoji('♾️')
        .setStyle(curHops === 0 ? ButtonStyle.Primary : ButtonStyle.Secondary)
        .setDisabled(curHops === 0),
      new ButtonBuilder()
        .setCustomId(`${COLLAB_TRUST_BTN_PREFIX}unk`)
        .setLabel(snapshot.policy.unknownPolicy === 'confirm' ? '未信任:弹卡' : '未信任:忽略')
        .setEmoji(snapshot.policy.unknownPolicy === 'confirm' ? '🛂' : '🔇')
        .setStyle(ButtonStyle.Secondary),
    ),
  );

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
  );

  if (!snapshot.trusted.length) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '目前信任名单为空。可在上方下拉框直接选朋友或朋友的 Bot，或首次被 `@` 时点确认卡上的「🤝 信任并自动互通」。',
      ),
    );
  } else {
    const visible = snapshot.trusted.slice(0, 4);
    for (const p of visible) {
      const icon = p.kind === 'user' ? '👤' : '🤖';
      const modeText = p.mode === 'auto' ? '🤝 自动互通' : '🛂 每次手动确认';
      container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `${icon} **${p.label}** \`${p.discordId}\` · 当前：**${modeText}**`,
        ),
      );
      container.addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`${COLLAB_TRUST_BTN_PREFIX}mode:${p.id}`)
            .setLabel(p.mode === 'auto' ? '切为每次确认' : '切为自动互通')
            .setEmoji(p.mode === 'auto' ? '🛂' : '🤝')
            .setStyle(ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(`${COLLAB_TRUST_BTN_PREFIX}rm:${p.id}`)
            .setLabel('撤销信任')
            .setEmoji('🗑️')
            .setStyle(ButtonStyle.Danger),
        ),
      );
    }
    if (snapshot.trusted.length > visible.length) {
      container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `-# …还有 ${snapshot.trusted.length - visible.length} 个已信任来源未展开`,
        ),
      );
    }
  }

  if (snapshot.blocked.length) {
    const firstBlocked = snapshot.blocked[0]!;
    container.addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
    );
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `🚫 已忽略来源（${snapshot.blocked.length}）：${snapshot.blocked
          .slice(0, 4)
          .map((b) => `**${b.label}**`)
          .join('、')}`,
      ),
    );
    container.addActionRowComponents(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${COLLAB_TRUST_BTN_PREFIX}unblock:${firstBlocked.id}`)
          .setLabel(`解除忽略: ${firstBlocked.label}`.slice(0, 80))
          .setEmoji('🔓')
          .setStyle(ButtonStyle.Secondary),
      ),
    );
  }

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
  );

  const footerBtns = [
    new ButtonBuilder()
      .setCustomId(`${COLLAB_TRUST_BTN_PREFIX}reset`)
      .setLabel('重置轮数')
      .setEmoji('🔄')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`${COLLAB_TRUST_BTN_PREFIX}clear`)
      .setLabel(`清待确认 (${snapshot.pendingConfirmCount})`)
      .setEmoji('🧹')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(snapshot.pendingConfirmCount === 0),
  ];
  if (snapshot.enabled) {
    footerBtns.push(
      new ButtonBuilder()
        .setCustomId(`${COLLAB_TRUST_BTN_PREFIX}unbind`)
        .setLabel(rooms.length > 1 ? '解绑全部协作群' : '解绑协作群')
        .setEmoji('🔌')
        .setStyle(ButtonStyle.Danger),
    );
  }
  footerBtns.push(
    new ButtonBuilder()
      .setCustomId(PEEK_CLOSE_ID)
      .setLabel('关闭')
      .setEmoji('✖️')
      .setStyle(ButtonStyle.Secondary),
  );
  container.addActionRowComponents(
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(...footerBtns),
  );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
  };
}

/**
 * 使用 Discord Components V2 渲染 `/mode` 交互面板：
 * 展示所有在场小弟当前推送级别，并支持一键在 [💬 答复] [🔍 过程] [🔇 静音] 间原地切换。
 */
export function buildModePanel(
  members: Member[],
  opts: { providerIcons?: ProviderIconMap; filterTarget?: string } = {},
): {
  components: ContainerBuilder[];
  flags: MessageFlags.IsComponentsV2;
} {
  const container = new ContainerBuilder().setAccentColor(0x5865f2);
  const filtered = opts.filterTarget
    ? members.filter(
        (m) =>
          m.alias.toLowerCase() === opts.filterTarget!.toLowerCase() ||
          m.paneId === opts.filterTarget ||
          encodePaneRef(m.paneId, m.nodeId) === opts.filterTarget ||
          m.id === opts.filterTarget,
      )
    : members;
  const list = filtered.length ? filtered : members;
  const visible = list.slice(0, 5);

  const headerTitle =
    opts.filterTarget && filtered.length === 1
      ? `### 🎛️ 推送级别 · ${filtered[0]!.alias}`
      : `### 🎛️ 推送级别管理（${members.length} 位在场）`;

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      `${headerTitle}\n` +
        '-# 💬 答复(reply，默认)：精简处理中卡片+仅推最终答复｜🔍 过程(verbose)：实时单卡刷新思考与工具｜🔇 静音(quiet)：仅报错，从 Discord 提问自动切为答复\n' +
        '-# 💡 切到答复模式后，如某轮想临时监工，点你消息下的 👀 即可追看，取消 👀 停看',
    ),
  );

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
  );

  if (!visible.length) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '作战室目前空着。先敲 `/agents` 或在终端说「join don」拉一位小弟进来吧。',
      ),
    );
  } else {
    for (let i = 0; i < visible.length; i++) {
      const m = visible[i]!;
      if (i > 0) {
        container.addSeparatorComponents(
          new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
        );
      }

      const icon = providerMention(m.providerId, m.emoji, opts.providerIcons);
      const scopeTag = formatScopeLabel(m.scope);
      const coord = encodePaneRef(m.paneId, m.nodeId);
      container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `${icon} **${m.alias}** \`${coord}\`\n-# ${scopeTag} · 当前：**${MODE_LABELS[m.notifyMode]}**`,
        ),
      );

      container.addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`${MODE_SET_PREFIX}${m.id}:reply`)
            .setLabel('答复')
            .setEmoji('💬')
            .setStyle(m.notifyMode === 'reply' ? ButtonStyle.Primary : ButtonStyle.Secondary)
            .setDisabled(m.notifyMode === 'reply'),
          new ButtonBuilder()
            .setCustomId(`${MODE_SET_PREFIX}${m.id}:verbose`)
            .setLabel('过程')
            .setEmoji('🔍')
            .setStyle(m.notifyMode === 'verbose' ? ButtonStyle.Primary : ButtonStyle.Secondary)
            .setDisabled(m.notifyMode === 'verbose'),
          new ButtonBuilder()
            .setCustomId(`${MODE_SET_PREFIX}${m.id}:quiet`)
            .setLabel('静音')
            .setEmoji('🔇')
            .setStyle(m.notifyMode === 'quiet' ? ButtonStyle.Primary : ButtonStyle.Secondary)
            .setDisabled(m.notifyMode === 'quiet'),
        ),
      );
    }

    if (list.length > visible.length) {
      container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `-# 仅展示前 ${visible.length} 位（共 ${list.length} 位），其余可用 \`/mode target:<小弟>\` 指定查看`,
        ),
      );
    }
  }

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
  );
  container.addActionRowComponents(
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(PEEK_CLOSE_ID)
        .setLabel('关闭')
        .setEmoji('✖️')
        .setStyle(ButtonStyle.Secondary),
    ),
  );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
  };
}

function normalizeOptionLabel(raw: string): { isRecommended: boolean; body: string } {
  const m = /^\s*\(Recommended\)\s*/i.exec(raw);
  if (m) return { isRecommended: true, body: raw.slice(m[0].length).trim() };
  return { isRecommended: false, body: raw.trim() };
}

function formatQuestionSelectOption(
  idx: number,
  opt: { label: string; description?: string },
  isDefault: boolean,
): { label: string; description?: string; value: string; default: boolean } {
  const { isRecommended, body } = normalizeOptionLabel(opt.label);
  const prefix = `${isRecommended ? '⭐ ' : ''}${idx + 1}. `;

  if (opt.description?.trim()) {
    return {
      label: `${prefix}${body}`.slice(0, 100),
      description: opt.description.trim().slice(0, 100),
      value: String(idx),
      default: isDefault,
    };
  }

  // 手机端 Discord SelectMenu 的 label 单行约 18 字即被截断，拆出 description 可自然多行展示完整内容
  const splitLimit = 18;
  if (body.length <= splitLimit) {
    return {
      label: `${prefix}${body}`.slice(0, 100),
      value: String(idx),
      default: isDefault,
    };
  }

  let splitAt = splitLimit;
  const breakRe = /[（(，,、：:+—\-·\s]/g;
  let match: RegExpExecArray | null;
  while ((match = breakRe.exec(body)) !== null) {
    if (match.index >= 7 && match.index <= 20) {
      splitAt = match.index;
      break;
    }
  }

  const head = body.slice(0, splitAt).trim();
  const tail = body.slice(splitAt).replace(/^[，,、：:\s]+/, '').trim();

  return {
    label: `${prefix}${head}`.slice(0, 100),
    ...(tail ? { description: tail.slice(0, 100) } : {}),
    value: String(idx),
    default: isDefault,
  };
}

export function buildQuestionCustomModal(askId: string): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`${ASK_MODAL_PREFIX}${askId}`)
    .setTitle('自定义回答');

  const input = new TextInputBuilder()
    .setCustomId('answer')
    .setLabel('直接输入你的选择或补充说明')
    .setPlaceholder('例如：1 选 A 和 B，2 按推荐来，顺便加上测试')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMaxLength(1000);

  modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
  return modal;
}

/**
 * 构建原生 Discord Modal 表单（Label + StringSelectMenu）：
 * 所有题目的单选/多选与可选补充说明都在手机/桌面客户端本地零延迟选完，点提交一次性传回服务端。
 * Discord Modal 顶层最多 5 个组件：支持最多 5 题（≤ 4 题时额外附带一个可选「补充说明」输入框）。
 */
export function buildQuestionFormModal(prompt: QuestionPromptPayload): ModalBuilder {
  const qs = prompt.questions.slice(0, 5);
  const modal = new ModalBuilder()
    .setCustomId(`${ASK_FORM_MODAL_PREFIX}${prompt.askId}`)
    .setTitle(`选择回答（共 ${qs.length} 题）`.slice(0, 45));

  const labels: LabelBuilder[] = [];
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i]!;
    const picked = new Set(prompt.selections[i] ?? []);
    const opts = q.options
      .slice(0, 25)
      .map((opt, idx) => formatQuestionSelectOption(idx, opt, picked.has(idx)));

    const select = new StringSelectMenuBuilder()
      .setCustomId(`q_${i}`)
      .setPlaceholder(q.multiSelect ? '可多选，选完点右上角提交…' : '请选择一项…')
      .setMinValues(1)
      .setMaxValues(q.multiSelect ? opts.length : 1)
      .setRequired(true)
      .addOptions(opts);

    const header = q.header?.trim();
    const rawTitle = header ? `${i + 1}. ${header}` : `${i + 1}. ${q.question}`;
    const labelText = rawTitle.length > 45 ? `${rawTitle.slice(0, 44)}…` : rawTitle;
    const label = new LabelBuilder().setLabel(labelText).setStringSelectMenuComponent(select);

    // 标题截断或使用了短 header 时，把完整题干放进 description（最多 100 字）
    if (header || rawTitle.length > 45) {
      const desc = q.question.length > 100 ? `${q.question.slice(0, 99)}…` : q.question;
      if (desc) label.setDescription(desc);
    }
    labels.push(label);
  }

  if (qs.length <= 4) {
    labels.push(
      new LabelBuilder()
        .setLabel('补充说明（可选）')
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId('note')
            .setStyle(TextInputStyle.Short)
            .setPlaceholder('可选：补充要求或备注，留空则仅提交上方选择')
            .setRequired(false)
            .setMaxLength(500),
        ),
    );
  }

  modal.addLabelComponents(...labels);
  return modal;
}

/**
 * 将 `ask_question` / `AskUserQuestion` 渲染为清晰可读的提问卡片 + 1 行动作按钮：
 * 点「📝 选择并提交」弹出原生 Modal 表单在本地一次性选完提交（零逐项网络等待）。
 */
export function buildQuestionPromptView(
  member: Member,
  prompt: QuestionPromptPayload,
  providerIcons?: ProviderIconMap,
): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
} {
  const providerIconUrl = providerIcons?.get(member.providerId.toLowerCase())?.url;
  const qs = prompt.questions.slice(0, 5);

  if (prompt.status !== 'pending') {
    const color = prompt.status === 'cancelled' ? 0x6e7681 : 0x3fb950;
    const title =
      prompt.status === 'submitted'
        ? '✅ 已提交回答'
        : prompt.status === 'resolved_terminal'
          ? '✅ 已在终端完成回答'
          : '⏹️ 已跳过本次提问';
    const fallbackDesc = qs.map((q, i) => `**${i + 1}. ${q.question}**`).join('\n');
    const embed = new EmbedBuilder()
      .setColor(color)
      .setAuthor({
        name: title,
        ...(providerIconUrl ? { iconURL: providerIconUrl } : {}),
      })
      .setDescription((prompt.summaryText || fallbackDesc).slice(0, 3900))
      .setFooter({
        text: `${member.alias} (${member.displayName}) · ${member.paneDisplay}`,
        ...(providerIconUrl ? { iconURL: providerIconUrl } : {}),
      });
    return { embeds: [embed], components: [] };
  }

  const blocks: string[] = [];
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i]!;
    const tag = q.multiSelect ? '可多选' : '单选';
    const optLines = q.options.slice(0, 25).map((opt, idx) => {
      const { isRecommended, body } = normalizeOptionLabel(opt.label);
      const star = isRecommended ? '⭐ ' : '';
      const descPart = opt.description ? ` — ${opt.description}` : '';
      return `\`${idx + 1}\` ${star}${body}${descPart}`;
    });
    blocks.push(`**${i + 1}. ${q.question}**（${tag}）\n${optLines.join('\n')}`);
  }

  const embed = new EmbedBuilder()
    .setColor(0xf0b132)
    .setAuthor({
      name: `❓ 需要老大做选择（共 ${qs.length} 题）`,
      ...(providerIconUrl ? { iconURL: providerIconUrl } : {}),
    })
    .setDescription(blocks.join('\n\n').slice(0, 3900))
    .setFooter({
      text: '点「📝 选择并提交」在本地一次性选完提交，也可「✏️ 自定义」直接打字',
      ...(providerIconUrl ? { iconURL: providerIconUrl } : {}),
    });

  const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${ASK_FORM_PREFIX}${prompt.askId}`)
        .setLabel('选择并提交')
        .setEmoji('📝')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`${ASK_CUSTOM_PREFIX}${prompt.askId}`)
        .setLabel('自定义')
        .setEmoji('✏️')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`${ASK_CANCEL_PREFIX}${prompt.askId}`)
        .setLabel('跳过')
        .setEmoji('✋')
        .setStyle(ButtonStyle.Danger),
    ),
  ];

  return { embeds: [embed], components };
}

/**
 * 将终端权限弹窗（Notification permission_prompt）渲染为可读、可点的交互授权卡片：
 * 展示最新捕获的终端弹窗内容，并附带 [✅ 允许] [❌ 拒绝] [🔄 刷新] [🎛️ 遥控] 按钮。
 */
export function buildPermissionPromptView(
  member: Member,
  prompt: PermissionPromptPayload,
  providerIcons?: ProviderIconMap,
): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
} {
  const providerIconUrl = providerIcons?.get(member.providerId.toLowerCase())?.url;
  const safeScreen = prompt.screenTail
    ?.trim()
    .replace(/```/g, "'''")
    .slice(-2400);

  if (prompt.status !== 'pending') {
    const color = prompt.status === 'denied' ? 0x6e7681 : 0x3fb950;
    const title =
      prompt.status === 'approved'
        ? '✅ 已允许授权'
        : prompt.status === 'denied'
          ? '❌ 已拒绝授权'
          : '✅ 授权已处理';
    const descParts = [prompt.resolutionText || prompt.summary];
    if (prompt.resolutionText && prompt.summary && !prompt.resolutionText.includes(prompt.summary)) {
      descParts.push(`-# ${prompt.summary}`);
    }
    const embed = new EmbedBuilder()
      .setColor(color)
      .setAuthor({
        name: title,
        ...(providerIconUrl ? { iconURL: providerIconUrl } : {}),
      })
      .setDescription(descParts.join('\n').slice(0, 3900))
      .setFooter({
        text: `${member.alias} (${member.displayName}) · ${member.paneDisplay}`,
        ...(providerIconUrl ? { iconURL: providerIconUrl } : {}),
      });
    return { embeds: [embed], components: [] };
  }

  const descBody = safeScreen
    ? `${prompt.summary}\n\n\`\`\`text\n${safeScreen}\n\`\`\``
    : `${prompt.summary}\n\n-# （暂未抓到终端弹窗内容，点「🔄 刷新」或「🎛️ 遥控」查看）`;

  const embed = new EmbedBuilder()
    .setColor(0xf0b132)
    .setAuthor({
      name: '🔐 需要授权',
      ...(providerIconUrl ? { iconURL: providerIconUrl } : {}),
    })
    .setDescription(descBody.slice(0, 3900))
    .setFooter({
      text: `${member.alias} (${member.displayName}) · ${member.paneDisplay} · 允许=Enter / 拒绝=Esc，多选项点「🎛️ 遥控」`,
      ...(providerIconUrl ? { iconURL: providerIconUrl } : {}),
    });

  const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${PERM_ACT_PREFIX}allow:${prompt.permId}`)
        .setLabel('允许')
        .setEmoji('✅')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`${PERM_ACT_PREFIX}deny:${prompt.permId}`)
        .setLabel('拒绝')
        .setEmoji('❌')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`${PERM_ACT_PREFIX}refresh:${prompt.permId}`)
        .setLabel('刷新')
        .setEmoji('🔄')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`${LIVE_KEYS_PREFIX}${member.id}`)
        .setLabel('遥控')
        .setEmoji('🎛️')
        .setStyle(ButtonStyle.Secondary),
    ),
  ];

  return { embeds: [embed], components };
}

export function buildMemberReplyRow(memberId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${LIVE_ESC_PREFIX}${memberId}`)
      .setLabel('Esc 中断')
      .setEmoji('✋')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`${LIVE_KEYS_PREFIX}${memberId}`)
      .setLabel('遥控')
      .setEmoji('🎛️')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`${CTRL_OPEN_PREFIX}${memberId}`)
      .setLabel('控制')
      .setEmoji('⚙️')
      .setStyle(ButtonStyle.Secondary),
  );
}

/**
 * 渲染小弟的「⚙️ 控制」合集面板（Ephemeral Components V2）：
 * 收纳房间切换（单聊/事务所/议事厅）、回复模式切换下拉列表与退场操作。
 */
export function buildMemberControlPanel(
  member: Member,
  opts: {
    collabEnabled?: boolean;
    providerIcons?: ProviderIconMap;
    statusNote?: string;
  } = {},
): {
  components: ContainerBuilder[];
  flags: MessageFlags.IsComponentsV2;
} {
  const icon = providerMention(member.providerId, member.emoji, opts.providerIcons);
  const coord = encodePaneRef(member.paneId, member.nodeId);
  const container = new ContainerBuilder().setAccentColor(member.roleColor || 0x5865f2);

  const headerLines = [
    `### ⚙️ 控制 · ${icon} **${member.alias}** \`${coord}\``,
    `-# ${formatScopeLabel(member.scope)} · 回复模式：**${MODE_LABELS[member.notifyMode]}**`,
  ];
  if (opts.statusNote) {
    headerLines.push(`-# ${opts.statusNote}`);
  }
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerLines.join('\n')));

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
  );

  // Row 1: 房间流转（单聊 / 事务所 / 议事厅）
  const scopeRow = new ActionRowBuilder<MessageActionRowComponentBuilder>();
  if (member.scope === 'group') {
    scopeRow.addComponents(
      new ButtonBuilder()
        .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}s:${member.id}`)
        .setLabel('转单聊')
        .setEmoji('💬')
        .setStyle(ButtonStyle.Secondary),
    );
    if (opts.collabEnabled) {
      scopeRow.addComponents(
        new ButtonBuilder()
          .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}c:${member.id}`)
          .setLabel('进议事厅')
          .setEmoji('🏛️')
          .setStyle(ButtonStyle.Secondary),
      );
    }
  } else if (member.scope === 'solo') {
    scopeRow.addComponents(
      new ButtonBuilder()
        .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}g:${member.id}`)
        .setLabel('退回事务所')
        .setEmoji('🏠')
        .setStyle(ButtonStyle.Secondary),
    );
    if (opts.collabEnabled) {
      scopeRow.addComponents(
        new ButtonBuilder()
          .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}c:${member.id}`)
          .setLabel('进议事厅')
          .setEmoji('🏛️')
          .setStyle(ButtonStyle.Secondary),
      );
    }
  } else if (member.returnScope === 'solo') {
    scopeRow.addComponents(
      new ButtonBuilder()
        .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}s:${member.id}`)
        .setLabel('退回单聊')
        .setEmoji('💬')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}g:${member.id}`)
        .setLabel('退回事务所')
        .setEmoji('🏠')
        .setStyle(ButtonStyle.Secondary),
    );
    if (opts.collabEnabled) {
      scopeRow.addComponents(
        new ButtonBuilder()
          .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}c:${member.id}`)
          .setLabel('切换频道')
          .setEmoji('🏛️')
          .setStyle(ButtonStyle.Secondary),
      );
    }
  } else {
    scopeRow.addComponents(
      new ButtonBuilder()
        .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}g:${member.id}`)
        .setLabel('退回事务所')
        .setEmoji('🏠')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}s:${member.id}`)
        .setLabel('转单聊')
        .setEmoji('💬')
        .setStyle(ButtonStyle.Secondary),
    );
    if (opts.collabEnabled) {
      scopeRow.addComponents(
        new ButtonBuilder()
          .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}c:${member.id}`)
          .setLabel('切换频道')
          .setEmoji('🏛️')
          .setStyle(ButtonStyle.Secondary),
      );
    }
  }
  container.addActionRowComponents(scopeRow);

  // Row 2: 回复模式切换下拉列表
  container.addActionRowComponents(
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`${CTRL_MODE_SELECT_PREFIX}${member.id}`)
        .setPlaceholder(`🎛️ 回复模式切换（当前：${MODE_LABELS[member.notifyMode]}）`.slice(0, 150))
        .addOptions(
          {
            label: '💬 答复 (reply)',
            description: '精简处理中卡片 + 仅推最终答复，可点 👀 看过程（默认）',
            value: 'reply',
            default: member.notifyMode === 'reply',
          },
          {
            label: '🔍 过程 (verbose)',
            description: '实时单卡刷新思考与工具调用 + 最终答复',
            value: 'verbose',
            default: member.notifyMode === 'verbose',
          },
          {
            label: '🔇 静音 (quiet)',
            description: '仅报错或主动 say，在 Discord 提问自动切为答复',
            value: 'quiet',
            default: member.notifyMode === 'quiet',
          },
        ),
    ),
  );

  // Row 3: 退场 / 关闭
  container.addActionRowComponents(
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${DISMISS_BTN_PREFIX}${member.id}`)
        .setLabel('退出群聊')
        .setEmoji('🚪')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(PEEK_CLOSE_ID)
        .setLabel('关闭')
        .setEmoji('✖️')
        .setStyle(ButtonStyle.Secondary),
    ),
  );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
  };
}

export function buildGroupToSoloRow(
  memberId: string,
  collabEnabled = false,
): ActionRowBuilder<ButtonBuilder> {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}s:${memberId}`)
      .setLabel('转单聊')
      .setEmoji('💬')
      .setStyle(ButtonStyle.Secondary),
  );
  if (collabEnabled) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}c:${memberId}`)
        .setLabel('进议事厅')
        .setEmoji('🏛️')
        .setStyle(ButtonStyle.Secondary),
    );
  }
  return row;
}

export function buildSoloToCollabRow(memberId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}c:${memberId}`)
      .setLabel('进议事厅')
      .setEmoji('🏛️')
      .setStyle(ButtonStyle.Secondary),
  );
}

export function buildCollabQuickRow(
  memberId: string,
  returnScope?: 'group' | 'solo',
): ActionRowBuilder<ButtonBuilder> {
  const ret = collabReturnMeta(returnScope);
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}${ret.code}:${memberId}`)
      .setLabel(ret.label)
      .setEmoji(ret.emoji)
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`${DISMISS_BTN_PREFIX}${memberId}`)
      .setLabel('退出群聊')
      .setEmoji('🚪')
      .setStyle(ButtonStyle.Secondary),
  );
}

export function buildCollabChannelPicker(
  args:
    | {
        mode: 'switch';
        memberId: string;
        memberAlias: string;
        channels: CollabChannelOption[];
      }
    | {
        mode: 'join';
        paneRef: string;
        paneLabel?: string;
        channels: CollabChannelOption[];
      },
): {
  content: string;
  components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
} {
  const multiGuild = new Set(args.channels.map((c) => c.guildId)).size > 1;
  const content =
    args.mode === 'switch'
      ? `🏛️ **选择要进入的议事厅频道**（将把 **${args.memberAlias}** 派入所选频道）`
      : `🏛️ **选择要加入的议事厅频道**（选定后为 \`${args.paneLabel ?? args.paneRef}\` 赐名）`;

  if (args.channels.length <= 4) {
    const row = new ActionRowBuilder<MessageActionRowComponentBuilder>();
    for (const c of args.channels) {
      const base = multiGuild ? `${c.guildName} · #${c.channelName}` : `#${c.channelName}`;
      const label = `${base}${c.activeCount ? ` (${c.activeCount}人)` : ''}`.slice(0, 80);
      const customId =
        args.mode === 'switch'
          ? `${COLLAB_PICK_BTN_PREFIX}${args.memberId}:${c.channelId}`
          : `${COLLAB_PICK_JOIN_BTN_PREFIX}${c.channelId}:${args.paneRef}`;
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(customId)
          .setLabel(label)
          .setEmoji('🏛️')
          .setStyle(c.isDefault ? ButtonStyle.Primary : ButtonStyle.Secondary),
      );
    }
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(PEEK_CLOSE_ID)
        .setLabel('取消')
        .setEmoji('✖️')
        .setStyle(ButtonStyle.Secondary),
    );
    return { content, components: [row] };
  }

  const selectId =
    args.mode === 'switch'
      ? `${COLLAB_PICK_SELECT_PREFIX}${args.memberId}`
      : `${COLLAB_PICK_JOIN_SELECT_PREFIX}${args.paneRef}`;
  const selectRow = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(selectId)
      .setPlaceholder('🏛️ 选择要进入的议事厅频道…')
      .addOptions(
        args.channels.slice(0, 25).map((c) => ({
          label: (multiGuild ? `${c.guildName} · #${c.channelName}` : `#${c.channelName}`).slice(
            0,
            100,
          ),
          description:
            `${c.guildName}${c.activeCount ? ` · ${c.activeCount} 位小弟在场` : ''}${c.isDefault ? ' · 默认频道' : ''}`.slice(
              0,
              100,
            ),
          value: c.channelId,
          emoji: '🏛️',
        })),
      ),
  );
  const cancelRow = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(PEEK_CLOSE_ID)
      .setLabel('取消')
      .setEmoji('✖️')
      .setStyle(ButtonStyle.Secondary),
  );
  return { content, components: [selectRow, cancelRow] };
}

export function buildLiveControlsRow(
  memberId: string,
  queuedCount = 0,
  scopeAction?: boolean | 'solo' | 'collab' | 'group' | 'return_solo' | 'control',
  watchToggle?: 'expand' | 'collapse',
): ActionRowBuilder<ButtonBuilder> {
  const action = scopeAction === true ? 'solo' : scopeAction || undefined;
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${LIVE_ESC_PREFIX}${memberId}`)
      .setLabel('Esc 中断')
      .setEmoji('✋')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`${LIVE_KEYS_PREFIX}${memberId}`)
      .setLabel('遥控')
      .setEmoji('🎛️')
      .setStyle(ButtonStyle.Secondary),
  );
  if (watchToggle === 'expand') {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${LIVE_WATCH_PREFIX}on:${memberId}`)
        .setLabel('看过程')
        .setEmoji('👀')
        .setStyle(ButtonStyle.Secondary),
    );
  } else if (watchToggle === 'collapse') {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${LIVE_WATCH_PREFIX}off:${memberId}`)
        .setLabel('收起')
        .setEmoji('🙈')
        .setStyle(ButtonStyle.Secondary),
    );
  }
  if (queuedCount > 0) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${LIVE_QUEUE_PREFIX}${memberId}`)
        .setLabel(`队列 (${queuedCount})`)
        .setEmoji('📋')
        .setStyle(ButtonStyle.Primary),
    );
  }
  if (action === 'solo') {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}s:${memberId}`)
        .setLabel('转单聊')
        .setEmoji('💬')
        .setStyle(ButtonStyle.Secondary),
    );
  } else if (action === 'collab') {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}c:${memberId}`)
        .setLabel('进议事厅')
        .setEmoji('🏛️')
        .setStyle(ButtonStyle.Secondary),
    );
  } else if (action === 'return_solo') {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}s:${memberId}`)
        .setLabel('退回单聊')
        .setEmoji('💬')
        .setStyle(ButtonStyle.Secondary),
    );
  } else if (action === 'control') {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${CTRL_OPEN_PREFIX}${memberId}`)
        .setLabel('控制')
        .setEmoji('⚙️')
        .setStyle(ButtonStyle.Secondary),
    );
  } else if (action === 'group') {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}g:${memberId}`)
        .setLabel('退回事务所')
        .setEmoji('🏠')
        .setStyle(ButtonStyle.Secondary),
    );
  }
  return row;
}

export function buildLiveQueueOnlyRow(
  memberId: string,
  queuedCount: number,
  scopeAction?: boolean | 'solo' | 'collab' | 'group' | 'return_solo',
  collabEnabled = false,
): ActionRowBuilder<ButtonBuilder> {
  const action = scopeAction === true ? 'solo' : scopeAction || undefined;
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${LIVE_QUEUE_PREFIX}${memberId}`)
      .setLabel(`队列 (${queuedCount})`)
      .setEmoji('📋')
      .setStyle(ButtonStyle.Primary),
  );
  if (action === 'solo') {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}s:${memberId}`)
        .setLabel('转单聊')
        .setEmoji('💬')
        .setStyle(ButtonStyle.Secondary),
    );
    if (collabEnabled) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}c:${memberId}`)
          .setLabel('进议事厅')
          .setEmoji('🏛️')
          .setStyle(ButtonStyle.Secondary),
      );
    }
  } else if (action === 'collab') {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}c:${memberId}`)
        .setLabel('进议事厅')
        .setEmoji('🏛️')
        .setStyle(ButtonStyle.Secondary),
    );
  } else if (action === 'return_solo' || action === 'group') {
    const ret = collabReturnMeta(action === 'return_solo' ? 'solo' : 'group');
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}${ret.code}:${memberId}`)
        .setLabel(ret.label)
        .setEmoji(ret.emoji)
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`${DISMISS_BTN_PREFIX}${memberId}`)
        .setLabel('退出群聊')
        .setEmoji('🚪')
        .setStyle(ButtonStyle.Secondary),
    );
  }
  return row;
}

export function buildLiveQueueQuickRow(
  memberId: string,
  providerId?: string,
): ActionRowBuilder<ButtonBuilder> {
  if (providerId === 'agy') {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${LIVE_QACT_PREFIX}send_enter:${memberId}`)
        .setLabel('输进终端 #1')
        .setEmoji('📥')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`${LIVE_QACT_PREFIX}send_now:${memberId}`)
        .setLabel('Alt+M 立即发 #1')
        .setEmoji('⚡')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`${LIVE_QACT_PREFIX}edit:${memberId}`)
        .setLabel('改 #1')
        .setEmoji('✏️')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`${LIVE_QACT_PREFIX}cancel:${memberId}`)
        .setLabel('撤回 #1')
        .setEmoji('↩️')
        .setStyle(ButtonStyle.Secondary),
    );
  }
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${LIVE_QACT_PREFIX}send_now:${memberId}`)
      .setLabel('立即插队发 #1')
      .setEmoji('⚡')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`${LIVE_QACT_PREFIX}send_interrupt:${memberId}`)
      .setLabel('打断并重发 #1')
      .setEmoji('✂️')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`${LIVE_QACT_PREFIX}edit:${memberId}`)
      .setLabel('改 #1')
      .setEmoji('✏️')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`${LIVE_QACT_PREFIX}cancel:${memberId}`)
      .setLabel('撤回 #1')
      .setEmoji('↩️')
      .setStyle(ButtonStyle.Secondary),
  );
}

export function buildQueueEditModal(
  source: 'panel' | 'live',
  memberId: string,
  itemId: string,
  currentText: string,
  index = 1,
): ModalBuilder {
  const input = new TextInputBuilder()
    .setCustomId('text')
    .setLabel('修改后的排队内容（附件会自动保留）')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMaxLength(2000)
    .setValue(currentText.slice(0, 2000));

  return new ModalBuilder()
    .setCustomId(`${QUEUE_EDIT_MODAL_PREFIX}${source}:${memberId}:${itemId}`)
    .setTitle(`编辑排队消息 #${index}`.slice(0, 45))
    .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
}

export function buildQueuePanel(
  view: MemberQueueView,
  opts: { guildId?: string; notice?: string; now?: number } = {},
): { embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder>[] } {
  const now = opts.now ?? Date.now();
  const { member, items, paused, activePrompt } = view;
  const lines: string[] = [];

  if (opts.notice) {
    lines.push(opts.notice);
    lines.push('');
  }
  if (activePrompt?.text) {
    const activeClip = activePrompt.text.replace(/\s+/g, ' ').trim();
    const shortActive = activeClip.length > 72 ? `${activeClip.slice(0, 71)}…` : activeClip;
    lines.push(`👀 **当前处理中**：${cleanDiscordMarkdown(shortActive)}`);
    lines.push('');
  }

  const isAgy = member.providerId === 'agy';
  if (!items.length) {
    lines.push('当前待发队列为空，新发送的消息会直接注入终端。');
  } else {
    lines.push(
      paused
        ? `⏸️ **队列已暂停（${items.length} 条）** — 点下方按钮放行、编辑或撤回（直接编辑/删除原消息也会自动同步）`
        : isAgy
          ? `⏳ **排队中（${items.length} 条）** — 本轮结束后自动发送；直接编辑或删除原消息会自动同步，也可点下方按钮操作`
          : `⏳ **排队中（${items.length} 条）** — 本轮结束后自动发送；直接编辑或删除原消息会自动同步，也可点下方按钮操作`,
    );
    lines.push('');
    const shown = items.slice(0, 8);
    for (let i = 0; i < shown.length; i++) {
      const it = shown[i]!;
      const waitSec = Math.max(0, Math.round((now - it.createdAt) / 1000));
      const waitLabel = waitSec < 60 ? `${waitSec}s` : `${Math.floor(waitSec / 60)}m${waitSec % 60}s`;
      const cleaned = cleanDiscordMarkdown(it.text).replace(/\s+/g, ' ').trim();
      const short = cleaned.length > 72 ? `${cleaned.slice(0, 71)}…` : cleaned;
      const jump =
        opts.guildId && it.channelId && it.messageId
          ? ` ([原消息](https://discord.com/channels/${opts.guildId}/${it.channelId}/${it.messageId}))`
          : '';
      lines.push(`**${i + 1}.** ${short}${jump} · \`已等 ${waitLabel}\``);
    }
    if (items.length > shown.length) {
      lines.push(`-# …还有 ${items.length - shown.length} 条未展开`);
    }
  }

  const embed = new EmbedBuilder()
    .setColor(paused ? 0xf0b132 : member.roleColor || 0x58a6ff)
    .setAuthor({
      name: `📋 ${member.emoji} ${member.alias} · 待发队列（${items.length} 条）${paused ? ' · 已暂停' : ''}`,
    })
    .setDescription(lines.join('\n').slice(0, 4090));

  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  if (items.length > 0) {
    const first = items[0]!;
    const primaryRow = new ActionRowBuilder<ButtonBuilder>();
    if (isAgy) {
      primaryRow.addComponents(
        new ButtonBuilder()
          .setCustomId(`${QUEUE_ACT_PREFIX}send_enter:${member.id}:${first.id}`)
          .setLabel('输进终端 #1')
          .setEmoji('📥')
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(`${QUEUE_ACT_PREFIX}send_now:${member.id}:${first.id}`)
          .setLabel(paused ? '立即发送 #1' : 'Alt+M 立即发 #1')
          .setEmoji('⚡')
          .setStyle(ButtonStyle.Primary),
      );
    } else {
      primaryRow.addComponents(
        new ButtonBuilder()
          .setCustomId(`${QUEUE_ACT_PREFIX}send_now:${member.id}:${first.id}`)
          .setLabel(paused ? '立即发送 #1' : '立即插队发 #1')
          .setEmoji('⚡')
          .setStyle(ButtonStyle.Primary),
      );
      if (!paused) {
        primaryRow.addComponents(
          new ButtonBuilder()
            .setCustomId(`${QUEUE_ACT_PREFIX}send_interrupt:${member.id}:${first.id}`)
            .setLabel('打断并重发 #1')
            .setEmoji('✂️')
            .setStyle(ButtonStyle.Danger),
        );
      }
    }
    primaryRow.addComponents(
      new ButtonBuilder()
        .setCustomId(`${QUEUE_ACT_PREFIX}clear:${member.id}`)
        .setLabel('清空队列')
        .setEmoji('🗑️')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`${QUEUE_ACT_PREFIX}refresh:${member.id}`)
        .setLabel('刷新')
        .setEmoji('🔄')
        .setStyle(ButtonStyle.Secondary),
    );
    components.push(primaryRow);

    const editRow = new ActionRowBuilder<ButtonBuilder>();
    for (let i = 0; i < Math.min(items.length, 4); i++) {
      const it = items[i]!;
      editRow.addComponents(
        new ButtonBuilder()
          .setCustomId(`${QUEUE_ACT_PREFIX}edit:${member.id}:${it.id}`)
          .setLabel(`编辑 #${i + 1}`)
          .setEmoji('✏️')
          .setStyle(ButtonStyle.Secondary),
      );
    }
    components.push(editRow);

    const cancelRow = new ActionRowBuilder<ButtonBuilder>();
    for (let i = 0; i < Math.min(items.length, 4); i++) {
      const it = items[i]!;
      cancelRow.addComponents(
        new ButtonBuilder()
          .setCustomId(`${QUEUE_ACT_PREFIX}cancel:${member.id}:${it.id}`)
          .setLabel(`撤回 #${i + 1}`)
          .setEmoji('↩️')
          .setStyle(ButtonStyle.Secondary),
      );
    }
    components.push(cancelRow);

    if (items.length >= 2) {
      const promoteRow = new ActionRowBuilder<ButtonBuilder>();
      for (let i = 1; i < Math.min(items.length, 5); i++) {
        const it = items[i]!;
        promoteRow.addComponents(
          new ButtonBuilder()
            .setCustomId(`${QUEUE_ACT_PREFIX}promote:${member.id}:${it.id}`)
            .setLabel(`置顶 #${i + 1}`)
            .setEmoji('⬆️')
            .setStyle(ButtonStyle.Secondary),
        );
      }
      components.push(promoteRow);
    }
  } else {
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${QUEUE_ACT_PREFIX}refresh:${member.id}`)
          .setLabel('刷新')
          .setEmoji('🔄')
          .setStyle(ButtonStyle.Secondary),
      ),
    );
  }

  return { embeds: [embed], components };
}

export function buildCustomSlashCommandModal(memberId: string, alias: string): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`${KEYS_CMD_MODAL_PREFIX}${memberId}`)
    .setTitle(`发送 /命令 → ${alias}`.slice(0, 45));

  const cmdInput = new TextInputBuilder()
    .setCustomId('command')
    .setLabel('Agent 斜杠命令（可带参数，自动补前导 /）')
    .setPlaceholder('例如：/compact、/compact 保留核心结论、/new、/clear')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(180);

  modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(cmdInput));
  return modal;
}

export function buildCustomKeyModal(memberId: string, alias: string): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`${KEYS_MODAL_PREFIX}${memberId}`)
    .setTitle(`发送自定义按键 → ${alias}`.slice(0, 45));

  const keyInput = new TextInputBuilder()
    .setCustomId('keys')
    .setLabel('按键或组合键（空格分隔多键，最多 6 个）')
    .setPlaceholder('例如：alt-m、ctrl-l、tab、1、y、up enter')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(40);

  modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(keyInput));
  return modal;
}

function shortcutButtonStyle(tone?: ProviderShortcut['tone']): ButtonStyle {
  if (tone === 'danger') return ButtonStyle.Danger;
  if (tone === 'primary') return ButtonStyle.Primary;
  return ButtonStyle.Secondary;
}

function formatEffortLabel(effort: string): string {
  switch (effort.toLowerCase()) {
    case 'none':
      return 'None';
    case 'minimal':
      return 'Min';
    case 'low':
      return 'Low';
    case 'medium':
      return 'Med';
    case 'high':
      return 'High';
    case 'xhigh':
      return 'XHigh';
    case 'max':
      return 'Max';
    case 'ultra':
      return 'Ultra';
    case 'persistent':
      return 'Persist';
    case 'auto':
      return 'Auto';
    default:
      return effort;
  }
}

/**
 * 使用 Discord Components V2 渲染 `/keys` 遥控器面板（纯结构化布局，适配手机窄屏）：
 *  - 顶部展示当前小弟、实时模型与思考强度及最近操作反馈（不贴易折行凌乱的终端原始截屏）；
 *  - 中段集成模型切换下拉框 + 动态思考强度按钮行（按当前模型实际支持档位渲染）；
 *  - 下方保留 Provider 专属快捷键、方向/确认键、自定义按键、刷新状态与关闭。
 */
export function buildKeysPanel(
  view: MemberKeysView,
  opts: {
    allMembers: Member[];
    providerIcons?: ProviderIconMap;
    statusNote?: string;
    showScreen?: boolean;
    liveAutoRefresh?: boolean;
    hideMemberSwitcher?: boolean;
  },
): {
  components: ContainerBuilder[];
  flags: MessageFlags.IsComponentsV2;
} {
  const { member, shortcuts, modelState } = view;
  const icon = providerMention(member.providerId, member.emoji, opts.providerIcons);
  const container = new ContainerBuilder().setAccentColor(member.roleColor || 0x5865f2);

  const primaryShortcuts = shortcuts.filter((s) => (s.group ?? 'primary') === 'primary').slice(0, 4);
  const navShortcuts = shortcuts.filter((s) => s.group === 'nav').slice(0, 3);
  const legend = primaryShortcuts.map((s) => `${s.label} ${s.description}`).join(' · ');

  const memberCoord = encodePaneRef(member.paneId, member.nodeId);
  const headerLines = [`### 🎮 遥控 · ${icon} **${member.alias}** \`${memberCoord}\``];
  if (modelState) {
    if (modelState.currentModelLabel) {
      if (!modelState.supportsEffortSwitch || !modelState.availableEfforts.length) {
        headerLines.push(`-# 🧠 模型：**${modelState.currentModelLabel}**（固定推理预算）`);
      } else if (modelState.currentEffort) {
        headerLines.push(
          `-# 🧠 模型：**${modelState.currentModelLabel}** · 思考强度：**${formatEffortLabel(modelState.currentEffort)}**`,
        );
      } else {
        headerLines.push(`-# 🧠 模型：**${modelState.currentModelLabel}**`);
      }
    } else if (modelState.currentEffort) {
      headerLines.push(`-# ⚡ 思考强度：**${formatEffortLabel(modelState.currentEffort)}**`);
    }
  }
  if (view.usage) {
    const usageLine = formatUsageDetailLine(view.usage);
    if (usageLine) headerLines.push(`-# ${usageLine}`);
  }
  if (opts.statusNote) {
    headerLines.push(`-# ${opts.statusNote}`);
  }
  headerLines.push(`-# ${legend ? `${legend} · ` : ''}聊天发 //compact 可直通命令，!esc 急停`);

  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerLines.join('\n')));

  if (!opts.hideMemberSwitcher && opts.allMembers.length > 1) {
    const memberOptions = opts.allMembers.slice(0, 25).map((m) => ({
      label: `${m.alias} (${m.displayName} · ${encodePaneRef(m.paneId, m.nodeId)})`.slice(0, 100),
      description: `${formatScopeLabel(m.scope)} · ${m.paneDisplay}`.slice(0, 100),
      value: m.id,
      emoji: providerSelectEmoji(m.providerId, m.emoji, opts.providerIcons),
      default: m.id === member.id,
    }));
    container.addActionRowComponents(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(KEYS_SWITCH_ID)
          .setPlaceholder('切换要遥控的小弟…')
          .addOptions(memberOptions),
      ),
    );
  }

  if (opts.showScreen) {
    const safeScreen = (view.screenTail?.trim() || '(终端画面为空)')
      .replace(/```/g, "'''")
      .slice(-1800);
    const screenCaption = opts.liveAutoRefresh
      ? '-# 📺 **实时画面**（自动刷新中 · 每 2.5s，点「🔄 刷新」续时）'
      : '-# 📺 **终端画面**（自动刷新已暂停 · 点「🔄 刷新」重新开启）';
    container.addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
    );
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`${screenCaption}\n\`\`\`text\n${safeScreen}\n\`\`\``),
    );
  }

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
  );

  let renderedModelSection = false;
  if (modelState?.supportsModelSwitch && modelState.models.length > 0) {
    const modelOptions = modelState.models.slice(0, 25).map((f) => {
      const isCurrent = Boolean(modelState.currentFamilyId && f.id === modelState.currentFamilyId);
      return {
        label: `${f.label}${isCurrent ? ' [当前]' : ''}`.slice(0, 100),
        ...(f.description ? { description: f.description.slice(0, 100) } : {}),
        value: f.id,
        default: isCurrent,
      };
    });
    container.addActionRowComponents(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`${KEYS_MODEL_PREFIX}${member.id}`)
          .setPlaceholder(
            `🧠 切换模型（当前：${modelState.currentModelLabel ?? '未识别'}）`.slice(0, 150),
          )
          .addOptions(modelOptions),
      ),
    );
    renderedModelSection = true;
  }

  if (modelState?.supportsEffortSwitch && modelState.availableEfforts.length > 0) {
    const efforts = modelState.availableEfforts.slice(0, 10);
    for (let i = 0; i < efforts.length; i += 5) {
      const effortRow = new ActionRowBuilder<MessageActionRowComponentBuilder>();
      for (const eff of efforts.slice(i, i + 5)) {
        const isCurrent = Boolean(
          modelState.currentEffort && modelState.currentEffort.toLowerCase() === eff.toLowerCase(),
        );
        effortRow.addComponents(
          new ButtonBuilder()
            .setCustomId(`${KEYS_EFFORT_PREFIX}${member.id}:${eff}`)
            .setLabel(formatEffortLabel(eff))
            .setStyle(isCurrent ? ButtonStyle.Primary : ButtonStyle.Secondary)
            .setDisabled(isCurrent),
        );
      }
      container.addActionRowComponents(effortRow);
    }
    renderedModelSection = true;
  }

  if (renderedModelSection) {
    container.addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
    );
  }

  const slashCmds = view.slashCommands ?? [];
  if (slashCmds.length > 0) {
    const cmdOptions = slashCmds.slice(0, 25).map((c) => {
      const prefix = c.emoji ? `${c.emoji} ` : c.source === 'user' ? '⭐ ' : '';
      const rawLabel =
        c.label && c.label !== c.command ? `${prefix}${c.label} (${c.command})` : `${prefix}${c.command}`;
      const descBase =
        c.description ||
        (c.source === 'user' ? '自定义常用命令' : c.source === 'discovered' ? '本地扫描命令/Skill' : '内置命令');
      return {
        label: rawLabel.slice(0, 100),
        description: descBase.slice(0, 100),
        value: c.command.slice(0, 100),
      };
    });
    container.addActionRowComponents(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`${KEYS_CMD_SELECT_PREFIX}${member.id}`)
          .setPlaceholder(`⚡ 执行 ${member.displayName} 命令（/compact、/new、/clear…）`.slice(0, 150))
          .addOptions(cmdOptions),
      ),
    );
    container.addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
    );
  }

  if (primaryShortcuts.length) {
    const row1 = new ActionRowBuilder<MessageActionRowComponentBuilder>();
    for (const sc of primaryShortcuts) {
      const btn = new ButtonBuilder()
        .setCustomId(`${KEYS_SEND_PREFIX}${member.id}:${sc.id}`)
        .setStyle(shortcutButtonStyle(sc.tone));
      if (sc.label) btn.setLabel(sc.label);
      if (sc.emoji) btn.setEmoji(sc.emoji);
      row1.addComponents(btn);
    }
    container.addActionRowComponents(row1);
  }

  if (navShortcuts.length) {
    const row2 = new ActionRowBuilder<MessageActionRowComponentBuilder>();
    for (const sc of navShortcuts) {
      const btn = new ButtonBuilder()
        .setCustomId(`${KEYS_SEND_PREFIX}${member.id}:${sc.id}`)
        .setStyle(shortcutButtonStyle(sc.tone));
      if (sc.label) btn.setLabel(sc.label);
      if (sc.emoji) btn.setEmoji(sc.emoji);
      row2.addComponents(btn);
    }
    container.addActionRowComponents(row2);
  }

  const row3 = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    opts.showScreen
      ? new ButtonBuilder()
          .setCustomId(`${KEYS_SCREEN_PREFIX}${member.id}:0`)
          .setLabel('隐藏画面')
          .setEmoji('🙈')
          .setStyle(ButtonStyle.Primary)
      : new ButtonBuilder()
          .setCustomId(`${KEYS_SCREEN_PREFIX}${member.id}:1`)
          .setLabel('实时画面')
          .setEmoji('🖥️')
          .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`${KEYS_CMD_CUSTOM_PREFIX}${member.id}`)
      .setLabel('/命令')
      .setEmoji('⚡')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`${KEYS_CUSTOM_PREFIX}${member.id}`)
      .setLabel('按键')
      .setEmoji('🚀')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`${KEYS_REFRESH_PREFIX}${member.id}`)
      .setLabel('刷新')
      .setEmoji('🔄')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(PEEK_CLOSE_ID)
      .setLabel('关闭')
      .setEmoji('✖️')
      .setStyle(ButtonStyle.Secondary),
  );
  container.addActionRowComponents(row3);

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
  };
}

function clipDmCardText(text: string, max = 1400): string {
  const cleaned = text.trim();
  if (!cleaned) return '（无文字内容）';
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1)}…`;
}

export function buildDmGateCard(payload: DmGateCardPayload): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
} {
  const isPending = payload.status === 'pending';
  const embed = new EmbedBuilder()
    .setTitle(isPending ? '🚪 DM 访客门卫' : '🚪 DM 访客已处理')
    .setColor(isPending ? 0xf59e0b : 0x6b7280)
    .setDescription(
      [
        `👤 访客：**${payload.guestName}** (\`${payload.guestUsername}\` · <@${payload.guestUserId}>)`,
        `🤖 接待代理人：**${payload.agentAlias}**`,
        '',
        '💬 **来信内容：**',
        clipDmCardText(payload.text, 1200),
        payload.attachmentCount > 0 ? `\n📎 附带 ${payload.attachmentCount} 个附件` : '',
        !isPending && payload.resolutionNote ? `\n📌 **处理结果：** ${payload.resolutionNote}` : '',
      ]
        .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
        .join('\n'),
    );

  if (!isPending) {
    return { embeds: [embed], components: [] };
  }

  const row = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${DM_GATE_PREFIX}draft_trust:${payload.gateId}`)
      .setLabel('放行并审稿')
      .setEmoji('📝')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`${DM_GATE_PREFIX}auto_trust:${payload.gateId}`)
      .setLabel('信任并自动回')
      .setEmoji('⚡')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`${DM_GATE_PREFIX}once_draft:${payload.gateId}`)
      .setLabel('仅本次起草')
      .setEmoji('👀')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`${DM_GATE_PREFIX}block:${payload.gateId}`)
      .setLabel('拉黑')
      .setEmoji('🚫')
      .setStyle(ButtonStyle.Danger),
  );

  return { embeds: [embed], components: [row] };
}

export function buildDmDraftCard(payload: DmDraftCardPayload): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
} {
  const isPending = payload.status === 'pending';
  const isOutbound = payload.direction === 'outbound';
  const title =
    payload.status === 'sent'
      ? isOutbound
        ? '✅ 主动 DM 已发出'
        : '✅ DM 回复已发出'
      : payload.status === 'cancelled'
        ? isOutbound
          ? '✋ 主动 DM 已取消'
          : '✋ DM 草稿已取消'
        : isOutbound
          ? '📤 DM 主动发信审批'
          : '📋 DM 回复草稿审批';
  const color =
    payload.status === 'sent' ? 0x22c55e : payload.status === 'cancelled' ? 0x6b7280 : 0x5865f2;

  const replyBody =
    payload.status === 'sent' && payload.sentText ? payload.sentText : payload.draftText;

  const contextLine = isOutbound
    ? '📤 **发起方式：** 代理主动私信联系'
    : `> **来信：** ${clipDmCardText(payload.originalText, 350).replace(/\n/g, '\n> ')}`;

  const embed = new EmbedBuilder()
    .setTitle(title)
    .setColor(color)
    .setDescription(
      [
        `👤 ${isOutbound ? '收件人' : '访客'}：**${payload.guestName}** (\`${payload.guestUsername}\` · <@${payload.guestUserId}>) · 起草：**${payload.agentAlias}**`,
        '',
        contextLine,
        '',
        payload.status === 'sent' ? '📤 **实际发出：**' : '📝 **待审批草稿：**',
        clipDmCardText(replyBody, 1800),
      ].join('\n'),
    );

  if (!isPending) {
    return { embeds: [embed], components: [] };
  }

  const row = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${DM_DRAFT_PREFIX}send:${payload.draftId}`)
      .setLabel('发出')
      .setEmoji('✅')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`${DM_DRAFT_PREFIX}edit:${payload.draftId}`)
      .setLabel('改两句再发')
      .setEmoji('✏️')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`${DM_DRAFT_PREFIX}cancel:${payload.draftId}`)
      .setLabel('取消')
      .setEmoji('✋')
      .setStyle(ButtonStyle.Danger),
  );

  return { embeds: [embed], components: [row] };
}

export function buildDmDraftEditModal(draftId: string, draftText: string): ModalBuilder {
  const input = new TextInputBuilder()
    .setCustomId('text')
    .setLabel('修改后直接私信发给访客')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMaxLength(2000)
    .setValue(draftText.slice(0, 2000));

  return new ModalBuilder()
    .setCustomId(`${DM_DRAFT_MODAL_PREFIX}${draftId}`)
    .setTitle('编辑 DM 回复草稿')
    .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
}

export function buildDmStatusPanel(
  snapshot: DmReceptionSnapshot,
  notice?: string,
): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
} {
  const statusBadge = snapshot.manuallyDisabled
    ? '🔇 已手动暂停'
    : snapshot.enabled && snapshot.agentOnline
      ? snapshot.autoAdoptedCollab
        ? '🟢 接待中（议事厅自动接管）'
        : '🟢 接待中'
      : snapshot.enabled
        ? '🟡 已绑定（小弟离线）'
        : '⚪ 未开启';
  const agentLine = snapshot.agentAlias
    ? `${snapshot.agentEmoji ?? '🤖'} **${snapshot.agentAlias}**${
        snapshot.agentOnline
          ? snapshot.autoAdoptedCollab
            ? '（议事厅单人自动接管 · DM 内容仅在私人主群审稿）'
            : ''
          : '（当前未在场）'
      }`
    : (snapshot.collabAgentCount ?? 0) > 1
      ? `未绑定（议事厅现有 ${snapshot.collabAgentCount} 位小弟，请用 \`/dm bind <小弟>\` 指定 1 位前台）`
      : '未绑定（派 1 位小弟进议事厅会自动接管，或用 `/dm bind <小弟>` 手动指定）';
  const modeLine =
    snapshot.defaultMode === 'auto'
      ? '⚡ 自动直发（auto）'
      : '📝 先草稿审批（draft）';

  const guestLines = snapshot.guests.length
    ? snapshot.guests.slice(0, 12).map((g) => {
        const tag =
          g.mode === 'auto' ? '⚡ 自动' : g.mode === 'draft' ? '📝 草稿' : '🚫 拉黑';
        return `• ${tag} · **${g.displayName}** (\`${g.username}\`)`;
      })
    : ['• 暂无已登记访客（陌生人私信 Bot 时会在大厅弹出门卫卡）'];

  const descLines = [
    `状态：**${statusBadge}**`,
    `接待代理人：${agentLine}`,
    `默认放行模式：**${modeLine}**`,
    `待审门卫卡：\`${snapshot.pendingGateCount}\` · 待审草稿：\`${snapshot.pendingDraftCount}\``,
    '',
    '**已登记访客名单（点击下方按钮可循环切换 草稿 → 自动 → 拉黑）：**',
    ...guestLines,
  ];
  if (notice) {
    descLines.push('', `> ${notice}`);
  }

  const embed = new EmbedBuilder()
    .setTitle('📮 Bot 私信接待（代理人模式）')
    .setColor(snapshot.enabled ? 0x5865f2 : 0x6b7280)
    .setDescription(descLines.join('\n'));

  const row1 = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${DM_CFG_PREFIX}mode_draft`)
      .setLabel('默认草稿')
      .setEmoji('📝')
      .setStyle(snapshot.defaultMode === 'draft' ? ButtonStyle.Primary : ButtonStyle.Secondary)
      .setDisabled(snapshot.defaultMode === 'draft'),
    new ButtonBuilder()
      .setCustomId(`${DM_CFG_PREFIX}mode_auto`)
      .setLabel('默认自动')
      .setEmoji('⚡')
      .setStyle(snapshot.defaultMode === 'auto' ? ButtonStyle.Primary : ButtonStyle.Secondary)
      .setDisabled(snapshot.defaultMode === 'auto'),
  );
  if (snapshot.manuallyDisabled) {
    row1.addComponents(
      new ButtonBuilder()
        .setCustomId(`${DM_CFG_PREFIX}enable`)
        .setLabel('恢复接待')
        .setEmoji('🟢')
        .setStyle(ButtonStyle.Success),
    );
  } else if (snapshot.enabled) {
    row1.addComponents(
      new ButtonBuilder()
        .setCustomId(`${DM_CFG_PREFIX}disable`)
        .setLabel('关闭接待')
        .setEmoji('🔇')
        .setStyle(ButtonStyle.Danger),
    );
  }
  row1.addComponents(
    new ButtonBuilder()
      .setCustomId(`${DM_CFG_PREFIX}refresh`)
      .setLabel('刷新')
      .setEmoji('🔄')
      .setStyle(ButtonStyle.Secondary),
  );

  const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [row1];

  if (snapshot.guests.length > 0) {
    const row2 = new ActionRowBuilder<MessageActionRowComponentBuilder>();
    for (const g of snapshot.guests.slice(0, 4)) {
      const emoji = g.mode === 'auto' ? '⚡' : g.mode === 'draft' ? '📝' : '🚫';
      row2.addComponents(
        new ButtonBuilder()
          .setCustomId(`${DM_CFG_PREFIX}guest_cycle:${g.userId}`)
          .setLabel(g.displayName.slice(0, 20))
          .setEmoji(emoji)
          .setStyle(g.mode === 'blocked' ? ButtonStyle.Danger : ButtonStyle.Secondary),
      );
    }
    components.push(row2);
  }

  return { embeds: [embed], components };
}

function buildDmSlashCommand() {
  return new SlashCommandBuilder()
    .setName('dm')
    .setDescription('管理 Bot 私信接待（让朋友直接私信管家，由你的小弟代为起草或自动回复）')
    .addSubcommand((sub) =>
      sub
        .setName('bind')
        .setDescription('绑定一个在场小弟担任私信接待代理人')
        .addStringOption((opt) =>
          opt
            .setName('target')
            .setDescription('要绑定接待私信的小弟')
            .setRequired(true)
            .setAutocomplete(true),
        )
        .addStringOption((opt) =>
          opt
            .setName('mode')
            .setDescription('可选：默认接待模式（默认 draft：先草稿审批更稳妥）')
            .addChoices(
              { name: 'draft（先草稿审批：小弟写好后发大厅等你点头）', value: 'draft' },
              { name: 'auto（自动直发：已信任访客由小弟直接私信回复）', value: 'auto' },
            ),
        ),
    )
    .addSubcommand((sub) =>
      sub.setName('off').setDescription('关闭 Bot 私信接待（保留已登记的访客名单）'),
    )
    .addSubcommand((sub) =>
      sub.setName('status').setDescription('查看私信接待状态、管理默认模式与访客权限'),
    );
}

function buildCollabSlashCommand() {
  return new SlashCommandBuilder()
    .setName('collab')
    .setDescription('管理共享协作群（绑定/解绑频道、派入/撤回小弟、点选信任朋友与 Bot）')
    .addSubcommand((sub) =>
      sub
        .setName('bind')
        .setDescription('将当前频道（或指定频道）绑定为共享协作群（热生效，免改 .env / 免重启）')
        .addChannelOption((opt) =>
          opt
            .setName('channel')
            .setDescription('可选：指定本服务器内的文字频道（留空则直接绑定当前所在频道）')
            .addChannelTypes(ChannelType.GuildText),
        )
        .addStringOption((opt) =>
          opt
            .setName('prefix')
            .setDescription('可选：我方小弟在协作群的 Role 前缀（防与朋友重名，如 finger-）')
            .setMaxLength(16),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('unbind')
        .setDescription('解绑协作群（协作服务器内仅解绑该服，主群敲则解绑全部，小弟自动撤回）'),
    )
    .addSubcommand((sub) =>
      sub
        .setName('join')
        .setDescription('显式指定一个在场小弟派驻进共享议事厅频道')
        .addStringOption((opt) =>
          opt
            .setName('target')
            .setDescription('要派入协作群的小弟（仅被派入的小弟可被朋友/外部 Bot @）')
            .setRequired(true)
            .setAutocomplete(true),
        )
        .addChannelOption((opt) =>
          opt
            .setName('channel')
            .setDescription('可选：指定要进入的议事厅文字频道')
            .addChannelTypes(ChannelType.GuildText),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('back')
        .setDescription('把协作群里的小弟撤回私人主群 #warroom')
        .addStringOption((opt) =>
          opt
            .setName('target')
            .setDescription('要撤回的小弟（协作群仅 1 人时可省略）')
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('trust')
        .setDescription('打开信任与熔断管理面板（点选朋友/Bot 加入信任、切换自动互通/每次确认、设轮数）'),
    )
    .addSubcommand((sub) =>
      sub.setName('status').setDescription('查看当前共享协作群状态、派驻小弟与信任概况'),
    );
}

export function buildCollabGuildCommands() {
  return [buildCollabSlashCommand().toJSON()];
}

export async function registerCollabGuildCommands(guild: Guild): Promise<void> {
  await guild.commands.set(buildCollabGuildCommands());
}

export function buildSlashCommands() {
  return [
    new SlashCommandBuilder()
      .setName('agents')
      .setDescription('列出本机与在线节点所有运行中的 tmux Agent，支持预览上下文、一键拉入或退下'),

    new SlashCommandBuilder()
      .setName('leave')
      .setDescription('让指定小弟或全员退出作战室（不杀终端进程）')
      .addStringOption((opt) =>
        opt
          .setName('target')
          .setDescription('要退下的小弟（输入 all 清场）')
          .setAutocomplete(true),
      )
      .addBooleanOption((opt) => opt.setName('all').setDescription('一键让所有在场小弟退下')),

    new SlashCommandBuilder()
      .setName('end')
      .setDescription('结束当前单聊并清理本频道/子区（仅退出作战室，不杀终端进程）'),

    new SlashCommandBuilder()
      .setName('solo')
      .setDescription('把群聊中的小弟原地转入专属单聊频道（保留代号、进度与队列）')
      .addStringOption((opt) =>
        opt
          .setName('target')
          .setDescription('要转单聊的小弟（主群仅 1 人时可省略）')
          .setAutocomplete(true),
      ),

    new SlashCommandBuilder()
      .setName('group')
      .setDescription('把当前单聊小弟原地转回主群 #warroom（自动清理单聊频道）'),

    new SlashCommandBuilder()
      .setName('rename')
      .setDescription('给在场的小弟改名（同步更新 @Role 和子区名）')
      .addStringOption((opt) =>
        opt.setName('target').setDescription('目标小弟').setRequired(true).setAutocomplete(true),
      )
      .addStringOption((opt) =>
        opt.setName('name').setDescription('新名字（例如 阿强、修登录）').setRequired(true),
      ),

    new SlashCommandBuilder().setName('crew').setDescription('查看当前在场的小弟花名册'),

    new SlashCommandBuilder()
      .setName('mode')
      .setDescription('切换推送级别（选完命令立刻弹档位列表，单聊自动锁定当前小弟）')
      .addStringOption((opt) =>
        opt
          .setName('level')
          .setDescription('选择推送级别（单聊内不填 target 直接切当前小弟）')
          .setRequired(true)
          .addChoices(
            { name: 'reply（仅推答复·默认：精简处理中卡片 + 最终答复，可点 👀 看过程）', value: 'reply' },
            { name: 'verbose（实时过程：单卡滚动刷新思考与工具）', value: 'verbose' },
            { name: 'quiet（静音：仅报错或主动 say，在 Discord 提问自动切为 reply）', value: 'quiet' },
          ),
      )
      .addStringOption((opt) =>
        opt
          .setName('target')
          .setDescription('可选：指定小弟（单聊默认当前小弟；主群多位时可指定）')
          .setAutocomplete(true),
      ),

    new SlashCommandBuilder()
      .setName('keys')
      .setDescription('打开遥控面板：切换模型与思考强度、发送快捷键')
      .addStringOption((opt) =>
        opt
          .setName('target')
          .setDescription('可选：指定小弟（不填则自动选当前单聊或首位在场小弟）')
          .setAutocomplete(true),
      )
      .addStringOption((opt) =>
        opt
          .setName('key')
          .setDescription('可选：直接发送按键（如 esc、alt-m、shift-tab、ctrl-c、up enter）'),
      ),

    new SlashCommandBuilder()
      .setName('history')
      .setDescription('拉取某小弟入群前的最近 N 条原生对话历史')
      .addStringOption((opt) =>
        opt.setName('target').setDescription('目标小弟').setRequired(true).setAutocomplete(true),
      )
      .addIntegerOption((opt) =>
        opt
          .setName('limit')
          .setDescription('条数（默认 6，最多 20）')
          .setMinValue(1)
          .setMaxValue(20),
      ),

    new SlashCommandBuilder()
      .setName('all')
      .setDescription('向主群所有在场小弟同时广播一句话')
      .addStringOption((opt) =>
        opt.setName('text').setDescription('要广播的指令').setRequired(true),
      ),

    new SlashCommandBuilder()
      .setName('clear')
      .setDescription('一键清空当前频道/子区全部消息（可选传 count 只清最近 N 条，不影响在场小弟）')
      .addIntegerOption((opt) =>
        opt
          .setName('count')
          .setDescription('可选：只清空最近多少条消息（不填则清空全部）')
          .setMinValue(1)
          .setMaxValue(500),
      ),

    new SlashCommandBuilder()
      .setName('tmux')
      .setDescription('远程操控集群任意机器的 tmux（建 session / 建 window / 执行命令 / 看屏 / 关闭）')
      .addSubcommand((sub) =>
        sub
          .setName('list')
          .setDescription('打开可视化 tmux 控制台，浏览所有 session/window 并一键新建或执行命令')
          .addStringOption((opt) =>
            opt.setName('node').setDescription('可选：指定机器节点').setAutocomplete(true),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('new-session')
          .setDescription('在指定机器新建一个 tmux session')
          .addStringOption((opt) =>
            opt.setName('name').setDescription('新 session 名称（如 dev、work）').setRequired(true),
          )
          .addStringOption((opt) =>
            opt.setName('node').setDescription('可选：目标机器（默认本机）').setAutocomplete(true),
          )
          .addStringOption((opt) =>
            opt.setName('cwd').setDescription('可选：工作目录（支持 ~，默认 ~）'),
          )
          .addStringOption((opt) =>
            opt.setName('window').setDescription('可选：首个 window 名称'),
          )
          .addStringOption((opt) =>
            opt
              .setName('command')
              .setDescription('可选：创建后执行的启动命令（如 agy、cl、codex）')
              .setAutocomplete(true),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('new-window')
          .setDescription('在指定机器的已有 session 下新建 window')
          .addStringOption((opt) =>
            opt
              .setName('session')
              .setDescription('目标 session 名称')
              .setRequired(true)
              .setAutocomplete(true),
          )
          .addStringOption((opt) =>
            opt.setName('node').setDescription('可选：目标机器（默认本机）').setAutocomplete(true),
          )
          .addStringOption((opt) => opt.setName('name').setDescription('可选：新 window 名称'))
          .addStringOption((opt) =>
            opt.setName('cwd').setDescription('可选：工作目录（留空继承该 session 目录）'),
          )
          .addStringOption((opt) =>
            opt
              .setName('command')
              .setDescription('可选：创建后执行的命令（如 agy、cl、codex、git status）')
              .setAutocomplete(true),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('run')
          .setDescription('向指定 tmux pane 发送命令并返回执行后的屏幕输出')
          .addStringOption((opt) =>
            opt
              .setName('target')
              .setDescription('目标 pane（支持自动补全）')
              .setRequired(true)
              .setAutocomplete(true),
          )
          .addStringOption((opt) =>
            opt
              .setName('command')
              .setDescription('要执行的命令（支持常用命令自动补全）')
              .setRequired(true)
              .setAutocomplete(true),
          )
          .addStringOption((opt) =>
            opt.setName('node').setDescription('可选：目标机器（默认本机）').setAutocomplete(true),
          )
          .addIntegerOption((opt) =>
            opt
              .setName('wait')
              .setDescription('可选：等待几秒后截屏回显（默认 1 秒，0~10）')
              .setMinValue(0)
              .setMaxValue(10),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('kill')
          .setDescription('关闭指定机器的某个 pane 或整个 session')
          .addStringOption((opt) =>
            opt
              .setName('kind')
              .setDescription('关闭对象类型')
              .setRequired(true)
              .addChoices(
                { name: 'pane / window（仅关闭该窗格）', value: 'pane' },
                { name: 'session（关闭整个 session）', value: 'session' },
              ),
          )
          .addStringOption((opt) =>
            opt
              .setName('target')
              .setDescription('要关闭的 pane 或 session')
              .setRequired(true)
              .setAutocomplete(true),
          )
          .addStringOption((opt) =>
            opt.setName('node').setDescription('可选：目标机器（默认本机）').setAutocomplete(true),
          ),
      ),

    buildCollabSlashCommand(),

    buildDmSlashCommand(),

    new SlashCommandBuilder().setName('ping').setDescription('检查本机 silico 服务与 tmux 状态'),
  ].map((c) => c.toJSON());
}

export async function registerGuildCommands(guild: Guild): Promise<void> {
  await guild.commands.set(buildSlashCommands());
}

export async function handleAutocomplete(
  interaction: AutocompleteInteraction,
  handlers: TransportHandlers,
): Promise<void> {
  const focused = interaction.options.getFocused(true);
  const query = focused.value.toLowerCase();

  if (interaction.commandName === 'tmux') {
    if (focused.name === 'command') {
      const quickCmds = handlers.listTmuxQuickCommands?.() ?? [];
      const choices = quickCmds
        .filter(
          (c) =>
            !query ||
            c.label.toLowerCase().includes(query) ||
            c.command.toLowerCase().includes(query),
        )
        .slice(0, 25)
        .map((c) => ({
          name: `${c.emoji || '⚡'} ${c.label}${c.label !== c.command ? ` — ${c.command}` : ''}`.slice(
            0,
            100,
          ),
          value: c.command.slice(0, 100),
        }));
      await interaction.respond(choices);
      return;
    }

    if (focused.name === 'node') {
      const nodes = handlers.listClusterNodes?.() ?? [];
      const choices = nodes
        .filter((n) => n.online && (!query || n.nodeId.toLowerCase().includes(query)))
        .slice(0, 25)
        .map((n) => ({
          name: `${n.local ? '🖥️' : '💻'} ${n.nodeId}${n.local ? '（本机）' : '（在线）'}`.slice(0, 100),
          value: n.local ? 'local' : n.nodeId,
        }));
      await interaction.respond(choices);
      return;
    }

    const selectedNode = interaction.options.getString('node') ?? undefined;
    const panes = (await handlers.listTmuxPanes?.(selectedNode ?? 'local')) ?? [];

    if (focused.name === 'session') {
      const counts = new Map<string, number>();
      for (const p of panes) counts.set(p.session, (counts.get(p.session) ?? 0) + 1);
      const choices = [...counts.entries()]
        .filter(([s]) => !query || s.toLowerCase().includes(query))
        .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))
        .slice(0, 25)
        .map(([s, c]) => ({
          name: `📂 ${s}（${c} panes）`.slice(0, 100),
          value: s,
        }));
      await interaction.respond(choices);
      return;
    }

    if (focused.name === 'target') {
      const kind = interaction.options.getString('kind');
      if (kind === 'session') {
        const counts = new Map<string, number>();
        for (const p of panes) counts.set(p.session, (counts.get(p.session) ?? 0) + 1);
        const choices = [...counts.entries()]
          .filter(([s]) => !query || s.toLowerCase().includes(query))
          .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))
          .slice(0, 25)
          .map(([s, c]) => ({
            name: `📂 ${s}（${c} panes）`.slice(0, 100),
            value: s,
          }));
        await interaction.respond(choices);
        return;
      }

      const choices = panes
        .filter((p) => {
          if (!query) return true;
          const hay = `${p.nodeLabel} ${p.session} ${p.windowName} ${p.paneId} ${p.fg} ${p.cwd}`.toLowerCase();
          return hay.includes(query);
        })
        .slice(0, 25)
        .map((p) => {
          const ref = encodePaneRef(p.paneId, p.nodeId);
          return {
            name: `${p.session} · ${p.windowName} · ${p.paneId} (${p.fg} · ${shortDir(p.cwd)})`.slice(
              0,
              100,
            ),
            value: ref,
          };
        });
      await interaction.respond(choices);
      return;
    }
    return;
  }

  if (focused.name === 'target') {
    const allMembers = handlers.listActiveMembers();
    const collabSub =
      interaction.commandName === 'collab' ? interaction.options.getSubcommand(false) : null;
    const members =
      interaction.commandName === 'solo'
        ? allMembers.filter((m) => m.scope === 'group')
        : collabSub === 'join'
          ? allMembers.filter((m) => m.scope !== 'collab')
          : collabSub === 'back'
            ? allMembers.filter((m) => m.scope === 'collab')
            : allMembers;
    const choices = members
      .filter((m) => {
        if (!query) return true;
        const coord = encodePaneRef(m.paneId, m.nodeId).toLowerCase();
        return (
          m.alias.toLowerCase().includes(query) ||
          m.paneId.toLowerCase().includes(query) ||
          coord.includes(query) ||
          Boolean(m.nodeId?.toLowerCase().includes(query))
        );
      })
      .slice(0, 24)
      .map((m) => {
        const modeHint =
          interaction.commandName === 'mode' ? ` [当前: ${MODE_SHORT[m.notifyMode]}]` : '';
        const coord = encodePaneRef(m.paneId, m.nodeId);
        return {
          name: `${m.emoji} ${m.alias}${modeHint} (${formatScopeLabel(m.scope)} · ${coord})`.slice(
            0,
            100,
          ),
          value: m.alias,
        };
      });
    if (interaction.commandName === 'leave' && (!query || 'all'.includes(query))) {
      choices.push({ name: '🚪 all（全员退下）', value: 'all' });
    }
    await interaction.respond(choices.slice(0, 25));
  }
}

export function buildClosedV2Panel(): {
  components: TextDisplayBuilder[];
  flags: MessageFlags.IsComponentsV2;
} {
  return {
    components: [new TextDisplayBuilder().setContent('-# ✖️ 面板已关闭')],
    flags: MessageFlags.IsComponentsV2,
  };
}

export async function handleSlashCommand(
  interaction: ChatInputCommandInteraction,
  handlers: TransportHandlers,
  extras?: {
    clearMessages?(args: {
      channelId: string;
      count: number;
      all: boolean;
    }): Promise<string>;
    providerIcons?: ProviderIconMap;
    mainChannelId?: string;
    mainGuildId?: string;
    collabEnabled?: boolean;
    collabChannelId?: string;
    collabGuildIds?: Set<string>;
    onPanelSent?(messageId: string, isV2: boolean): void;
  },
): Promise<void> {
  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  } catch (err) {
    // 超过 Discord 3 秒 ACK 窗口时记录并跳过，不崩 daemon
    console.warn('[discord:commands] deferReply failed:', String(err));
    return;
  }

  switch (interaction.commandName) {
    case 'agents': {
      const panes = await handlers.listDiscoverablePanes();
      const panel = buildAgentsPanel(panes, {
        providerIcons: extras?.providerIcons,
        collabEnabled: extras?.collabEnabled,
      });
      const sent = await interaction.editReply(panel);
      extras?.onPanelSent?.(sent.id, true);
      return;
    }

    case 'end': {
      const solo = handlers
        .listActiveMembers()
        .find((m) => m.scope === 'solo' && m.threadId === interaction.channelId);
      if (!solo) {
        await interaction.editReply(
          '⚠️ `/end` 仅用于单聊频道或单聊子区；主群请用 `/leave` 指定小弟退下。',
        );
        return;
      }
      // 独立频道删除/子区归档会使原频道立即失效，先回确认提示再执行退场清理
      await interaction
        .editReply(
          solo.soloRoomKind === 'channel'
            ? `👋 正在结束与 **${solo.alias}** 的单聊并清理本频道…`
            : `✅ 已结束与 **${solo.alias}** 的单聊（子区即将归档）。`,
        )
        .catch(() => {});
      await handlers.onLeaveCommand({
        target: solo.id,
        channelId: interaction.channelId,
        reason: '🚪 老大执行 /end 结束了单聊',
      });
      return;
    }

    case 'solo': {
      const target = interaction.options.getString('target') ?? undefined;
      if (!handlers.onSwitchScopeCommand) {
        await interaction.editReply('❌ 当前版本未启用房间切换能力。');
        return;
      }
      const res = await handlers.onSwitchScopeCommand({
        target,
        targetScope: 'solo',
        channelId: interaction.channelId,
      });
      await interaction.editReply(formatSwitchScopeResult(res)).catch(() => {});
      return;
    }

    case 'group': {
      if (!handlers.onSwitchScopeCommand) {
        await interaction.editReply('❌ 当前版本未启用房间切换能力。');
        return;
      }
      const activeInThisRoom = handlers
        .listActiveMembers()
        .find((m) => m.scope === 'solo' && m.threadId === interaction.channelId);
      let repliedBeforeRetire = false;
      const res = await handlers.onSwitchScopeCommand({
        target: activeInThisRoom?.id,
        targetScope: 'group',
        channelId: interaction.channelId,
        retireDelayMs: activeInThisRoom?.soloRoomKind === 'channel' ? 800 : 0,
        beforeRetireOld: activeInThisRoom
          ? async (nextMember) => {
              repliedBeforeRetire = true;
              const mainCh = extras?.mainChannelId ? ` <#${extras.mainChannelId}>` : '主群';
              await interaction
                .editReply(
                  activeInThisRoom.soloRoomKind === 'channel'
                    ? `👥 **${nextMember.alias}** 已转回${mainCh}，本单聊频道即将清理…`
                    : `👥 **${nextMember.alias}** 已转回${mainCh}（本子区即将归档）。`,
                )
                .catch(() => {});
            }
          : undefined,
      });
      if (!repliedBeforeRetire) {
        await interaction.editReply(formatSwitchScopeResult(res)).catch(() => {});
      }
      return;
    }

    case 'leave': {
      const target = interaction.options.getString('target') ?? undefined;
      const all = interaction.options.getBoolean('all') ?? false;
      const roomSolo = handlers
        .listActiveMembers()
        .find((m) => m.scope === 'solo' && m.threadId === interaction.channelId);
      const matchesRoomSolo =
        Boolean(roomSolo) &&
        (!target ||
          target === roomSolo!.id ||
          target === roomSolo!.paneId ||
          target.toLowerCase() === roomSolo!.alias.toLowerCase());

      if (!all && roomSolo && matchesRoomSolo) {
        await interaction
          .editReply(
            roomSolo.soloRoomKind === 'channel'
              ? `👋 正在结束与 **${roomSolo.alias}** 的单聊并清理本频道…`
              : `✅ **${roomSolo.alias}** 已退下（子区即将归档）。`,
          )
          .catch(() => {});
        await handlers.onLeaveCommand({
          target: roomSolo.id,
          channelId: interaction.channelId,
        });
        return;
      }

      const msg = await handlers.onLeaveCommand({
        target,
        all,
        channelId: interaction.channelId,
      });
      await interaction.editReply(msg).catch(() => {});
      return;
    }

    case 'rename': {
      const target = interaction.options.getString('target', true);
      const newName = interaction.options.getString('name', true);
      const msg = await handlers.onRenameCommand({ target, newName });
      await interaction.editReply(msg);
      return;
    }

    case 'crew': {
      const members = handlers.listActiveMembers();
      if (!members.length) {
        await interaction.editReply(
          '作战室目前空着。在终端跟 Claude / agy / Codex 说「join silico / 加入事务所」或直接用 `/agents` 拉人进来。',
        );
        return;
      }
      const usageMap: Record<string, UsageSnapshot> =
        (await handlers.getMembersUsageMap?.().catch(() => ({}))) ?? {};
      const embed = new EmbedBuilder()
        .setTitle(`🎩 作战室花名册（${members.length} 位在场）`)
        .setColor(0x5865f2)
        .setDescription(
          members
            .map((m) => {
              const icon = providerMention(m.providerId, m.emoji, extras?.providerIcons);
              const modeTag =
                m.scope === 'solo'
                  ? `单聊 <#${m.threadId}>`
                  : m.scope === 'collab'
                    ? `🤝 协作群${m.collabChannelId ? ` <#${m.collabChannelId}>` : ''} ${m.roleId ? `<@&${m.roleId}>` : `@${m.alias}`}`
                    : `群聊 ${m.roleId ? `<@&${m.roleId}>` : `@${m.alias}`}`;
              const coord = encodePaneRef(m.paneId, m.nodeId);
              const taskPart = m.task ? ` — ${m.task}` : '';
              const usageStr = formatUsageCompact(usageMap[m.id]);
              const usageLine = usageStr ? `\n  ↳ ${usageStr}` : '';
              return `${icon} **${m.alias}** · ${modeTag} · \`${coord}\` (\`${m.notifyMode}\`)${taskPart}${usageLine}`;
            })
            .join('\n'),
        );

      const rows: ActionRowBuilder<ButtonBuilder>[] = [];
      if (extras?.collabEnabled && members.length <= 4) {
        for (const m of members) {
          const row = new ActionRowBuilder<ButtonBuilder>();
          if (m.scope === 'collab') {
            const ret = collabReturnMeta(m.returnScope);
            row.addComponents(
              new ButtonBuilder()
                .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}${ret.code}:${m.id}`)
                .setLabel(`${ret.label}: ${m.alias}`.slice(0, 80))
                .setEmoji(ret.emoji)
                .setStyle(ButtonStyle.Primary),
              new ButtonBuilder()
                .setCustomId(`${DISMISS_BTN_PREFIX}${m.id}`)
                .setLabel(`退出群聊: ${m.alias}`.slice(0, 80))
                .setEmoji('🚪')
                .setStyle(ButtonStyle.Secondary),
            );
          } else {
            const toSolo = m.scope !== 'solo';
            row.addComponents(
              new ButtonBuilder()
                .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}${toSolo ? 's' : 'g'}:${m.id}`)
                .setLabel(`${toSolo ? '转单聊' : '转群聊'}: ${m.alias}`.slice(0, 80))
                .setEmoji(toSolo ? '💬' : '👥')
                .setStyle(ButtonStyle.Primary),
              new ButtonBuilder()
                .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}c:${m.id}`)
                .setLabel(`进议事厅: ${m.alias}`.slice(0, 80))
                .setEmoji('🏛️')
                .setStyle(ButtonStyle.Secondary),
              new ButtonBuilder()
                .setCustomId(`${DISMISS_BTN_PREFIX}${m.id}`)
                .setLabel(`退下: ${m.alias}`.slice(0, 80))
                .setEmoji('🚪')
                .setStyle(ButtonStyle.Secondary),
            );
          }
          rows.push(row);
        }
      } else if (members.length <= 8) {
        for (let i = 0; i < members.length; i += 2) {
          const row = new ActionRowBuilder<ButtonBuilder>();
          for (const m of members.slice(i, i + 2)) {
            if (m.scope === 'collab') {
              const ret = collabReturnMeta(m.returnScope);
              row.addComponents(
                new ButtonBuilder()
                  .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}${ret.code}:${m.id}`)
                  .setLabel(`${ret.label}: ${m.alias}`.slice(0, 80))
                  .setEmoji(ret.emoji)
                  .setStyle(ButtonStyle.Primary),
                new ButtonBuilder()
                  .setCustomId(`${DISMISS_BTN_PREFIX}${m.id}`)
                  .setLabel(`退出群聊: ${m.alias}`.slice(0, 80))
                  .setEmoji('🚪')
                  .setStyle(ButtonStyle.Secondary),
              );
            } else {
              const toSolo = m.scope === 'group';
              row.addComponents(
                new ButtonBuilder()
                  .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}${toSolo ? 's' : 'g'}:${m.id}`)
                  .setLabel(`${toSolo ? '转单聊' : '转群聊'}: ${m.alias}`.slice(0, 80))
                  .setEmoji(toSolo ? '💬' : '👥')
                  .setStyle(ButtonStyle.Primary),
                new ButtonBuilder()
                  .setCustomId(`${DISMISS_BTN_PREFIX}${m.id}`)
                  .setLabel(`退下: ${m.alias}`.slice(0, 80))
                  .setEmoji('🚪')
                  .setStyle(ButtonStyle.Secondary),
              );
            }
          }
          rows.push(row);
        }
      } else {
        for (let i = 0; i < Math.min(members.length, 20); i += 5) {
          const row = new ActionRowBuilder<ButtonBuilder>();
          for (const m of members.slice(i, i + 5)) {
            row.addComponents(
              new ButtonBuilder()
                .setCustomId(`${DISMISS_BTN_PREFIX}${m.id}`)
                .setLabel(`退下: ${m.alias}`.slice(0, 80))
                .setEmoji('🚪')
                .setStyle(ButtonStyle.Secondary),
            );
          }
          rows.push(row);
        }
      }
      rows.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(PEEK_CLOSE_ID)
            .setLabel('关闭')
            .setEmoji('✖️')
            .setStyle(ButtonStyle.Secondary),
        ),
      );
      const sent = await interaction.editReply({ embeds: [embed], components: rows });
      extras?.onPanelSent?.(sent.id, false);
      return;
    }

    case 'mode': {
      const members = handlers.listActiveMembers();
      const explicitTarget = interaction.options.getString('target') ?? undefined;
      const mode = (interaction.options.getString('level') as NotifyMode | null) ?? undefined;
      const roomSolo = members.find(
        (m) => m.scope === 'solo' && m.threadId === interaction.channelId,
      );
      const resolvedTarget = explicitTarget ?? roomSolo?.id;

      if (mode) {
        if (resolvedTarget) {
          const msg = await handlers.onModeCommand({ target: resolvedTarget, mode });
          await interaction.editReply(msg);
          return;
        }
        const groupMembers = members.filter((m) => m.scope === 'group');
        if (groupMembers.length === 1) {
          const msg = await handlers.onModeCommand({ target: groupMembers[0]!.id, mode });
          await interaction.editReply(msg);
          return;
        }
      }

      const sent = await interaction.editReply(
        buildModePanel(members, {
          providerIcons: extras?.providerIcons,
          filterTarget: resolvedTarget,
        }),
      );
      extras?.onPanelSent?.(sent.id, true);
      return;
    }

    case 'keys': {
      const members = handlers.listActiveMembers();
      if (!members.length) {
        await interaction.editReply('作战室目前没有在场的小弟，先敲 `/agents` 拉一个进来吧。');
        return;
      }
      const explicitTarget = interaction.options.getString('target') ?? undefined;
      const directKey = interaction.options.getString('key')?.trim() || undefined;
      const roomSolo = members.find((m) => m.scope === 'solo' && m.threadId === interaction.channelId);
      const resolvedTarget = explicitTarget ?? roomSolo?.id ?? members[0]!.id;

      if (directKey) {
        const res = await handlers.onSendKeyAction({
          target: resolvedTarget,
          keySpec: directKey,
          waitCaptureMs: 0,
        });
        if (!res.ok) {
          await interaction.editReply(`❌ ${res.error}`);
          return;
        }
        const desc = res.description ? `（${res.description}）` : '';
        await interaction.editReply(`⌨️ 已向 **${res.member.alias}** 发送 \`${res.display}\`${desc}。`);
        return;
      }

      const view = await handlers.getMemberKeysView(resolvedTarget);
      if (!view) {
        await interaction.editReply(`❌ 找不到在场的小弟 \`${resolvedTarget}\`。`);
        return;
      }
      const hideMemberSwitcher = Boolean(roomSolo && !explicitTarget);
      const sent = await interaction.editReply(
        buildKeysPanel(view, {
          allMembers: members,
          providerIcons: extras?.providerIcons,
          hideMemberSwitcher,
        }),
      );
      extras?.onPanelSent?.(sent.id, true);
      return;
    }

    case 'history': {
      const target = interaction.options.getString('target', true);
      const limit = interaction.options.getInteger('limit') ?? 6;
      const msg = await handlers.onHistoryCommand({ target, limit });
      await interaction.editReply(msg);
      return;
    }

    case 'all': {
      const text = interaction.options.getString('text', true);
      const msg = await handlers.onAllCommand({ userId: interaction.user.id, text });
      await interaction.editReply(msg);
      return;
    }

    case 'clear': {
      const explicitCount = interaction.options.getInteger('count');
      const all = explicitCount === null;
      const count = explicitCount ?? 1000;
      if (!extras?.clearMessages) {
        await interaction.editReply('❌ 当前传输层不支持清空消息。');
        return;
      }
      const msg = await extras.clearMessages({
        channelId: interaction.channelId,
        count,
        all,
      });
      await interaction.editReply(msg);
      return;
    }

    case 'tmux': {
      const sub = interaction.options.getSubcommand(true);
      const nodeOpt = interaction.options.getString('node') ?? undefined;

      if (sub === 'list') {
        const nodes = handlers.listClusterNodes?.() ?? [];
        const panes = (await handlers.listTmuxPanes?.('all')) ?? [];
        const initFilter = nodeOpt && nodeOpt !== 'all' ? `${nodeOpt}|all` : 'local|all';
        const quickCommands = handlers.listTmuxQuickCommands?.() ?? [];
        const panel = buildTmuxPanel(panes, {
          nodes,
          filter: initFilter,
          page: 1,
          quickCommands,
        });
        const sent = await interaction.editReply({
          components: panel.components,
          flags: panel.flags,
        });
        extras?.onPanelSent?.(sent.id, true);
        return;
      }

      if (sub === 'new-session') {
        const name = interaction.options.getString('name', true);
        const cwd = interaction.options.getString('cwd') ?? undefined;
        const windowName = interaction.options.getString('window') ?? undefined;
        const command = interaction.options.getString('command') ?? undefined;
        const res = await handlers.tmuxNewSession?.({
          nodeId: nodeOpt,
          name,
          windowName,
          cwd,
          command,
        });
        if (!res || !res.ok) {
          await interaction.editReply(`❌ 新建 session 失败：${res ? res.error : '未启用 tmux 控制'}`);
          return;
        }
        const quickCommands = handlers.listTmuxQuickCommands?.() ?? [];
        const screen = buildTmuxScreenPanel(res.pane, res.screenTail, {
          statusNote: `✅ 已在 **${res.pane.nodeLabel}** 新建 session \`${res.pane.session}\`${
            command ? ` 并执行 \`${command}\`` : ''
          }`,
          quickCommands,
        });
        const sent = await interaction.editReply(screen);
        extras?.onPanelSent?.(sent.id, false);
        return;
      }

      if (sub === 'new-window') {
        const session = interaction.options.getString('session', true);
        const windowName = interaction.options.getString('name') ?? undefined;
        const cwd = interaction.options.getString('cwd') ?? undefined;
        const command = interaction.options.getString('command') ?? undefined;
        const res = await handlers.tmuxNewWindow?.({
          nodeId: nodeOpt,
          session,
          windowName,
          cwd,
          command,
        });
        if (!res || !res.ok) {
          await interaction.editReply(`❌ 新建 window 失败：${res ? res.error : '未启用 tmux 控制'}`);
          return;
        }
        const quickCommands = handlers.listTmuxQuickCommands?.() ?? [];
        const screen = buildTmuxScreenPanel(res.pane, res.screenTail, {
          statusNote: `✅ 已在 **${res.pane.nodeLabel}** 的 \`${res.pane.session}\` 新建 window \`${res.pane.windowName}\`${
            command ? ` 并执行 \`${command}\`` : ''
          }`,
          quickCommands,
        });
        const sent = await interaction.editReply(screen);
        extras?.onPanelSent?.(sent.id, false);
        return;
      }

      if (sub === 'run') {
        const target = interaction.options.getString('target', true);
        const command = interaction.options.getString('command', true);
        const waitSec = interaction.options.getInteger('wait') ?? 1;
        const res = await handlers.tmuxRunCommand?.({
          paneId: target,
          nodeId: nodeOpt,
          command,
          waitMs: waitSec * 1000,
        });
        if (!res || !res.ok) {
          await interaction.editReply(`❌ 执行命令失败：${res ? res.error : '未启用 tmux 控制'}`);
          return;
        }
        const quickCommands = handlers.listTmuxQuickCommands?.() ?? [];
        const screen = buildTmuxScreenPanel(res.pane, res.screenTail, {
          statusNote: `⚡ 已发送命令：\`${command.slice(0, 120)}\``,
          quickCommands,
        });
        const sent = await interaction.editReply(screen);
        extras?.onPanelSent?.(sent.id, false);
        return;
      }

      if (sub === 'kill') {
        const kind = interaction.options.getString('kind', true) === 'session' ? 'session' : 'pane';
        const target = interaction.options.getString('target', true);
        const res = await handlers.tmuxKill?.({ nodeId: nodeOpt, kind, target });
        if (!res || !res.ok) {
          await interaction.editReply(`❌ 关闭失败：${res ? res.error : '未启用 tmux 控制'}`);
          return;
        }
        await interaction.editReply(res.summary);
        return;
      }
      return;
    }

    case 'collab': {
      const sub = interaction.options.getSubcommand(true);
      if (sub === 'bind') {
        if (!handlers.onCollabBind) {
          await interaction.editReply('❌ 当前版本未启用协作群热绑定能力。');
          return;
        }
        const picked = interaction.options.getChannel('channel');
        const channelId = picked?.id ?? interaction.channelId;
        const guildId = interaction.guildId ?? undefined;
        const aliasPrefix = interaction.options.getString('prefix')?.trim() || undefined;
        const res = await handlers.onCollabBind({ guildId, channelId, aliasPrefix });
        await interaction.editReply(res.notice).catch(() => {});
        return;
      }
      if (sub === 'unbind') {
        if (!handlers.onCollabUnbind) {
          await interaction.editReply('❌ 当前版本未启用协作群解绑能力。');
          return;
        }
        const inBoundCollabGuild = Boolean(
          interaction.guildId &&
            extras?.collabGuildIds?.has(interaction.guildId) &&
            (interaction.guildId !== extras?.mainGuildId ||
              interaction.channelId === extras?.collabChannelId),
        );
        const res = await handlers.onCollabUnbind(
          inBoundCollabGuild
            ? { guildId: interaction.guildId ?? undefined, channelId: interaction.channelId }
            : undefined,
        );
        await interaction.editReply(res.notice).catch(() => {});
        return;
      }
      if (sub === 'join') {
        const target = interaction.options.getString('target', true);
        if (!handlers.onSwitchScopeCommand) {
          await interaction.editReply('❌ 当前版本未启用房间切换能力。');
          return;
        }
        const pickedCh = interaction.options.getChannel('channel');
        const inCollabGuild = Boolean(
          interaction.guildId && extras?.collabGuildIds?.has(interaction.guildId),
        );
        const collabChannelId = pickedCh?.id ?? (inCollabGuild ? interaction.channelId : undefined);
        const collabGuildId = collabChannelId ? (interaction.guildId ?? undefined) : undefined;
        const roomSolo = handlers
          .listActiveMembers()
          .find(
            (m) =>
              m.scope === 'solo' &&
              m.threadId === interaction.channelId &&
              (m.id === target ||
                m.paneId === target ||
                m.alias.toLowerCase() === target.toLowerCase()),
          );
        let repliedBeforeRetire = false;
        const res = await handlers.onSwitchScopeCommand({
          target,
          targetScope: 'collab',
          channelId: interaction.channelId,
          collabChannelId,
          collabGuildId,
          retireDelayMs: roomSolo?.soloRoomKind === 'channel' ? 800 : 0,
          beforeRetireOld: roomSolo
            ? async (nextMember) => {
                repliedBeforeRetire = true;
                const ch = nextMember.collabChannelId ?? collabChannelId ?? extras?.collabChannelId;
                const chHint = ch ? ` <#${ch}>` : '';
                await interaction
                  .editReply(
                    roomSolo.soloRoomKind === 'channel'
                      ? `🏛️ **${nextMember.alias}** 已进入议事厅${chHint}，本单聊频道即将清理…`
                      : `🏛️ **${nextMember.alias}** 已进入议事厅${chHint}（本子区即将归档）。`,
                  )
                  .catch(() => {});
              }
            : undefined,
        });
        if (!repliedBeforeRetire) {
          await interaction.editReply(formatSwitchScopeResult(res)).catch(() => {});
        }
        return;
      }
      if (sub === 'back') {
        const target = interaction.options.getString('target') ?? undefined;
        if (!handlers.onSwitchScopeCommand) {
          await interaction.editReply('❌ 当前版本未启用房间切换能力。');
          return;
        }
        const collabs = handlers.listActiveMembers().filter((m) => m.scope === 'collab');
        const matched = target
          ? collabs.find(
              (m) =>
                m.id === target ||
                m.paneId === target ||
                m.alias.toLowerCase() === target.toLowerCase(),
            )
          : (() => {
              const inHere = collabs.filter((m) => m.collabChannelId === interaction.channelId);
              if (inHere.length === 1) return inHere[0];
              if (collabs.length === 1) return collabs[0];
              return undefined;
            })();
        const returnScope = matched?.returnScope === 'solo' ? 'solo' : 'group';
        const res = await handlers.onSwitchScopeCommand({
          target: matched?.id ?? target,
          targetScope: returnScope,
          channelId: interaction.channelId,
        });
        await interaction.editReply(formatSwitchScopeResult(res)).catch(() => {});
        return;
      }
      if (sub === 'trust') {
        const snapshot = handlers.getCollabTrustSnapshot?.();
        if (!snapshot) {
          await interaction.editReply('❌ 当前版本未启用协作信任管理。');
          return;
        }
        const sent = await interaction.editReply(buildCollabTrustPanel(snapshot));
        extras?.onPanelSent?.(sent.id, true);
        return;
      }
      if (sub === 'status') {
        const snap = handlers.getCollabTrustSnapshot?.();
        if (!snap || !snap.enabled) {
          await interaction.editReply(
            '⚠️ 尚未绑定共享协作频道。请把 Bot 拉进目标协作服务器（或新建一个协作频道），在频道内直接敲 `/collab bind` 即可一键热绑定（免改 `.env`、免重启）。',
          );
          return;
        }
        const hopDesc =
          snap.policy.maxAutoHops === 0
            ? '关闭（不限）'
            : `${snap.autoHopCount}/${snap.policy.maxAutoHops} 轮`;
        const userMax = snap.policy.userMaxAutoHops ?? 0;
        const userHopDesc =
          userMax === 0 ? '关闭（不限）' : `${snap.userAutoHopCount ?? 0}/${userMax} 轮`;
        const rooms = snap.collabRooms ?? [];
        const roomsDesc =
          rooms.length > 0
            ? rooms
                .map(
                  (r) =>
                    `${r.guildName ? `**${r.guildName}** ` : ''}<#${r.channelId}>${r.aliasPrefix ? `（前缀 \`${r.aliasPrefix}\`）` : ''}`,
                )
                .join(' · ')
            : `<#${snap.collabChannelId}>`;
        const membersDesc = snap.collabMembers.length
          ? snap.collabMembers
              .map(
                (m) =>
                  `${m.emoji} **${m.alias}**${m.roleId ? ` (<@&${m.roleId}>)` : ''}${m.collabChannelId ? ` @ <#${m.collabChannelId}>` : ''}`,
              )
              .join('、')
          : '暂无（用 `/collab join` 派驻）';
        const trustedDesc = snap.trusted.length
          ? snap.trusted
              .map(
                (t) =>
                  `${t.kind === 'user' ? '👤' : '🤖'} **${t.label}** (${t.mode === 'auto' ? '自动' : '每次确认'})`,
              )
              .join('、')
          : '暂无（可在 `/collab trust` 点选或首次确认卡一键加入）';
        const statusRows = snap.collabMembers.slice(0, 4).map((m) => {
          const ret = collabReturnMeta(m.returnScope);
          return new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(`${SWITCH_SCOPE_BTN_PREFIX}${ret.code}:${m.id}`)
              .setLabel(`${ret.label}: ${m.alias}`.slice(0, 80))
              .setEmoji(ret.emoji)
              .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
              .setCustomId(`${DISMISS_BTN_PREFIX}${m.id}`)
              .setLabel(`退出群聊: ${m.alias}`.slice(0, 80))
              .setEmoji('🚪')
              .setStyle(ButtonStyle.Secondary),
          );
        });
        await interaction.editReply({
          content: [
            `🤝 **共享协作群状态**`,
            `• ${rooms.length > 1 ? `已绑定 ${rooms.length} 个服务器` : '频道'}：${roomsDesc}`,
            `• 我方派驻小弟：${membersDesc}`,
            `• 已信任来源：${trustedDesc}`,
            `• Agent 熔断：${hopDesc} · 外部真人熔断：${userHopDesc} · 未信任来源：${snap.policy.unknownPolicy === 'confirm' ? '弹确认卡' : '静默忽略'} · 待确认：${snap.pendingConfirmCount}`,
          ].join('\n'),
          ...(statusRows.length ? { components: statusRows } : {}),
        });
        return;
      }
      return;
    }

    case 'dm': {
      const sub = interaction.options.getSubcommand(true);
      if (sub === 'bind') {
        if (!handlers.onDmBind) {
          await interaction.editReply('❌ 当前版本未启用 Bot 私信接待能力。');
          return;
        }
        const target = interaction.options.getString('target', true);
        const mode = (interaction.options.getString('mode') ?? undefined) as
          | 'draft'
          | 'auto'
          | undefined;
        const res = await handlers.onDmBind({ target, mode });
        if (res.snapshot) {
          const sent = await interaction.editReply(buildDmStatusPanel(res.snapshot, res.notice));
          extras?.onPanelSent?.(sent.id, false);
        } else {
          await interaction.editReply(res.notice).catch(() => {});
        }
        return;
      }
      if (sub === 'off') {
        if (!handlers.onDmDisable) {
          await interaction.editReply('❌ 当前版本未启用 Bot 私信接待能力。');
          return;
        }
        const res = await handlers.onDmDisable();
        if (res.snapshot) {
          const sent = await interaction.editReply(buildDmStatusPanel(res.snapshot, res.notice));
          extras?.onPanelSent?.(sent.id, false);
        } else {
          await interaction.editReply(res.notice).catch(() => {});
        }
        return;
      }
      if (sub === 'status') {
        const snapshot = handlers.getDmSnapshot?.();
        if (!snapshot) {
          await interaction.editReply('❌ 当前版本未启用 Bot 私信接待能力。');
          return;
        }
        const sent = await interaction.editReply(buildDmStatusPanel(snapshot));
        extras?.onPanelSent?.(sent.id, false);
        return;
      }
      return;
    }

    case 'ping': {
      const s = await handlers.getHealthSummary();
      if (s.nodes && s.nodes.length > 1) {
        const nodeSummary = s.nodes
          .map(
            (n) =>
              `${n.local ? '🖥️' : n.online ? '💻' : '💤'} ${n.nodeId}(${n.local ? '本机' : n.online ? '在线' : '离线'})`,
          )
          .join(' · ');
        await interaction.editReply(
          `🟢 **SiliCo 集群在线** · 在场成员：${s.members} · 可发现 Agent：${s.panes} · 已运行 ${s.uptimeSec}s\n节点：${nodeSummary}`,
        );
      } else {
        await interaction.editReply(
          `🟢 **SiliCo 在线** · 在场成员：${s.members} · 本机可发现 Agent：${s.panes} · 已运行 ${s.uptimeSec}s`,
        );
      }
      return;
    }
  }
}
