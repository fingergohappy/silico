/**
 * Claude Code 兼容层：cl（~/.claude）+ clt（CLAUDE_CONFIG_DIR=~/.claude-team）双配置。
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  claudeConfigDirFromTranscript,
  resolveClaudeConfigDirs,
} from '../src/providers/claude/config-dirs.ts';
import {
  fetchClaudeHistory,
  parseClaudeLines,
  resolveClaudeSessionByPid,
  resolveClaudeTranscript,
} from '../src/providers/claude/history.ts';
import { claudeProvider, formatClaudeInput } from '../src/providers/claude/index.ts';
import {
  detectClaudeModelFromScreen,
  detectClaudeStatusLinePolarity,
  inspectClaudeModelState,
} from '../src/providers/claude/models.ts';
import { clearProviders, registerProvider } from '../src/providers/registry.ts';
import { flattenHookReports, manageSkillLinks, runSetup } from '../src/setup.ts';

const HOOK = '/repo/hooks/silico-hook.sh';
const SID_CL = '1740b219-3452-4bbd-8088-79e8c2990749';
const SID_CLT = 'a893dada-89c8-4d3a-b752-05a7a320d43e';
const CWD = '/home/dev/code/acme/acme-api';
const SLUG = '-home-dev-code-acme-acme-api';

function writeJson(path: string, doc: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(doc, null, 2));
}

/** 仿真用户真实 settings.json：自带 agent-remote / 通知 / StopFailure 等 hooks 与其他字段。 */
function userSettings(statusScript: string) {
  return {
    model: 'opus',
    effortLevel: 'xhigh',
    permissions: { defaultMode: 'bypassPermissions', allow: ['Bash(ls:*)'] },
    statusLine: { type: 'command', command: `bash ${statusScript}` },
    hooks: {
      Notification: [
        { matcher: '', hooks: [{ type: 'command', command: 'printf notify' }] },
        { hooks: [{ type: 'command', command: '/opt/agent-remote/hooks/claude-hook.sh' }] },
      ],
      SessionStart: [{ hooks: [{ type: 'command', command: '/opt/agent-remote/hooks/claude-hook.sh' }] }],
      Stop: [{ hooks: [{ type: 'command', command: '/opt/agent-remote/hooks/claude-hook.sh' }] }],
      StopFailure: [{ hooks: [{ type: 'command', command: '/home/u/.claude/hooks/resume-on-api-error.sh' }] }],
    },
    enabledPlugins: { 'gopls-lsp@claude-plugins-official': true },
  };
}

/** 造一个带 cl + clt 两套配置目录的假 HOME。 */
function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'cd-claude-compat-'));
  writeJson(join(home, '.claude', 'settings.json'), userSettings('~/.claude/statusline-command.sh'));
  writeJson(join(home, '.claude-team', 'settings.json'), userSettings('~/.claude-team/statusline-command.sh'));
  mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
  symlinkSync(join(home, '.claude', 'skills'), join(home, '.claude-team', 'skills'));
  // 只有缓存、没有 settings.json / .claude.json 的目录不算配置目录
  mkdirSync(join(home, '.claude-junk', 'cache'), { recursive: true });
  return home;
}

describe('Claude 配置目录发现', () => {
  let home: string;
  before(() => {
    home = makeHome();
    writeJson(join(home, '.claude-x', '.claude.json'), {});
    mkdirSync(join(home, 'custom-cfg'), { recursive: true });
  });
  after(() => rmSync(home, { recursive: true, force: true }));

  it('finds ~/.claude, ~/.claude-* with settings.json/.claude.json and CLAUDE_CONFIG_DIR, deduped', () => {
    assert.deepEqual(resolveClaudeConfigDirs({ HOME: home }), [
      join(home, '.claude'),
      join(home, '.claude-team'),
      join(home, '.claude-x'),
    ]);
    assert.deepEqual(resolveClaudeConfigDirs({ HOME: home, CLAUDE_CONFIG_DIR: join(home, 'custom-cfg') }), [
      join(home, '.claude'),
      join(home, 'custom-cfg'),
      join(home, '.claude-team'),
      join(home, '.claude-x'),
    ]);
    // clt 自身环境：CLAUDE_CONFIG_DIR 与扫描结果重复时只出现一次（支持 ~ 展开）
    assert.deepEqual(resolveClaudeConfigDirs({ HOME: home, CLAUDE_CONFIG_DIR: '~/.claude-team' }), [
      join(home, '.claude'),
      join(home, '.claude-team'),
      join(home, '.claude-x'),
    ]);
  });

  it('derives the owning config dir from a transcript path', () => {
    assert.equal(
      claudeConfigDirFromTranscript(join(home, '.claude-team', 'projects', SLUG, `${SID_CLT}.jsonl`)),
      join(home, '.claude-team'),
    );
    assert.equal(
      claudeConfigDirFromTranscript(join(home, '.claude', 'projects', SLUG, SID_CL, 'subagents', 'agent-a.jsonl')),
      join(home, '.claude'),
    );
    assert.equal(claudeConfigDirFromTranscript('/tmp/x.jsonl'), undefined);
  });
});

describe('Claude Hook 多目录安装 / 卸载', () => {
  it('installs into cl + clt idempotently, keeps user hooks/fields, and uninstalls cleanly', () => {
    const home = makeHome();
    try {
      const env = { HOME: home };
      const clPath = join(home, '.claude', 'settings.json');
      const cltPath = join(home, '.claude-team', 'settings.json');
      const originalCl = JSON.parse(readFileSync(clPath, 'utf8'));
      const originalClt = JSON.parse(readFileSync(cltPath, 'utf8'));

      const r1 = flattenHookReports(claudeProvider.installHook({ hookScriptPath: HOOK, env }));
      assert.deepEqual(
        r1.map((r) => [r.path, r.action]),
        [
          [clPath, 'updated'],
          [cltPath, 'updated'],
        ],
      );

      for (const [path, original] of [
        [clPath, originalCl],
        [cltPath, originalClt],
      ] as const) {
        const doc = JSON.parse(readFileSync(path, 'utf8'));
        // 其他字段原样保留
        assert.deepEqual(doc.permissions, original.permissions);
        assert.deepEqual(doc.statusLine, original.statusLine);
        assert.deepEqual(doc.enabledPlugins, original.enabledPlugins);
        // 原有 hooks 原样保留且排在前面，我们的条目追加在末尾
        for (const [event, groups] of Object.entries(original.hooks as Record<string, unknown[]>)) {
          assert.deepEqual(doc.hooks[event].slice(0, groups.length), groups, event);
        }
        for (const event of [
          'SessionStart',
          'UserPromptSubmit',
          'PostToolUse',
          'Notification',
          'Stop',
          'StopFailure',
          'SessionEnd',
        ]) {
          const last = doc.hooks[event].at(-1);
          assert.equal(last.hooks[0].command, `${HOOK} --provider claude`, event);
        }
        // 写盘前留了备份
        const dir = join(path, '..');
        assert.ok(readdirSync(dir).some((n) => n.startsWith('settings.json.bak-silico-')));
      }

      const r2 = flattenHookReports(claudeProvider.installHook({ hookScriptPath: HOOK, env }));
      assert.deepEqual(
        r2.map((r) => r.action),
        ['unchanged', 'unchanged'],
      );

      const r3 = flattenHookReports(claudeProvider.uninstallHook({ hookScriptPath: HOOK, env }));
      assert.deepEqual(
        r3.map((r) => r.action),
        ['removed', 'removed'],
      );
      assert.deepEqual(JSON.parse(readFileSync(clPath, 'utf8')), originalCl);
      assert.deepEqual(JSON.parse(readFileSync(cltPath, 'utf8')), originalClt);

      const r4 = flattenHookReports(claudeProvider.uninstallHook({ hookScriptPath: HOOK, env }));
      assert.deepEqual(
        r4.map((r) => r.action),
        ['unchanged', 'unchanged'],
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('skips a settings.json that is not valid JSON without touching it', () => {
    const home = makeHome();
    try {
      const cltPath = join(home, '.claude-team', 'settings.json');
      writeFileSync(cltPath, '{ broken');
      const reports = flattenHookReports(claudeProvider.installHook({ hookScriptPath: HOOK, env: { HOME: home } }));
      assert.equal(reports.find((r) => r.path === cltPath)?.action, 'skipped');
      assert.equal(readFileSync(cltPath, 'utf8'), '{ broken');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('runSetup --provider claude links skills once for a shared (symlinked) skills dir', () => {
    const home = makeHome();
    try {
      const env = { HOME: home, SILICO_HOME: join(home, 'cd-home') };
      clearProviders();
      registerProvider(claudeProvider);
      const res = runSetup({ providerId: 'claude', env });
      assert.ok(res.hooks.length >= 2);
      const clLink = join(home, '.claude', 'skills', 'silico');
      const cltLink = join(home, '.claude-team', 'skills', 'silico');
      assert.equal(res.skills[0]?.path, clLink);
      assert.equal(res.skills[0]?.action, 'linked');
      assert.equal(res.skills[1]?.path, cltLink);
      assert.equal(res.skills[1]?.action, 'unchanged');
      assert.ok(lstatSync(clLink).isSymbolicLink());
      assert.ok(existsSync(join(cltLink, 'SKILL.md')) || existsSync(cltLink));
      // ~/.claude-team/skills 仍是指向 ~/.claude/skills 的软链，没被破坏
      assert.equal(readlinkSync(join(home, '.claude-team', 'skills')), join(home, '.claude', 'skills'));

      const again = runSetup({ providerId: 'claude', env });
      assert.ok(again.hooks.every((h) => h.action === 'unchanged'));
      assert.deepEqual(
        again.skills.map((s) => s.action),
        ['unchanged', 'unchanged'],
      );

      const removed = runSetup({ providerId: 'claude', env, uninstall: true });
      assert.ok(removed.hooks.every((h) => h.action === 'removed'));
      assert.equal(removed.skills[0]?.action, 'removed');
      assert.ok(!existsSync(clLink));
      assert.ok(lstatSync(join(home, '.claude-team', 'skills')).isSymbolicLink());
    } finally {
      clearProviders();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('manageSkillLinks creates a link per independent skills dir', () => {
    const root = mkdtempSync(join(tmpdir(), 'cd-skills-'));
    try {
      const src = join(root, 'src-skill');
      mkdirSync(src);
      const res = manageSkillLinks(src, [join(root, 'a', 'skills'), join(root, 'b', 'skills')], false);
      assert.deepEqual(
        res.map((r) => r.action),
        ['linked', 'linked'],
      );
      assert.equal(readlinkSync(join(root, 'b', 'skills', 'silico')), src);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** 造假 /proc/<pid>：environ / stat / fd 软链。 */
function fakeProc(
  procRoot: string,
  pid: number,
  opts: { env: Record<string, string>; starttime?: string; fds?: string[] },
): void {
  const dir = join(procRoot, String(pid));
  mkdirSync(join(dir, 'fd'), { recursive: true });
  writeFileSync(
    join(dir, 'environ'),
    Object.entries(opts.env)
      .map(([k, v]) => `${k}=${v}`)
      .join('\0') + '\0',
  );
  const fields = Array.from({ length: 50 }, (_, i) => String(i));
  fields[19] = opts.starttime ?? '18900056';
  writeFileSync(join(dir, 'stat'), `${pid} (claude) ${fields.join(' ')}\n`);
  (opts.fds ?? []).forEach((target, i) => symlinkSync(target, join(dir, 'fd', String(i + 3))));
}

describe('Claude PID → 原生会话反查', () => {
  let home: string;
  let procRoot: string;
  before(() => {
    home = makeHome();
    procRoot = mkdtempSync(join(tmpdir(), 'cd-proc-'));
    writeFileSync(join(home, '.claude', 'projects-placeholder'), '');
    for (const [cfg, sid] of [
      ['.claude', SID_CL],
      ['.claude-team', SID_CLT],
    ] as const) {
      mkdirSync(join(home, cfg, 'projects', SLUG), { recursive: true });
      writeFileSync(join(home, cfg, 'projects', SLUG, `${sid}.jsonl`), '');
    }
  });
  after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(procRoot, { recursive: true, force: true });
  });

  it('clt: reads CLAUDE_CONFIG_DIR from environ and sessions/<pid>.json (procStart verified)', () => {
    fakeProc(procRoot, 4498, {
      env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude-team') },
      starttime: '777',
    });
    writeJson(join(home, '.claude-team', 'sessions', '4498.json'), {
      pid: 4498,
      sessionId: SID_CLT,
      cwd: CWD,
      procStart: '777',
      version: '2.1.334',
    });
    assert.deepEqual(resolveClaudeSessionByPid(4498, { HOME: home }, { procRoot }), {
      sessionId: SID_CLT,
      transcriptPath: join(home, '.claude-team', 'projects', SLUG, `${SID_CLT}.jsonl`),
    });
  });

  it('cl: falls back to /proc/<pid>/fd tasks dir when there is no sessions file', () => {
    fakeProc(procRoot, 40813, {
      env: { HOME: home },
      fds: ['/dev/pts/4', `/tmp/claude-1000/${SLUG}/${SID_CL}/tasks`, 'socket:[123]'],
    });
    assert.deepEqual(resolveClaudeSessionByPid(40813, { HOME: home }, { procRoot }), {
      sessionId: SID_CL,
      transcriptPath: join(home, '.claude', 'projects', SLUG, `${SID_CL}.jsonl`),
    });
  });

  it('ignores a stale sessions file whose procStart belongs to a recycled pid', () => {
    fakeProc(procRoot, 5001, {
      env: { HOME: home },
      starttime: '999',
      fds: [`/tmp/claude-1000/${SLUG}/${SID_CL}/tasks`],
    });
    writeJson(join(home, '.claude', 'sessions', '5001.json'), {
      pid: 5001,
      sessionId: '00000000-0000-0000-0000-000000000000',
      cwd: CWD,
      procStart: '123',
    });
    assert.equal(resolveClaudeSessionByPid(5001, { HOME: home }, { procRoot })?.sessionId, SID_CL);
  });

  it('returns sessionId alone for a fresh session whose .jsonl is not written yet', () => {
    const fresh = '85a792c7-1808-4a54-a689-8a1c2356e208';
    fakeProc(procRoot, 5002, { env: { HOME: home } });
    writeJson(join(home, '.claude', 'sessions', '5002.json'), { pid: 5002, sessionId: fresh, cwd: CWD });
    assert.deepEqual(resolveClaudeSessionByPid(5002, { HOME: home }, { procRoot }), { sessionId: fresh });
  });

  it('returns null for missing processes or fds without a matching transcript', () => {
    assert.equal(resolveClaudeSessionByPid(424242, { HOME: home }, { procRoot }), null);
    assert.equal(resolveClaudeSessionByPid(undefined, { HOME: home }, { procRoot }), null);
    fakeProc(procRoot, 5003, {
      env: { HOME: home },
      fds: [`/tmp/claude-1000/${SLUG}/11111111-2222-3333-4444-555555555555/tasks`],
    });
    assert.equal(resolveClaudeSessionByPid(5003, { HOME: home }, { procRoot }), null);
  });

  it('resolves transcripts across every config dir by sessionId / cwd', () => {
    const env = { HOME: home };
    const cltFile = join(home, '.claude-team', 'projects', SLUG, `${SID_CLT}.jsonl`);
    assert.equal(resolveClaudeTranscript({ paneId: '%1', sessionId: SID_CLT }, env, { strict: true }), cltFile);
    assert.equal(
      resolveClaudeTranscript({ paneId: '%1', sessionId: SID_CLT, cwd: CWD }, env, { strict: true }),
      cltFile,
    );
    // 严格模式下单凭 cwd 不猜
    assert.equal(resolveClaudeTranscript({ paneId: '%1', cwd: CWD }, env, { strict: true }), null);
    // 预览模式：跨 cl/clt 取同 cwd 最新会话
    const picked = resolveClaudeTranscript({ paneId: '%1', cwd: CWD }, env, { strict: false });
    assert.ok(picked === cltFile || picked === join(home, '.claude', 'projects', SLUG, `${SID_CL}.jsonl`));
  });
});

describe('Claude 模型 / 思考强度按配置目录读取', () => {
  it('reads settings.json of the config dir owning the transcript (clt vs cl)', async () => {
    const home = makeHome();
    try {
      writeJson(join(home, '.claude', 'settings.json'), {
        model: 'opus',
        effortLevel: 'low',
        modelSettings: { 'claude-opus-5-5': { effortLevel: 'medium' } },
      });
      writeJson(join(home, '.claude-team', 'settings.json'), {
        model: 'sonnet',
        effortLevel: 'xhigh',
        modelSettings: { 'claude-sonnet-5-5': { effortLevel: 'max' } },
      });
      const cltTranscript = join(home, '.claude-team', 'projects', SLUG, `${SID_CLT}.jsonl`);
      mkdirSync(join(cltTranscript, '..'), { recursive: true });
      writeFileSync(cltTranscript, '');

      const clt = await inspectClaudeModelState({
        paneId: '%2',
        screenTail: 'plain screen',
        transcriptPath: cltTranscript,
        env: { HOME: home },
      });
      assert.equal(clt.currentFamilyId, 'sonnet');
      assert.equal(clt.currentEffort, 'max');
      assert.ok(clt.models.some((m) => m.id === 'sonnet' && m.label === 'Claude Sonnet 5.5'));

      const cl = await inspectClaudeModelState({ paneId: '%3', screenTail: 'plain screen', env: { HOME: home } });
      assert.equal(cl.currentFamilyId, 'opus');
      assert.equal(cl.currentEffort, 'medium');

      // clt 进程自身环境（CLAUDE_CONFIG_DIR）在没有 transcript 时也能命中
      const cltEnv = await inspectClaudeModelState({
        paneId: '%4',
        screenTail: 'plain screen',
        env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude-team') },
      });
      assert.equal(cltEnv.currentFamilyId, 'sonnet');

      // 状态栏优先于 settings
      const live = await inspectClaudeModelState({
        paneId: '%2',
        screenTail: '  ~/code/acme | testing ?1 ⇣116 | Opus 5.5/high | ctx 85% | 7d 94%/5d8h',
        transcriptPath: cltTranscript,
        env: { HOME: home },
      });
      assert.equal(live.currentFamilyId, 'opus');
      assert.equal(live.currentEffort, 'high');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('recognizes 1M-context status line segments and the startup banner', () => {
    const fams = [
      { id: 'opus', label: 'Claude Opus 5.5', efforts: [] },
      { id: 'sonnet', label: 'Claude Sonnet 5.5', efforts: [] },
    ];
    assert.deepEqual(detectClaudeModelFromScreen('~/x | main | Opus 5.5 (1M context)/xhigh | ctx 99%', fams), {
      currentModelLabel: 'Opus 5.5 (1M context)',
      currentFamilyId: 'opus',
      currentEffort: 'xhigh',
    });
    const banner = detectClaudeModelFromScreen(
      ' ▐▛███▛█   Claude Code v2.1.334\n▝▜██████▀  Opus 5.5 with high effort · Claude Ultra\n❯ ',
      fams,
    );
    assert.equal(banner?.currentFamilyId, 'opus');
    assert.equal(banner?.currentEffort, 'high');
    assert.equal(banner?.currentModelLabel, 'Opus 5.5');
  });

  it('auto-detects Claude statusLine polarity (remaining script vs used script vs third-party CLI)', () => {
    const home = mkdtempSync(join(tmpdir(), 'silico-sl-pol-'));
    try {
      // 1. 剩余% 风格脚本（remaining_percentage + 100-u + color_for_remaining）
      const remDir = join(home, '.claude-rem');
      mkdirSync(remDir, { recursive: true });
      const remScript = join(remDir, 'statusline-command.sh');
      writeFileSync(
        remScript,
        [
          '#!/usr/bin/env bash',
          'ctx_remaining=$(echo "$input" | jq -r ".context_window.remaining_percentage // empty")',
          'five_used=$(echo "$input" | jq -r ".rate_limits.five_hour.used_percentage // empty")',
          'five_int=$(awk -v u="$five_used" "BEGIN{print 100-u}")',
          'five_color=$(color_for_remaining "$five_int")',
        ].join('\n'),
      );
      writeFileSync(
        join(remDir, 'settings.json'),
        JSON.stringify({ statusLine: { type: 'command', command: `bash ${remScript}` } }),
      );
      assert.deepEqual(
        detectClaudeStatusLinePolarity({ HOME: home, CLAUDE_CONFIG_DIR: remDir }),
        { ctxPolarity: 'remaining', quotaPolarity: 'remaining' },
      );

      // 2. 已用% 风格脚本（直接打印 used_percentage，无 100 - 换算）
      const usedDir = join(home, '.claude-used');
      mkdirSync(usedDir, { recursive: true });
      const usedScript = join(usedDir, 'statusline.sh');
      writeFileSync(
        usedScript,
        [
          '#!/usr/bin/env bash',
          'ctx=$(echo "$input" | jq -r ".context_window.used_percentage // empty")',
          'h5=$(echo "$input" | jq -r ".rate_limits.five_hour.used_percentage // empty")',
          'd7=$(echo "$input" | jq -r ".rate_limits.seven_day.used_percentage // empty")',
          'printf "ctx %s%% | 5h %s%% | 7d %s%%" "$ctx" "$h5" "$d7"',
        ].join('\n'),
      );
      writeFileSync(
        join(usedDir, 'settings.json'),
        JSON.stringify({ statusLine: { type: 'command', command: `bash ${usedScript}` } }),
      );
      assert.deepEqual(
        detectClaudeStatusLinePolarity({ HOME: home, CLAUDE_CONFIG_DIR: usedDir }),
        { ctxPolarity: 'used', quotaPolarity: 'used' },
      );

      // 3. 第三方社区 CLI（如 npx ccstatusline）
      const thirdDir = join(home, '.claude-third');
      mkdirSync(thirdDir, { recursive: true });
      writeFileSync(
        join(thirdDir, 'settings.json'),
        JSON.stringify({ statusLine: { type: 'command', command: 'npx -y ccstatusline' } }),
      );
      assert.deepEqual(
        detectClaudeStatusLinePolarity({ HOME: home, CLAUDE_CONFIG_DIR: thirdDir }),
        { ctxPolarity: 'used', quotaPolarity: 'used' },
      );

      // 4. 未配置 statusLine
      const emptyDir = join(home, '.claude-empty');
      mkdirSync(emptyDir, { recursive: true });
      writeFileSync(join(emptyDir, 'settings.json'), JSON.stringify({ model: 'opus' }));
      assert.deepEqual(
        detectClaudeStatusLinePolarity({ HOME: home, CLAUDE_CONFIG_DIR: emptyDir }),
        {},
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

/** 按 Claude Code 2.1.334 真实写盘形态构造的 JSONL（同一 message.id 拆成多行，每行带同一 stop_reason）。 */
function realisticLines(): string[] {
  const a = (id: string, stop: string | null, block: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      type: 'assistant',
      isSidechain: false,
      timestamp: '2026-12-02T04:00:00.000Z',
      message: { id, model: 'claude-opus-5-5', role: 'assistant', stop_reason: stop, content: [block] },
      ...extra,
    });
  const u = (content: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content }, ...extra });
  return [
    JSON.stringify({ type: 'permission-mode', permissionMode: 'bypassPermissions' }),
    u('修一下 auth 单测\n\n<system-reminder>\nToday is 2026-12-02\n</system-reminder>', {
      origin: { kind: 'human' },
    }),
    // 第 1 轮：thinking / text / tool_use 三行共享 msg_1，stop_reason 都是 tool_use
    a('msg_1', 'tool_use', { type: 'thinking', thinking: '先跑测试看看失败原因' }),
    a('msg_1', 'tool_use', { type: 'text', text: '我先跑一下测试。' }),
    a('msg_1', 'tool_use', { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'npm test' } }),
    u([{ type: 'tool_result', tool_use_id: 'tu1', content: '1 failing\nauth.test.ts', is_error: true }]),
    // 第 2 轮：AskUserQuestion
    a('msg_2', 'tool_use', { type: 'text', text: '需要确认下方案' }),
    a('msg_2', 'tool_use', {
      type: 'tool_use',
      id: 'tu2',
      name: 'AskUserQuestion',
      input: {
        questions: [
          {
            question: '修测试还是修实现？',
            header: '方向',
            multiSelect: false,
            options: [{ label: '修实现', description: '测试是对的' }, { label: '修测试' }],
          },
        ],
      },
    }),
    u([{ type: 'tool_result', tool_use_id: 'tu2', content: 'User has answered your questions: 修实现' }]),
    // 噪声：后台任务通知 / 压缩摘要 / 本地命令 / 额度恢复自动续跑 / isMeta 图片说明
    u('<task-notification>\n<task-id>x</task-id>\n<status>completed</status>\n</task-notification>', {
      origin: { kind: 'task-notification', producer: 'session-task' },
    }),
    u('This session is being continued from a previous conversation...', {
      isCompactSummary: true,
      isVisibleInTranscriptOnly: true,
    }),
    u('<command-name>/model</command-name>\n<command-message>model</command-message>'),
    u('<local-command-stdout>Set model to Opus</local-command-stdout>'),
    u('Your claude.ai usage limit has reset. Continue the task.', {
      isMeta: true,
      origin: { kind: 'auto-continuation' },
    }),
    u([
      { type: 'text', text: '看下这张截图' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ]),
    // 第 3 轮：end_turn，thinking 与 text 拆两行
    a('msg_3', 'end_turn', { type: 'thinking', thinking: '已修好' }),
    a('msg_3', 'end_turn', { type: 'text', text: '已修复 auth 实现，测试全部通过。' }),
    // API 失败（StopFailure 对应的合成消息）
    a(
      'msg_4',
      'stop_sequence',
      { type: 'text', text: "You've hit your 5-hour limit · resets 1:50am" },
      { isApiErrorMessage: true, error: 'rate_limit' },
    ),
  ];
}

describe('Claude JSONL 真实形态解析', () => {
  it('splits transitional vs final replies by stop_reason and filters synthetic records', () => {
    const entries = parseClaudeLines(realisticLines());
    const brief = entries.map((e) => [e.role, e.text, e.isFinal]);
    assert.deepEqual(brief, [
      ['user', '修一下 auth 单测', undefined],
      ['thinking', '先跑测试看看失败原因', undefined],
      ['assistant', '我先跑一下测试。', false],
      ['tool', 'Bash(npm test)', undefined],
      ['tool_result', '1 failing', undefined],
      // 真实拆行形态下引导语与 AskUserQuestion 分属两行（同一 message.id）：并回问题卡片
      ['question', '需要确认下方案', undefined],
      ['tool_result', 'User has answered your questions: 修实现', undefined],
      ['background', '后台任务 x (completed)', undefined],
      ['user', '看下这张截图\n[图片]', undefined],
      ['thinking', '已修好', undefined],
      ['assistant', '已修复 auth 实现，测试全部通过。', true],
      ['assistant', "⚠️ You've hit your 5-hour limit · resets 1:50am", true],
    ]);
    assert.equal(entries[4]?.isError, true);
    assert.equal(entries[5]?.questions?.[0]?.header, '方向');
    assert.equal(entries[5]?.questions?.[0]?.options[0]?.description, '测试是对的');
  });

  it('falls back to "no tool in this line" only when stop_reason is missing', () => {
    const entries = parseClaudeLines([
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '无 stop_reason 的旧记录' }] } }),
      JSON.stringify({
        type: 'assistant',
        message: { stop_reason: null, content: [{ type: 'text', text: '流式中途' }, { type: 'tool_use', name: 'Read', input: { file_path: '/a' } }] },
      }),
      JSON.stringify({ type: 'user', message: { content: '<bash-input>git status</bash-input>' } }),
      JSON.stringify({ type: 'user', message: { content: '<bash-stdout>On branch main</bash-stdout><bash-stderr></bash-stderr>' } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }),
      JSON.stringify({
        type: 'user',
        message: { content: 'Task document: /a.md\n<pasted_content id="f71d">\n去做任务\n</pasted_content id="f71d">' },
      }),
    ]);
    assert.deepEqual(
      entries.map((e) => [e.role, e.text, e.isFinal]),
      [
        ['assistant', '无 stop_reason 的旧记录', true],
        ['assistant', '流式中途', false],
        ['tool', 'Read(/a)', undefined],
        ['user', '! git status', undefined],
        ['user', 'Task document: /a.md\n\n去做任务', undefined],
      ],
    );
  });

  it('emits background entries for task-notification and scheduled prompts while skipping compact summaries and system records', () => {
    const u = (content: unknown, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content }, ...extra });
    const entries = parseClaudeLines([
      // 后台命令完成通知（带 &amp; HTML 实体）
      u(
        '<task-notification>\n<task-id>buqnz682s</task-id>\n<status>completed</status>\n<summary>Background command "cd /repo &amp;&amp; npm test" completed (exit code 0)</summary>\n</task-notification>',
        { origin: { kind: 'task-notification', producer: 'session-task' }, promptSource: 'system', turnOrigin: 'task_notification' },
      ),
      // 后台子 Agent 完成通知
      u(
        '<task-notification>\n<task-id>ab12</task-id>\n<status>completed</status>\n<summary>Agent "Rewrite mechanics tests" finished</summary>\n</task-notification>',
        { origin: { kind: 'task-notification', producer: 'session-task' }, promptSource: 'system', turnOrigin: 'task_notification' },
      ),
      // Monitor 事件通知
      u(
        '<task-notification>\n<task-id>b4ok</task-id>\n<summary>Monitor event: "IB-613 lead gate progress"</summary>\n<event>push-check rc=0</event>\n</task-notification>',
        { origin: { kind: 'task-notification', producer: 'session-task' }, promptSource: 'system', turnOrigin: 'task_notification' },
      ),
      // 定时任务（真实日志里带 isMeta: true 与 turnOrigin: 'scheduled'）
      u('每日模拟盘战绩 (北京交易日收盘后)\n1. 检查是否交易日', {
        isMeta: true,
        promptSource: 'system',
        turnOrigin: 'scheduled',
      }),
      // 带 task_notification / scheduled 的压缩摘要必须彻底跳过，不能变成 user 或 background
      u('This session is being continued from a previous conversation...', {
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
        turnOrigin: 'task_notification',
      }),
      u('This session is being continued from a previous conversation...', {
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
        turnOrigin: 'scheduled',
      }),
      // 无 origin 的未知 system 记录不能漏成 user
      u('Internal system trigger without origin', {
        promptSource: 'system',
      }),
    ]);

    assert.deepEqual(
      entries.map((e) => [e.role, e.text]),
      [
        ['background', 'Background command "cd /repo && npm test" completed (exit code 0)'],
        ['background', 'Agent "Rewrite mechanics tests" finished'],
        ['background', 'Monitor event: "IB-613 lead gate progress"'],
        ['background', '定时任务：每日模拟盘战绩 (北京交易日收盘后)'],
      ],
    );
  });

  it('fetchHistory keeps only human prompts and final replies', async () => {
    const home = makeHome();
    try {
      const file = join(home, '.claude-team', 'projects', SLUG, `${SID_CLT}.jsonl`);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, realisticLines().join('\n') + '\n');
      const hist = await fetchClaudeHistory({ paneId: '%5', sessionId: SID_CLT }, 10, { HOME: home });
      assert.equal(hist.source, file);
      assert.deepEqual(
        hist.entries.map((e) => [e.role, e.text]),
        [
          ['user', '修一下 auth 单测'],
          ['user', '看下这张截图\n[图片]'],
          ['assistant', '已修复 auth 实现，测试全部通过。'],
          ['assistant', "⚠️ You've hit your 5-hour limit · resets 1:50am"],
        ],
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('Claude Hook 归一化（2.1.334 字段）', () => {
  const base = { session_id: 's1', transcript_path: '/t.jsonl', cwd: '/p', paneId: '%9' };

  it('maps StopFailure to error with error kind and details', () => {
    const ev = claudeProvider.normalizeHook({
      ...base,
      hook_event_name: 'StopFailure',
      error: 'rate_limit',
      error_details: "You've hit your 5-hour limit · resets 1:50am\nmore",
      last_assistant_message: 'ignored',
    });
    assert.equal(ev?.type, 'error');
    assert.equal(ev?.summary, "API 失败（rate_limit）：You've hit your 5-hour limit · resets 1:50am");
    assert.equal(ev?.sessionId, 's1');
    assert.equal(
      claudeProvider.normalizeHook({ ...base, hook_event_name: 'StopFailure', error: 'server_error' })?.summary,
      'API 失败（server_error）',
    );
  });

  it('uses notification_type for permission / waiting and drops pure info notifications', () => {
    const n = (notification_type: string | undefined, message: string) =>
      claudeProvider.normalizeHook({ ...base, hook_event_name: 'Notification', notification_type, message });
    assert.equal(n('permission_prompt', 'Claude needs your permission to use Bash')?.type, 'permission');
    assert.equal(n('idle_prompt', 'Claude is waiting for your input')?.type, 'waiting');
    assert.equal(n('auth_success', 'Signed in'), null);
    assert.equal(n(undefined, 'Claude needs your permission to use Bash')?.type, 'permission');
  });

  it('treats SessionEnd(clear|resume) as a session switch, not an exit', () => {
    assert.equal(claudeProvider.normalizeHook({ ...base, hook_event_name: 'SessionEnd', reason: 'clear' }), null);
    assert.equal(claudeProvider.normalizeHook({ ...base, hook_event_name: 'SessionEnd', reason: 'resume' }), null);
    const exit = claudeProvider.normalizeHook({ ...base, hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' });
    assert.equal(exit?.type, 'session_end');
    assert.equal(exit?.summary, 'prompt_input_exit');
    assert.equal(
      claudeProvider.normalizeHook({ ...base, hook_event_name: 'SessionStart', source: 'clear' })?.type,
      'session_start',
    );
  });

  it('maps PreToolUse / PermissionRequest AskUserQuestion to question event with full options', () => {
    const ev = claudeProvider.normalizeHook({
      ...base,
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_input: {
        questions: [
          {
            header: '测试问题',
            question: '你今天想先做哪件事？',
            multiSelect: false,
            options: [
              { label: '写代码', description: '继续开发功能' },
              { label: '写测试', description: '补齐单测' },
            ],
          },
        ],
      },
    });
    assert.equal(ev?.type, 'question');
    assert.equal(ev?.questions?.length, 1);
    assert.equal(ev?.questions?.[0]?.header, '测试问题');
    assert.equal(ev?.questions?.[0]?.options[0]?.label, '写代码');
    assert.equal(
      claudeProvider.normalizeHook({
        ...base,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
      }),
      null,
    );
  });
});

describe('Claude 输入注入与按键', () => {
  it('formats multi-line / long input with a longer enter delay and trims trailing whitespace', () => {
    assert.deepEqual(formatClaudeInput('hi'), { keys: 'hi', enter: true, enterDelayMs: 150 });
    assert.deepEqual(formatClaudeInput('line1\r\nline2\n\n'), {
      keys: 'line1\nline2',
      enter: true,
      enterDelayMs: 400,
    });
    assert.equal(formatClaudeInput('x'.repeat(500)).enterDelayMs, 400);
    assert.equal(formatClaudeInput('   ').keys, '   ');
  });

  it('dismisses AskUserQuestion with a single Esc and exposes core shortcuts', () => {
    assert.equal(claudeProvider.dismissQuestionEscCount?.(3), 1);
    const ids = (claudeProvider.shortcuts ?? []).map((s) => s.id);
    for (const id of ['esc', 'shift_tab', 'ctrl_o', 'ctrl_c']) assert.ok(ids.includes(id), id);
  });

  it('detects both cl (claude) and clt (same binary, CLAUDE_CONFIG_DIR) foreground processes', () => {
    const tree = (args: string) => [
      { pid: 100, ppid: 1, stat: 'Ss', tty: 'pts/4', comm: 'zsh', args: '-zsh' },
      { pid: 101, ppid: 100, stat: 'Sl+', tty: 'pts/4', comm: 'claude', args },
    ];
    for (const args of ['claude', 'claude --dangerously-skip-permissions']) {
      const hit = claudeProvider.detect({
        paneId: '%1',
        panePid: 100,
        paneTty: '/dev/pts/4',
        fgCommand: 'claude',
        cwd: '/tmp',
        processTree: tree(args),
      });
      assert.equal(hit?.providerId, 'claude');
      assert.equal(hit?.pid, 101);
    }
    // npm 安装形态：node 包装
    const viaNode = claudeProvider.detect({
      paneId: '%1',
      panePid: 100,
      paneTty: '/dev/pts/4',
      fgCommand: 'node',
      cwd: '/tmp',
      processTree: [
        { pid: 100, ppid: 1, stat: 'Ss', tty: 'pts/4', comm: 'zsh', args: '-zsh' },
        {
          pid: 102,
          ppid: 100,
          stat: 'Sl+',
          tty: 'pts/4',
          comm: 'node',
          args: 'node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js',
        },
      ],
    });
    assert.equal(viaNode?.pid, 102);
  });
});
