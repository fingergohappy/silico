/**
 * Codex CLI 全局 Hook 安装/卸载（<codexHome>/hooks.json）。
 *
 * 严格保留用户原有其他 hooks 与数组顺序（确保 config.toml 中既有的 [hooks.state] 信任哈希不受破坏），
 * 绝不绕过或改写 config.toml 中的 hook trust 配置。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { backupAndWriteJson, formatHookCommand, loadJsonObject } from '../hook-fs.ts';
import type { HookInstallContext, HookInstallReport } from '../types.ts';
import { codexHomeDirFromEnv } from './config-dir.ts';

type CodexHookHandler = { type: 'command'; command: string; timeout?: number };
type CodexMatcherGroup = { matcher?: string; hooks: CodexHookHandler[] };
type CodexHooksMap = Record<string, CodexMatcherGroup[]>;

const OUR_CMD_RE = /silico-hook\.sh['"]?\s+--provider\s+codex(?:\s|$)/;

export const CODEX_OBSERVE_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PermissionRequest',
  'Stop',
  'Interrupt',
  'SessionEnd',
] as const;

/** PreToolUse 仅拦截交互提问工具，常规工具调用零额外子进程开销；其余事件用空串 matcher（Codex 惯例）。 */
const EVENT_MATCHERS: Partial<Record<(typeof CODEX_OBSERVE_EVENTS)[number], string>> = {
  PreToolUse: 'request_user_input|request_user_input_async',
};

const TRUST_REMINDER_NOTE = '首次触发时 Codex 会提示确认信任新 hook，按提示确认一次即可';

function stripOurs(hooks: CodexHooksMap): CodexHooksMap {
  const out: CodexHooksMap = {};
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) {
      out[event] = groups;
      continue;
    }
    const kept: CodexMatcherGroup[] = [];
    for (const g of groups) {
      if (!g || typeof g !== 'object' || !Array.isArray(g.hooks)) {
        kept.push(g);
        continue;
      }
      const rest = g.hooks.filter((h) => !OUR_CMD_RE.test(h?.command ?? ''));
      if (rest.length) kept.push(rest.length === g.hooks.length ? g : { ...g, hooks: rest });
    }
    if (kept.length) out[event] = kept;
  }
  return out;
}

export function installCodexHook(ctx: HookInstallContext): HookInstallReport {
  const path = join(codexHomeDirFromEnv(ctx.env), 'hooks.json');
  const doc = loadJsonObject(path);
  if (!doc) {
    return { providerId: 'codex', path, action: 'skipped', note: '文件不是合法 JSON，未修改' };
  }
  const existed = existsSync(path);
  const rawHooks = doc.hooks;
  if (
    rawHooks !== undefined &&
    (typeof rawHooks !== 'object' || rawHooks === null || Array.isArray(rawHooks))
  ) {
    return { providerId: 'codex', path, action: 'skipped', note: 'hooks 字段不是对象，未修改' };
  }
  const current = (rawHooks ?? {}) as CodexHooksMap;
  const before = JSON.stringify(current);

  const next = stripOurs(current);
  const command = formatHookCommand(ctx.hookScriptPath, 'codex');
  for (const event of CODEX_OBSERVE_EVENTS) {
    const groups = Array.isArray(next[event]) ? next[event]! : [];
    const matcher = EVENT_MATCHERS[event] ?? '';
    const entry: CodexMatcherGroup = {
      matcher,
      hooks: [{ type: 'command', command, timeout: 5 }],
    };
    next[event] = [...groups, entry];
  }

  if (JSON.stringify(next) === before) {
    return { providerId: 'codex', path, action: 'unchanged' };
  }
  doc.hooks = next;
  backupAndWriteJson(path, doc);
  return {
    providerId: 'codex',
    path,
    action: existed ? 'updated' : 'created',
    note: TRUST_REMINDER_NOTE,
  };
}

export function uninstallCodexHook(ctx: HookInstallContext): HookInstallReport {
  const path = join(codexHomeDirFromEnv(ctx.env), 'hooks.json');
  if (!existsSync(path)) return { providerId: 'codex', path, action: 'unchanged' };
  const doc = loadJsonObject(path);
  if (!doc) {
    return { providerId: 'codex', path, action: 'skipped', note: '文件不是合法 JSON，未修改' };
  }
  const rawHooks = doc.hooks;
  if (!rawHooks || typeof rawHooks !== 'object' || Array.isArray(rawHooks)) {
    return { providerId: 'codex', path, action: 'unchanged' };
  }
  const current = rawHooks as CodexHooksMap;
  const before = JSON.stringify(current);
  const next = stripOurs(current);
  if (JSON.stringify(next) === before) {
    return { providerId: 'codex', path, action: 'unchanged' };
  }
  if (Object.keys(next).length) doc.hooks = next;
  else delete doc.hooks;
  backupAndWriteJson(path, doc);
  return { providerId: 'codex', path, action: 'removed' };
}
