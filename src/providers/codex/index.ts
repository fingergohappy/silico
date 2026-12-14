/** Codex CLI Provider 适配器入口。 */
import { COMMON_NAV_SHORTCUTS } from '../shortcuts.ts';
import type { AgentProvider, ProviderShortcut } from '../types.ts';
import { CODEX_SLASH_COMMANDS, discoverCodexSlashCommands } from './commands.ts';
import { codexSkillDirs } from './config-dir.ts';
import { detectCodex } from './detect.ts';
import {
  fetchCodexHistory,
  pollCodexTranscript,
  resolveCodexSessionByPidAsync,
  resolveCodexTranscript,
} from './history.ts';
import { installCodexHook, uninstallCodexHook } from './hook-config.ts';
import {
  buildCodexSwitchEffortCommand,
  buildCodexSwitchModelCommand,
  inspectCodexModelState,
} from './models.ts';
import { normalizeCodexHook } from './normalize.ts';

/** 多行 / 长文本走 bracketed paste，Codex ratatui TUI 需要稍长时间吞下粘贴内容后再回车。 */
const PASTE_ENTER_DELAY_MS = 400;
const PASTE_HEAVY_LEN = 400;

export function formatCodexInput(text: string): { keys: string; enter: boolean; enterDelayMs: number } {
  const normalized = text.replace(/\r\n?/g, '\n').replace(/\s+$/, '');
  const keys = normalized || text;
  const heavy = keys.includes('\n') || keys.length > PASTE_HEAVY_LEN;
  return { keys, enter: true, enterDelayMs: heavy ? PASTE_ENTER_DELAY_MS : 150 };
}

const CODEX_SHORTCUTS: readonly ProviderShortcut[] = [
  {
    id: 'esc',
    label: 'Esc',
    description: '中断生成',
    tone: 'danger',
    group: 'primary',
    tmuxKeys: ['Escape'],
    aliases: ['esc', 'escape', 'stop'],
  },
  {
    id: 'shift_tab',
    label: 'S-Tab',
    description: '切 Plan/模式',
    tone: 'secondary',
    group: 'primary',
    tmuxKeys: ['BTab'],
    aliases: ['shift-tab', 'shift+tab', 's-tab', 'btab', 'mode', 'plan'],
  },
  {
    id: 'ctrl_t',
    label: 'Ctrl+T',
    description: '查看完整对话',
    tone: 'secondary',
    group: 'primary',
    tmuxKeys: ['C-t'],
    aliases: ['ctrl-t', 'ctrl+t', 'c-t', 'transcript'],
  },
  {
    id: 'ctrl_c',
    label: 'Ctrl+C',
    description: '强制中断',
    tone: 'danger',
    group: 'primary',
    tmuxKeys: ['C-c'],
    aliases: ['ctrl-c', 'ctrl+c', 'c-c'],
  },
  ...COMMON_NAV_SHORTCUTS,
];

export const codexProvider: AgentProvider = {
  id: 'codex',
  displayName: 'Codex',
  emoji: '🟢',
  roleColor: 0x10a37f,
  shortcuts: CODEX_SHORTCUTS,
  slashCommands: CODEX_SLASH_COMMANDS,
  discoverSlashCommands: discoverCodexSlashCommands,
  detect: detectCodex,
  normalizeHook: normalizeCodexHook,
  pollTranscript: pollCodexTranscript,
  fetchHistory: fetchCodexHistory,
  resolveNativeSession: async ({ paneId, agentPid, cwd, allowCwdFallback, env }) => {
    const byPid = await resolveCodexSessionByPidAsync(agentPid, env);
    if (byPid) return byPid;
    if (!allowCwdFallback) return null;
    const transcriptPath = await resolveCodexTranscript({ paneId, cwd }, env, { strict: false });
    return transcriptPath ? { transcriptPath } : null;
  },
  installHook: installCodexHook,
  uninstallHook: uninstallCodexHook,
  globalSkillDirs: codexSkillDirs,
  formatInput: formatCodexInput,
  dismissQuestionEscCount: () => 1,
  inspectModelState: inspectCodexModelState,
  buildSwitchModelCommand: buildCodexSwitchModelCommand,
  buildSwitchEffortCommand: buildCodexSwitchEffortCommand,
};
