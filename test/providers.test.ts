import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { agyProvider } from '../src/providers/agy/index.ts';
import { extractAgyUserRequest, extractAgyUserRequests, parseAgyLines } from '../src/providers/agy/history.ts';
import { formatAgyInput } from '../src/providers/agy/index.ts';
import {
  buildAgySwitchEffortCommand,
  buildAgySwitchModelCommand,
  detectAgyModelFromScreen,
  groupAgyModels,
  parseAgyModelsOutput,
} from '../src/providers/agy/models.ts';
import { claudeProvider } from '../src/providers/claude/index.ts';
import { flattenHookReports } from '../src/setup.ts';
import { parseClaudeLines } from '../src/providers/claude/history.ts';
import {
  buildClaudeSwitchEffortCommand,
  buildClaudeSwitchModelCommand,
  detectClaudeModelFromScreen,
  inspectClaudeModelState,
} from '../src/providers/claude/models.ts';

describe('Claude Provider', () => {
  it('recognizes foreground claude process and ignores stopped/wrong-tty processes', () => {
    const ok = claudeProvider.detect({
      paneId: '%10',
      panePid: 100,
      paneTty: '/dev/pts/4',
      fgCommand: 'claude',
      cwd: '/tmp',
      processTree: [
        { pid: 100, ppid: 1, stat: 'Ss', tty: 'pts/4', comm: 'zsh', args: '-zsh' },
        { pid: 101, ppid: 100, stat: 'Sl+', tty: 'pts/4', comm: 'claude', args: 'claude' },
      ],
    });
    assert.equal(ok?.providerId, 'claude');

    const stopped = claudeProvider.detect({
      paneId: '%10',
      panePid: 100,
      paneTty: '/dev/pts/4',
      fgCommand: 'zsh',
      cwd: '/tmp',
      processTree: [
        { pid: 101, ppid: 100, stat: 'Tl', tty: 'pts/4', comm: 'claude', args: 'claude' },
      ],
    });
    assert.equal(stopped, null);
  });

  it('recognizes macOS native version-named claude binary and Homebrew antigravity binary', () => {
    const macClaude = claudeProvider.detect({
      paneId: '%5',
      panePid: 2176,
      paneTty: '/dev/ttys005',
      fgCommand: '2.1.326',
      cwd: '/tmp',
      processTree: [
        { pid: 2176, ppid: 2173, stat: 'Ss', tty: 'ttys005', comm: '-zsh', args: '-zsh' },
        { pid: 2247, ppid: 2176, stat: 'S+', tty: 'ttys005', comm: '2.1.326', args: 'claude --resume abc' },
      ],
    });
    assert.equal(macClaude?.providerId, 'claude');

    const unrelatedVersionBin = claudeProvider.detect({
      paneId: '%6',
      panePid: 3000,
      paneTty: '/dev/ttys006',
      fgCommand: '2.1.326',
      cwd: '/tmp',
      processTree: [
        { pid: 3000, ppid: 1, stat: 'Ss', tty: 'ttys006', comm: '-zsh', args: '-zsh' },
        { pid: 3001, ppid: 3000, stat: 'S+', tty: 'ttys006', comm: '2.1.326', args: 'some-other-tool' },
      ],
    });
    assert.equal(unrelatedVersionBin, null);

    const macAgy = agyProvider.detect({
      paneId: '%9',
      panePid: 61264,
      paneTty: '/dev/ttys017',
      fgCommand: 'antigravity',
      cwd: '/tmp',
      processTree: [
        { pid: 61264, ppid: 2173, stat: 'Ss', tty: 'ttys017', comm: '-zsh', args: '-zsh' },
        {
          pid: 74152,
          ppid: 61264,
          stat: 'S+',
          tty: 'ttys017',
          comm: 'antigravity',
          args: '/opt/homebrew/Caskroom/antigravity-cli/1.5.20,6722198040346624/antigravity --resume xyz',
        },
      ],
    });
    assert.equal(macAgy?.providerId, 'agy');
  });

  it('normalizes Claude hooks and parses final vs tool_use assistant entries', () => {
    const ev = claudeProvider.normalizeHook({
      hook_event_name: 'Stop',
      session_id: 's1',
      transcript_path: '/tmp/s1.jsonl',
      cwd: '/proj',
      paneId: '%10',
    });
    assert.equal(ev?.type, 'turn_done');
    assert.equal(ev?.sessionId, 's1');

    const entries = parseClaudeLines([
      JSON.stringify({ type: 'user', message: { content: '修一下 auth' } }),
      JSON.stringify({ type: 'user', message: { content: '<command-name>/clear</command-name>' } }),
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'thinking', thinking: '先检查单测失败原因' },
            { type: 'text', text: '我先跑一下测试' },
            { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', content: '14 passing', is_error: false }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: '全部 14 个测试通过了！' }] },
      }),
    ]);

    assert.equal(entries.length, 6);
    assert.equal(entries[0]?.role, 'user');
    assert.equal(entries[1]?.role, 'thinking');
    assert.equal(entries[1]?.text, '先检查单测失败原因');
    assert.equal(entries[2]?.role, 'assistant');
    assert.equal(entries[2]?.isFinal, false);
    assert.equal(entries[3]?.role, 'tool');
    assert.equal(entries[3]?.toolLabel, 'Bash(npm test)');
    assert.equal(entries[4]?.role, 'tool_result');
    assert.equal(entries[4]?.text, '14 passing');
    assert.equal(entries[4]?.isError, false);
    assert.equal(entries[5]?.role, 'assistant');
    assert.equal(entries[5]?.isFinal, true);

    // AskUserQuestion 解析
    const claudeQ = parseClaudeLines([
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: '需要确认下架构' },
            {
              type: 'tool_use',
              name: 'AskUserQuestion',
              input: {
                questions: [
                  {
                    question: '用哪个数据库？',
                    multiSelect: false,
                    options: [
                      { label: 'SQLite', description: '零依赖' },
                      { label: 'PostgreSQL', description: '高并发' },
                    ],
                  },
                ],
              },
            },
          ],
        },
      }),
    ]);
    assert.equal(claudeQ.length, 1);
    assert.equal(claudeQ[0]?.role, 'question');
    assert.equal(claudeQ[0]?.text, '需要确认下架构');
    assert.equal(claudeQ[0]?.questions?.[0]?.options[0]?.description, '零依赖');
  });

  it('installs and uninstalls hooks idempotently without disturbing existing hooks', () => {
    const home = mkdtempSync(join(tmpdir(), 'cd-claude-'));
    try {
      const settingsFile = join(home, '.claude', 'settings.json');
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(
        settingsFile,
        JSON.stringify({
          hooks: {
            Stop: [{ hooks: [{ type: 'command', command: '/opt/agent-remote/hooks/claude-hook.sh' }] }],
          },
        }),
      );

      const env = { HOME: home };
      const [r1] = flattenHookReports(claudeProvider.installHook({ hookScriptPath: '/repo/hooks/carbon-don-hook.sh', env }));
      assert.equal(r1?.action, 'updated');
      const [r2] = flattenHookReports(claudeProvider.installHook({ hookScriptPath: '/repo/hooks/carbon-don-hook.sh', env }));
      assert.equal(r2?.action, 'unchanged');

      const afterInstall = JSON.parse(readFileSync(settingsFile, 'utf8'));
      assert.equal(afterInstall.hooks.Stop.length, 2);

      const [r3] = flattenHookReports(claudeProvider.uninstallHook({ hookScriptPath: '/repo/hooks/carbon-don-hook.sh', env }));
      assert.equal(r3?.action, 'removed');
      const afterRemove = JSON.parse(readFileSync(settingsFile, 'utf8'));
      assert.equal(afterRemove.hooks.Stop.length, 1);
      assert.match(afterRemove.hooks.Stop[0].hooks[0].command, /agent-remote/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('agy Provider', () => {
  it('recognizes foreground agy process', () => {
    const hit = agyProvider.detect({
      paneId: '%31',
      panePid: 2299580,
      paneTty: '/dev/pts/23',
      fgCommand: 'agy',
      cwd: '/home/dev',
      processTree: [
        { pid: 2299580, ppid: 4049, stat: 'Ss', tty: 'pts/23', comm: 'zsh', args: '-zsh' },
        {
          pid: 2300070,
          ppid: 2299580,
          stat: 'Sl+',
          tty: 'pts/23',
          comm: 'agy',
          args: 'agy --dangerously-skip-permissions',
        },
      ],
    });
    assert.equal(hit?.providerId, 'agy');
  });

  it('uses Alt+M (M-m) submitKeys for immediate agy cut-in in default queue mode, and Enter when send-immediately is configured', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cd-agy-cfg-'));
    try {
      const env = { HOME: dir };
      // 1) 缺省（无 settings.json → 默认 queue 模式）：普通发送走 Enter，immediate=true 走 M-m
      assert.equal(formatAgyInput('普通消息', {}, env).submitKeys, undefined);
      assert.deepEqual(formatAgyInput('立即插队', { immediate: true }, env).submitKeys, ['M-m']);

      // 2) 若用户显式设成 queuedMessages: "send-immediately"，Enter 本身即立即发送，不再反切 M-m
      const cfgDir = join(dir, '.gemini', 'antigravity-cli');
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(join(cfgDir, 'settings.json'), JSON.stringify({ queuedMessages: 'send-immediately' }));
      assert.equal(formatAgyInput('立即插队', { immediate: true }, env).submitKeys, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('extracts multiple queued USER_REQUEST blocks from a single agy USER_INPUT record', async () => {
    const combined =
      '<USER_REQUEST>\n第一条追问\n</USER_REQUEST>\n<ADDITIONAL_METADATA>t1</ADDITIONAL_METADATA>' +
      '<USER_REQUEST>\n第二条追问\n</USER_REQUEST>\n<ADDITIONAL_METADATA>t2</ADDITIONAL_METADATA>';
    assert.deepEqual(extractAgyUserRequests(combined), ['第一条追问', '第二条追问']);

    const entries = await parseAgyLines([
      JSON.stringify({
        step_index: 10,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: combined,
      }),
    ]);
    assert.equal(entries.length, 2);
    assert.equal(entries[0]?.role, 'user');
    assert.equal(entries[0]?.text, '第一条追问');
    assert.equal(entries[1]?.role, 'user');
    assert.equal(entries[1]?.text, '第二条追问');
  });

  it('extracts USER_REQUEST and reads truncated content from sibling transcript_full.jsonl', async () => {
    assert.equal(
      extractAgyUserRequest('<USER_REQUEST>\n帮我看下架构\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>'),
      '帮我看下架构',
    );

    const dir = mkdtempSync(join(tmpdir(), 'cd-agy-'));
    try {
      const compactPath = join(dir, 'transcript.jsonl');
      const fullPath = join(dir, 'transcript_full.jsonl');

      const compactLines = [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n检查接口\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          thinking: 'Running unit tests to verify endpoints.',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          content: 'Created At: 2026-12-02\nCommand exited with code 0\nCommand output:\npass 19',
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: '被截断的预览...',
          truncated_fields: ['content'],
        }),
      ];
      writeFileSync(compactPath, compactLines.join('\n') + '\n');
      writeFileSync(
        fullPath,
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: '这是从 transcript_full.jsonl 恢复出来的完整长回复！',
        }) + '\n',
      );

      const entries = await parseAgyLines(compactLines, compactPath);
      assert.equal(entries.length, 5);
      assert.equal(entries[0]?.role, 'user');
      assert.equal(entries[0]?.text, '检查接口');
      assert.equal(entries[1]?.role, 'thinking');
      assert.match(entries[1]?.text ?? '', /Running unit tests/);
      assert.equal(entries[2]?.role, 'tool');
      assert.equal(entries[2]?.toolLabel, 'run_command(npm test)');
      assert.equal(entries[3]?.role, 'tool_result');
      assert.equal(entries[3]?.isError, false);
      assert.match(entries[3]?.text ?? '', /exit 0/);
      assert.equal(entries[4]?.role, 'assistant');
      assert.equal(entries[4]?.isFinal, true);
      assert.equal(entries[4]?.text, '这是从 transcript_full.jsonl 恢复出来的完整长回复！');

      // ask_question 解析
      const qEntries = await parseAgyLines([
        JSON.stringify({
          step_index: 10,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: '请老大选一下方案：',
          tool_calls: [
            {
              name: 'ask_question',
              args: {
                questions: [
                  {
                    question: '想要哪些入口？',
                    is_multi_select: true,
                    options: ['方案 A', '方案 B'],
                  },
                ],
              },
            },
          ],
        }),
      ]);
      assert.equal(qEntries.length, 1);
      assert.equal(qEntries[0]?.role, 'question');
      assert.equal(qEntries[0]?.text, '请老大选一下方案：');
      assert.equal(qEntries[0]?.questions?.[0]?.multiSelect, true);
      assert.equal(qEntries[0]?.questions?.[0]?.options.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('installs and uninstalls agy hooks.json cleanly while preserving other named hooks', () => {
    const home = mkdtempSync(join(tmpdir(), 'cd-agy-hook-'));
    try {
      const hooksFile = join(home, '.gemini', 'config', 'hooks.json');
      mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
      writeFileSync(hooksFile, JSON.stringify({ 'my-lint': { enabled: true, Stop: [] } }));

      const env = { HOME: home };
      const [r1] = flattenHookReports(agyProvider.installHook({ hookScriptPath: '/repo/hooks/carbon-don-hook.sh', env }));
      assert.equal(r1?.action, 'updated');
      assert.ok(existsSync(hooksFile));

      const doc = JSON.parse(readFileSync(hooksFile, 'utf8'));
      assert.ok(doc['my-lint']);
      assert.ok(Array.isArray(doc['carbon-don'].Stop));
      assert.equal(doc['carbon-don'].PostToolUse[0].matcher, '*');

      const [r2] = flattenHookReports(agyProvider.uninstallHook({ hookScriptPath: '/repo/hooks/carbon-don-hook.sh', env }));
      assert.equal(r2?.action, 'removed');
      const docAfter = JSON.parse(readFileSync(hooksFile, 'utf8'));
      assert.ok(docAfter['my-lint']);
      assert.equal(docAfter['carbon-don'], undefined);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('parses and groups agy models output, detects active statusline, and builds switch commands', () => {
    const sampleOutput = [
      'Fetching available models...',
      '\r⠋ Fetching...\rgemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'gemini-4-neon-low              Gemini 4 Neon (Low)',
      'gemini-4-carbon-high\tGemini 4 Carbon (High)',
      'gemini-4-carbon-medium         Gemini 4 Carbon (Medium)',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    ].join('\n');

    const raw = parseAgyModelsOutput(sampleOutput);
    assert.equal(raw.length, 6);

    const families = groupAgyModels(raw);
    assert.equal(families.length, 3);
    assert.equal(families[0]?.label, 'Gemini 4 Neon');
    assert.deepEqual(families[0]?.efforts, ['low', 'high', 'xhigh']);
    assert.equal(families[2]?.label, 'Orchestrator (Neon)');
    assert.deepEqual(families[2]?.efforts, []);

    const screen = 'Gemini 4 Neon (XHigh) │ ctx ▒░░░░░░░ 2% (24k/1M)';
    const detected = detectAgyModelFromScreen(screen, raw, families);
    assert.equal(detected?.currentModelLabel, 'Gemini 4 Neon');
    assert.equal(detected?.currentEffort, 'xhigh');
    assert.equal(detected?.currentFamilyId, families[0]?.id);

    // 切到不支持 xhigh 的 Carbon 时自动落回 defaultEffort (high)
    assert.equal(
      buildAgySwitchModelCommand({ family: families[1]!, effort: 'xhigh' }),
      '/model gemini-4-carbon-high',
    );
    assert.equal(
      buildAgySwitchModelCommand({ family: families[1]!, effort: 'medium' }),
      '/model gemini-4-carbon-medium',
    );
    assert.equal(
      buildAgySwitchModelCommand({ family: families[2]!, effort: 'high' }),
      '/model gemini-pro-orchestrator-neon',
    );
    assert.equal(buildAgySwitchEffortCommand('xhigh'), '/effort xhigh');
    assert.equal(buildAgySwitchEffortCommand('turbo'), null);
  });

  it('detects Claude Code model and effort from statusline/settings and builds switch commands', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cd-claude-mod-'));
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(
        join(home, '.claude', 'settings.json'),
        JSON.stringify({
          effortLevel: 'xhigh',
          modelSettings: {
            'claude-opus-5-5': { effortLevel: 'high' },
            'claude-sonnet-5-5': { effortLevel: 'xhigh' },
          },
        }),
      );
      const env = { HOME: home };
      const state = await inspectClaudeModelState({
        paneId: '%9',
        screenTail: '  ~/code/elder | main | Opus 5.5/high | ctx 90%',
        env,
      });
      assert.equal(state.currentFamilyId, 'opus');
      assert.equal(state.currentModelLabel, 'Opus 5.5');
      assert.equal(state.currentEffort, 'high');
      assert.ok(state.models.some((m) => m.id === 'opus' && m.label === 'Claude Opus 5.5'));
      assert.equal(buildClaudeSwitchModelCommand({ family: state.models[1]! }), '/model sonnet');
      assert.equal(buildClaudeSwitchEffortCommand('xhigh'), '/effort xhigh');

      // 无 statusline 时回退 settings.json
      const fallback = detectClaudeModelFromScreen('plain screen', state.models);
      assert.equal(fallback, null);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
