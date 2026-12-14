/**
 * Provider 快捷键公共定义与安全自定义按键解析器。
 * 严格白名单映射为合法的 tmux send-keys token，杜绝任意参数注入。
 */
import type { ProviderShortcut } from './types.ts';

export const COMMON_NAV_SHORTCUTS: readonly ProviderShortcut[] = [
  {
    id: 'up',
    label: '',
    emoji: '⬆️',
    description: '上移选项',
    group: 'nav',
    tmuxKeys: ['Up'],
    aliases: ['up'],
  },
  {
    id: 'down',
    label: '',
    emoji: '⬇️',
    description: '下移选项',
    group: 'nav',
    tmuxKeys: ['Down'],
    aliases: ['down'],
  },
  {
    id: 'enter',
    label: 'Enter',
    description: '确认',
    tone: 'primary',
    group: 'nav',
    tmuxKeys: ['Enter'],
    aliases: ['enter', 'return', 'ret', 'cr'],
  },
];

const SPECIAL_KEY_MAP: Record<string, { tmux: string; display: string }> = {
  esc: { tmux: 'Escape', display: 'Esc' },
  escape: { tmux: 'Escape', display: 'Esc' },
  enter: { tmux: 'Enter', display: 'Enter' },
  return: { tmux: 'Enter', display: 'Enter' },
  ret: { tmux: 'Enter', display: 'Enter' },
  cr: { tmux: 'Enter', display: 'Enter' },
  tab: { tmux: 'Tab', display: 'Tab' },
  'shift-tab': { tmux: 'BTab', display: 'Shift+Tab' },
  'shift+tab': { tmux: 'BTab', display: 'Shift+Tab' },
  's-tab': { tmux: 'BTab', display: 'Shift+Tab' },
  btab: { tmux: 'BTab', display: 'Shift+Tab' },
  space: { tmux: 'Space', display: 'Space' },
  bs: { tmux: 'BSpace', display: 'Backspace' },
  bspace: { tmux: 'BSpace', display: 'Backspace' },
  backspace: { tmux: 'BSpace', display: 'Backspace' },
  del: { tmux: 'DC', display: 'Delete' },
  delete: { tmux: 'DC', display: 'Delete' },
  up: { tmux: 'Up', display: '↑' },
  down: { tmux: 'Down', display: '↓' },
  left: { tmux: 'Left', display: '←' },
  right: { tmux: 'Right', display: '→' },
  home: { tmux: 'Home', display: 'Home' },
  end: { tmux: 'End', display: 'End' },
  pgup: { tmux: 'PageUp', display: 'PageUp' },
  pageup: { tmux: 'PageUp', display: 'PageUp' },
  pgdn: { tmux: 'PageDown', display: 'PageDown' },
  pagedown: { tmux: 'PageDown', display: 'PageDown' },
};

function parseSingleKeyToken(raw: string): { tmux: string; display: string } | null {
  const token = raw.trim().toLowerCase();
  if (!token) return null;

  const special = SPECIAL_KEY_MAP[token];
  if (special) return special;

  // F1 ~ F12
  const fnMatch = /^f([1-9]|1[0-2])$/.exec(token);
  if (fnMatch) {
    const f = `F${fnMatch[1]}`;
    return { tmux: f, display: f };
  }

  // Ctrl+X / ctrl-x / c-x / ^x
  const ctrlMatch = /^(?:ctrl[+-]|c-|\^)([a-z0-9[\]\\/_@])$/.exec(token);
  if (ctrlMatch) {
    const ch = ctrlMatch[1]!;
    return { tmux: `C-${ch}`, display: `Ctrl+${ch.toUpperCase()}` };
  }

  // Alt+X / alt-x / meta-x / m-x（含 Codex 的 alt-. / alt-, 调推理强度）
  const altMatch = /^(?:alt[+-]|meta[+-]|m-)([a-z0-9.,])$/.exec(token);
  if (altMatch) {
    const ch = altMatch[1]!;
    return { tmux: `M-${ch}`, display: `Alt+${ch.toUpperCase()}` };
  }

  // 单个字母或数字（常用于确认 y/n 或编号菜单 1/2/3）
  if (/^[a-z0-9]$/.test(token)) {
    return { tmux: token, display: token };
  }

  return null;
}

export type ResolvedKeySpec =
  | { ok: true; tmuxKeys: string[]; display: string; description?: string }
  | { ok: false; error: string };

/**
 * 优先匹配 Provider 声明的专属快捷键（按 id / aliases），未命中则按通用安全组合键规则解析。
 */
export function resolveKeySpec(
  rawSpec: string,
  shortcuts: readonly ProviderShortcut[] = [],
): ResolvedKeySpec {
  const cleaned = rawSpec.trim();
  if (!cleaned) {
    return { ok: false, error: '按键内容不能为空' };
  }

  const lower = cleaned.toLowerCase();
  for (const sc of shortcuts) {
    if (sc.id.toLowerCase() === lower || sc.aliases?.some((a) => a.toLowerCase() === lower)) {
      return {
        ok: true,
        tmuxKeys: [...sc.tmuxKeys],
        display: sc.label || sc.emoji || sc.id,
        description: sc.description,
      };
    }
  }

  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length > 6) {
    return { ok: false, error: '单次最多发送 6 个按键' };
  }

  const tmuxKeys: string[] = [];
  const displays: string[] = [];
  for (const part of parts) {
    const parsed = parseSingleKeyToken(part);
    if (!parsed) {
      return {
        ok: false,
        error: `不支持的按键 \`${part}\`（示例：esc、alt-m、shift-tab、ctrl-c、up、down、enter、1、y）`,
      };
    }
    tmuxKeys.push(parsed.tmux);
    displays.push(parsed.display);
  }

  return { ok: true, tmuxKeys, display: displays.join(' ') };
}
