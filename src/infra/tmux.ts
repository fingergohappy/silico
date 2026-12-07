/**
 * tmux CLI 封装。所有操作一律以稳定主键 `-t %pane_id` 定位，禁止依赖漂移的 session:win.index。
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export type TmuxPane = {
  paneId: string;
  session: string;
  window: number;
  windowName: string;
  index: number;
  fg: string;
  pid: number;
  tty: string;
  title: string;
  cwd: string;
  display: string;
};

const SEP = '\x1f';
const FIELDS = [
  '#{pane_id}',
  '#{session_name}',
  '#{window_index}',
  '#{window_name}',
  '#{pane_index}',
  '#{pane_current_command}',
  '#{pane_pid}',
  '#{pane_tty}',
  '#{pane_title}',
  '#{pane_current_path}',
].join(SEP);

export class TmuxError extends Error {}

function run(
  args: string[],
  opts: { timeoutMs?: number } = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(
      'tmux',
      args,
      { timeout: opts.timeoutMs ?? 5000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as NodeJS.ErrnoException & { code?: number }).code === 'number'
            ? ((err as unknown as { code: number }).code ?? 1)
            : err
              ? 1
              : 0;
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '', code });
      },
    );
  });
}

function loadBuffer(name: string, content: string): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('tmux', ['load-buffer', '-b', name, '-'], {
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf8');
    });
    child.on('error', () => resolve({ code: 1, stderr: 'tmux load-buffer 启动失败' }));
    child.on('close', (code) => resolve({ code: code ?? 1, stderr }));
    child.stdin.on('error', () => {
      /* close 事件统一收口 */
    });
    child.stdin.end(content, 'utf8');
  });
}

export function isPaneId(s: string): boolean {
  return /^%\d+$/.test(s);
}

export async function listPanes(): Promise<TmuxPane[]> {
  const r = await run(['list-panes', '-a', '-F', FIELDS]);
  if (r.code !== 0) {
    const msg = r.stderr.trim() || 'tmux list-panes failed';
    if (/no server running|error connecting/i.test(msg)) return [];
    throw new TmuxError(msg);
  }
  const panes: TmuxPane[] = [];
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.includes(SEP) ? line.split(SEP) : line.split('\\037');
    if (parts.length < 10) continue;
    const [paneId, session, windowS, windowName, indexS, fg, pidS, tty, title, cwd] = parts as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const pid = Number(pidS);
    if (!isPaneId(paneId) || !Number.isFinite(pid)) continue;
    panes.push({
      paneId,
      session,
      window: Number(windowS),
      windowName: windowName || windowS,
      index: Number(indexS),
      fg,
      pid,
      tty,
      title,
      cwd,
      display: `${session} · ${windowName || windowS} · ${paneId}`,
    });
  }
  return panes;
}

export async function getPane(paneId: string): Promise<TmuxPane | null> {
  if (!isPaneId(paneId)) return null;
  const panes = await listPanes();
  return panes.find((p) => p.paneId === paneId) ?? null;
}

export async function paneAlive(paneId: string): Promise<boolean> {
  if (!isPaneId(paneId)) return false;
  const r = await run(['display-message', '-p', '-t', paneId, '#{pane_id}'], { timeoutMs: 3000 });
  return r.code === 0 && r.stdout.trim() === paneId;
}

export async function panePid(paneId: string): Promise<number | null> {
  if (!isPaneId(paneId)) return null;
  const r = await run(['display-message', '-p', '-t', paneId, '#{pane_pid}'], { timeoutMs: 3000 });
  const raw = r.stdout.trim();
  if (r.code !== 0 || !raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

const ARGV_SAFE_LEN = 2000;
let bufferSeq = 0;
/** 按 pane 串行化 tmux 文本/按键注入，防止极快连发时 text 与 Enter 交错粘包（尤其 Claude 400ms 粘贴延迟）。 */
const paneSendChains = new Map<string, Promise<void>>();

function withPaneSendLock<T>(paneId: string, fn: () => Promise<T>): Promise<T> {
  const prev = paneSendChains.get(paneId) ?? Promise.resolve();
  const runNext = prev.catch(() => {}).then(fn);
  const tail = runNext.then(
    () => undefined,
    () => undefined,
  );
  paneSendChains.set(paneId, tail);
  void tail.finally(() => {
    if (paneSendChains.get(paneId) === tail) {
      paneSendChains.delete(paneId);
    }
  });
  return runNext;
}

export type SendKeysOptions = {
  enter?: boolean;
  enterDelayMs?: number;
  bracketedPaste?: boolean;
  /** 可选自定义提交按键序列（默认 ['Enter']；例如 agy 忙碌时立即插队走 ['M-m'] = Alt+M） */
  submitKeys?: readonly string[];
};

/**
 * 向 pane 注入字面文本：多行/长文本走 `load-buffer` + `paste-buffer -p -r -d`，
 * 与 Enter 间隔发送，兼容 Claude Code / agy / Codex / Pi 等 TUI。
 */
export async function sendKeys(
  paneId: string,
  text: string,
  opts: SendKeysOptions = {},
): Promise<void> {
  if (!isPaneId(paneId)) throw new TmuxError(`非法 pane id: ${paneId}`);
  if (!text) throw new TmuxError('空文本');

  await withPaneSendLock(paneId, async () => {
    const wantPaste = opts.bracketedPaste ?? true;
    const usePaste = (wantPaste && text.includes('\n')) || text.length > ARGV_SAFE_LEN;

    if (usePaste) {
      const buffer = `silico-${process.pid}-${++bufferSeq}`;
      const loaded = await loadBuffer(buffer, text);
      if (loaded.code !== 0) {
        throw new TmuxError(loaded.stderr.trim() || 'tmux load-buffer failed');
      }
      const pasted = await run(['paste-buffer', '-p', '-r', '-d', '-b', buffer, '-t', paneId]);
      if (pasted.code !== 0) {
        await run(['delete-buffer', '-b', buffer]);
        throw new TmuxError(pasted.stderr.trim() || 'tmux paste-buffer failed');
      }
    } else {
      const r = await run(['send-keys', '-t', paneId, '-l', '--', text]);
      if (r.code !== 0) {
        throw new TmuxError(r.stderr.trim() || r.stdout.trim() || 'send-keys failed');
      }
    }

    if (opts.enter ?? true) {
      const delay = opts.enterDelayMs ?? 150;
      if (delay > 0) await new Promise((res) => setTimeout(res, delay));
      const submitKeys = opts.submitKeys?.length ? opts.submitKeys : ['Enter'];
      for (let i = 0; i < submitKeys.length; i++) {
        const key = submitKeys[i]!;
        const r2 = await run(['send-keys', '-t', paneId, key]);
        if (r2.code !== 0) {
          throw new TmuxError(r2.stderr.trim() || `send-keys ${key} failed`);
        }
        if (i < submitKeys.length - 1) {
          await new Promise((res) => setTimeout(res, 60));
        }
      }
    }
  });
}

/** 直接向 pane 发送控制键/组合键序列（如 Escape、M-m、BTab、C-c、Up/Down/Enter），不自动追加回车。 */
export async function sendRawKeys(paneId: string, keys: readonly string[]): Promise<void> {
  if (!isPaneId(paneId)) throw new TmuxError(`非法 pane id: ${paneId}`);
  if (!keys.length) throw new TmuxError('空按键序列');

  await withPaneSendLock(paneId, async () => {
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const r = await run(['send-keys', '-t', paneId, key], { timeoutMs: 3000 });
      if (r.code !== 0) {
        throw new TmuxError(r.stderr.trim() || r.stdout.trim() || `send-keys ${key} failed`);
      }
      if (i < keys.length - 1) {
        await new Promise((res) => setTimeout(res, 60));
      }
    }
  });
}

/** 抓取 pane 最近可见屏幕内容（用于 /agents 上下文预览与底栏额度解析）。 */
export async function capturePane(
  paneId: string,
  lines = 45,
  opts?: { ansi?: boolean },
): Promise<string> {
  if (!isPaneId(paneId)) throw new TmuxError(`非法 pane id: ${paneId}`);
  const keepAnsi = Boolean(opts?.ansi);
  const args = keepAnsi
    ? ['capture-pane', '-e', '-p', '-t', paneId, '-S', `-${lines}`]
    : ['capture-pane', '-p', '-t', paneId, '-S', `-${lines}`];
  const r = await run(args, { timeoutMs: 3000 });
  if (r.code !== 0) throw new TmuxError(r.stderr.trim() || 'capture-pane failed');
  if (keepAnsi) {
    const rawLines = r.stdout.split('\n').map((l) => l.replace(/\s+$/, ''));
    const isBlank = (l: string) => l.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').trim().length === 0;
    while (rawLines.length && isBlank(rawLines[rawLines.length - 1]!)) rawLines.pop();
    while (rawLines.length && isBlank(rawLines[0]!)) rawLines.shift();
    return rawLines.slice(-28).join('\n');
  }
  // 去掉 ANSI 控制码与首尾纯空白行
  const stripped = r.stdout.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  const rawLines = stripped.split('\n').map((l) => l.replace(/\s+$/, ''));
  while (rawLines.length && !rawLines[rawLines.length - 1]) rawLines.pop();
  while (rawLines.length && !rawLines[0]) rawLines.shift();
  return rawLines.slice(-28).join('\n');
}

/** 校验 tmux session / window 名称（禁止空值、冒号、点号及控制字符）。 */
export function validateTmuxName(raw: string, label = '名称'): string {
  const clean = raw.trim();
  if (!clean) throw new TmuxError(`${label}不能为空`);
  if (clean.length > 64) throw new TmuxError(`${label}过长（最多 64 字符）`);
  if (/[:.\r\n\t\0]/.test(clean)) {
    throw new TmuxError(`${label}不能包含冒号 (:)、点号 (.) 或换行符`);
  }
  return clean;
}

/** 在当前机器上展开 `~` 并校验工作目录存在。 */
export function resolveTmuxCwd(rawCwd?: string): string {
  const raw = rawCwd?.trim();
  if (!raw) return homedir();
  const expanded =
    raw === '~'
      ? homedir()
      : raw.startsWith('~/')
        ? join(homedir(), raw.slice(2))
        : resolve(raw);
  if (!existsSync(expanded)) {
    throw new TmuxError(`工作目录不存在：${expanded}`);
  }
  let isDir = false;
  try {
    isDir = statSync(expanded).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    throw new TmuxError(`路径不是目录：${expanded}`);
  }
  return expanded;
}

async function hasSession(name: string): Promise<boolean> {
  const r = await run(['has-session', '-t', `=${name}`], { timeoutMs: 3000 });
  return r.code === 0;
}

/** 在本机新建后台 tmux session，返回首个 pane 元数据。 */
export async function createSession(opts: {
  name: string;
  windowName?: string;
  cwd?: string;
}): Promise<TmuxPane> {
  const name = validateTmuxName(opts.name, 'session 名');
  const windowName = opts.windowName?.trim()
    ? validateTmuxName(opts.windowName, 'window 名')
    : undefined;
  const cwd = resolveTmuxCwd(opts.cwd);

  if (await hasSession(name)) {
    throw new TmuxError(`session "${name}" 已存在`);
  }

  const args = ['new-session', '-d', '-s', name, '-c', cwd, '-P', '-F', '#{pane_id}'];
  if (windowName) args.push('-n', windowName);
  const r = await run(args, { timeoutMs: 5000 });
  if (r.code !== 0) {
    throw new TmuxError(r.stderr.trim() || r.stdout.trim() || `创建 session "${name}" 失败`);
  }
  const paneId = r.stdout.trim();
  const pane = await getPane(paneId);
  if (!pane) {
    throw new TmuxError(`session "${name}" 已创建但无法读取 pane ${paneId}`);
  }
  return pane;
}

/** 在指定 session 下新建后台 window，返回新 pane 元数据。 */
export async function createWindow(opts: {
  session: string;
  windowName?: string;
  cwd?: string;
}): Promise<TmuxPane> {
  const session = validateTmuxName(opts.session, 'session 名');
  const windowName = opts.windowName?.trim()
    ? validateTmuxName(opts.windowName, 'window 名')
    : undefined;

  if (!(await hasSession(session))) {
    throw new TmuxError(`找不到 session "${session}"`);
  }

  let cwd: string;
  if (opts.cwd?.trim()) {
    cwd = resolveTmuxCwd(opts.cwd);
  } else {
    const existing = (await listPanes()).filter((p) => p.session === session);
    const inherited = existing[existing.length - 1]?.cwd;
    cwd = inherited && existsSync(inherited) ? inherited : homedir();
  }

  const args = ['new-window', '-d', '-t', `=${session}:`, '-c', cwd, '-P', '-F', '#{pane_id}'];
  if (windowName) args.push('-n', windowName);
  const r = await run(args, { timeoutMs: 5000 });
  if (r.code !== 0) {
    throw new TmuxError(r.stderr.trim() || r.stdout.trim() || `在 session "${session}" 新建 window 失败`);
  }
  const paneId = r.stdout.trim();
  const pane = await getPane(paneId);
  if (!pane) {
    throw new TmuxError(`window 已创建但无法读取 pane ${paneId}`);
  }
  return pane;
}

/** 关闭指定 pane。 */
export async function killPane(paneId: string): Promise<void> {
  if (!isPaneId(paneId)) throw new TmuxError(`非法 pane id: ${paneId}`);
  const r = await run(['kill-pane', '-t', paneId], { timeoutMs: 4000 });
  if (r.code !== 0) {
    throw new TmuxError(r.stderr.trim() || r.stdout.trim() || `关闭 pane ${paneId} 失败`);
  }
}

/** 关闭指定 session（及其下所有 window）。 */
export async function killSession(sessionName: string): Promise<void> {
  const name = validateTmuxName(sessionName, 'session 名');
  const r = await run(['kill-session', '-t', `=${name}`], { timeoutMs: 4000 });
  if (r.code !== 0) {
    throw new TmuxError(r.stderr.trim() || r.stdout.trim() || `关闭 session "${name}" 失败`);
  }
}

/** 向指定 pane 发送命令并按需等待后抓取屏幕尾部。 */
export async function runCommandInPane(opts: {
  paneId: string;
  command: string;
  waitMs?: number;
  captureLines?: number;
}): Promise<{ pane: TmuxPane; screenTail: string }> {
  const paneBefore = await getPane(opts.paneId);
  if (!paneBefore) throw new TmuxError(`找不到 pane ${opts.paneId}`);
  const cmd = opts.command.trim();
  if (!cmd) throw new TmuxError('命令不能为空');

  await sendKeys(opts.paneId, cmd, {
    enter: true,
    enterDelayMs: 60,
    bracketedPaste: false,
  });

  const waitMs = Math.max(0, Math.min(opts.waitMs ?? 800, 10_000));
  if (waitMs > 0) {
    await new Promise((res) => setTimeout(res, waitMs));
  }
  const pane = (await getPane(opts.paneId)) ?? paneBefore;
  const screenTail = await capturePane(opts.paneId, opts.captureLines ?? 45).catch(() => '');
  return { pane, screenTail };
}
