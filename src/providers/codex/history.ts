/**
 * Codex CLI 原生会话增量读取：<codexHome>/sessions/YYYY/MM/DD/rollout-<ts>-<sessionId>.jsonl
 *
 * 兼容新旧两代 rollout 格式（0.177+ `item_completed:UserMessage` 与旧版 `event_msg:user_message`），
 * 助手消息严格以 `response_item(type=message, role=assistant)` 为唯一权威源，彻底杜绝跨分块重复。
 */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ChatEntry, PromptQuestion, TranscriptPollResult, TranscriptRef } from '../types.ts';
import { readIncremental, readTailLines, type StreamCursor } from '../transcript-io.ts';
import { codexHomeDirFromEnv, codexSessionsRoot } from './config-dir.ts';

const execFileAsync = promisify(execFile);

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ROLLOUT_FD_RE = new RegExp(`sessions/\\d{4}/\\d{2}/\\d{2}/rollout-.*-(${UUID})\\.jsonl$`, 'i');
const LOCK_FD_RE = new RegExp(`thread-writer-locks/(${UUID})\\.lock$`, 'i');
const QUESTION_TOOLS = new Set(['request_user_input', 'request_user_input_async']);

const TOOL_ARG_KEYS: Record<string, readonly string[]> = {
  exec_command: ['cmd', 'command'],
  shell_command: ['command', 'cmd'],
  shell: ['command', 'cmd'],
  read_file: ['path', 'file_path'],
  write_file: ['path', 'file_path'],
  view_image: ['path', 'file_path'],
  web_search: ['query', 'q'],
  spawn_agent: ['message', 'prompt', 'target'],
  send_message: ['target', 'message'],
};

function clipLine(s: string, max = 80): string {
  const oneLine = s.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function parseMaybeJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return raw;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return raw;
  }
}

export function parseCodexAskQuestions(rawInput: unknown): PromptQuestion[] {
  const input = parseMaybeJson(rawInput);
  if (!input || typeof input !== 'object') return [];
  const raw = (input as Record<string, unknown>).questions;
  if (!Array.isArray(raw)) return [];
  const out: PromptQuestion[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const question =
      (typeof obj.question === 'string' && obj.question.trim()) ||
      (typeof obj.title === 'string' && obj.title.trim()) ||
      '';
    if (!question) continue;
    const header = typeof obj.header === 'string' && obj.header.trim() ? obj.header.trim() : undefined;
    const rawOpts = Array.isArray(obj.options) ? obj.options : [];
    const options = rawOpts
      .map((o) => {
        if (typeof o === 'string' && o.trim()) return { label: o.trim() };
        if (o && typeof o === 'object') {
          const rec = o as Record<string, unknown>;
          const label = typeof rec.label === 'string' ? rec.label.trim() : '';
          const description =
            typeof rec.description === 'string' && rec.description.trim()
              ? rec.description.trim()
              : undefined;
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

export function summarizeCodexTool(name: string, rawInput: unknown): string {
  const toolName = name.trim() || 'tool';
  const parsed = parseMaybeJson(rawInput);

  if (toolName === 'apply_patch') {
    const patchText =
      typeof parsed === 'string'
        ? parsed
        : parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).input === 'string'
          ? ((parsed as Record<string, unknown>).input as string)
          : '';
    const fileMatch = /\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*([^\r\n]+)/i.exec(patchText);
    if (fileMatch?.[1]) return `apply_patch(${clipLine(fileMatch[1], 80)})`;
    return 'apply_patch';
  }

  if (toolName === 'exec' && typeof parsed === 'string') {
    // Codex code-mode JS: 优先抓内嵌 shell 命令，否则取第一条有效语句
    const cmdMatch =
      /(?:exec_command\s*\(\s*\{\s*cmd\s*:\s*|eval\([^)]*\)\s*\(\s*)(`[^`]+`|'[^']+'|"[^"]+")/.exec(
        parsed,
      );
    if (cmdMatch?.[1]) {
      return `exec(${clipLine(cmdMatch[1].slice(1, -1), 80)})`;
    }
    const first = parsed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('//'));
    return first ? `exec(${clipLine(first, 80)})` : 'exec';
  }

  if (typeof parsed === 'string') {
    const t = parsed.trim();
    return t ? `${toolName}(${clipLine(t, 80)})` : toolName;
  }

  if (!parsed || typeof parsed !== 'object') return toolName;
  const obj = parsed as Record<string, unknown>;
  const preferredKeys = TOOL_ARG_KEYS[toolName];
  let arg: string | undefined;
  if (preferredKeys) {
    for (const k of preferredKeys) {
      const v = obj[k];
      if (typeof v === 'string' && v.trim()) {
        arg = v;
        break;
      }
      if (Array.isArray(v) && v.every((x) => typeof x === 'string') && v.length) {
        arg = v.join(' ');
        break;
      }
    }
  }
  if (!arg) {
    for (const v of Object.values(obj)) {
      if (typeof v === 'string' && v.trim()) {
        arg = v;
        break;
      }
    }
  }
  return arg ? `${toolName}(${clipLine(arg, 80)})` : toolName;
}

/* ───────────────────────── 会话路径定位与 PID 反查 ───────────────────────── */

function findRolloutBySessionId(root: string, sessionId: string): string | null {
  const suffix = `-${sessionId.toLowerCase()}.jsonl`;
  const walk = (dir: string, depth: number): string | null => {
    if (depth > 4) return null;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        const hit = walk(full, depth + 1);
        if (hit) return hit;
      } else if (e.name.startsWith('rollout-') && e.name.toLowerCase().endsWith(suffix)) {
        return full;
      }
    }
    return null;
  };
  return walk(root, 0);
}

function listRecentRollouts(root: string, limit = 60): { path: string; mtime: number }[] {
  const collected: { path: string; mtime: number }[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 4 || collected.length >= limit) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const e of entries) {
      if (collected.length >= limit) return;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
        try {
          collected.push({ path: full, mtime: statSync(full).mtimeMs });
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(root, 0);
  collected.sort((a, b) => b.mtime - a.mtime);
  return collected;
}

async function readSessionMeta(
  filePath: string,
): Promise<{ cwd?: string; sessionId?: string; isSubagent?: boolean }> {
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(filePath, 'r');
  } catch {
    return {};
  }
  try {
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead).toString('utf8');
    for (const line of head.split('\n')) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line) as Record<string, unknown>;
        if (rec.type === 'session_meta') {
          const p = rec.payload as Record<string, unknown> | undefined;
          if (!p) continue;
          const hasParent = typeof p.parent_thread_id === 'string' && p.parent_thread_id.length > 0;
          const isSubagentSource =
            Boolean(p.source && typeof p.source === 'object' && 'subagent' in (p.source as object));
          return {
            cwd: typeof p.cwd === 'string' ? p.cwd : undefined,
            sessionId:
              typeof p.id === 'string'
                ? p.id
                : typeof p.session_id === 'string'
                  ? p.session_id
                  : undefined,
            isSubagent: hasParent || isSubagentSource,
          };
        }
      } catch {
        /* 头部行可能被截断或格式异常，继续 */
      }
    }
  } finally {
    await fh.close();
  }
  return {};
}

export async function resolveCodexTranscript(
  ref: TranscriptRef,
  env: NodeJS.ProcessEnv = process.env,
  opts: { strict?: boolean } = {},
): Promise<string | null> {
  if (ref.transcriptPath && existsSync(ref.transcriptPath)) return ref.transcriptPath;
  const root = codexSessionsRoot(env);

  if (ref.sessionId) {
    const exact = findRolloutBySessionId(root, ref.sessionId);
    if (exact) return exact;
  }

  if (ref.cwd && !opts.strict && !ref.sessionId) {
    const recent = listRecentRollouts(root, 60);
    for (const item of recent) {
      const meta = await readSessionMeta(item.path);
      if (meta.isSubagent) continue;
      if (meta.cwd === ref.cwd) return item.path;
    }
  }
  return null;
}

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

function matchCodexOpenPaths(
  paths: readonly string[],
  codexEnv: NodeJS.ProcessEnv,
): { sessionId: string; transcriptPath?: string } | null {
  let lockSessionId: string | undefined;
  for (const target of paths) {
    const rolloutMatch = ROLLOUT_FD_RE.exec(target);
    if (rolloutMatch?.[1]) {
      return { sessionId: rolloutMatch[1], transcriptPath: target };
    }
    if (!lockSessionId) {
      const lockMatch = LOCK_FD_RE.exec(target);
      if (lockMatch?.[1]) lockSessionId = lockMatch[1];
    }
  }
  if (lockSessionId) {
    const root = codexSessionsRoot(codexEnv);
    const transcriptPath = findRolloutBySessionId(root, lockSessionId) ?? undefined;
    return transcriptPath ? { sessionId: lockSessionId, transcriptPath } : { sessionId: lockSessionId };
  }
  return null;
}

function readDarwinCodexHome(pid: number, env: NodeJS.ProcessEnv): string | undefined {
  try {
    const out = execFileSync('ps', ['eww', '-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = /(?:^|\s)CODEX_HOME=(\S+)/.exec(out);
    if (m?.[1]) return codexHomeDirFromEnv({ HOME: env.HOME || homedir(), CODEX_HOME: m[1] });
  } catch {
    /* ignore */
  }
  return undefined;
}

async function readDarwinCodexHomeAsync(
  pid: number,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('ps', ['eww', '-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 2000,
    });
    const m = /(?:^|\s)CODEX_HOME=(\S+)/.exec(stdout);
    if (m?.[1]) return codexHomeDirFromEnv({ HOME: env.HOME || homedir(), CODEX_HOME: m[1] });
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

export function resolveCodexSessionByPid(
  agentPid: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
  opts: { procRoot?: string } = {},
): { sessionId: string; transcriptPath?: string } | null {
  if (!agentPid || agentPid <= 1) return null;

  if (!opts.procRoot && process.platform === 'darwin') {
    const customHome = readDarwinCodexHome(agentPid, env);
    const codexEnv: NodeJS.ProcessEnv = customHome ? { ...env, CODEX_HOME: customHome } : env;
    return matchCodexOpenPaths(listDarwinOpenPaths(agentPid), codexEnv);
  }

  const procRoot = opts.procRoot ?? '/proc';
  const procEnv = readProcEnviron(procRoot, agentPid);
  const codexEnv: NodeJS.ProcessEnv = procEnv
    ? {
        HOME: procEnv.HOME || env.HOME || homedir(),
        ...(procEnv.CODEX_HOME ? { CODEX_HOME: procEnv.CODEX_HOME } : env.CODEX_HOME ? { CODEX_HOME: env.CODEX_HOME } : {}),
      }
    : env;

  const fdDir = join(procRoot, String(agentPid), 'fd');
  let fds: string[];
  try {
    fds = readdirSync(fdDir);
  } catch {
    return null;
  }
  const paths: string[] = [];
  for (const name of fds) {
    try {
      paths.push(readlinkSync(join(fdDir, name)));
    } catch {
      /* fd 可能瞬时关闭 */
    }
  }
  return matchCodexOpenPaths(paths, codexEnv);
}

export async function resolveCodexSessionByPidAsync(
  agentPid: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
  opts: { procRoot?: string } = {},
): Promise<{ sessionId: string; transcriptPath?: string } | null> {
  if (!agentPid || agentPid <= 1) return null;

  if (!opts.procRoot && process.platform === 'darwin') {
    const [customHome, paths] = await Promise.all([
      readDarwinCodexHomeAsync(agentPid, env),
      listDarwinOpenPathsAsync(agentPid),
    ]);
    const codexEnv: NodeJS.ProcessEnv = customHome ? { ...env, CODEX_HOME: customHome } : env;
    return matchCodexOpenPaths(paths, codexEnv);
  }

  return resolveCodexSessionByPid(agentPid, env, opts);
}

/* ───────────────────────── Rollout JSONL 解析 ───────────────────────── */

function extractContentPartsText(content: unknown): { text: string; images: number } {
  if (typeof content === 'string') return { text: content.trim(), images: 0 };
  if (!Array.isArray(content)) return { text: '', images: 0 };
  const texts: string[] = [];
  let images = 0;
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const b = part as Record<string, unknown>;
    const t = typeof b.type === 'string' ? b.type.toLowerCase() : '';
    if (
      (t === 'text' || t === 'input_text' || t === 'output_text') &&
      typeof b.text === 'string' &&
      b.text.trim()
    ) {
      texts.push(b.text.trim());
    } else if (t === 'image' || t === 'local_image' || t === 'input_image') {
      images++;
    }
  }
  return { text: texts.join('\n').trim(), images };
}

function summarizeReasoning(summary: unknown): string {
  if (!Array.isArray(summary)) return '';
  const parts: string[] = [];
  for (const item of summary) {
    if (typeof item === 'string' && item.trim()) {
      parts.push(item.trim());
    } else if (item && typeof item === 'object') {
      const text = (item as Record<string, unknown>).text;
      if (typeof text === 'string' && text.trim()) parts.push(text.trim());
    }
  }
  if (!parts.length) return '';
  return clipLine(parts.join(' '), 140);
}

function summarizeCodexToolOutput(rawOutput: unknown): { text: string; isError: boolean } | null {
  let raw = '';
  if (typeof rawOutput === 'string') {
    raw = rawOutput;
  } else if (Array.isArray(rawOutput)) {
    const parts: string[] = [];
    for (const item of rawOutput) {
      if (typeof item === 'string' && item.trim()) {
        parts.push(item);
      } else if (item && typeof item === 'object') {
        const t = (item as Record<string, unknown>).text;
        if (typeof t === 'string' && t.trim()) parts.push(t);
      }
    }
    raw = parts.join('\n');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // 忽略 request_user_input_async 的占位回执
  if (/^\{\s*"accepted"\s*:\s*true\s*\}$/.test(trimmed)) return null;

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l &&
        !/^(?:Script completed|Wall time |Chunk ID:|Original token count:|Output:)$/i.test(l) &&
        !/^Wall time\b/i.test(l),
    );

  const exitMatch = /(?:Process exited with code|Exit code:?)\s*(-?\d+)/i.exec(trimmed);
  const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
  const isError =
    (exitCode !== undefined && exitCode !== 0) ||
    /\b(?:Script failed|Traceback \(most recent call last\)|FAIL\b|Error:|TypeError:|SyntaxError:)/i.test(
      trimmed.slice(0, 400),
    );

  if (exitCode !== undefined) {
    const detail = lines.find(
      (l) => !/^(?:Process exited with code|Exit code:?|Command exited)/i.test(l),
    );
    const combined = detail ? `exit ${exitCode} · ${detail}` : `exit ${exitCode}`;
    return { text: clipLine(combined, 100), isError };
  }

  const first = lines[0];
  if (!first) return isError ? { text: '执行失败', isError: true } : null;
  return { text: clipLine(first, 100), isError };
}

/**
 * 解析 Codex rollout JSONL 行：
 *  - 真人输入：仅从 `event_msg` 的 `item_completed(UserMessage)` 与旧版 `user_message` 提取，
 *    绝不读 `response_item(role=user)`（避免 AGENTS.md / environment_context 等系统注入）。
 *  - 助手回复：仅从 `response_item(type=message, role=assistant)` 提取（新旧版均有），
 *    忽略镜像事件 `item_completed(AgentMessage)` / `agent_message` / `task_complete`，
 *    确保增量轮询在任意行边界切分都绝不重复。
 */
export function parseCodexLines(lines: string[]): ChatEntry[] {
  const out: ChatEntry[] = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const ts = typeof rec.timestamp === 'string' ? rec.timestamp : undefined;
    const recType = rec.type;
    const payload = rec.payload as Record<string, unknown> | undefined;
    if (!payload || typeof payload !== 'object') continue;

    if (recType === 'event_msg') {
      const evType = payload.type;

      // Codex 0.177+ 用户消息
      if (evType === 'item_completed') {
        const item = payload.item as Record<string, unknown> | undefined;
        if (item?.type === 'UserMessage') {
          const { text, images } = extractContentPartsText(item.content);
          const parts: string[] = [];
          if (text) parts.push(text);
          if (images) parts.push(images > 1 ? `[图片 ×${images}]` : '[图片]');
          if (parts.length) {
            out.push({ role: 'user', text: parts.join('\n'), ...(ts ? { ts } : {}) });
          }
        }
        continue;
      }

      // 旧版 Codex 用户消息
      if (evType === 'user_message') {
        const text = typeof payload.message === 'string' ? payload.message.trim() : '';
        const imgCount =
          (Array.isArray(payload.images) ? payload.images.length : 0) +
          (Array.isArray(payload.local_images) ? payload.local_images.length : 0);
        const parts: string[] = [];
        if (text) parts.push(text);
        if (imgCount) parts.push(imgCount > 1 ? `[图片 ×${imgCount}]` : '[图片]');
        if (parts.length) {
          out.push({ role: 'user', text: parts.join('\n'), ...(ts ? { ts } : {}) });
        }
        continue;
      }

      // 错误事件
      if (evType === 'error') {
        const errMsg =
          (typeof payload.message === 'string' && payload.message.trim()) ||
          (typeof payload.error === 'string' && payload.error.trim()) ||
          '';
        if (errMsg) {
          out.push({ role: 'assistant', text: `⚠️ ${errMsg}`, isFinal: true, ...(ts ? { ts } : {}) });
        }
        continue;
      }

      continue;
    }

    if (recType !== 'response_item') continue;
    const pType = payload.type;

    if (pType === 'message' && payload.role === 'assistant') {
      const { text } = extractContentPartsText(payload.content);
      if (!text) continue;
      const phase = typeof payload.phase === 'string' ? payload.phase.toLowerCase() : '';
      const isFinal = phase !== 'commentary';
      out.push({ role: 'assistant', text, isFinal, ...(ts ? { ts } : {}) });
      continue;
    }

    if (pType === 'reasoning') {
      const summary = summarizeReasoning(payload.summary);
      if (summary) {
        out.push({ role: 'thinking', text: summary, ...(ts ? { ts } : {}) });
      }
      continue;
    }

    if (pType === 'function_call') {
      const name = typeof payload.name === 'string' ? payload.name : '';
      if (!name) continue;
      if (QUESTION_TOOLS.has(name)) {
        const questions = parseCodexAskQuestions(payload.arguments);
        if (questions.length) {
          let leadText = '';
          const prev = out[out.length - 1];
          if (prev?.role === 'assistant' && prev.isFinal === false) {
            leadText = prev.text;
            out.pop();
          }
          out.push({ role: 'question', text: leadText, questions, ...(ts ? { ts } : {}) });
          continue;
        }
      }
      const label = summarizeCodexTool(name, payload.arguments);
      out.push({ role: 'tool', text: label, toolLabel: label, ...(ts ? { ts } : {}) });
      continue;
    }

    if (pType === 'custom_tool_call') {
      const name = typeof payload.name === 'string' ? payload.name : '';
      if (!name) continue;
      const label = summarizeCodexTool(name, payload.input);
      out.push({ role: 'tool', text: label, toolLabel: label, ...(ts ? { ts } : {}) });
      continue;
    }

    if (pType === 'function_call_output' || pType === 'custom_tool_call_output') {
      const res = summarizeCodexToolOutput(payload.output);
      if (res) {
        out.push({
          role: 'tool_result',
          text: res.text,
          isError: res.isError,
          ...(ts ? { ts } : {}),
        });
      }
      continue;
    }
  }

  return out;
}

export async function pollCodexTranscript(
  ref: TranscriptRef,
  cursor: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<TranscriptPollResult | null> {
  if (!ref.sessionId && !ref.transcriptPath) return null;
  const file = await resolveCodexTranscript(ref, env, { strict: true });
  if (!file) return null;

  const read = await readIncremental(file, cursor as StreamCursor | undefined);
  if (!read) return null;
  if (read.fresh || !read.lines.length) {
    return { nextCursor: read.cursor, entries: [], source: file };
  }
  return { nextCursor: read.cursor, entries: parseCodexLines(read.lines), source: file };
}

export async function fetchCodexHistory(
  ref: TranscriptRef,
  limit: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ entries: ChatEntry[]; source?: string }> {
  const file = await resolveCodexTranscript(ref, env, { strict: false });
  if (!file) return { entries: [] };
  const lines = await readTailLines(file, Math.max(limit * 24, 600));
  const entries = parseCodexLines(lines).filter(
    (e) => e.role === 'user' || (e.role === 'assistant' && e.isFinal !== false),
  );
  return { entries: entries.slice(-limit), source: file };
}
