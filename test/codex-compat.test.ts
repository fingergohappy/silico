import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseUsageFromScreen } from '../src/core/usage.ts';
import { registerBuiltinProviders } from '../src/providers/builtins.ts';
import { discoverCodexSlashCommands } from '../src/providers/codex/commands.ts';
import {
  codexHomeDirFromEnv,
  codexHomeFromTranscript,
} from '../src/providers/codex/config-dir.ts';
import {
  fetchCodexHistory,
  parseCodexAskQuestions,
  parseCodexLines,
  pollCodexTranscript,
  resolveCodexSessionByPid,
  resolveCodexTranscript,
  summarizeCodexTool,
} from '../src/providers/codex/history.ts';
import { codexProvider, formatCodexInput } from '../src/providers/codex/index.ts';
import {
  buildCodexSwitchEffortCommand,
  buildCodexSwitchModelCommand,
  detectCodexModelFromScreen,
  inspectCodexModelState,
  readCodexConfigDefaults,
  readLastCodexModelFromTranscript,
} from '../src/providers/codex/models.ts';
import { getProvider } from '../src/providers/registry.ts';
import { resolveKeySpec } from '../src/providers/shortcuts.ts';
import { installService } from '../src/service.ts';
import { flattenHookReports, runSetup } from '../src/setup.ts';
import { buildKeysPanel } from '../src/transports/discord/commands.ts';
import type { Member } from '../src/transports/types.ts';

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Codex 配置目录与内置注册', () => {
  it('resolves CODEX_HOME with tilde expansion and derives home from rollout path', () => {
    const env = { HOME: '/home/tester', CODEX_HOME: '~/.codex-work' };
    assert.equal(codexHomeDirFromEnv(env), '/home/tester/.codex-work');
    assert.equal(codexHomeDirFromEnv({ HOME: '/home/tester' }), '/home/tester/.codex');
    assert.equal(
      codexHomeFromTranscript(
        '/home/tester/.codex-work/sessions/2026/12/13/rollout-2026-12-13T22-49-00-01a2734f-d33c-7750-8a90-057e274e02cb.jsonl',
      ),
      '/home/tester/.codex-work',
    );
    registerBuiltinProviders();
    assert.equal(getProvider('codex')?.id, 'codex');
  });
});

describe('Codex 前台进程识别', () => {
  it('recognizes codex binary, platform binary, and node wrapper; ignores codex-code-mode, stopped, and daemon', () => {
    const direct = codexProvider.detect({
      paneId: '%645',
      panePid: 3927701,
      paneTty: '/dev/pts/35',
      fgCommand: 'codex',
      cwd: '/repo',
      processTree: [
        {
          pid: 3927701,
          ppid: 4049,
          stat: 'Ssl+',
          tty: 'pts/35',
          comm: 'codex',
          args: '/opt/@openai/codex/bin/codex -m gpt-6.3-astra',
        },
        {
          pid: 3928631,
          ppid: 3927701,
          stat: 'Sl+',
          tty: 'pts/35',
          comm: 'codex-code-mode',
          args: '/opt/@openai/codex/bin/codex-code-mode-host --listen grpc+stdio://',
        },
      ],
    });
    assert.equal(direct?.providerId, 'codex');
    assert.equal(direct?.pid, 3927701);

    const platformBin = codexProvider.detect({
      paneId: '%646',
      panePid: 100,
      paneTty: '/dev/pts/10',
      fgCommand: 'codex-linux-x64',
      cwd: '/repo',
      processTree: [
        { pid: 100, ppid: 1, stat: 'Ss', tty: 'pts/10', comm: 'zsh', args: '-zsh' },
        { pid: 101, ppid: 100, stat: 'Sl+', tty: 'pts/10', comm: 'codex-linux-x64', args: 'codex' },
      ],
    });
    assert.equal(platformBin?.providerId, 'codex');

    const nodeWrapped = codexProvider.detect({
      paneId: '%647',
      panePid: 200,
      paneTty: '/dev/pts/11',
      fgCommand: 'node',
      cwd: '/repo',
      processTree: [
        { pid: 200, ppid: 1, stat: 'Ss', tty: 'pts/11', comm: 'zsh', args: '-zsh' },
        {
          pid: 201,
          ppid: 200,
          stat: 'Sl+',
          tty: 'pts/11',
          comm: 'node',
          args: 'node /usr/lib/node_modules/@openai/codex/bin/codex.js',
        },
      ],
    });
    assert.equal(nodeWrapped?.providerId, 'codex');

    // 子进程 codex-code-mode 单独存在时不误判为前景 Codex TUI
    const codeModeOnly = codexProvider.detect({
      paneId: '%648',
      panePid: 300,
      paneTty: '/dev/pts/12',
      fgCommand: 'codex-code-mode',
      cwd: '/repo',
      processTree: [
        {
          pid: 301,
          ppid: 300,
          stat: 'Sl+',
          tty: 'pts/12',
          comm: 'codex-code-mode',
          args: '/home/u/.codex/bin/codex-code-mode-host --listen grpc+stdio://',
        },
      ],
    });
    assert.equal(codeModeOnly, null);

    // Ctrl-Z 挂起与无 tty 的 app-server 守护进程一律忽略
    const stopped = codexProvider.detect({
      paneId: '%649',
      panePid: 400,
      paneTty: '/dev/pts/13',
      fgCommand: 'zsh',
      cwd: '/repo',
      processTree: [
        { pid: 401, ppid: 400, stat: 'Tl', tty: 'pts/13', comm: 'codex', args: 'codex' },
      ],
    });
    assert.equal(stopped, null);

    const daemon = codexProvider.detect({
      paneId: '%650',
      panePid: 500,
      paneTty: '/dev/pts/14',
      fgCommand: 'zsh',
      cwd: '/repo',
      processTree: [
        { pid: 501, ppid: 1, stat: 'Ssl', tty: '?', comm: 'codex', args: 'codex app-server' },
      ],
    });
    assert.equal(daemon, null);
  });
});

describe('Codex Hook 安装 / 卸载与 setup 集成', () => {
  it('installs and uninstalls hooks.json idempotently while preserving existing hooks order and adding trust note', () => {
    withTempDir('cd-codex-hook-', (home) => {
      const codexHome = join(home, '.codex-custom');
      const hooksFile = join(codexHome, 'hooks.json');
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(
        hooksFile,
        JSON.stringify({
          hooks: {
            SessionStart: [
              {
                matcher: '',
                hooks: [{ type: 'command', command: '/opt/agent-remote/hooks/codex-hook.sh' }],
              },
            ],
            Stop: [
              {
                matcher: '',
                hooks: [{ type: 'command', command: '/opt/agent-remote/hooks/codex-hook.sh' }],
              },
            ],
          },
        }),
      );

      const env = { HOME: home, CODEX_HOME: codexHome };
      const [r1] = flattenHookReports(
        codexProvider.installHook({ hookScriptPath: '/repo/hooks/silico-hook.sh', env }),
      );
      assert.equal(r1?.action, 'updated');
      assert.match(r1?.note ?? '', /信任/);

      // 再次安装必须幂等
      const [r2] = flattenHookReports(
        codexProvider.installHook({ hookScriptPath: '/repo/hooks/silico-hook.sh', env }),
      );
      assert.equal(r2?.action, 'unchanged');

      const doc = JSON.parse(readFileSync(hooksFile, 'utf8'));
      // 原有 hook 保持在索引 0，确保用户已信任的 [hooks.state."...:0:0"] 不失效
      assert.equal(doc.hooks.SessionStart.length, 2);
      assert.match(doc.hooks.SessionStart[0].hooks[0].command, /agent-remote/);
      assert.match(doc.hooks.SessionStart[1].hooks[0].command, /--provider codex/);
      assert.equal(doc.hooks.PreToolUse[0].matcher, 'request_user_input|request_user_input_async');
      assert.equal(doc.hooks.PermissionRequest[0].matcher, '');
      assert.equal(doc.hooks.Interrupt[0].matcher, '');

      // 卸载只删 silico，不碰原有条目
      const [r3] = flattenHookReports(
        codexProvider.uninstallHook({ hookScriptPath: '/repo/hooks/silico-hook.sh', env }),
      );
      assert.equal(r3?.action, 'removed');
      const after = JSON.parse(readFileSync(hooksFile, 'utf8'));
      assert.equal(after.hooks.SessionStart.length, 1);
      assert.match(after.hooks.SessionStart[0].hooks[0].command, /agent-remote/);
      assert.equal(after.hooks.PreToolUse, undefined);
      assert.equal(after.hooks.Interrupt, undefined);
    });
  });

  it('skips invalid JSON hooks.json without touching it and wires runSetup --provider codex', () => {
    withTempDir('cd-codex-setup-', (home) => {
      const badDir = join(home, '.codex-bad');
      mkdirSync(badDir, { recursive: true });
      writeFileSync(join(badDir, 'hooks.json'), '{ broken json');
      const [bad] = flattenHookReports(
        codexProvider.installHook({
          hookScriptPath: '/repo/hooks/silico-hook.sh',
          env: { HOME: home, CODEX_HOME: badDir },
        }),
      );
      assert.equal(bad?.action, 'skipped');
      assert.equal(readFileSync(join(badDir, 'hooks.json'), 'utf8'), '{ broken json');

      registerBuiltinProviders();
      const codexHome = join(home, '.codex-live');
      const env = { HOME: home, CODEX_HOME: codexHome, SILICO_HOME: join(home, '.config', 'silico') };
      const res = runSetup({ providerId: 'codex', env });
      assert.equal(res.hooks.length, 1);
      assert.equal(res.hooks[0]?.providerId, 'codex');
      assert.equal(res.hooks[0]?.action, 'created');
      const skillLink = join(codexHome, 'skills', 'silico');
      assert.ok(lstatSync(skillLink).isSymbolicLink());

      const unres = runSetup({ providerId: 'codex', uninstall: true, env });
      assert.equal(unres.hooks[0]?.action, 'removed');
      assert.equal(existsSync(skillLink), false);
    });
  });
});

describe('Codex Hook 归一化', () => {
  it('normalizes modern hooks engine events, questions, interrupts, null transcript_path, and legacy notify', () => {
    const start = codexProvider.normalizeHook({
      hook_event_name: 'SessionStart',
      session_id: '01a2734f-d33c-7750-8a90-057e274e02cb',
      transcript_path: null,
      cwd: '/repo',
      paneId: '%645',
    });
    assert.equal(start?.type, 'session_start');
    assert.equal(start?.transcriptPath, undefined);

    const preAsk = codexProvider.normalizeHook({
      hook_event_name: 'PreToolUse',
      session_id: 's1',
      tool_name: 'request_user_input_async',
      tool_input: {
        questions: [{ title: '用哪个环境？', options: ['SIT', 'UAT'] }],
      },
    });
    assert.equal(preAsk?.type, 'question');
    assert.equal(preAsk?.questions?.[0]?.question, '用哪个环境？');
    assert.deepEqual(
      preAsk?.questions?.[0]?.options.map((o) => o.label),
      ['SIT', 'UAT'],
    );

    // 常规 PreToolUse 不产生事件
    assert.equal(
      codexProvider.normalizeHook({
        hook_event_name: 'PreToolUse',
        tool_name: 'exec_command',
        tool_input: { cmd: 'ls' },
      }),
      null,
    );

    const perm = codexProvider.normalizeHook({
      hook_event_name: 'PermissionRequest',
      tool_name: 'exec_command',
      tool_input: { cmd: 'git push --force' },
    });
    assert.equal(perm?.type, 'permission');
    assert.equal(perm?.summary, 'exec_command(git push --force)');

    const post = codexProvider.normalizeHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'request_user_input',
    });
    assert.equal(post?.type, 'tool_use');
    assert.equal(post?.summary, 'request_user_input');

    const intr = codexProvider.normalizeHook({ hook_event_name: 'Interrupt', session_id: 's1' });
    assert.equal(intr?.type, 'turn_done');
    assert.equal(intr?.summary, 'interrupted');

    assert.equal(
      codexProvider.normalizeHook({ hook_event_name: 'SessionEnd', reason: 'clear' }),
      null,
    );
    assert.equal(
      codexProvider.normalizeHook({ hook_event_name: 'SessionEnd', reason: 'other' })?.type,
      'session_end',
    );

    // 遗留 notify
    assert.equal(
      codexProvider.normalizeHook({ type: 'agent-turn-complete', 'last-assistant-message': '搞定' })
        ?.type,
      'turn_done',
    );
    const failed = codexProvider.normalizeHook({
      type: 'agent-turn-failed',
      'last-assistant-message': 'rate limited',
    });
    assert.equal(failed?.type, 'error');
    assert.equal(failed?.summary, 'rate limited');
  });
});

describe('Codex PID 反查与 Rollout 路径定位', () => {
  it('resolves session directly from /proc/<pid>/fd rollout file or thread-writer-locks with CODEX_HOME', () => {
    withTempDir('cd-codex-pid-', (root) => {
      const codexHome = join(root, 'custom-codex');
      const sid1 = '01a2734f-d33c-7750-8a90-057e274e02cb';
      const sid2 = '01a27350-f343-7ad3-b547-3de3780aaa08';
      const dayDir = join(codexHome, 'sessions', '2026', '12', '13');
      const lockDir = join(codexHome, 'thread-writer-locks');
      mkdirSync(dayDir, { recursive: true });
      mkdirSync(lockDir, { recursive: true });

      const rollout1 = join(dayDir, `rollout-2026-12-13T22-49-00-${sid1}.jsonl`);
      const rollout2 = join(dayDir, `rollout-2026-12-13T22-50-14-${sid2}.jsonl`);
      const lock2 = join(lockDir, `${sid2}.lock`);
      writeFileSync(rollout1, '');
      writeFileSync(rollout2, '');
      writeFileSync(lock2, '');

      const procRoot = join(root, 'proc');
      // PID 1001: 直接打开 rollout fd
      mkdirSync(join(procRoot, '1001', 'fd'), { recursive: true });
      writeFileSync(join(procRoot, '1001', 'environ'), `HOME=${root}\0CODEX_HOME=${codexHome}\0`);
      symlinkSync(rollout1, join(procRoot, '1001', 'fd', '44'));

      const hit1 = resolveCodexSessionByPid(1001, { HOME: root }, { procRoot });
      assert.equal(hit1?.sessionId, sid1);
      assert.equal(hit1?.transcriptPath, rollout1);

      // PID 1002: 仅持有 thread-writer-locks/<sid>.lock
      mkdirSync(join(procRoot, '1002', 'fd'), { recursive: true });
      writeFileSync(join(procRoot, '1002', 'environ'), `HOME=${root}\0CODEX_HOME=${codexHome}\0`);
      symlinkSync(lock2, join(procRoot, '1002', 'fd', '55'));

      const hit2 = resolveCodexSessionByPid(1002, { HOME: root }, { procRoot });
      assert.equal(hit2?.sessionId, sid2);
      assert.equal(hit2?.transcriptPath, rollout2);
    });
  });

  it('resolves rollout by sessionId and skips subagent rollouts on cwd fallback', async () => {
    await withTempDirAsync('cd-codex-resolve-', async (home) => {
      const dayDir = join(home, '.codex', 'sessions', '2026', '12', '13');
      mkdirSync(dayDir, { recursive: true });
      const mainSid = '01a26fb0-62c0-7dc1-87d1-a9f20af6fea8';
      const subSid = '01a27357-9ac6-7261-8713-da9dc96ca868';
      const mainFile = join(dayDir, `rollout-2026-12-13T05-56-00-${mainSid}.jsonl`);
      const subFile = join(dayDir, `rollout-2026-12-13T22-57-30-${subSid}.jsonl`);

      writeFileSync(
        mainFile,
        JSON.stringify({
          type: 'session_meta',
          payload: { id: mainSid, cwd: '/proj/app', source: 'cli' },
        }) + '\n',
      );
      writeFileSync(
        subFile,
        JSON.stringify({
          type: 'session_meta',
          payload: {
            id: subSid,
            parent_thread_id: mainSid,
            cwd: '/proj/app',
            source: { subagent: { thread_spawn: { parent_thread_id: mainSid } } },
          },
        }) + '\n',
      );

      const env = { HOME: home };
      assert.equal(
        await resolveCodexTranscript({ paneId: '%1', sessionId: mainSid }, env, { strict: true }),
        mainFile,
      );
      // cwd 兜底虽 subFile 更新，但因是子代理被跳过，精准命中 mainFile
      assert.equal(
        await resolveCodexTranscript({ paneId: '%1', cwd: '/proj/app' }, env, { strict: false }),
        mainFile,
      );
      // strict 模式不做 cwd 兜底
      assert.equal(
        await resolveCodexTranscript({ paneId: '%1', cwd: '/proj/app' }, env, { strict: true }),
        null,
      );
    });
  });
});

describe('Codex Rollout JSONL 解析（新旧格式 + 防跨块重复）', () => {
  it('parses Codex 0.177+ rollout cleanly without duplicating mirrored assistant events or leaking AGENTS.md', async () => {
    await withTempDirAsync('cd-codex-jsonl-', async (home) => {
      const dayDir = join(home, '.codex', 'sessions', '2026', '12', '13');
      mkdirSync(dayDir, { recursive: true });
      const sid = '01a27350-f343-7ad3-b547-3de3780aaa08';
      const file = join(dayDir, `rollout-2026-12-13T22-50-14-${sid}.jsonl`);

      const chunk1 = [
        // 注入的 AGENTS.md user response_item（必须跳过）
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '# AGENTS.md instructions for /proj' }],
          },
        }),
        // 真实用户输入（Codex 0.177+ item_completed:UserMessage）
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'UserMessage',
              content: [
                { type: 'text', text: '帮我跑一下单测' },
                { type: 'local_image', path: '/tmp/a.png' },
              ],
            },
          },
        }),
        // 镜像 AgentMessage（故意落在 chunk1 尾部，验证跨分块不重复）
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'AgentMessage',
              phase: 'commentary',
              content: [{ type: 'Text', text: '我先跑一下测试。' }],
            },
          },
        }),
      ];

      const chunk2 = [
        // 对应的权威 response_item（落在 chunk2 头部）
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            phase: 'commentary',
            content: [{ type: 'output_text', text: '我先跑一下测试。' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'reasoning',
            summary: [{ type: 'summary_text', text: 'Checking test runner output' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            name: 'exec',
            input: "await tools.exec_command({ cmd: 'npm test' })",
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call_output',
            output: [
              { type: 'input_text', text: 'Script completed\nWall time 0.3 seconds\nOutput:\n' },
              { type: 'input_text', text: 'Process exited with code 0\npass 42' },
            ],
          },
        }),
        // 提问引导语 + request_user_input_async（引导语应并入问题卡）
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            phase: 'commentary',
            content: [{ type: 'output_text', text: '需要确认下部署目标：' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'request_user_input_async',
            arguments: JSON.stringify({
              questions: [{ title: '发到哪个环境？', options: ['Staging', 'Prod'] }],
            }),
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'function_call_output', output: '{"accepted":true}' },
        }),
        // 最终答复（镜像 AgentMessage + 权威 response_item + task_complete，只应产出 1 条 final）
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'AgentMessage',
              phase: 'final_answer',
              content: [{ type: 'Text', text: '全部 42 个测试通过！' }],
            },
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            phase: 'final_answer',
            content: [{ type: 'output_text', text: '全部 42 个测试通过！' }],
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_complete', last_agent_message: '全部 42 个测试通过！' },
        }),
      ];

      // 首次锚定在空文件，再分两块追加
      writeFileSync(file, '');
      const env = { HOME: home };
      const ref = { paneId: '%1', sessionId: sid, transcriptPath: file };
      const anchor = await pollCodexTranscript(ref, undefined, env);
      assert.ok(anchor);
      assert.equal(anchor.entries.length, 0);

      writeFileSync(file, chunk1.join('\n') + '\n');
      const p1 = await pollCodexTranscript(ref, anchor.nextCursor, env);
      assert.equal(p1?.entries.length, 1);
      assert.equal(p1?.entries[0]?.role, 'user');
      assert.equal(p1?.entries[0]?.text, '帮我跑一下单测\n[图片]');

      writeFileSync(file, [...chunk1, ...chunk2].join('\n') + '\n');
      const p2 = await pollCodexTranscript(ref, p1?.nextCursor, env);
      assert.ok(p2);
      assert.deepEqual(
        p2.entries.map((e) => `${e.role}:${e.isFinal ?? ''}`),
        ['assistant:false', 'thinking:', 'tool:', 'tool_result:', 'question:', 'assistant:true'],
      );
      assert.equal(p2.entries[0]?.text, '我先跑一下测试。');
      assert.equal(p2.entries[2]?.toolLabel, 'exec(npm test)');
      assert.equal(p2.entries[3]?.isError, false);
      assert.equal(p2.entries[4]?.text, '需要确认下部署目标：');
      assert.equal(p2.entries[4]?.questions?.[0]?.question, '发到哪个环境？');
      assert.equal(p2.entries[5]?.text, '全部 42 个测试通过！');

      // fetchHistory 只保留真人发言与最终答复
      const hist = await fetchCodexHistory(ref, 10, env);
      assert.equal(hist.entries.length, 2);
      assert.equal(hist.entries[0]?.role, 'user');
      assert.equal(hist.entries[1]?.text, '全部 42 个测试通过！');
    });
  });

  it('parses legacy Codex event_msg:user_message, apply_patch summary, and request_user_input object schema', () => {
    const entries = parseCodexLines([
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'user_message', message: 'hello', images: [], local_images: [] },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'agent_message', message: 'Hi!', phase: 'final_answer' },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          phase: 'final_answer',
          content: [{ type: 'output_text', text: 'Hi!' }],
        },
      }),
    ]);
    assert.equal(entries.length, 2);
    assert.equal(entries[0]?.text, 'hello');
    assert.equal(entries[1]?.text, 'Hi!');
    assert.equal(entries[1]?.isFinal, true);

    assert.equal(
      summarizeCodexTool('apply_patch', '*** Begin Patch\n*** Update File: src/app.ts\n@@'),
      'apply_patch(src/app.ts)',
    );
    const qs = parseCodexAskQuestions(
      JSON.stringify({
        questions: [
          {
            header: 'DB',
            question: '选哪个库？',
            options: [{ label: 'SQLite', description: '零依赖' }],
          },
        ],
      }),
    );
    assert.equal(qs[0]?.header, 'DB');
    assert.equal(qs[0]?.options[0]?.description, '零依赖');
  });
});

describe('Codex 模型、思考强度、额度与命令/快捷键', () => {
  it('inspects models_cache.json, config.toml, live status line, rollout tail, and builds /model commands', async () => {
    await withTempDirAsync('cd-codex-models-', async (home) => {
      const codexHome = join(home, '.codex');
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(
        join(codexHome, 'config.toml'),
        [
          'model = "gpt-6.3-astra"',
          'model_reasoning_effort = "medium"',
          '[tui]',
          'model = "should-be-ignored"',
        ].join('\n'),
      );
      writeFileSync(
        join(codexHome, 'models_cache.json'),
        JSON.stringify({
          models: [
            {
              slug: 'gpt-6.3-astra',
              display_name: 'GPT-6.3-Astra',
              description: 'Flagship',
              default_reasoning_level: 'low',
              visibility: 'list',
              priority: 2,
              supported_reasoning_levels: [
                { effort: 'low' },
                { effort: 'medium' },
                { effort: 'high' },
                { effort: 'xhigh' },
                { effort: 'max' },
                { effort: 'ultra' },
                { effort: 'persistent' },
              ],
            },
            {
              slug: 'gpt-6.2-sol',
              display_name: 'GPT-6.2-Sol',
              description: 'Fast',
              default_reasoning_level: 'medium',
              visibility: 'list',
              priority: 1,
              supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
            },
            {
              slug: 'hidden-model',
              display_name: 'Hidden',
              visibility: 'hide',
              priority: 0,
            },
          ],
        }),
      );

      const env = { HOME: home };
      const defaults = readCodexConfigDefaults(env);
      assert.equal(defaults.model, 'gpt-6.3-astra');
      assert.equal(defaults.reasoningEffort, 'medium');

      const state = await inspectCodexModelState({
        paneId: '%645',
        screenTail: '  GPT-6.3-Astra high · Context 64% left · weekly 68% left\n  ← for agents · ? for shortcuts',
        env,
      });
      assert.equal(state.currentFamilyId, 'gpt-6.3-astra');
      assert.equal(state.currentModelLabel, 'GPT-6.3-Astra');
      assert.equal(state.currentEffort, 'high');
      assert.equal(state.models.length, 2);
      assert.equal(state.models[0]?.id, 'gpt-6.2-sol'); // priority 1 排前
      assert.equal(state.availableEfforts.length, 7);

      // 构造切模与切思考强度指令
      assert.equal(
        buildCodexSwitchModelCommand({ family: state.models[0]!, effort: 'high' }),
        '/model gpt-6.2-sol --reasoning=high',
      );
      assert.equal(
        buildCodexSwitchModelCommand({ family: state.models[0]!, effort: 'ultra' }),
        '/model gpt-6.2-sol',
      );
      assert.equal(buildCodexSwitchEffortCommand('xhigh'), '/model --reasoning=xhigh');
      assert.equal(buildCodexSwitchEffortCommand('invalid'), null);

      // 识别 Model changed to 回显
      const changed = detectCodexModelFromScreen(
        'Model changed to gpt-6.2-sol medium for this conversation.',
        state.models,
      );
      assert.equal(changed?.currentFamilyId, 'gpt-6.2-sol');
      assert.equal(changed?.currentEffort, 'medium');

      // rollout 尾部兜底读取
      const rollout = join(codexHome, 'rollout.jsonl');
      writeFileSync(
        rollout,
        [
          JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.2-sol' } }),
          JSON.stringify({
            type: 'response_item',
            payload: { type: 'configuration_update', reasoning: { effort: 'xhigh' } },
          }),
        ].join('\n') + '\n',
      );
      assert.deepEqual(readLastCodexModelFromTranscript(rollout), {
        model: 'gpt-6.2-sol',
        effort: 'xhigh',
      });

      // buildKeysPanel 超过 5 个 effort 时自动拆 2 行，且单行不超过 5 个按钮
      const dummyMember: Member = {
        id: 'm_codex',
        alias: '码农',
        providerId: 'codex',
        displayName: 'Codex',
        emoji: '🟢',
        roleColor: 0x10a37f,
        paneId: '%645',
        panePid: 123,
        paneTty: '/dev/pts/35',
        paneDisplay: 'work · codex · %645',
        cwd: '/repo',
        scope: 'group',
        notifyMode: 'reply',
        joinedAt: new Date().toISOString(),
        lastActiveAt: new Date().toISOString(),
      };
      const panel = buildKeysPanel(
        {
          member: dummyMember,
          shortcuts: codexProvider.shortcuts ?? [],
          slashCommands: codexProvider.slashCommands ?? [],
          screenTail: '',
          modelState: state,
        },
        { allMembers: [dummyMember] },
      );
      const serialized = JSON.stringify(panel.components.map((c) => c.toJSON()));
      assert.ok(serialized.includes('"label":"Ultra"'));
      assert.ok(serialized.includes('"label":"Persist"'));
    });
  });

  it('parses Codex status line context/5h/weekly usage accurately', () => {
    const u1 = parseUsageFromScreen(
      '  GPT-6.3-Astra high · Context 64% left · ibnk-api · main · 5h 82% left (2h10m) · weekly 68% left',
      'codex',
    );
    assert.equal(u1?.contextUsedPct, 36);
    assert.equal(u1?.fiveHour?.remainingPct, 82);
    assert.equal(u1?.fiveHour?.resetIn, '2h10m');
    assert.equal(u1?.weekly?.remainingPct, 68);

    const u2 = parseUsageFromScreen('  GPT-6.3-Astra medium · Context 41% used · weekly 55% left', 'codex');
    assert.equal(u2?.contextUsedPct, 41);
    assert.equal(u2?.weekly?.remainingPct, 55);
  });

  it('discovers Codex $skills and /prompts:, formats input, resolves alt-. / alt-, shortcuts, and forwards CODEX_HOME in service', () => {
    withTempDir('cd-codex-cmd-', (root) => {
      const codexHome = join(root, '.codex');
      const projectDir = join(root, 'proj');
      mkdirSync(join(projectDir, '.codex', 'skills', 'deploy-check'), { recursive: true });
      mkdirSync(join(codexHome, 'skills', 'silico'), { recursive: true });
      mkdirSync(join(codexHome, 'skills', '.system', 'internal'), { recursive: true });
      mkdirSync(join(codexHome, 'prompts'), { recursive: true });

      writeFileSync(
        join(projectDir, '.codex', 'skills', 'deploy-check', 'SKILL.md'),
        '---\nname: deploy-check\ndescription: 检查部署前置项\n---\n',
      );
      writeFileSync(
        join(codexHome, 'skills', 'silico', 'SKILL.md'),
        '---\nname: silico\ndescription: 接入硅基事务所\n---\n',
      );
      writeFileSync(join(codexHome, 'skills', '.system', 'internal', 'SKILL.md'), '---\ndescription: hidden\n---\n');
      writeFileSync(
        join(codexHome, 'prompts', 'audit.md'),
        '---\ndescription: 审计变更\n---\nAudit',
      );

      const cmds = discoverCodexSlashCommands({
        cwd: projectDir,
        env: { HOME: root, CODEX_HOME: codexHome },
      });
      assert.ok(cmds.some((c) => c.command === '$deploy-check' && c.description === '检查部署前置项'));
      assert.ok(cmds.some((c) => c.command === '$silico'));
      assert.ok(cmds.some((c) => c.command === '/prompts:audit' && c.description === '审计变更'));
      assert.equal(
        cmds.some((c) => c.command.includes('internal')),
        false,
      );

      // 输入格式化与快捷键
      assert.equal(formatCodexInput('hello  ').enterDelayMs, 150);
      assert.equal(formatCodexInput('line1\nline2').enterDelayMs, 400);
      const more = resolveKeySpec('alt-.', codexProvider.shortcuts);
      assert.equal(more.ok, true);
      if (more.ok) assert.deepEqual(more.tmuxKeys, ['M-.']);
      const less = resolveKeySpec('alt-,', codexProvider.shortcuts);
      assert.equal(less.ok, true);
      if (less.ok) assert.deepEqual(less.tmuxKeys, ['M-,']);

      // service.ts 透传 CODEX_HOME
      const envDir = join(root, '.config', 'silico');
      mkdirSync(envDir, { recursive: true });
      writeFileSync(
        join(envDir, '.env'),
        'DISCORD_BOT_TOKEN=t\nDISCORD_GUILD_ID=g\nDISCORD_CHANNEL_ID=c\nALLOWED_USERS=u\nHUB_SECRET=s\n',
      );
      const svc = installService({
        platform: 'linux',
        env: { HOME: root, SILICO_HOME: envDir, CODEX_HOME: codexHome },
        exec: () => ({ ok: true, stdout: '', stderr: '' }),
      });
      assert.ok(readFileSync(svc.path, 'utf8').includes(`Environment=CODEX_HOME=${codexHome}`));
    });
  });
});
