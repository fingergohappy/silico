/**
 * 跨平台开机自启服务管理：
 *  - Linux：`systemd --user`（~/.config/systemd/user/silico[-node].service）
 *  - macOS：`launchd` LaunchAgent（~/Library/LaunchAgents/com.silico.{hub,node}.plist）
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMergedEnv, resolveHomeDir } from './config.ts';

export type ServiceRole = 'hub' | 'node';

export type ServiceExecResult = {
  ok: boolean;
  stdout: string;
  stderr: string;
};

export type ServiceExec = (cmd: string, args: string[]) => ServiceExecResult;

export type ServiceOptions = {
  role?: ServiceRole;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodeBin?: string;
  rootDir?: string;
  uid?: number;
  exec?: ServiceExec;
};

export type ServiceReport = {
  platform: string;
  role: ServiceRole;
  name: string;
  path: string;
  action: 'installed' | 'removed' | 'unchanged' | 'skipped' | 'restarted' | 'status';
  enabled?: boolean;
  running?: boolean;
  note?: string;
};

const LINUX_MARKER = '# silico managed service';
const MAC_MARKER = '<!-- silico managed service -->';

function defaultRootDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

function defaultExec(cmd: string, args: string[]): ServiceExecResult {
  try {
    const stdout = execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    });
    return { ok: true, stdout: stdout ?? '', stderr: '' };
  } catch (err) {
    const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    const stdout = typeof e.stdout === 'string' ? e.stdout : e.stdout?.toString('utf8') ?? '';
    const stderr =
      typeof e.stderr === 'string'
        ? e.stderr
        : e.stderr?.toString('utf8') ?? e.message ?? String(err);
    return { ok: false, stdout, stderr };
  }
}

function isFilled(v: string | undefined): boolean {
  const s = v?.trim() ?? '';
  if (!s) return false;
  if (/^(your_|replace_with_|<)/i.test(s)) return false;
  if (s === '123456789012345678') return false;
  return true;
}

/** 自动推断本机服务角色：显式传参优先；否则若已配置 HUB_URL 且未配 DISCORD_BOT_TOKEN 则视为 node。 */
export function resolveServiceRole(
  explicit?: ServiceRole,
  env: NodeJS.ProcessEnv = process.env,
): ServiceRole {
  if (explicit) return explicit;
  const { values } = loadMergedEnv(env);
  if (values.HUB_URL?.trim() && !values.DISCORD_BOT_TOKEN?.trim()) {
    return 'node';
  }
  return 'hub';
}

/** 检查当前配置是否已填齐启动所需的必填项（避免新建空模板时立即拉起导致崩溃循环）。 */
export function hasReadyServiceConfig(
  role: ServiceRole,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const { values } = loadMergedEnv(env);
  if (role === 'node') {
    return isFilled(values.HUB_URL) && isFilled(values.HUB_SECRET);
  }
  return (
    isFilled(values.DISCORD_BOT_TOKEN) &&
    isFilled(values.DISCORD_GUILD_ID) &&
    isFilled(values.DISCORD_CHANNEL_ID) &&
    isFilled(values.HUB_SECRET)
  );
}

function uniquePaths(items: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const s = item.trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out.join(':');
}

function resolveCliEntry(rootDir: string): string {
  const distEntry = join(rootDir, 'dist', 'cli.js');
  return existsSync(distEntry) ? distEntry : join(rootDir, 'src', 'cli.ts');
}

function quoteSystemdArg(arg: string): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(arg)) return arg;
  return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

type ServiceDescriptor = {
  platform: 'linux' | 'darwin';
  role: ServiceRole;
  name: string;
  path: string;
  subcmd: 'daemon' | 'node';
  homeDir: string;
  content: string;
};

function buildDescriptor(opts: ServiceOptions): ServiceDescriptor | null {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux' && platform !== 'darwin') return null;

  const env = opts.env ?? process.env;
  const home = env.HOME || homedir();
  const homeDir = resolveHomeDir(env);
  const role = resolveServiceRole(opts.role, env);
  const subcmd: 'daemon' | 'node' = role === 'node' ? 'node' : 'daemon';
  const nodeBin = opts.nodeBin ?? process.execPath;
  const rootDir = opts.rootDir ?? defaultRootDir();
  const cliEntry = resolveCliEntry(rootDir);

  const extraEnv: [string, string][] = [];
  if (env.SILICO_HOME?.trim()) {
    extraEnv.push(['SILICO_HOME', env.SILICO_HOME.trim()]);
  }
  if (env.SILICO_CLAUDE_DIRS?.trim()) {
    extraEnv.push(['SILICO_CLAUDE_DIRS', env.SILICO_CLAUDE_DIRS.trim()]);
  }
  if (env.CODEX_HOME?.trim()) {
    extraEnv.push(['CODEX_HOME', env.CODEX_HOME.trim()]);
  }

  if (platform === 'linux') {
    const name = role === 'node' ? 'silico-node.service' : 'silico.service';
    const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, '.config');
    const path = join(xdgConfig, 'systemd', 'user', name);
    const servicePath = uniquePaths([
      join(home, '.gemini', 'antigravity-cli', 'bin'),
      join(home, '.local', 'bin'),
      dirname(nodeBin),
      join(home, '.asdf', 'shims'),
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    ]);
    const envLines = [
      `Environment=PATH=${servicePath}`,
      ...extraEnv.map(([k, v]) => `Environment=${k}=${v}`),
    ];
    const content = [
      LINUX_MARKER,
      '[Unit]',
      `Description=SiliCo Discord studio ${role === 'node' ? 'Worker Node' : 'Hub daemon'}`,
      'After=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      `WorkingDirectory=${homeDir}`,
      ...envLines,
      `ExecStart=${quoteSystemdArg(nodeBin)} ${quoteSystemdArg(cliEntry)} ${subcmd}`,
      'OOMScoreAdjust=0',
      'OOMPolicy=continue',
      'ManagedOOMMemoryPressure=none',
      'ManagedOOMSwap=none',
      'Restart=always',
      'RestartSec=3',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n');
    return { platform, role, name, path, subcmd, homeDir, content };
  }

  const name = role === 'node' ? 'com.silico.node' : 'com.silico.hub';
  const path = join(home, 'Library', 'LaunchAgents', `${name}.plist`);
  const logPath = join(homeDir, role === 'node' ? 'node.log' : 'daemon.log');
  const macPath = uniquePaths([
    join(home, '.gemini', 'antigravity-cli', 'bin'),
    join(home, '.local', 'bin'),
    dirname(nodeBin),
    join(home, '.asdf', 'shims'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]);
  const envEntries: [string, string][] = [
    ['HOME', home],
    ['LANG', 'en_US.UTF-8'],
    ['PATH', macPath],
    ...extraEnv,
  ];
  const envXml = envEntries
    .map(
      ([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`,
    )
    .join('\n');

  const content = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    MAC_MARKER,
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(name)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escapeXml(nodeBin)}</string>`,
    `    <string>${escapeXml(cliEntry)}</string>`,
    `    <string>${escapeXml(subcmd)}</string>`,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(homeDir)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    envXml,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(logPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');

  return { platform, role, name, path, subcmd, homeDir, content };
}

function resolveUid(opts: ServiceOptions): number {
  if (typeof opts.uid === 'number') return opts.uid;
  return typeof process.getuid === 'function' ? process.getuid() : 501;
}

function currentUsername(env: NodeJS.ProcessEnv): string {
  if (env.USER?.trim()) return env.USER.trim();
  try {
    return userInfo().username;
  } catch {
    return '';
  }
}

export function installService(opts: ServiceOptions = {}): ServiceReport {
  const env = opts.env ?? process.env;
  const role = resolveServiceRole(opts.role, env);
  const desc = buildDescriptor({ ...opts, role });
  if (!desc) {
    return {
      platform: opts.platform ?? process.platform,
      role,
      name: 'silico',
      path: '',
      action: 'skipped',
      note: '当前仅支持 Linux (systemd --user) 与 macOS (launchd) 开机自启',
    };
  }

  const exec = opts.exec ?? defaultExec;
  mkdirSync(desc.homeDir, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(desc.path), { recursive: true });

  const prev = existsSync(desc.path) ? readFileSync(desc.path, 'utf8') : undefined;
  const changed = prev !== desc.content;
  if (changed) {
    writeFileSync(desc.path, desc.content, { mode: 0o644 });
  }

  const ready = hasReadyServiceConfig(desc.role, env);

  if (desc.platform === 'linux') {
    const reload = exec('systemctl', ['--user', 'daemon-reload']);
    if (!reload.ok) {
      return {
        platform: desc.platform,
        role: desc.role,
        name: desc.name,
        path: desc.path,
        action: 'installed',
        enabled: false,
        running: false,
        note: `已写入 unit，但 systemctl --user 不可用：${reload.stderr.trim() || '未知错误'}`,
      };
    }

    if (!ready) {
      const en = exec('systemctl', ['--user', 'enable', desc.name]);
      return {
        platform: desc.platform,
        role: desc.role,
        name: desc.name,
        path: desc.path,
        action: 'installed',
        enabled: en.ok,
        running: false,
        note: '自启已启用；请先填写 ~/.config/silico/.env（或 .env.local），再运行 silico service restart 启动',
      };
    }

    const enNow = exec('systemctl', ['--user', 'enable', '--now', desc.name]);
    if (changed || enNow.ok) {
      exec('systemctl', ['--user', 'restart', desc.name]);
    }
    const active = exec('systemctl', ['--user', 'is-active', desc.name]);
    const running = active.ok && active.stdout.trim() === 'active';

    let note: string | undefined;
    const user = currentUsername(env);
    if (user) {
      const linger = exec('loginctl', ['show-user', user, '-p', 'Linger']);
      if (linger.ok && /Linger=no/i.test(linger.stdout)) {
        note = `提示：如需重启后未登录桌面也自启，可执行 sudo loginctl enable-linger ${user}`;
      }
    }
    return {
      platform: desc.platform,
      role: desc.role,
      name: desc.name,
      path: desc.path,
      action: 'installed',
      enabled: enNow.ok,
      running,
      note,
    };
  }

  // macOS launchd LaunchAgent
  const uid = resolveUid(opts);
  const domain = `gui/${uid}`;
  if (!ready) {
    return {
      platform: desc.platform,
      role: desc.role,
      name: desc.name,
      path: desc.path,
      action: 'installed',
      enabled: true,
      running: false,
      note: `LaunchAgent 已写入；请先填写 ~/.config/silico/.env（或 .env.local），再运行 silico service install${desc.role === 'node' ? ' --node' : ''} 加载启动`,
    };
  }

  exec('launchctl', ['bootout', domain, desc.path]);
  const boot = exec('launchctl', ['bootstrap', domain, desc.path]);
  const kick = exec('launchctl', ['kickstart', '-k', `${domain}/${desc.name}`]);
  const running = boot.ok && kick.ok;
  return {
    platform: desc.platform,
    role: desc.role,
    name: desc.name,
    path: desc.path,
    action: 'installed',
    enabled: boot.ok,
    running,
    note: !running ? (boot.stderr.trim() || kick.stderr.trim() || undefined) : undefined,
  };
}

export function uninstallService(opts: ServiceOptions = {}): ServiceReport {
  const env = opts.env ?? process.env;
  const role = resolveServiceRole(opts.role, env);
  const desc = buildDescriptor({ ...opts, role });
  if (!desc) {
    return {
      platform: opts.platform ?? process.platform,
      role,
      name: 'silico',
      path: '',
      action: 'skipped',
      note: '当前仅支持 Linux (systemd --user) 与 macOS (launchd) 开机自启',
    };
  }

  if (!existsSync(desc.path)) {
    return {
      platform: desc.platform,
      role: desc.role,
      name: desc.name,
      path: desc.path,
      action: 'unchanged',
    };
  }

  const content = readFileSync(desc.path, 'utf8');
  if (!content.includes(LINUX_MARKER) && !content.includes(MAC_MARKER) && !content.includes('silico')) {
    return {
      platform: desc.platform,
      role: desc.role,
      name: desc.name,
      path: desc.path,
      action: 'skipped',
      note: '目标服务文件非 silico 管理，未删除',
    };
  }

  const exec = opts.exec ?? defaultExec;
  if (desc.platform === 'linux') {
    exec('systemctl', ['--user', 'disable', '--now', desc.name]);
    unlinkSync(desc.path);
    exec('systemctl', ['--user', 'daemon-reload']);
  } else {
    const uid = resolveUid(opts);
    exec('launchctl', ['bootout', `gui/${uid}`, desc.path]);
    unlinkSync(desc.path);
  }

  return {
    platform: desc.platform,
    role: desc.role,
    name: desc.name,
    path: desc.path,
    action: 'removed',
    enabled: false,
    running: false,
  };
}

export function statusService(opts: ServiceOptions = {}): ServiceReport {
  const env = opts.env ?? process.env;
  const role = resolveServiceRole(opts.role, env);
  const desc = buildDescriptor({ ...opts, role });
  if (!desc) {
    return {
      platform: opts.platform ?? process.platform,
      role,
      name: 'silico',
      path: '',
      action: 'skipped',
      note: '当前仅支持 Linux (systemd --user) 与 macOS (launchd) 开机自启',
    };
  }

  const exec = opts.exec ?? defaultExec;
  const installed = existsSync(desc.path);

  if (desc.platform === 'linux') {
    const en = exec('systemctl', ['--user', 'is-enabled', desc.name]);
    const act = exec('systemctl', ['--user', 'is-active', desc.name]);
    const enabled = en.ok && en.stdout.trim() === 'enabled';
    const running = act.ok && act.stdout.trim() === 'active';
    return {
      platform: desc.platform,
      role: desc.role,
      name: desc.name,
      path: desc.path,
      action: 'status',
      enabled,
      running,
      note: installed ? undefined : '尚未安装自启服务（可运行 silico service install）',
    };
  }

  const uid = resolveUid(opts);
  const pr = exec('launchctl', ['print', `gui/${uid}/${desc.name}`]);
  const running = pr.ok && /state\s*=\s*running/i.test(pr.stdout);
  return {
    platform: desc.platform,
    role: desc.role,
    name: desc.name,
    path: desc.path,
    action: 'status',
    enabled: installed,
    running,
    note: installed ? undefined : '尚未安装 LaunchAgent（可运行 silico service install）',
  };
}

export function restartService(opts: ServiceOptions = {}): ServiceReport {
  const env = opts.env ?? process.env;
  const role = resolveServiceRole(opts.role, env);
  const desc = buildDescriptor({ ...opts, role });
  if (!desc) {
    return {
      platform: opts.platform ?? process.platform,
      role,
      name: 'silico',
      path: '',
      action: 'skipped',
      note: '当前仅支持 Linux (systemd --user) 与 macOS (launchd) 开机自启',
    };
  }

  if (!existsSync(desc.path)) {
    return {
      platform: desc.platform,
      role: desc.role,
      name: desc.name,
      path: desc.path,
      action: 'skipped',
      enabled: false,
      running: false,
      note: '尚未安装自启服务，请先运行 silico service install',
    };
  }

  const exec = opts.exec ?? defaultExec;
  if (desc.platform === 'linux') {
    const r = exec('systemctl', ['--user', 'restart', desc.name]);
    const act = exec('systemctl', ['--user', 'is-active', desc.name]);
    return {
      platform: desc.platform,
      role: desc.role,
      name: desc.name,
      path: desc.path,
      action: 'restarted',
      enabled: true,
      running: r.ok && act.ok && act.stdout.trim() === 'active',
      note: r.ok ? undefined : r.stderr.trim() || '重启失败',
    };
  }

  const uid = resolveUid(opts);
  const domain = `gui/${uid}`;
  let kick = exec('launchctl', ['kickstart', '-k', `${domain}/${desc.name}`]);
  if (!kick.ok) {
    exec('launchctl', ['bootstrap', domain, desc.path]);
    kick = exec('launchctl', ['kickstart', '-k', `${domain}/${desc.name}`]);
  }
  return {
    platform: desc.platform,
    role: desc.role,
    name: desc.name,
    path: desc.path,
    action: 'restarted',
    enabled: true,
    running: kick.ok,
    note: kick.ok ? undefined : kick.stderr.trim() || '重启失败',
  };
}
