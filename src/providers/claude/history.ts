/**
 * Claude Code 原生会话增量读取：<configDir>/projects/<encoded-cwd>/<sessionId>.jsonl
 * （configDir = ~/.claude、~/.claude-team 或任意 CLAUDE_CONFIG_DIR，见 config-dirs.ts）。
 */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ChatEntry, PromptQuestion, TranscriptPollResult, TranscriptRef } from '../types.ts';

const execFileAsync = promisify(execFile);
import { readIncremental, readTailLines, type StreamCursor } from '../transcript-io.ts';
import {
  claudeConfigDirFromEnv,
  claudeProjectsRoots,
  resolveClaudeConfigDirs,
} from './config-dirs.ts';

const TOOL_ARG_KEYS: Record<string, string> = {
  Bash: 'command',
  Read: 'file_path',
  Write: 'file_path',
  Edit: 'file_path',
  NotebookEdit: 'notebook_path',
  Glob: 'pattern',
  Grep: 'pattern',
  WebSearch: 'query',
  WebFetch: 'url',
  Skill: 'skill',
  Task: 'description',
  Agent: 'description',
  ToolSearch: 'query',
};

export function encodeClaudeCwd(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

function newestJsonl(dir: string): { path: string; mtime: number } | null {
  let best: { path: string; mtime: number } | null = null;
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of files) {
    if (!name.endsWith('.jsonl')) continue;
    const p = join(dir, name);
    try {
      const mtime = statSync(p).mtimeMs;
      if (!best || mtime > best.mtime) best = { path: p, mtime };
    } catch {
      /* ignore */
    }
  }
  return best;
}

function findBySessionId(root: string, sessionId: string): string | null {
  let dirs: string[];
  try {
    dirs = readdirSync(root);
  } catch {
    return null;
  }
  for (const dir of dirs) {
    const p = join(root, dir, `${sessionId}.jsonl`);
    if (existsSync(p)) return p;
  }
  return null;
}

export function resolveClaudeTranscript(
  ref: TranscriptRef,
  env: NodeJS.ProcessEnv = process.env,
  opts: { strict?: boolean } = {},
): string | null {
  if (ref.transcriptPath && existsSync(ref.transcriptPath)) return ref.transcriptPath;
  const roots = claudeProjectsRoots(env);
  if (ref.cwd) {
    const slug = encodeClaudeCwd(ref.cwd);
    if (ref.sessionId) {
      for (const root of roots) {
        const exact = join(root, slug, `${ref.sessionId}.jsonl`);
        if (existsSync(exact)) return exact;
      }
    }
  }
  if (ref.sessionId) {
    for (const root of roots) {
      const hit = findBySessionId(root, ref.sessionId);
      if (hit) return hit;
    }
  }
  if (ref.cwd && !opts.strict && !ref.sessionId) {
    // 仅供上下文预览（且未显式指定 sessionId 时）：跨所有配置目录取同 cwd 最新的会话
    const slug = encodeClaudeCwd(ref.cwd);
    let best: { path: string; mtime: number } | null = null;
    for (const root of roots) {
      const cand = newestJsonl(join(root, slug));
      if (cand && (!best || cand.mtime > best.mtime)) best = cand;
    }
    if (best) return best.path;
  }
  return null;
}

/* ───────────────────────── PID → 原生会话精准反查 ───────────────────────── */

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** Claude Code 打开的任务目录：$TMPDIR/claude-<uid>/<cwd-slug>/<sessionId>/tasks */
const CLAUDE_TASKS_FD_RE = new RegExp(`(?:^|/)claude-\\d+/([^/]+)/(${UUID})/tasks(?:/|$)`, 'i');
const SESSION_ID_RE = new RegExp(`^${UUID}$`, 'i');

function readProcEnviron(procRoot: string, pid: number): NodeJS.ProcessEnv | null {
  try {
    const raw = readFileSync(join(procRoot, String(pid), 'environ'), 'utf8');
    const out: NodeJS.ProcessEnv = {};
    for (const kv of raw.split('\0')) {
      const i = kv.indexOf('=');
      if (i > 0) out[kv.slice(0, i)] = kv.slice(i + 1);
    }
    return out;
  } catch {
    return null;
  }
}

/** /proc/<pid>/stat 第 22 字段 starttime（Claude Code 会把它写进 sessions/<pid>.json 的 procStart，防 PID 复用）。 */
function readProcStart(procRoot: string, pid: number): string | undefined {
  try {
    const raw = readFileSync(join(procRoot, String(pid), 'stat'), 'utf8');
    const rest = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/);
    return rest[19];
  } catch {
    return undefined;
  }
}

function transcriptIn(configDir: string, slug: string | undefined, sessionId: string): string | undefined {
  const root = join(configDir, 'projects');
  if (slug) {
    const exact = join(root, slug, `${sessionId}.jsonl`);
    if (existsSync(exact)) return exact;
  }
  return findBySessionId(root, sessionId) ?? undefined;
}

/**
 * 通过 Linux /proc 精准反查正在运行的 Claude Code（cl / clt / 自定义 CLAUDE_CONFIG_DIR）当前会话：
 *  1. /proc/<pid>/environ 取 CLAUDE_CONFIG_DIR（缺省 ~/.claude）；
 *  2. 首选 <configDir>/sessions/<pid>.json（Claude Code 自己维护，/clear、/resume 后会实时更新 sessionId，
 *     并以 procStart 校验 PID 未被复用）；
 *  3. 兜底扫 /proc/<pid>/fd 中的 $TMPDIR/claude-<uid>/<cwd-slug>/<sessionId>/tasks 目录句柄；
 *  4. 拼出 <configDir>/projects/<cwd-slug>/<sessionId>.jsonl。
 *
 * 新开会话尚未写出 .jsonl 时，sessions/<pid>.json 路径仍会返回 sessionId（transcriptPath 缺省），
 * 便于随后按 sessionId 精确等到会话文件出现；fd 兜底路径则要求会话文件已存在。
 */
function readDarwinClaudeConfigDir(pid: number, env: NodeJS.ProcessEnv): string | undefined {
  try {
    const out = execFileSync('ps', ['eww', '-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = /(?:^|\s)CLAUDE_CONFIG_DIR=(\S+)/.exec(out);
    if (m?.[1]) {
      return claudeConfigDirFromEnv({
        HOME: env.HOME || homedir(),
        CLAUDE_CONFIG_DIR: m[1],
      });
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

function listDarwinOpenPaths(pid: number): string[] {
  try {
    const out = execFileSync('lsof', ['-Fn', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2500,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const paths: string[] = [];
    for (const line of out.split('\n')) {
      if (line.startsWith('n') && line.length > 1) paths.push(line.slice(1).trim());
    }
    return paths;
  } catch {
    return [];
  }
}

async function readDarwinClaudeConfigDirAsync(
  pid: number,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('ps', ['eww', '-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 2000,
    });
    const m = /(?:^|\s)CLAUDE_CONFIG_DIR=(\S+)/.exec(stdout);
    if (m?.[1]) {
      return claudeConfigDirFromEnv({
        HOME: env.HOME || homedir(),
        CLAUDE_CONFIG_DIR: m[1],
      });
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

async function listDarwinOpenPathsAsync(pid: number): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync('lsof', ['-Fn', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2500,
      maxBuffer: 4 * 1024 * 1024,
    });
    const paths: string[] = [];
    for (const line of stdout.split('\n')) {
      if (line.startsWith('n') && line.length > 1) paths.push(line.slice(1).trim());
    }
    return paths;
  } catch {
    return [];
  }
}

/** 异步版 PID → 原生会话反查：在 macOS 上异步调用 ps/lsof 避免阻塞事件循环。 */
export async function resolveClaudeSessionByPidAsync(
  agentPid: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
  opts: { procRoot?: string } = {},
): Promise<{ sessionId: string; transcriptPath?: string } | null> {
  if (!agentPid || agentPid <= 1) return null;

  if (!opts.procRoot && process.platform === 'darwin') {
    const explicitDir = await readDarwinClaudeConfigDirAsync(agentPid, env);
    const candidateDirs = explicitDir ? [explicitDir] : resolveClaudeConfigDirs(env);

    for (const configDir of candidateDirs) {
      try {
        const raw = JSON.parse(readFileSync(join(configDir, 'sessions', `${agentPid}.json`), 'utf8')) as {
          pid?: number;
          sessionId?: string;
          cwd?: string;
        };
        const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : '';
        const pidOk = raw.pid === undefined || raw.pid === agentPid;
        if (SESSION_ID_RE.test(sessionId) && pidOk) {
          const slug = typeof raw.cwd === 'string' && raw.cwd ? encodeClaudeCwd(raw.cwd) : undefined;
          const transcriptPath = transcriptIn(configDir, slug, sessionId);
          return transcriptPath ? { sessionId, transcriptPath } : { sessionId };
        }
      } catch {
        /* try next configDir */
      }
    }

    for (const target of await listDarwinOpenPathsAsync(agentPid)) {
      const m = CLAUDE_TASKS_FD_RE.exec(target);
      if (!m?.[1] || !m[2]) continue;
      for (const configDir of candidateDirs) {
        const transcriptPath = transcriptIn(configDir, m[1], m[2]);
        if (transcriptPath) return { sessionId: m[2], transcriptPath };
      }
    }
    return null;
  }

  return resolveClaudeSessionByPid(agentPid, env, opts);
}

export function resolveClaudeSessionByPid(
  agentPid: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
  opts: { procRoot?: string } = {},
): { sessionId: string; transcriptPath?: string } | null {
  if (!agentPid || agentPid <= 1) return null;

  if (!opts.procRoot && process.platform === 'darwin') {
    const explicitDir = readDarwinClaudeConfigDir(agentPid, env);
    const candidateDirs = explicitDir ? [explicitDir] : resolveClaudeConfigDirs(env);

    for (const configDir of candidateDirs) {
      try {
        const raw = JSON.parse(readFileSync(join(configDir, 'sessions', `${agentPid}.json`), 'utf8')) as {
          pid?: number;
          sessionId?: string;
          cwd?: string;
        };
        const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : '';
        const pidOk = raw.pid === undefined || raw.pid === agentPid;
        if (SESSION_ID_RE.test(sessionId) && pidOk) {
          const slug = typeof raw.cwd === 'string' && raw.cwd ? encodeClaudeCwd(raw.cwd) : undefined;
          const transcriptPath = transcriptIn(configDir, slug, sessionId);
          return transcriptPath ? { sessionId, transcriptPath } : { sessionId };
        }
      } catch {
        /* try next configDir */
      }
    }

    for (const target of listDarwinOpenPaths(agentPid)) {
      const m = CLAUDE_TASKS_FD_RE.exec(target);
      if (!m?.[1] || !m[2]) continue;
      for (const configDir of candidateDirs) {
        const transcriptPath = transcriptIn(configDir, m[1], m[2]);
        if (transcriptPath) return { sessionId: m[2], transcriptPath };
      }
    }
    return null;
  }

  const procRoot = opts.procRoot ?? '/proc';
  const procEnv = readProcEnviron(procRoot, agentPid);
  if (!procEnv) return null;
  const configDir = claudeConfigDirFromEnv({
    HOME: procEnv.HOME || env.HOME || homedir(),
    CLAUDE_CONFIG_DIR: procEnv.CLAUDE_CONFIG_DIR,
  });

  // 1) <configDir>/sessions/<pid>.json
  try {
    const raw = JSON.parse(readFileSync(join(configDir, 'sessions', `${agentPid}.json`), 'utf8')) as {
      pid?: number;
      sessionId?: string;
      cwd?: string;
      procStart?: string | number;
    };
    const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : '';
    const procStart = raw.procStart != null ? String(raw.procStart) : undefined;
    const liveStart = procStart ? readProcStart(procRoot, agentPid) : undefined;
    const pidOk = raw.pid === undefined || raw.pid === agentPid;
    const startOk = !procStart || !liveStart || procStart === liveStart;
    if (SESSION_ID_RE.test(sessionId) && pidOk && startOk) {
      const slug = typeof raw.cwd === 'string' && raw.cwd ? encodeClaudeCwd(raw.cwd) : undefined;
      const transcriptPath = transcriptIn(configDir, slug, sessionId);
      return transcriptPath ? { sessionId, transcriptPath } : { sessionId };
    }
  } catch {
    /* 无 sessions 文件（老版本）或格式不符，走 fd 兜底 */
  }

  // 2) /proc/<pid>/fd → .../claude-<uid>/<cwd-slug>/<sessionId>/tasks
  const fdDir = join(procRoot, String(agentPid), 'fd');
  let fds: string[];
  try {
    fds = readdirSync(fdDir);
  } catch {
    return null;
  }
  for (const name of fds) {
    let target: string;
    try {
      target = readlinkSync(join(fdDir, name));
    } catch {
      continue; // fd 可能瞬时关闭
    }
    const m = CLAUDE_TASKS_FD_RE.exec(target);
    if (!m?.[1] || !m[2]) continue;
    const transcriptPath = transcriptIn(configDir, m[1], m[2]);
    if (transcriptPath) return { sessionId: m[2], transcriptPath };
  }
  return null;
}

function summarizeTool(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return name;
  const obj = input as Record<string, unknown>;
  const preferred = TOOL_ARG_KEYS[name];
  let arg = preferred && typeof obj[preferred] === 'string' ? obj[preferred] : undefined;
  if (!arg) {
    for (const v of Object.values(obj)) {
      if (typeof v === 'string' && v.trim()) {
        arg = v;
        break;
      }
    }
  }
  if (!arg) return name;
  const oneLine = arg.replace(/\s+/g, ' ').trim();
  const clipped = oneLine.length > 80 ? `${oneLine.slice(0, 79)}…` : oneLine;
  return `${name}(${clipped})`;
}

/** Claude Code 内部注入的命令输出 / 系统元标签（整段跳过）。 */
const SYNTHETIC_USER_RE =
  /^<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|task-notification|bash-stdout|bash-stderr|user-prompt-submit-hook)\b/i;

/** Esc 打断后 Claude Code 写入的占位：[Request interrupted by user] / [... for tool use] */
const INTERRUPT_MARK_RE = /^\[Request interrupted by user[^\]]*\]$/i;

function isSyntheticUserText(text: string): boolean {
  const t = text.trim();
  return SYNTHETIC_USER_RE.test(t) || INTERRUPT_MARK_RE.test(t);
}

/** 清洗真人输入：剥掉夹带的 <system-reminder> 块与粘贴包裹标签；`!cmd` 的 <bash-input> 还原成 `! cmd`。 */
function cleanUserText(raw: string): string {
  const text = raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    // 终端粘贴内容的包裹标签（<pasted_content id="..."> … </pasted_content id="...">）只剥标签、保留正文
    .replace(/<\/?pasted_content\b[^>]*>/gi, '')
    .trim();
  const bash = /^<bash-input>([\s\S]*?)<\/bash-input>$/i.exec(text);
  if (bash) return `! ${(bash[1] ?? '').trim()}`;
  if (isSyntheticUserText(text)) return '';
  return text;
}

function decodeBasicXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function extractTaskNotificationSummary(raw: string): string {
  const summaries: string[] = [];
  for (const m of raw.matchAll(/<summary>([\s\S]*?)<\/summary>/gi)) {
    const cleaned = decodeBasicXmlEntities(m[1] ?? '').replace(/\s+/g, ' ').trim();
    if (cleaned && !summaries.includes(cleaned)) summaries.push(cleaned);
  }
  if (summaries.length) {
    const joined = summaries.join('；');
    return joined.length > 180 ? `${joined.slice(0, 179)}…` : joined;
  }
  const taskId = /<task-id>([^<]+)<\/task-id>/i.exec(raw)?.[1]?.trim();
  const status = /<status>([^<]+)<\/status>/i.exec(raw)?.[1]?.trim();
  if (taskId && status) return `后台任务 ${taskId} (${status})`;
  if (status) return `后台任务 (${status})`;
  if (taskId) return `后台任务 ${taskId}`;
  return '后台任务通知';
}

function summarizeScheduledPrompt(raw: string): string {
  const cleaned = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '');
  const first = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!first) return '定时任务';
  const clipped = first.length > 140 ? `${first.slice(0, 139)}…` : first;
  return `定时任务：${clipped}`;
}

function isTaskNotificationRecord(rec: Record<string, unknown>, rawText: string): boolean {
  const origin = rec.origin as { kind?: unknown } | undefined;
  if (origin?.kind === 'task-notification') return true;
  if (rec.turnOrigin === 'task_notification') return true;
  return /^\s*<task-notification\b/i.test(rawText);
}

/** 非真人发言的 user 记录：isMeta / 压缩摘要 / 后台任务通知 / 定时任务 / 额度恢复自动续跑 / 子 Agent 侧链。 */
function isNonHumanUserRecord(rec: Record<string, unknown>): boolean {
  if (rec.isMeta === true || rec.isCompactSummary === true || rec.isVisibleInTranscriptOnly === true) {
    return true;
  }
  if (rec.isSidechain === true) return true;
  if (rec.promptSource === 'system') return true;
  if (typeof rec.turnOrigin === 'string' && rec.turnOrigin !== 'human' && rec.turnOrigin !== 'user') {
    return true;
  }
  const origin = rec.origin as { kind?: unknown } | undefined;
  return Boolean(origin && typeof origin.kind === 'string' && origin.kind !== 'human');
}

function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (item && typeof item === 'object') {
        const t = (item as Record<string, unknown>).text;
        if (typeof t === 'string' && t.trim()) parts.push(t.trim());
      }
    }
    return parts.join('\n');
  }
  return '';
}

function summarizeClaudeToolResult(content: unknown, isError: boolean): { text: string; isError: boolean } | null {
  const raw = extractToolResultText(content).replace(/<\/?tool_use_error>/gi, '');
  const first = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !isSyntheticUserText(l));
  if (!first) return isError ? { text: '执行失败', isError: true } : null;
  return {
    text: first.length > 100 ? `${first.slice(0, 99)}…` : first,
    isError,
  };
}

function summarizeThinking(raw: string): string {
  const oneLine = raw.replace(/\s+/g, ' ').trim();
  return oneLine.length > 140 ? `${oneLine.slice(0, 139)}…` : oneLine;
}

export function parseClaudeAskQuestions(input: unknown): PromptQuestion[] {
  if (!input || typeof input !== 'object') return [];
  const raw = (input as Record<string, unknown>).questions;
  if (!Array.isArray(raw)) return [];
  const out: PromptQuestion[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const question = typeof obj.question === 'string' ? obj.question.trim() : '';
    if (!question) continue;
    const header = typeof obj.header === 'string' ? obj.header.trim() : undefined;
    const rawOpts = Array.isArray(obj.options) ? obj.options : [];
    const options = rawOpts
      .map((o) => {
        if (typeof o === 'string' && o.trim()) return { label: o.trim() };
        if (o && typeof o === 'object') {
          const rec = o as Record<string, unknown>;
          const label = typeof rec.label === 'string' ? rec.label.trim() : '';
          const description = typeof rec.description === 'string' ? rec.description.trim() : undefined;
          if (label) return { label, ...(description ? { description } : {}) };
        }
        return null;
      })
      .filter((x): x is { label: string; description?: string } => Boolean(x));
    if (!options.length) continue;
    out.push({
      question,
      ...(header ? { header } : {}),
      multiSelect: Boolean(obj.multiSelect ?? obj.is_multi_select),
      options,
    });
  }
  return out;
}

/**
 * 解析 Claude Code 会话行。
 *
 * Claude Code 会把同一条 assistant 回复（共享 message.id）按内容块拆成多行写盘：
 * thinking / text / tool_use 各一行，且每行都带同一个最终 stop_reason。
 * 因此 isFinal 以 stop_reason 为准（"tool_use" = 过渡发言，其余如 "end_turn" = 本轮最终答复）；
 * 仅当 stop_reason 缺失时才回退为"本行无工具调用即最终"。
 */
export function parseClaudeLines(lines: string[]): ChatEntry[] {
  const out: ChatEntry[] = [];
  /** 上一条 assistant 文本条目（用于把拆行的引导语并回 AskUserQuestion 卡片） */
  let lastText: { msgId: string; index: number } | null = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (
      rec.isCompactSummary === true ||
      rec.isVisibleInTranscriptOnly === true ||
      rec.isSidechain === true
    ) {
      continue;
    }
    const type = rec.type;
    if (type !== 'user' && type !== 'assistant') continue;
    const message = rec.message as Record<string, unknown> | undefined;
    if (!message) continue;
    const ts = typeof rec.timestamp === 'string' ? rec.timestamp : undefined;
    const content = message.content;

    if (type === 'user') {
      if (typeof content === 'string') {
        if (rec.turnOrigin === 'scheduled') {
          out.push({ role: 'background', text: summarizeScheduledPrompt(content), ...(ts ? { ts } : {}) });
          continue;
        }
        if (rec.isMeta === true) continue;
        if (isTaskNotificationRecord(rec, content)) {
          out.push({ role: 'background', text: extractTaskNotificationSummary(content), ...(ts ? { ts } : {}) });
          continue;
        }
        if (isNonHumanUserRecord(rec)) continue;
        const t = cleanUserText(content);
        if (t) out.push({ role: 'user', text: t, ...(ts ? { ts } : {}) });
        continue;
      }
      if (!Array.isArray(content)) continue;
      const rawTexts: string[] = [];
      const texts: string[] = [];
      let images = 0;
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string') {
          rawTexts.push(b.text);
          const t = cleanUserText(b.text);
          if (t) texts.push(t);
        } else if (b.type === 'image') {
          images++;
        } else if (b.type === 'tool_result') {
          const res = summarizeClaudeToolResult(b.content, b.is_error === true);
          if (res) {
            out.push({
              role: 'tool_result',
              text: res.text,
              isError: res.isError,
              ...(ts ? { ts } : {}),
            });
          }
        }
      }
      const rawJoined = rawTexts.join('\n');
      if (rec.turnOrigin === 'scheduled') {
        out.push({ role: 'background', text: summarizeScheduledPrompt(rawJoined), ...(ts ? { ts } : {}) });
        continue;
      }
      if (rec.isMeta === true) continue;
      if (isTaskNotificationRecord(rec, rawJoined)) {
        out.push({ role: 'background', text: extractTaskNotificationSummary(rawJoined), ...(ts ? { ts } : {}) });
        continue;
      }
      if (isNonHumanUserRecord(rec)) continue;
      if (images) texts.push(images > 1 ? `[图片 ×${images}]` : '[图片]');
      if (texts.length) {
        out.push({ role: 'user', text: texts.join('\n'), ...(ts ? { ts } : {}) });
      }
      continue;
    }

    // assistant
    if (rec.isMeta === true) continue;
    const stopReason = typeof message.stop_reason === 'string' ? message.stop_reason : undefined;
    const msgId = typeof message.id === 'string' ? message.id : '';

    // API 失败（限流 / 断流等）由 Claude Code 合成为 <synthetic> 消息：本轮以错误收尾
    if (rec.isApiErrorMessage === true) {
      const errText = Array.isArray(content)
        ? extractToolResultText(content)
        : typeof content === 'string'
          ? content
          : '';
      const t = errText.trim() || `API Error${typeof rec.error === 'string' ? `: ${rec.error}` : ''}`;
      out.push({ role: 'assistant', text: `⚠️ ${t}`, isFinal: true, ...(ts ? { ts } : {}) });
      continue;
    }

    if (typeof content === 'string') {
      const t = content.trim();
      if (!t) continue;
      out.push({
        role: 'assistant',
        text: t,
        isFinal: stopReason ? stopReason !== 'tool_use' : true,
        ...(ts ? { ts } : {}),
      });
      continue;
    }
    if (!Array.isArray(content)) continue;

    const texts: string[] = [];
    const tools: string[] = [];
    const thinkings: string[] = [];
    let askQuestions: PromptQuestion[] = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
        thinkings.push(summarizeThinking(b.thinking));
      } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        texts.push(b.text.trim());
      } else if (b.type === 'tool_use' && typeof b.name === 'string') {
        if (b.name === 'AskUserQuestion') {
          const parsed = parseClaudeAskQuestions(b.input);
          if (parsed.length) {
            askQuestions = parsed;
            continue;
          }
        }
        tools.push(summarizeTool(b.name, b.input));
      }
    }

    for (const th of thinkings) {
      out.push({ role: 'thinking', text: th, ...(ts ? { ts } : {}) });
    }
    let joinedText = texts.join('\n');
    const hasTools = tools.length > 0 || askQuestions.length > 0;
    const isFinal = !hasTools && (stopReason ? stopReason !== 'tool_use' : true);
    if (joinedText && !askQuestions.length) {
      out.push({
        role: 'assistant',
        text: joinedText,
        isFinal,
        ...(ts ? { ts } : {}),
      });
    }
    if (askQuestions.length) {
      // 同一 message.id 的引导语在上一行且紧挨着：并回问题卡片，避免拆成"过渡发言 + 空卡片"
      if (!joinedText && lastText && lastText.msgId === msgId && lastText.index === out.length - 1) {
        const prev = out[lastText.index];
        if (prev?.role === 'assistant' && prev.isFinal === false) {
          joinedText = prev.text;
          out.pop();
        }
      }
      out.push({
        role: 'question',
        text: joinedText,
        questions: askQuestions,
        ...(ts ? { ts } : {}),
      });
    }
    for (const label of tools) {
      out.push({ role: 'tool', text: label, toolLabel: label, ...(ts ? { ts } : {}) });
    }
    // 仅"本行只有一段过渡文字"时记下，供下一行同 message.id 的 AskUserQuestion 并回
    const last = out[out.length - 1];
    lastText =
      msgId && last?.role === 'assistant' && last.isFinal === false && !hasTools
        ? { msgId, index: out.length - 1 }
        : null;
  }
  return out;
}

export async function pollClaudeTranscript(
  ref: TranscriptRef,
  cursor: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<TranscriptPollResult | null> {
  if (!ref.sessionId && !ref.transcriptPath) return null;
  const file = resolveClaudeTranscript(ref, env, { strict: true });
  if (!file) return null;

  const read = await readIncremental(file, cursor as StreamCursor | undefined);
  if (!read) return null;
  if (read.fresh || !read.lines.length) {
    return { nextCursor: read.cursor, entries: [], source: file };
  }
  return { nextCursor: read.cursor, entries: parseClaudeLines(read.lines), source: file };
}

export async function fetchClaudeHistory(
  ref: TranscriptRef,
  limit: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ entries: ChatEntry[]; source?: string }> {
  const file = resolveClaudeTranscript(ref, env);
  if (!file) return { entries: [] };
  const lines = await readTailLines(file, Math.max(limit * 16, 400));
  const entries = parseClaudeLines(lines).filter(
    (e) => e.role === 'user' || (e.role === 'assistant' && e.isFinal !== false),
  );
  return { entries: entries.slice(-limit), source: file };
}
