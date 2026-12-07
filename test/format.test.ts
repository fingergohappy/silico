import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MessageFlags } from 'discord.js';
import { parseInterAgentTmuxSummary } from '../src/core/background.ts';
import {
  formatUsageCompact,
  formatUsageDetailLine,
  parseUsageFromScreen,
} from '../src/core/usage.ts';
import { resolveTmuxCwd, validateTmuxName } from '../src/infra/tmux.ts';
import { agyProvider } from '../src/providers/agy/index.ts';
import {
  buildAgentsPanel,
  buildDismissRow,
  buildKeysPanel,
  buildLiveControlsRow,
  buildLiveQueueOnlyRow,
  buildLiveQueueQuickRow,
  buildMemberControlPanel,
  buildModePanel,
  buildPeekPanel,
  buildPermissionPromptView,
  buildQueueEditModal,
  buildQueuePanel,
  buildQuestionFormModal,
  buildQuestionPromptView,
  buildTmuxNewSessionModal,
  buildTmuxNewWindowModal,
  buildTmuxPanel,
  buildTmuxRunModal,
  buildTmuxScreenPanel,
} from '../src/transports/discord/commands.ts';
import {
  cleanDiscordMarkdown,
  formatWebhookUsername,
  splitDiscordMessage,
} from '../src/transports/discord/format.ts';
import {
  formatSoloChannelName,
  formatSoloChannelTopic,
  formatSoloThreadName,
} from '../src/transports/discord/threads.ts';
import {
  buildPlainReplyChunks,
  extractMissingMentionPrefix,
  formatReplyQuoteBanner,
  resolveOutboundComponents,
  resolveWebhookIdentity,
  sendViaWebhook,
  shouldSendPlainTextReply,
} from '../src/transports/discord/webhook.ts';

describe('Discord Format', () => {
  it('sanitizes forbidden webhook username substrings and file:// markdown links', () => {
    assert.equal(formatWebhookUsername('🟠', 'discord-clyde-bot'), '🟠 dc-clyd-bot');
    assert.equal(
      cleanDiscordMarkdown('看下 [auth.ts](file:///home/dev/proj/auth.ts#L1-L10) 和 [图](file:///tmp/a.png)'),
      '看下 `auth.ts` 和 `图`',
    );
  });

  it('converts GFM tables and Discord-unsupported markdown cleanly while preserving code blocks', () => {
    // 1. 2 列表格（含转义 \|、行内代码 |、<br> 与 file:// 链接）
    const twoCol = [
      '| 文件 | 说明 |',
      '| --- | --- |',
      '| [hub.ts](file:///abs/hub.ts) | 处理 `a | b` 与 A\\|B<br>补充说明 |',
      '| `cli.ts` | 新增参数 |',
    ].join('\n');
    assert.equal(
      cleanDiscordMarkdown(twoCol),
      [
        '-# 文件 · 说明',
        '- **`hub.ts`**：处理 `a | b` 与 A|B / 补充说明',
        '- **`cli.ts`**：新增参数',
      ].join('\n'),
    );

    // 2. 紧凑 3 列表格（自动单行，避免双重加粗）
    const compactThreeCol = [
      '| 模块 | 状态 | 说明 |',
      '| :--- | :---: | ---: |',
      '| **`hub.ts`** | ✅ | 已修复 |',
      '| `cli.ts` | ⏳ | 待验证 |',
    ].join('\n');
    assert.equal(
      cleanDiscordMarkdown(compactThreeCol),
      [
        '- **`hub.ts`** — 状态：✅ · 说明：已修复',
        '- **`cli.ts`** — 状态：⏳ · 说明：待验证',
      ].join('\n'),
    );

    // 3. 宽 3 列表格（超 72 字符自动切为缩进子项）
    const wideThreeCol = [
      '| 能力 | Discord | 飞书 |',
      '|---|---|---|',
      '| 多马甲头像 | 支持 Webhook 每条消息独立更换头像和昵称，视觉辨识度高 | 单 Bot 固定头像，需要通过标题栏或独立小群来区分 |',
    ].join('\n');
    assert.equal(
      cleanDiscordMarkdown(wideThreeCol),
      [
        '- **多马甲头像**',
        '  - Discord：支持 Webhook 每条消息独立更换头像和昵称，视觉辨识度高',
        '  - 飞书：单 Bot 固定头像，需要通过标题栏或独立小群来区分',
      ].join('\n'),
    );

    // 4. #### 标题、分割线、任务复选框、<br> 与围栏代码块隔离
    const mixed = [
      '#### 详细清单',
      '---',
      '- [x] 表格转换',
      '- [ ] 待办事项<br>第二行',
      '保留行内代码 `<br>` 不误改',
      '```markdown',
      '#### 代码块内标题不动',
      '| A | B |',
      '|---|---|',
      '| 1 | 2 |',
      '---',
      '- [ ] [keep.ts](file:///abs/keep.ts)<br>',
      '```',
    ].join('\n');
    assert.equal(
      cleanDiscordMarkdown(mixed),
      [
        '**详细清单**',
        '──────────',
        '- ☑️ 表格转换',
        '- ☐ 待办事项\n第二行',
        '保留行内代码 `<br>` 不误改',
        '```markdown',
        '#### 代码块内标题不动',
        '| A | B |',
        '|---|---|',
        '| 1 | 2 |',
        '---',
        '- [ ] [keep.ts](file:///abs/keep.ts)<br>',
        '```',
      ].join('\n'),
    );
  });

  it('splits long fenced code blocks while keeping fences balanced', () => {
    const body = '```ts\n' + Array.from({ length: 40 }, (_, i) => `const line_${i} = "hello world";`).join('\n') + '\n```';
    const chunks = splitDiscordMessage(body, 300);
    assert.ok(chunks.length >= 3);
    for (const c of chunks) {
      assert.ok(c.length <= 300, `chunk length ${c.length} exceeded 300`);
      const fenceCount = (c.match(/```/g) ?? []).length;
      assert.equal(fenceCount % 2, 0, `unbalanced fence in chunk:\n${c}`);
    }
  });

  it('paginates peek context panel with unique button customIds across all pages', () => {
    const preview = {
      pane: {
        paneId: '%31',
        panePid: 100,
        paneTty: '/dev/pts/1',
        session: 'work',
        windowName: 'agy',
        display: 'work · agy · %31',
        cwd: '/home/dev',
        providerId: 'agy',
        providerLabel: 'agy',
        emoji: '🔵',
        alreadyJoined: false,
      },
      recentTurns: Array.from({ length: 14 }, (_, i) => ({
        role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
        text: `turn ${i + 1}`,
      })),
      screenTail: 'screen',
    };

    for (const page of [1, 2, 3]) {
      const panel = buildPeekPanel(preview, { view: 'turns', page });
      assert.ok(panel.embeds.length <= 10);
      const ids = panel.components.flatMap((row) =>
        row.components.map((c) => {
          const j = c.toJSON() as { custom_id?: string };
          return j.custom_id ?? '';
        }),
      );
      assert.equal(new Set(ids).size, ids.length, `duplicate customIds on page ${page}: ${ids}`);
    }
  });

  it('renders /agents panel with Components V2 inline action rows under Discord 40-component limit', () => {
    const panes = Array.from({ length: 24 }, (_, i) => ({
      paneId: `%${i + 1}`,
      panePid: 100 + i,
      paneTty: `/dev/pts/${i + 1}`,
      session: i < 8 ? 'work' : i < 16 ? 'review' : 'agents',
      windowName: `win-${i + 1}`,
      display: `sess · win-${i + 1} · %${i + 1}`,
      cwd: i === 0 ? '/home/dev' : `/home/dev/code/worktrees/review-task-${i + 1}`,
      providerId: i % 2 === 0 ? 'agy' : 'claude',
      providerLabel: i % 2 === 0 ? 'agy' : 'Claude Code',
      emoji: i % 2 === 0 ? '🔵' : '🟠',
      alreadyJoined: i === 0,
      memberId: i === 0 ? 'm_1' : undefined,
      memberAlias: i === 0 ? '阿强' : undefined,
      memberScope: i === 0 ? ('group' as const) : undefined,
    }));

    function walkComponents(nodes: unknown[]): { total: number; customIds: string[] } {
      let total = 0;
      const customIds: string[] = [];
      const visit = (node: unknown) => {
        if (!node || typeof node !== 'object') return;
        const obj = node as { custom_id?: string; components?: unknown[]; accessory?: unknown };
        total++;
        if (obj.custom_id) customIds.push(obj.custom_id);
        if (obj.accessory) visit(obj.accessory);
        if (Array.isArray(obj.components)) {
          for (const child of obj.components) visit(child);
        }
      };
      for (const n of nodes) visit(n);
      return { total, customIds };
    }

    const providerIcons = new Map([
      [
        'claude',
        {
          id: '111',
          name: 'cd_prov_claude_abc123',
          mention: '<:cd_prov_claude_abc123:111>',
          url: 'https://cdn.discordapp.com/emojis/111.png?size=128',
        },
      ],
      [
        'agy',
        {
          id: '222',
          name: 'cd_prov_agy_def456',
          mention: '<:cd_prov_agy_def456:222>',
          url: 'https://cdn.discordapp.com/emojis/222.png?size=128',
        },
      ],
    ]);

    for (const opts of [
      { filter: 'all', page: 1, providerIcons },
      { filter: 'all', page: 5, providerIcons },
      { filter: 's:agents', page: 1, providerIcons },
      { filter: 'joined', page: 1, providerIcons },
    ]) {
      const panel = buildAgentsPanel(panes, opts);
      assert.equal(panel.flags, MessageFlags.IsComponentsV2);
      assert.ok(panel.components.length <= 10);
      const json = panel.components.map((c) => c.toJSON());
      const serialized = JSON.stringify(json);
      if (opts.filter === 'all' && opts.page === 1) {
        assert.ok(serialized.includes('<:cd_prov_agy_def456:222>'));
        assert.ok(serialized.includes('<:cd_prov_claude_abc123:111>'));
        assert.ok(serialized.includes('"custom_id":"cd:peek:close"'));
        assert.ok(serialized.includes('"label":"关闭"'));
      }
      const { total, customIds } = walkComponents(json);
      assert.ok(total <= 40, `component count ${total} exceeded Discord 40 limit for ${JSON.stringify(opts)}`);
      assert.equal(new Set(customIds).size, customIds.length, `duplicate customIds: ${customIds}`);
      for (const id of customIds) {
        assert.ok(id.length <= 100, `customId too long (${id.length}): ${id}`);
      }
    }

    const modePanel = buildModePanel(
      [
        {
          id: 'm_1',
          alias: '阿强',
          providerId: 'agy',
          displayName: 'agy',
          emoji: '🔵',
          roleColor: 0x58a6ff,
          scope: 'group',
          notifyMode: 'reply',
          paneId: '%31',
          panePid: 100,
          paneTty: '/dev/pts/1',
          paneDisplay: 'work · don · %31',
          cwd: '/home/dev',
          joinedAt: new Date().toISOString(),
          lastActiveAt: new Date().toISOString(),
        },
        {
          id: 'm_2',
          alias: '小助手',
          providerId: 'claude',
          displayName: 'Claude Code',
          emoji: '🟠',
          roleColor: 0xfb6f5f,
          scope: 'solo',
          notifyMode: 'verbose',
          paneId: '%50',
          panePid: 101,
          paneTty: '/dev/pts/2',
          paneDisplay: 'review · claude · %50',
          cwd: '/home/dev/proj',
          joinedAt: new Date().toISOString(),
          lastActiveAt: new Date().toISOString(),
        },
      ],
      { providerIcons },
    );
    assert.equal(modePanel.flags, MessageFlags.IsComponentsV2);
    const modeJson = modePanel.components.map((c) => c.toJSON());
    const modeWalk = walkComponents(modeJson);
    assert.ok(modeWalk.total <= 40);
    assert.equal(new Set(modeWalk.customIds).size, modeWalk.customIds.length);
    const modeSerialized = JSON.stringify(modeJson);
    assert.ok(modeSerialized.includes('<:cd_prov_agy_def456:222>'));
    assert.ok(modeSerialized.includes('<:cd_prov_claude_abc123:111>'));
    assert.ok(modeSerialized.includes('cd:mode:set:m_1:verbose'));

    const keysPanel = buildKeysPanel(
      {
        member: {
          id: 'm_1',
          alias: '阿强',
          providerId: 'agy',
          displayName: 'agy',
          emoji: '🔵',
          roleColor: 0x58a6ff,
          scope: 'group',
          notifyMode: 'reply',
          paneId: '%31',
          panePid: 100,
          paneTty: '/dev/pts/1',
          paneDisplay: 'work · don · %31',
          cwd: '/home/dev',
          joinedAt: new Date().toISOString(),
          lastActiveAt: new Date().toISOString(),
        },
        shortcuts: agyProvider.shortcuts ?? [],
        screenTail: 'Select model:\n> gemini-3-pro\n  claude-opus',
        modelState: {
          currentModelLabel: 'Gemini 4 Neon',
          currentFamilyId: 'gemini-4-neon',
          currentEffort: 'xhigh',
          models: [
            {
              id: 'gemini-4-neon',
              label: 'Gemini 4 Neon',
              description: '档位：Low / Med / High / XHigh',
              efforts: ['low', 'medium', 'high', 'xhigh'],
              defaultEffort: 'high',
            },
            {
              id: 'claude-opus-5-5',
              label: 'Claude Opus 5.5',
              description: '档位：Low / Med / High',
              efforts: ['low', 'medium', 'high'],
              defaultEffort: 'high',
            },
          ],
          availableEfforts: ['low', 'medium', 'high', 'xhigh'],
          supportsModelSwitch: true,
          supportsEffortSwitch: true,
        },
      },
      {
        allMembers: [
          {
            id: 'm_1',
            alias: '阿强',
            providerId: 'agy',
            displayName: 'agy',
            emoji: '🔵',
            roleColor: 0x58a6ff,
            scope: 'group',
            notifyMode: 'verbose',
            paneId: '%31',
            panePid: 100,
            paneTty: '/dev/pts/1',
            paneDisplay: 'work · don · %31',
            cwd: '/home/dev',
            joinedAt: new Date().toISOString(),
            lastActiveAt: new Date().toISOString(),
          },
          {
            id: 'm_2',
            alias: '小助手',
            providerId: 'claude',
            displayName: 'Claude Code',
            emoji: '🟠',
            roleColor: 0xfb6f5f,
            scope: 'solo',
            notifyMode: 'verbose',
            paneId: '%50',
            panePid: 101,
            paneTty: '/dev/pts/2',
            paneDisplay: 'review · claude · %50',
            cwd: '/home/dev/proj',
            joinedAt: new Date().toISOString(),
            lastActiveAt: new Date().toISOString(),
          },
        ],
        providerIcons,
        statusNote: '⌨️ 刚刚发送：Alt+M',
      },
    );
    assert.equal(keysPanel.flags, MessageFlags.IsComponentsV2);
    const keysJson = keysPanel.components.map((c) => c.toJSON());
    const keysWalk = walkComponents(keysJson);
    assert.ok(keysWalk.total <= 40, `keys panel component count ${keysWalk.total} exceeded 40`);
    assert.equal(new Set(keysWalk.customIds).size, keysWalk.customIds.length);
    const keysSerialized = JSON.stringify(keysJson);
    assert.ok(keysSerialized.includes('cd:keys:model:m_1'));
    assert.ok(keysSerialized.includes('cd:keys:effort:m_1:xhigh'));
    assert.ok(keysSerialized.includes('cd:keys:send:m_1:alt_m'));
    assert.ok(keysSerialized.includes('cd:keys:custom:m_1'));
    assert.ok(keysSerialized.includes('cd:peek:close'));
    assert.ok(keysSerialized.includes('Gemini 4 Neon'));
    assert.ok(!keysSerialized.includes('```text'), 'keys panel should not dump raw tmux capture');

    // 响应消息顶部引用格式
    assert.equal(
      formatReplyQuoteBanner(
        { text: '帮我修一下登录\n顺便跑单测', source: 'discord', channelId: 'ch1', messageId: 'm9' },
        'g1',
      ),
      '> ↳ [响应消息](https://discord.com/channels/g1/ch1/m9)：帮我修一下登录 顺便跑单测',
    );
    assert.equal(
      formatReplyQuoteBanner({ text: '检查构建日志', source: 'terminal' }, 'g1'),
      '> 💻 终端提问：检查构建日志',
    );
    assert.equal(
      formatReplyQuoteBanner({ text: '选了方案 A', source: 'question' }, 'g1'),
      '> ❓ 选择回答：选了方案 A',
    );
    assert.equal(
      formatReplyQuoteBanner({ text: 'Background command "npm test" completed', source: 'background' }, 'g1'),
      '> ⚙️ 后台任务：Background command "npm test" completed',
    );

    const samplePrompt = {
      askId: 'q_abcd1234',
      status: 'pending' as const,
      selections: { 0: [0, 1] },
      questions: [
        {
          question: '想要哪些功能？',
          multiSelect: true,
          options: [
            { label: '(Recommended) 先帮我把 Claude Code 也接入（跑 setup --provider claude）' },
            { label: '选项 B' },
          ],
        },
        {
          question: '部署方式？',
          multiSelect: false,
          options: [{ label: '本机' }, { label: '云端' }],
        },
      ],
    };
    const qView = buildQuestionPromptView(
      {
        id: 'm_1',
        alias: '阿强',
        providerId: 'agy',
        displayName: 'agy',
        emoji: '🔵',
        roleColor: 0x58a6ff,
        scope: 'group',
        notifyMode: 'reply',
        paneId: '%31',
        panePid: 100,
        paneTty: '/dev/pts/1',
        paneDisplay: 'work · don · %31',
        cwd: '/home/dev',
        joinedAt: new Date().toISOString(),
        lastActiveAt: new Date().toISOString(),
      },
      samplePrompt,
      providerIcons,
    );
    assert.equal(qView.embeds.length, 1);
    // 卡片下方只挂 1 行按钮（[📝 选择并提交] [✏️ 自定义] [⏹️ 跳过]），选答案全部在原生 Modal 本地零延迟完成
    assert.equal(qView.components.length, 1);
    const qSerialized = JSON.stringify(qView.components.map((c) => c.toJSON()));
    assert.ok(qSerialized.includes('cd:ask:form:q_abcd1234'));
    assert.ok(qSerialized.includes('cd:ask:custom:q_abcd1234'));
    assert.ok(qSerialized.includes('cd:ask:cancel:q_abcd1234'));

    const qModal = buildQuestionFormModal(samplePrompt).toJSON();
    assert.equal(qModal.custom_id, 'cd:ask:fmodal:q_abcd1234');
    // 2 题下拉框 + 1 个可选补充说明 = 3 个 Label 组件（<= 5）
    assert.equal(qModal.components.length, 3);
    const qModalSerialized = JSON.stringify(qModal);
    assert.ok(qModalSerialized.includes('"custom_id":"q_0"'));
    assert.ok(qModalSerialized.includes('"custom_id":"q_1"'));
    assert.ok(qModalSerialized.includes('"custom_id":"note"'));
    assert.ok(qModalSerialized.includes('⭐ 1.'));
    assert.ok(qModalSerialized.includes('"description"'));
  });

  it('renders multi-node /agents and /peek panels with machine filters and collision-free paneRefs', () => {
    const clusterPanes = [
      {
        paneId: '%1',
        nodeId: undefined,
        nodeLabel: 'hub',
        panePid: 100,
        paneTty: '/dev/pts/1',
        session: 'work',
        windowName: 'api',
        display: 'work · api · %1',
        cwd: '/home/dev/api',
        providerId: 'agy',
        providerLabel: 'agy',
        emoji: '🔵',
        alreadyJoined: true,
        memberId: 'm_hub1',
        memberAlias: '阿强',
        memberScope: 'group' as const,
      },
      {
        paneId: '%1',
        nodeId: 'mbp',
        nodeLabel: 'mbp',
        panePid: 200,
        paneTty: '/dev/ttys001',
        session: 'work',
        windowName: 'ios',
        display: 'work · ios · %1',
        cwd: '/Users/dev/ios',
        providerId: 'agy',
        providerLabel: 'agy',
        emoji: '🔵',
        alreadyJoined: false,
      },
      {
        paneId: '%2',
        nodeId: 'mbp',
        nodeLabel: 'mbp',
        panePid: 201,
        paneTty: '/dev/ttys002',
        session: 'dev',
        windowName: 'cl',
        display: 'dev · cl · %2',
        cwd: '/Users/dev/web',
        providerId: 'claude',
        providerLabel: 'Claude Code',
        emoji: '🟠',
        alreadyJoined: false,
      },
    ];

    function countV2(nodes: unknown[]): { total: number; customIds: string[] } {
      let total = 0;
      const customIds: string[] = [];
      const visit = (node: unknown) => {
        if (!node || typeof node !== 'object') return;
        const obj = node as { custom_id?: string; components?: unknown[]; accessory?: unknown };
        total++;
        if (obj.custom_id) customIds.push(obj.custom_id);
        if (obj.accessory) visit(obj.accessory);
        if (Array.isArray(obj.components)) {
          for (const child of obj.components) visit(child);
        }
      };
      for (const n of nodes) visit(n);
      return { total, customIds };
    }

    for (const filter of ['all', 'local|all', 'mbp|all', 'mbp|s:work', 'mbp|s:dev', 's:mbp/work']) {
      const panel = buildAgentsPanel(clusterPanes, { filter, page: 1 });
      const json = panel.components.map((c) => c.toJSON());
      const serialized = JSON.stringify(json);
      const walked = countV2(json);
      assert.ok(walked.total <= 40, `cluster panel exceeded 40 components (${walked.total})`);
      assert.equal(new Set(walked.customIds).size, walked.customIds.length);
      assert.ok(serialized.includes('集群 Agent'));
      assert.ok(serialized.includes('"custom_id":"cd:agents:node:all"'));
      assert.ok(serialized.includes('"custom_id":"cd:agents:node:local"'));
      assert.ok(serialized.includes('"custom_id":"cd:agents:node:mbp"'));
      assert.ok(serialized.includes('"custom_id":"cd:agents:filter"'));
      if (filter === 'mbp|all') {
        // 切到 mbp 后，session 下拉框只展示 mbp 自己的 session（work / dev）
        assert.ok(serialized.includes('"value":"mbp|s:work"'));
        assert.ok(serialized.includes('"value":"mbp|s:dev"'));
        assert.ok(serialized.includes('cd:agents:peek:mbp@%1'));
        assert.ok(!serialized.includes('cd:agents:peek:%1'));
      }
      if (filter === 'mbp|s:dev') {
        assert.ok(serialized.includes('cd:agents:peek:mbp@%2'));
        assert.ok(!serialized.includes('cd:agents:peek:mbp@%1'));
      }
      if (filter === 'local|all') {
        assert.ok(serialized.includes('"value":"local|s:work"'));
        assert.ok(serialized.includes('cd:agents:peek:%1'));
        assert.ok(!serialized.includes('mbp@%1'));
      }
    }

    // 最坏组件数压测：3 台机器 + 4 台机器，每页 4 条全未入群（每条 3 按钮）+ 分页 5 按钮，必须 <= 40
    for (const remoteNames of [
      ['mbp', 'mini'],
      ['mbp', 'mini', 'vps'],
    ]) {
      const heavy = [
        ...Array.from({ length: 6 }, (_, i) => ({
          ...clusterPanes[0]!,
          paneId: `%${i + 1}`,
          alreadyJoined: false,
          memberId: undefined,
          memberAlias: undefined,
          memberScope: undefined,
        })),
        ...remoteNames.map((n, i) => ({
          ...clusterPanes[1]!,
          nodeId: n,
          nodeLabel: n,
          paneId: `%${20 + i}`,
        })),
      ];
      const panel = buildAgentsPanel(heavy, { filter: 'all', page: 1 });
      const walked = countV2(panel.components.map((c) => c.toJSON()));
      assert.ok(
        walked.total <= 40,
        `heavy cluster (${remoteNames.length + 1} nodes) exceeded 40 components: ${walked.total}`,
      );
      assert.equal(new Set(walked.customIds).size, walked.customIds.length);

      const panelCollab = buildAgentsPanel(heavy, {
        filter: 'all',
        page: 1,
        collabEnabled: true,
      });
      const walkedCollab = countV2(panelCollab.components.map((c) => c.toJSON()));
      assert.ok(
        walkedCollab.total <= 40,
        `heavy cluster with collabEnabled (${remoteNames.length + 1} nodes) exceeded 40 components: ${walkedCollab.total}`,
      );
      assert.equal(new Set(walkedCollab.customIds).size, walkedCollab.customIds.length);
      for (const id of walkedCollab.customIds) {
        assert.ok(id.length <= 100, `customId too long (${id.length}): ${id}`);
      }
      assert.ok(
        JSON.stringify(panelCollab.components.map((c) => c.toJSON())).includes(
          'cd:agents:join:collab:',
        ),
      );
    }

    const peek = buildPeekPanel(
      {
        pane: clusterPanes[1]!,
        recentTurns: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'hello' }],
        screenTail: 'ok',
      },
      { allPanes: clusterPanes },
    );
    const peekJson = JSON.stringify(peek.components.map((r) => r.toJSON()));
    assert.ok(peekJson.includes('cd:peek:join:group:mbp@%1'));
    assert.ok(peekJson.includes('"value":"%1"'));
    assert.ok(peekJson.includes('"value":"mbp@%1"'));

    // 独立单聊频道命名与 topic 格式
    assert.equal(
      formatSoloChannelName({ emoji: '🔵', alias: 'iOS App', nodeId: 'mbp' }),
      'mbp-ios-app-🔵',
    );
    assert.equal(
      formatSoloChannelName({ emoji: '🔵', alias: 'mbp-ios', nodeId: 'mbp' }),
      'mbp-ios-🔵',
    );
    assert.equal(formatSoloChannelName({ emoji: '🟠', alias: '小助手' }), '小助手-🟠');
    assert.equal(
      formatSoloChannelName({ emoji: '🟣', alias: 'sprint11' }, 'ffl'),
      'ffl-sprint11-🟣',
    );
    assert.equal(
      formatSoloChannelName({ emoji: '🟠', alias: '微信基米' }, 'ffl'),
      'ffl-微信基米-🟠',
    );
    assert.equal(
      formatSoloChannelName({ emoji: '🔵', alias: 'iOS App', nodeId: 'mbp' }, 'ffl'),
      'mbp-ios-app-🔵',
    );
    assert.equal(
      formatSoloChannelName({ emoji: '🔵', alias: 'ffl-app' }, 'ffl'),
      'ffl-app-🔵',
    );
    assert.equal(
      formatSoloThreadName({ emoji: '🟣', alias: 'sprint11' }, 'ffl'),
      'ffl · sprint11 🟣',
    );
    assert.equal(
      formatSoloThreadName({ emoji: '🔵', alias: 'ios', nodeId: 'mbp' }, 'ffl'),
      'mbp · ios 🔵',
    );
    assert.ok(
      formatSoloChannelTopic({
        displayName: 'agy',
        paneDisplay: 'mbp · backend · agy · %360',
        cwd: '/Users/dev/code/nas',
        task: '修构建',
      }).includes('mbp · backend · agy · %360'),
    );

    // /tmux 控制台、截屏卡片、弹窗与输入校验
    assert.equal(validateTmuxName(' dev-1 '), 'dev-1');
    assert.throws(() => validateTmuxName('bad:name'));
    assert.throws(() => validateTmuxName('bad.name'));
    assert.throws(() => validateTmuxName('   '));
    assert.ok(resolveTmuxCwd('~').length > 0);
    assert.throws(() => resolveTmuxCwd('/nonexistent-silico-path-xyz'));

    const tmuxPanes = [
      ...Array.from({ length: 6 }, (_, i) => ({
        paneId: `%${i + 1}`,
        nodeId: undefined,
        nodeLabel: 'hub',
        session: i < 3 ? 'work' : 'ops',
        window: i + 1,
        windowName: `w${i + 1}`,
        index: 0,
        fg: i % 2 === 0 ? 'zsh' : 'agy',
        cwd: '/home/dev/proj',
        display: `${i < 3 ? 'work' : 'ops'} · w${i + 1} · %${i + 1}`,
        alreadyJoined: i === 0,
        memberId: i === 0 ? 'm_1' : undefined,
        memberAlias: i === 0 ? '阿强' : undefined,
      })),
      {
        paneId: '%20',
        nodeId: 'mbp',
        nodeLabel: 'mbp',
        session: 'backend',
        window: 1,
        windowName: 'zsh',
        index: 0,
        fg: 'zsh',
        cwd: '/Users/dev/code/nas',
        display: 'backend · zsh · %20',
        alreadyJoined: false,
      },
    ];

    for (const nodeList of [
      [
        { nodeId: 'hub', online: true, local: true },
        { nodeId: 'mbp', online: true },
      ],
      [
        { nodeId: 'hub', online: true, local: true },
        { nodeId: 'mbp', online: true },
        { nodeId: 'mini', online: true },
      ],
      [
        { nodeId: 'hub', online: true, local: true },
        { nodeId: 'mbp', online: true },
        { nodeId: 'mini', online: true },
        { nodeId: 'vps', online: true },
      ],
    ]) {
      const panel = buildTmuxPanel(tmuxPanes, { nodes: nodeList, filter: 'local|all', page: 1 });
      const walked = countV2(panel.components.map((c) => c.toJSON()));
      assert.ok(
        walked.total <= 40,
        `/tmux panel (${nodeList.length} nodes) exceeded 40 components: ${walked.total}`,
      );
      assert.equal(new Set(walked.customIds).size, walked.customIds.length);
    }

    const mbpTmux = buildTmuxPanel(tmuxPanes, {
      nodes: [
        { nodeId: 'hub', online: true, local: true },
        { nodeId: 'mbp', online: true },
      ],
      filter: 'mbp|all',
      page: 1,
    });
    const mbpSerialized = JSON.stringify(mbpTmux.components.map((c) => c.toJSON()));
    assert.ok(mbpSerialized.includes('cd:tmux:scr:mbp@%20'));
    assert.ok(mbpSerialized.includes('cd:tmux:run:mbp@%20'));
    assert.ok(mbpSerialized.includes('cd:tmux:nsess:mbp'));
    assert.ok(mbpSerialized.includes('cd:tmux:nwin:mbp:backend'));

    const scr = buildTmuxScreenPanel(tmuxPanes[6]!, '$ echo hi\nhi', { statusNote: '✅ OK' });
    const scrSerialized = JSON.stringify(scr.components.map((r) => r.toJSON()));
    assert.ok(scrSerialized.includes('cd:tmux:sref:mbp@%20'));
    assert.ok(scrSerialized.includes('cd:tmux:ctrlc:mbp@%20'));
    assert.ok(scrSerialized.includes('cd:agents:join:solo:mbp@%20'));

    // 配置常用命令后：/tmux 面板在 1~4 节点下均严格 <= 40 V2 组件且渲染一键新开按钮
    const quick5 = [
      { label: 'agy', command: 'agy' },
      { label: 'cl', command: 'cl' },
      { label: 'clt', command: 'clt', emoji: '🟠' },
      { label: 'git status', command: 'git status' },
      { label: '拉代码', command: 'git pull && npm run build' },
    ];
    for (const nodeList of [
      [{ nodeId: 'hub', online: true, local: true }],
      [
        { nodeId: 'hub', online: true, local: true },
        { nodeId: 'mbp', online: true },
        { nodeId: 'mini', online: true },
      ],
      [
        { nodeId: 'hub', online: true, local: true },
        { nodeId: 'mbp', online: true },
        { nodeId: 'mini', online: true },
        { nodeId: 'vps', online: true },
      ],
    ]) {
      const qPanel = buildTmuxPanel(tmuxPanes, {
        nodes: nodeList,
        filter: 'local|all',
        page: 1,
        quickCommands: quick5,
      });
      const walked = countV2(qPanel.components.map((c) => c.toJSON()));
      assert.ok(
        walked.total <= 40,
        `/tmux panel with 5 quickCommands (${nodeList.length} nodes) exceeded 40 components: ${walked.total}`,
      );
      assert.equal(new Set(walked.customIds).size, walked.customIds.length);
      assert.ok(walked.customIds.some((id) => id.startsWith('cd:tmux:qnwin:0:local:')));
    }

    // 看屏面板配 8 条常用命令：前 5 条按钮行 + 第 6~8 条下拉菜单，总行数 <= 4
    const quick8 = [
      ...quick5,
      { label: 'test', command: 'npm test' },
      { label: 'build', command: 'npm run build' },
      { label: 'logs', command: 'journalctl --user -u silico -n 30' },
    ];
    const scrQuick = buildTmuxScreenPanel(tmuxPanes[6]!, '$ ', { quickCommands: quick8 });
    assert.ok(scrQuick.components.length <= 4);
    const scrQuickJson = JSON.stringify(scrQuick.components.map((r) => r.toJSON()));
    assert.ok(scrQuickJson.includes('cd:tmux:qrun:0:mbp@%20'));
    assert.ok(scrQuickJson.includes('cd:tmux:qrun:4:mbp@%20'));
    assert.ok(scrQuickJson.includes('cd:tmux:qsel:mbp@%20'));

    assert.equal(buildTmuxNewSessionModal('mbp', 'mbp').toJSON().custom_id, 'cd:tmux:nsessm:mbp');
    assert.equal(
      buildTmuxNewWindowModal('mbp', 'mbp', 'backend').toJSON().custom_id,
      'cd:tmux:nwinm:mbp',
    );
    assert.equal(buildTmuxRunModal('mbp@%20').toJSON().custom_id, 'cd:tmux:runm:mbp@%20');
  });

  it('renders live-card queue button and ephemeral queue management panel without any slash command', () => {
    const rowEmpty = buildLiveControlsRow('m_1', 0).toJSON();
    assert.equal(rowEmpty.components.length, 2);

    const rowWithQueue = buildLiveControlsRow('m_1', 2).toJSON();
    assert.equal(rowWithQueue.components.length, 3);
    assert.equal((rowWithQueue.components[2] as { custom_id?: string }).custom_id, 'cd:live:queue:m_1');

    const rowQueueOnly = buildLiveQueueOnlyRow('m_1', 2).toJSON();
    assert.equal(rowQueueOnly.components.length, 1);
    assert.equal((rowQueueOnly.components[0] as { custom_id?: string }).custom_id, 'cd:live:queue:m_1');

    const panel = buildQueuePanel(
      {
        member: {
          id: 'm_1',
          alias: '基米',
          providerId: 'agy',
          displayName: 'agy',
          emoji: '🔵',
          roleColor: 0x58a6ff,
          scope: 'group',
          notifyMode: 'verbose',
          paneId: '%31',
          panePid: 1001,
          paneTty: '/dev/pts/1',
          paneDisplay: 'dev:0.0',
          cwd: '/tmp',
          joinedAt: new Date().toISOString(),
          lastActiveAt: new Date().toISOString(),
        },
        activePrompt: { text: '先修登录接口', source: 'discord' },
        paused: false,
        items: [
          { id: 'q_1', text: '修完跑全量测试', channelId: 'ch_1', messageId: 'msg_1', createdAt: Date.now() - 12_000 },
          { id: 'q_2', text: '再看下拓扑图', channelId: 'ch_1', messageId: 'msg_2', createdAt: Date.now() - 4_000 },
        ],
      },
      { guildId: 'g_1' },
    );
    const desc = panel.embeds[0]?.toJSON().description ?? '';
    assert.match(desc, /先修登录接口/);
    assert.match(desc, /修完跑全量测试/);
    assert.match(desc, /再看下拓扑图/);
    assert.match(desc, /https:\/\/discord\.com\/channels\/g_1\/ch_1\/msg_1/);
    const serialized = JSON.stringify(panel.components.map((r) => r.toJSON()));
    assert.ok(serialized.includes('cd:q:send_enter:m_1:q_1'));
    assert.ok(serialized.includes('cd:q:send_now:m_1:q_1'));
    assert.ok(serialized.includes('Alt+M 立即发 #1'));
    assert.ok(serialized.includes('cd:q:clear:m_1'));
    assert.ok(serialized.includes('cd:q:edit:m_1:q_1'));
    assert.ok(serialized.includes('cd:q:edit:m_1:q_2'));
    assert.ok(serialized.includes('cd:q:cancel:m_1:q_1'));
    assert.ok(serialized.includes('cd:q:cancel:m_1:q_2'));
    assert.ok(serialized.includes('撤回 #1'));
    assert.ok(serialized.includes('cd:q:promote:m_1:q_2'));
    assert.ok(panel.components.length <= 4);

    // 实况卡快捷排队行：含 [✏️ 改 #1] 和 [↩️ 撤回 #1] 且不超过 5 个按钮
    const liveQuickAgy = buildLiveQueueQuickRow('m_1', 'agy').toJSON();
    assert.equal(liveQuickAgy.components.length, 4);
    const liveQuickAgyIds = liveQuickAgy.components.map((c) => ('custom_id' in c ? c.custom_id : ''));
    assert.ok(liveQuickAgyIds.includes('cd:live:qact:edit:m_1'));
    assert.ok(liveQuickAgyIds.includes('cd:live:qact:cancel:m_1'));

    const liveQuickClaude = buildLiveQueueQuickRow('m_cl_1', 'claude').toJSON();
    assert.equal(liveQuickClaude.components.length, 4);
    const liveQuickClaudeIds = liveQuickClaude.components.map((c) =>
      'custom_id' in c ? c.custom_id : '',
    );
    assert.ok(liveQuickClaudeIds.includes('cd:live:qact:edit:m_cl_1'));
    assert.ok(liveQuickClaudeIds.includes('cd:live:qact:cancel:m_cl_1'));

    const editModal = buildQueueEditModal('panel', 'm_1', 'q_1', '原排队内容', 1).toJSON();
    assert.equal(editModal.custom_id, 'cd:qm:panel:m_1:q_1');

    // Claude Code 队列面板：忙碌时显示 [⚡ 立即插队发 #1] + [⏹️ 打断并重发 #1]（无重复 send_enter / Alt+M）
    const claudeMember = {
      id: 'm_cl_1',
      alias: '克酱',
      providerId: 'claude',
      displayName: 'Claude Code',
      emoji: '🟠',
      roleColor: 0xfb6f5f,
      paneId: '%2',
      panePid: 2,
      paneTty: '/dev/pts/2',
      paneDisplay: 'work:0.1',
      cwd: '/tmp/a',
      scope: 'group' as const,
      roleId: 'r_cl',
      notifyMode: 'reply' as const,
      joinedAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    };
    const claudeBusyPanel = buildQueuePanel(
      {
        member: claudeMember,
        activePrompt: { text: '先修登录接口', source: 'discord' },
        paused: false,
        items: [{ id: 'cq_1', text: '改方案先别推', channelId: 'ch_1', messageId: 'msg_9', createdAt: Date.now() - 5_000 }],
      },
      { guildId: 'g_1' },
    );
    const claudeBusyJson = JSON.stringify(claudeBusyPanel.components.map((r) => r.toJSON()));
    assert.ok(claudeBusyJson.includes('cd:q:send_now:m_cl_1:cq_1'));
    assert.ok(claudeBusyJson.includes('立即插队发 #1'));
    assert.ok(claudeBusyJson.includes('cd:q:send_interrupt:m_cl_1:cq_1'));
    assert.ok(claudeBusyJson.includes('打断并重发 #1'));
    assert.ok(!claudeBusyJson.includes('cd:q:send_enter:'));
    assert.ok(!claudeBusyJson.includes('Alt+M'));

    // Claude Code 暂停态队列面板：不再展示多余的「打断并重发」按钮
    const claudePausedPanel = buildQueuePanel(
      {
        member: claudeMember,
        paused: true,
        items: [{ id: 'cq_1', text: '继续跑测试', channelId: 'ch_1', messageId: 'msg_10', createdAt: Date.now() - 5_000 }],
      },
      { guildId: 'g_1' },
    );
    const claudePausedJson = JSON.stringify(claudePausedPanel.components.map((r) => r.toJSON()));
    assert.ok(claudePausedJson.includes('cd:q:send_now:m_cl_1:cq_1'));
    assert.ok(claudePausedJson.includes('立即发送 #1'));
    assert.ok(!claudePausedJson.includes('cd:q:send_interrupt:'));
  });

  it('includes group <-> solo switch buttons in agents panel, peek panel, and dismiss row within Discord limits', () => {
    const joinedPanes = Array.from({ length: 4 }, (_, i) => ({
      nodeId: i < 2 ? undefined : 'mbp',
      nodeLabel: i < 2 ? 'ffl' : 'mbp',
      paneId: `%${10 + i}`,
      panePid: 200 + i,
      paneTty: `/dev/pts/${i}`,
      session: `session-long-${i}`,
      windowName: `win-${i}`,
      display: `session-long-${i}:0.${i}`,
      cwd: `/home/dev/proj-${i}`,
      providerId: i % 2 === 0 ? 'agy' : 'claude',
      providerLabel: i % 2 === 0 ? 'agy' : 'Claude Code',
      emoji: i % 2 === 0 ? '🔵' : '🟠',
      alreadyJoined: true,
      memberId: `m_join_${i}`,
      memberAlias: `小弟${i}`,
      memberScope: (i % 2 === 0 ? 'group' : 'solo') as 'group' | 'solo',
    }));

    const agPanel = buildAgentsPanel(joinedPanes, { filter: 'all', page: 1 });
    const agJson = agPanel.components.map((c) => c.toJSON());
    const agSerialized = JSON.stringify(agJson);
    assert.ok(agSerialized.includes('cd:ag:sc:s:m_join_0:1:all'));
    assert.ok(agSerialized.includes('cd:ag:sc:g:m_join_1:1:all'));

    const countNodes = (nodes: unknown[]): { total: number; customIds: string[] } => {
      let total = 0;
      const customIds: string[] = [];
      const visit = (n: unknown) => {
        if (!n || typeof n !== 'object') return;
        total++;
        const obj = n as Record<string, unknown>;
        if (typeof obj.custom_id === 'string') customIds.push(obj.custom_id);
        if (Array.isArray(obj.components)) {
          for (const child of obj.components) visit(child);
        }
      };
      for (const n of nodes) visit(n);
      return { total, customIds };
    };
    const agStats = countNodes(agJson);
    assert.ok(agStats.total <= 40, `agents panel component count ${agStats.total} > 40`);
    for (const id of agStats.customIds) {
      assert.ok(id.length <= 100, `customId too long (${id.length}): ${id}`);
    }

    const peek = buildPeekPanel(
      {
        pane: joinedPanes[0]!,
        recentTurns: [{ role: 'user', text: 'hi' }],
        screenTail: 'ready',
      },
      { view: 'screen' },
    );
    const peekActionRow = peek.components[0]?.toJSON() as { components?: { custom_id?: string }[] };
    assert.ok((peekActionRow.components?.length ?? 0) <= 5);
    assert.ok(
      peekActionRow.components?.some((b) => b.custom_id === 'cd:peek:sc:s:m_join_0:%10'),
    );

    const groupRow = buildDismissRow({
      id: 'm_g',
      alias: '阿强',
      providerId: 'agy',
      displayName: 'agy',
      emoji: '🔵',
      roleColor: 0x58a6ff,
      scope: 'group',
      notifyMode: 'verbose',
      paneId: '%1',
      panePid: 1,
      paneTty: '/dev/pts/1',
      paneDisplay: 'work:0.0',
      cwd: '/tmp',
      joinedAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    }).toJSON();
    assert.equal(groupRow.components.length, 2);
    assert.equal((groupRow.components[0] as { custom_id?: string }).custom_id, 'cd:scope:s:m_g');

    const soloRow = buildDismissRow({
      id: 'm_s',
      alias: '阿强',
      providerId: 'agy',
      displayName: 'agy',
      emoji: '🔵',
      roleColor: 0x58a6ff,
      scope: 'solo',
      notifyMode: 'verbose',
      paneId: '%1',
      panePid: 1,
      paneTty: '/dev/pts/1',
      paneDisplay: 'work:0.0',
      cwd: '/tmp',
      joinedAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    }).toJSON();
    assert.equal((soloRow.components[0] as { custom_id?: string }).custom_id, 'cd:scope:g:m_s');

    // 每条群聊小弟消息（reply/error/user_echo/live_controls）都带 [💬 转单聊] 按钮；system/clear 和单聊消息不带
    const grpMember = {
      id: 'm_g',
      alias: '阿强',
      providerId: 'agy',
      displayName: 'agy',
      emoji: '🔵',
      roleColor: 0x58a6ff,
      scope: 'group' as const,
      notifyMode: 'verbose' as const,
      paneId: '%1',
      panePid: 1,
      paneTty: '/dev/pts/1',
      paneDisplay: 'work:0.0',
      cwd: '/tmp',
      joinedAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    };
    const soloMember = { ...grpMember, id: 'm_s', scope: 'solo' as const, threadId: 'ch_solo' };

    for (const msg of [
      { text: '普通答复' },
      { style: 'error' as const, text: '报错' },
    ]) {
      const rows = resolveOutboundComponents(grpMember, msg);
      assert.ok(rows?.length === 1);
      const serialized = JSON.stringify(rows[0]!.toJSON());
      assert.ok(serialized.includes('cd:live:esc:m_g'), `expected esc button for ${JSON.stringify(msg)}`);
      assert.ok(serialized.includes('cd:live:keys:m_g'), `expected keys button for ${JSON.stringify(msg)}`);
      assert.ok(serialized.includes('cd:ctrl:open:m_g'), `expected control button for ${JSON.stringify(msg)}`);
    }
    assert.equal(resolveOutboundComponents(grpMember, { style: 'user_echo', text: '终端输入' }), undefined);

    // 实况进展卡有排队消息时，自动在第二行挂 [📥 输进终端 #1] 与 [⚡ Alt+M 立即发 #1]
    // 同时支持 watchToggle='expand'/'collapse'（且最多 5 个按钮不超 Discord 上限）
    const liveWithQueue = resolveOutboundComponents(grpMember, {
      style: 'tool',
      text: '实时进展',
      quickActions: 'live_controls',
      queuedCount: 1,
      watchToggle: 'expand',
    });
    assert.equal(liveWithQueue?.length, 2);
    const liveRow1Json = liveWithQueue![0]!.toJSON() as { components?: unknown[] };
    assert.ok((liveRow1Json.components?.length ?? 0) <= 5);
    const liveRow1 = JSON.stringify(liveRow1Json);
    assert.ok(liveRow1.includes('cd:ctrl:open:m_g'));
    assert.ok(liveRow1.includes('cd:live:watch:on:m_g'));
    assert.ok(liveRow1.includes('看过程'));
    assert.ok(liveRow1.includes('✋') && liveRow1.includes('🎛️'));
    assert.ok(!liveRow1.includes('⏹️') && !liveRow1.includes('🎮'));

    const liveExpanded = resolveOutboundComponents(grpMember, {
      style: 'tool',
      text: '实时进展（展开）',
      quickActions: 'live_controls',
      queuedCount: 0,
      watchToggle: 'collapse',
    });
    const liveExpandedRow1 = JSON.stringify(liveExpanded![0]!.toJSON());
    assert.ok(liveExpandedRow1.includes('cd:live:watch:off:m_g'));
    assert.ok(liveExpandedRow1.includes('收起'));

    const liveRow2 = JSON.stringify(liveWithQueue![1]!.toJSON());
    assert.ok(liveRow2.includes('cd:live:qact:send_enter:m_g'));
    assert.ok(liveRow2.includes('cd:live:qact:send_now:m_g'));
    assert.ok(liveRow2.includes('Alt+M 立即发 #1'));

    // Claude 实况进展卡有排队消息时，第二行挂 [⚡ 立即插队发 #1] 与 [✂️ 打断并重发 #1]
    const claudeGrpMember = { ...grpMember, id: 'm_c_g', providerId: 'claude', displayName: 'Claude Code' };
    const claudeLiveWithQueue = resolveOutboundComponents(claudeGrpMember, {
      style: 'tool',
      text: '实时进展',
      quickActions: 'live_controls',
      queuedCount: 1,
    });
    assert.equal(claudeLiveWithQueue?.length, 2);
    const claudeRow2 = JSON.stringify(claudeLiveWithQueue![1]!.toJSON());
    assert.ok(claudeRow2.includes('cd:live:qact:send_now:m_c_g'));
    assert.ok(claudeRow2.includes('立即插队发 #1'));
    assert.ok(claudeRow2.includes('cd:live:qact:send_interrupt:m_c_g'));
    assert.ok(claudeRow2.includes('打断并重发 #1'));
    assert.ok(claudeRow2.includes('✂️'));
    assert.ok(!claudeRow2.includes('cd:live:qact:send_enter:'));
    assert.ok(!claudeRow2.includes('⏹️'));

    const liveNoQueue = resolveOutboundComponents(grpMember, {
      style: 'tool',
      text: '实时进展',
      quickActions: 'live_controls',
      queuedCount: 0,
    });
    assert.equal(liveNoQueue?.length, 1);

    assert.equal(resolveOutboundComponents(grpMember, { style: 'system', text: '已退出' }), undefined);
    assert.equal(resolveOutboundComponents(grpMember, { text: '定格', quickActions: 'clear' }), undefined);
    const soloReplyRows = resolveOutboundComponents(soloMember, { text: '单聊答复' });
    assert.equal(soloReplyRows?.length, 1);
    const soloReplyStr = JSON.stringify(soloReplyRows![0]!.toJSON());
    assert.ok(soloReplyStr.includes('cd:live:esc:m_s'));
    assert.ok(soloReplyStr.includes('cd:live:keys:m_s'));
    assert.ok(soloReplyStr.includes('cd:ctrl:open:m_s'));
    const soloLive = resolveOutboundComponents(soloMember, {
      text: '单聊实况',
      quickActions: 'live_controls',
      queuedCount: 0,
    });
    assert.ok(soloLive?.length === 1);
    assert.ok(JSON.stringify(soloLive[0]!.toJSON()).includes('cd:ctrl:open:m_s'));

    // 启用议事厅（collabEnabled）后：事务所/单聊/议事厅消息统一收拢为「Esc 中断 + 遥控 + 控制」；控制菜单内收纳房间切换/回复模式/退场
    const collabMember = {
      ...grpMember,
      id: 'm_col',
      scope: 'collab' as const,
      collabChannelId: 'ch_collab',
    };
    const grpCollabRows = resolveOutboundComponents(grpMember, { text: '主群答复' }, undefined, {
      collabEnabled: true,
    });
    assert.equal(grpCollabRows?.length, 1);
    const grpCollabStr = JSON.stringify(grpCollabRows![0]!.toJSON());
    assert.ok(grpCollabStr.includes('cd:live:keys:m_g'));
    assert.ok(grpCollabStr.includes('cd:ctrl:open:m_g'));

    const soloCollabRows = resolveOutboundComponents(soloMember, { text: '单聊答复' }, undefined, {
      collabEnabled: true,
    });
    assert.equal(soloCollabRows?.length, 1);
    const soloCollabStr = JSON.stringify(soloCollabRows![0]!.toJSON());
    assert.ok(soloCollabStr.includes('cd:live:keys:m_s'));
    assert.ok(soloCollabStr.includes('cd:ctrl:open:m_s'));

    const collabReplyRows = resolveOutboundComponents(
      collabMember,
      { text: '议事厅答复' },
      undefined,
      { collabEnabled: true },
    );
    assert.equal(collabReplyRows?.length, 1);
    const collabReplyStr = JSON.stringify(collabReplyRows![0]!.toJSON());
    assert.ok(collabReplyStr.includes('cd:live:esc:m_col'));
    assert.ok(collabReplyStr.includes('cd:live:keys:m_col'));
    assert.ok(collabReplyStr.includes('cd:ctrl:open:m_col'));

    const soloLiveCollab = resolveOutboundComponents(
      soloMember,
      { text: '单聊实况', quickActions: 'live_controls', queuedCount: 1, watchToggle: 'expand' },
      undefined,
      { collabEnabled: true },
    );
    assert.equal(soloLiveCollab?.length, 2);
    const soloLiveRow1 = soloLiveCollab![0]!.toJSON() as { components?: unknown[] };
    assert.ok((soloLiveRow1.components?.length ?? 0) <= 5);
    assert.ok(JSON.stringify(soloLiveRow1).includes('cd:ctrl:open:m_s'));

    const collabLive = resolveOutboundComponents(
      collabMember,
      { text: '议事厅实况', quickActions: 'live_controls', queuedCount: 1, watchToggle: 'expand' },
      undefined,
      { collabEnabled: true },
    );
    assert.equal(collabLive?.length, 2);
    const collabLiveRow1 = collabLive![0]!.toJSON() as { components?: unknown[] };
    assert.ok((collabLiveRow1.components?.length ?? 0) <= 5);
    assert.ok(JSON.stringify(collabLiveRow1).includes('cd:ctrl:open:m_col'));

    // 来自单聊的议事厅小弟：消息卡片 & 实况卡统一带「Esc 中断 / 遥控 / 控制」，控制面板内支持退回单聊或退回事务所
    const collabFromSoloMember = {
      ...collabMember,
      id: 'm_col_s',
      returnScope: 'solo' as const,
    };
    const collabFromSoloReply = resolveOutboundComponents(
      collabFromSoloMember,
      { text: '议事厅答复' },
      undefined,
      { collabEnabled: true },
    );
    const collabFromSoloReplyStr = JSON.stringify(collabFromSoloReply![0]!.toJSON());
    assert.ok(collabFromSoloReplyStr.includes('cd:live:esc:m_col_s'));
    assert.ok(collabFromSoloReplyStr.includes('cd:live:keys:m_col_s'));
    assert.ok(collabFromSoloReplyStr.includes('cd:ctrl:open:m_col_s'));

    const collabFromSoloLive = resolveOutboundComponents(
      collabFromSoloMember,
      { text: '议事厅实况', quickActions: 'live_controls', queuedCount: 1, watchToggle: 'expand' },
      undefined,
      { collabEnabled: true },
    );
    assert.ok(JSON.stringify(collabFromSoloLive![0]!.toJSON()).includes('cd:ctrl:open:m_col_s'));

    // /agents 与 /peek 面板在 collabEnabled 下的议事厅进出按钮校验
    const mixedPanes = [
      { ...joinedPanes[0]!, memberId: 'm_g0', memberScope: 'group' as const },
      { ...joinedPanes[1]!, memberId: 'm_s1', memberScope: 'solo' as const },
      { ...joinedPanes[2]!, memberId: 'm_c2', memberScope: 'collab' as const },
      {
        ...joinedPanes[3]!,
        memberId: 'm_c3',
        memberScope: 'collab' as const,
        memberReturnScope: 'solo' as const,
      },
    ];
    const agCollabPanel = buildAgentsPanel(mixedPanes, {
      filter: 'all',
      page: 1,
      collabEnabled: true,
    });
    const agCollabJson = agCollabPanel.components.map((c) => c.toJSON());
    const agCollabStats = countNodes(agCollabJson);
    assert.ok(agCollabStats.total <= 40, `agents collab panel ${agCollabStats.total} > 40`);
    const agCollabStr = JSON.stringify(agCollabJson);
    assert.ok(agCollabStr.includes('cd:ag:sc:c:m_g0:1:all'));
    assert.ok(agCollabStr.includes('cd:ag:sc:c:m_s1:1:all'));
    assert.ok(agCollabStr.includes('cd:ag:sc:g:m_c2:1:all'));
    assert.ok(!agCollabStr.includes('cd:ag:sc:s:m_c2:1:all'));
    assert.ok(agCollabStr.includes('cd:agents:leave:m_c2:1:all'));

    const agCollabPage2 = buildAgentsPanel(mixedPanes, {
      filter: 'all',
      page: 2,
      collabEnabled: true,
    });
    const agCollabPage2Str = JSON.stringify(agCollabPage2.components.map((c) => c.toJSON()));
    assert.ok(agCollabPage2Str.includes('cd:ag:sc:s:m_c3:2:all'));
    assert.ok(agCollabPage2Str.includes('退回单聊'));

    const peekSoloCollab = buildPeekPanel(
      { pane: mixedPanes[1]!, recentTurns: [{ role: 'user', text: 'hi' }], screenTail: 'ready' },
      { view: 'screen', collabEnabled: true },
    );
    assert.ok(peekSoloCollab.components.length <= 5);
    for (const r of peekSoloCollab.components) {
      const rj = r.toJSON() as { components?: unknown[] };
      assert.ok((rj.components?.length ?? 0) <= 5);
    }
    assert.ok(
      JSON.stringify(peekSoloCollab.components.map((r) => r.toJSON())).includes(
        'cd:peek:sc:c:m_s1:',
      ),
    );

    const peekCollab = buildPeekPanel(
      { pane: mixedPanes[2]!, recentTurns: [{ role: 'user', text: 'hi' }], screenTail: 'ready' },
      { view: 'screen', collabEnabled: true },
    );
    const peekCollabStr = JSON.stringify(peekCollab.components.map((r) => r.toJSON()));
    assert.ok(peekCollabStr.includes('cd:peek:sc:g:m_c2:'));
    assert.ok(peekCollabStr.includes('cd:dismiss:m_c2'));

    const peekCollabFromSolo = buildPeekPanel(
      { pane: mixedPanes[3]!, recentTurns: [{ role: 'user', text: 'hi' }], screenTail: 'ready' },
      { view: 'screen', collabEnabled: true },
    );
    const peekCollabFromSoloStr = JSON.stringify(
      peekCollabFromSolo.components.map((r) => r.toJSON()),
    );
    assert.ok(peekCollabFromSoloStr.includes('cd:peek:sc:s:m_c3:'));
    assert.ok(peekCollabFromSoloStr.includes('退回单聊'));

    // user_echo 应使用老大的真实 Discord 头像与「⌨️ 昵称（终端）」身份，避免冒用小弟头像并与小弟回复粘连
    const echoWithOwner = resolveWebhookIdentity(
      soloMember,
      { style: 'user_echo', text: '终端输入' },
      { name: '老大', avatarUrl: 'https://cdn.discordapp.com/avatars/1/boss.png' },
    );
    assert.equal(echoWithOwner.avatarURL, 'https://cdn.discordapp.com/avatars/1/boss.png');
    assert.ok(echoWithOwner.username.includes('💻') && echoWithOwner.username.includes('老大（终端）'));
    assert.ok(!echoWithOwner.username.includes('⌨️'));
    assert.notEqual(
      echoWithOwner.username,
      resolveWebhookIdentity(soloMember, { style: 'reply', text: '答复' }).username,
    );

    const echoFallback = resolveWebhookIdentity(soloMember, { style: 'user_echo', text: '终端输入' });
    assert.equal(echoFallback.avatarURL, undefined);
    assert.ok(echoFallback.username.includes('我（终端）'));
  });

  it('parses agy & Claude statusline quota/context and renders compact & /keys detail lines', () => {
    const agyScreen = [
      '────────────────────────────────────',
      'Orchestrator (Neon) │ ctx ███░░░░░ 32% (330k/1M) │ 5h ████████ 97% (2h33m) │ week █████░░░ 68% (5d15h)',
    ].join('\n');
    const agyUsage = parseUsageFromScreen(agyScreen, 'agy');
    assert.deepEqual(agyUsage, {
      contextUsedPct: 32,
      contextTokens: '330k/1M',
      fiveHour: { remainingPct: 97, resetIn: '2h33m' },
      weekly: { remainingPct: 68, resetIn: '5d15h' },
    });
    assert.equal(formatUsageCompact(agyUsage), '🟢ctx 32% · 🟢5h剩97%(2h33m) · 🟢7d剩68%(5d15h)');
    assert.match(formatUsageDetailLine(agyUsage), /📊 额度：🟢 上下文 \*\*32%\*\* \(330k\/1M\)/);

    const claudeScreen =
      '  ~/code/repo | testing ?1 | Opus 5.5/high | ctx 68% | 5h 91%/2h27m | 7d 66%/4d3h | 5h@09:20';
    const claudeUsage = parseUsageFromScreen(claudeScreen, 'claude');
    assert.deepEqual(claudeUsage, {
      contextUsedPct: 32,
      fiveHour: { remainingPct: 91, resetIn: '2h27m' },
      weekly: { remainingPct: 66, resetIn: '4d3h' },
    });

    const claudePostCompact = '  ~/code/repo | main | Opus 5.5/high | ctx 100% | 7d 15%/3d7h';
    const postCompactUsage = parseUsageFromScreen(claudePostCompact, 'claude');
    assert.deepEqual(postCompactUsage, {
      contextUsedPct: 0,
      weekly: { remainingPct: 15, resetIn: '3d7h' },
    });
    assert.equal(formatUsageCompact(postCompactUsage), '🟢ctx 0% · 🔴7d剩15%(3d7h)');

    assert.equal(parseUsageFromScreen('just a normal shell prompt $ ', 'agy'), undefined);
    assert.equal(formatUsageCompact(undefined), '');

    const keysPanel = buildKeysPanel(
      {
        member: {
          id: 'm_k',
          alias: '基米',
          providerId: 'agy',
          displayName: 'agy',
          emoji: '🔵',
          roleColor: 0x58a6ff,
          scope: 'group',
          notifyMode: 'verbose',
          paneId: '%31',
          panePid: 1,
          paneTty: '/dev/pts/1',
          paneDisplay: 'work:0.0',
          cwd: '/tmp',
          joinedAt: new Date().toISOString(),
          lastActiveAt: new Date().toISOString(),
        },
        shortcuts: agyProvider.shortcuts ?? [],
        screenTail: agyScreen,
        usage: agyUsage,
      },
      { allMembers: [] },
    );
    const keysJson = JSON.stringify(keysPanel.components.map((c) => c.toJSON()));
    assert.ok(keysJson.includes('📊 额度：'));
    assert.ok(keysJson.includes('330k/1M'));
    assert.ok(keysJson.includes('97%'));
  });

  it('renders interactive permission prompt view for pending and frozen states', () => {
    const member = {
      id: 'm_p1',
      alias: 'review克酱',
      providerId: 'claude',
      displayName: 'Claude Code',
      emoji: '🍵',
      roleColor: 0xf47067,
      scope: 'solo' as const,
      notifyMode: 'reply' as const,
      paneId: '%50',
      panePid: 1,
      paneTty: '/dev/pts/50',
      paneDisplay: 'review · claude · %50',
      cwd: '/tmp',
      joinedAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    };

    const pendingView = buildPermissionPromptView(member, {
      permId: 'p_abc12345',
      memberId: member.id,
      summary: 'Claude needs your permission',
      screenTail: 'Do you want to run rm -rf $W?\n❯ 1. Yes\n  2. No',
      status: 'pending',
    });
    assert.equal(pendingView.embeds.length, 1);
    const pendingEmbed = pendingView.embeds[0]!.toJSON();
    assert.equal(pendingEmbed.author?.name, '🔐 需要授权');
    assert.match(pendingEmbed.description ?? '', /```text[\s\S]*rm -rf \$W[\s\S]*```/);
    assert.equal(pendingView.components.length, 1);
    const btnJson = JSON.stringify(pendingView.components[0]!.toJSON());
    assert.ok(btnJson.includes('cd:perm:allow:p_abc12345'));
    assert.ok(btnJson.includes('cd:perm:deny:p_abc12345'));
    assert.ok(btnJson.includes('cd:perm:refresh:p_abc12345'));
    assert.ok(btnJson.includes('cd:live:keys:m_p1'));

    for (const [status, expectedTitle] of [
      ['approved', '✅ 已允许授权'],
      ['denied', '❌ 已拒绝授权'],
      ['resolved_terminal', '✅ 授权已处理'],
    ] as const) {
      const frozen = buildPermissionPromptView(member, {
        permId: 'p_abc12345',
        memberId: member.id,
        summary: 'Claude needs your permission',
        status,
        resolutionText: `done:${status}`,
      });
      assert.equal(frozen.components.length, 0, `${status} should remove all buttons`);
      assert.equal(frozen.embeds[0]!.toJSON().author?.name, expectedTitle);
    }
  });

  it('renders control menu panel and /keys panel with agent slash commands under Discord 40-node V2 limit', () => {
    const countV2Nodes = (nodes: unknown[]): number => {
      let total = 0;
      const walk = (n: unknown) => {
        if (!n || typeof n !== 'object') return;
        total++;
        const kids = (n as { components?: unknown[] }).components;
        if (Array.isArray(kids)) for (const k of kids) walk(k);
      };
      for (const n of nodes) walk(n);
      return total;
    };
    const member = {
      id: 'm_ctrl',
      alias: 'review克酱',
      providerId: 'claude',
      displayName: 'Claude Code',
      emoji: '🍵',
      roleColor: 0xf47067,
      scope: 'solo' as const,
      notifyMode: 'reply' as const,
      paneId: '%50',
      panePid: 1,
      paneTty: '/dev/pts/50',
      paneDisplay: 'review · claude · %50',
      cwd: '/tmp',
      joinedAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    };

    const ctrlSolo = buildMemberControlPanel(member, { collabEnabled: true });
    assert.equal(ctrlSolo.flags, MessageFlags.IsComponentsV2);
    const ctrlSoloJson = ctrlSolo.components.map((c) => c.toJSON());
    assert.ok(countV2Nodes(ctrlSoloJson) <= 40);
    const ctrlSoloStr = JSON.stringify(ctrlSoloJson);
    assert.ok(ctrlSoloStr.includes('cd:scope:g:m_ctrl'));
    assert.ok(ctrlSoloStr.includes('cd:scope:c:m_ctrl'));
    assert.ok(ctrlSoloStr.includes('cd:ctrl:msel:m_ctrl'));
    assert.ok(ctrlSoloStr.includes('回复模式切换'));
    assert.ok(ctrlSoloStr.includes('"value":"verbose"'));
    assert.ok(ctrlSoloStr.includes('"value":"reply"'));
    assert.ok(ctrlSoloStr.includes('"value":"quiet"'));
    assert.ok(!ctrlSoloStr.includes('cd:live:keys:m_ctrl'), 'control panel should not duplicate 遥控 button');
    assert.ok(ctrlSoloStr.includes('cd:dismiss:m_ctrl'));

    const ctrlGroup = buildMemberControlPanel({ ...member, scope: 'group' }, { collabEnabled: true });
    const ctrlGroupStr = JSON.stringify(ctrlGroup.components.map((c) => c.toJSON()));
    assert.ok(ctrlGroupStr.includes('cd:scope:s:m_ctrl'));
    assert.ok(ctrlGroupStr.includes('cd:scope:c:m_ctrl'));

    const ctrlCollab = buildMemberControlPanel({ ...member, scope: 'collab' }, { collabEnabled: true });
    const ctrlCollabJson = ctrlCollab.components.map((c) => c.toJSON());
    assert.ok(countV2Nodes(ctrlCollabJson) <= 40);
    const ctrlCollabStr = JSON.stringify(ctrlCollabJson);
    assert.ok(ctrlCollabStr.includes('cd:scope:g:m_ctrl'));
    assert.ok(ctrlCollabStr.includes('退回事务所'));
    assert.ok(ctrlCollabStr.includes('cd:scope:s:m_ctrl'));
    assert.ok(ctrlCollabStr.includes('转单聊'));
    assert.ok(ctrlCollabStr.includes('cd:ctrl:msel:m_ctrl'));
    assert.ok(ctrlCollabStr.includes('cd:dismiss:m_ctrl'));

    const ctrlCollabFromSolo = buildMemberControlPanel(
      { ...member, scope: 'collab', returnScope: 'solo' },
      { collabEnabled: true },
    );
    const ctrlCollabFromSoloStr = JSON.stringify(ctrlCollabFromSolo.components.map((c) => c.toJSON()));
    assert.ok(ctrlCollabFromSoloStr.includes('cd:scope:s:m_ctrl'));
    assert.ok(ctrlCollabFromSoloStr.includes('退回单聊'));
    assert.ok(ctrlCollabFromSoloStr.includes('cd:scope:g:m_ctrl'));
    assert.ok(ctrlCollabFromSoloStr.includes('退回事务所'));

    const keysPanel = buildKeysPanel(
      {
        member,
        shortcuts: agyProvider.shortcuts ?? [],
        slashCommands: [
          { command: '/compact', emoji: '🗜️', description: '压缩上下文', source: 'builtin' },
          { command: '/clear', emoji: '🧹', description: '清空会话', source: 'builtin' },
          { command: '/ship-pr', label: '发PR', source: 'user' },
        ],
        screenTail: '',
        modelState: {
          currentModelLabel: 'Opus 5.5',
          currentFamilyId: 'opus',
          currentEffort: 'high',
          models: [{ id: 'opus', label: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }],
          availableEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          supportsModelSwitch: true,
          supportsEffortSwitch: true,
        },
      },
      { allMembers: [member, { ...member, id: 'm_2', alias: '另一个' }] },
    );
    const keysJson = keysPanel.components.map((c) => c.toJSON());
    const totalNodes = countV2Nodes(keysJson);
    assert.ok(totalNodes <= 40, `/keys panel V2 nodes ${totalNodes} exceeded 40`);
    const keysStr = JSON.stringify(keysJson);
    assert.ok(keysStr.includes('cd:keys:switch'));
    assert.ok(keysStr.includes('cd:keys:scr:m_ctrl:1'));
    assert.ok(keysStr.includes('cd:keys:cmd:m_ctrl'));
    assert.ok(keysStr.includes('cd:keys:cmdc:m_ctrl'));
    assert.ok(keysStr.includes('/compact'));
    assert.ok(keysStr.includes('发PR (/ship-pr)'));

    const keysWithLiveScreen = buildKeysPanel(
      {
        member,
        shortcuts: agyProvider.shortcuts ?? [],
        slashCommands: [
          { command: '/compact', emoji: '🗜️', description: '压缩上下文', source: 'builtin' },
        ],
        screenTail: '✻ Compacting conversation...\n❯ ',
        modelState: {
          currentModelLabel: 'Opus 5.5',
          currentFamilyId: 'opus',
          currentEffort: 'high',
          models: [{ id: 'opus', label: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }],
          availableEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          supportsModelSwitch: true,
          supportsEffortSwitch: true,
        },
      },
      {
        allMembers: [member, { ...member, id: 'm_2', alias: '另一个' }],
        showScreen: true,
        liveAutoRefresh: true,
        hideMemberSwitcher: true,
      },
    );
    const liveKeysJson = keysWithLiveScreen.components.map((c) => c.toJSON());
    const liveNodes = countV2Nodes(liveKeysJson);
    assert.ok(liveNodes <= 40, `/keys live-screen panel V2 nodes ${liveNodes} exceeded 40`);
    const liveKeysStr = JSON.stringify(liveKeysJson);
    assert.ok(!liveKeysStr.includes('cd:keys:switch'), 'bound remote panel should hide agent switcher');
    assert.ok(liveKeysStr.includes('cd:keys:scr:m_ctrl:0'));
    assert.ok(liveKeysStr.includes('cd:keys:cmd:m_ctrl'));
    assert.ok(liveKeysStr.includes('cd:keys:model:m_ctrl'));
    assert.ok(liveKeysStr.includes('Compacting conversation'));
    assert.ok(liveKeysStr.includes('自动刷新中'));
  });

  it('sends normal final replies as copyable plain text while keeping status/tool cards as embeds', async () => {
    assert.equal(shouldSendPlainTextReply({ text: 'ok' }), true);
    assert.equal(shouldSendPlainTextReply({ style: 'reply', text: 'ok' }), true);
    assert.equal(shouldSendPlainTextReply({ style: 'reply', title: '📜 最近历史', text: 'ok' }), false);
    assert.equal(shouldSendPlainTextReply({ style: 'tool', text: 'Read file' }), false);
    assert.equal(shouldSendPlainTextReply({ style: 'system', text: 'joined' }), false);
    assert.equal(shouldSendPlainTextReply({ style: 'error', text: 'boom' }), false);
    assert.equal(shouldSendPlainTextReply({ style: 'user_echo', text: 'hi' }), false);
    assert.equal(shouldSendPlainTextReply({ text: 'live', quickActions: 'live_controls' }), false);
    assert.equal(shouldSendPlainTextReply({ text: 'warn', accentColor: 0xf0b132 }), false);

    assert.equal(extractMissingMentionPrefix('<@u_bot> 已完成检查', '已完成检查'), '<@u_bot>');
    assert.equal(extractMissingMentionPrefix('<@&r_be>', '请 <@&r_be> 看下'), '');
    assert.equal(
      extractMissingMentionPrefix('<@u_sam> <@&r_be> 摘要', '请 <@&r_be> 确认'),
      '<@u_sam>',
    );

    const member = {
      id: 'm_plain',
      alias: '管家基米',
      providerId: 'agy',
      displayName: 'agy',
      emoji: '🎧',
      roleColor: 0x58a6ff,
      scope: 'solo' as const,
      notifyMode: 'reply' as const,
      paneId: '%31',
      panePid: 1,
      paneTty: '/dev/pts/31',
      paneDisplay: 'wechat · silico · %31',
      cwd: '/tmp',
      joinedAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    };

    const single = buildPlainReplyChunks(
      member,
      {
        style: 'reply',
        text: '已经改好了！',
        mentionContent: '<@u_sam> 已经改好了！',
        replyTo: { text: '按第一种改下', source: 'discord', channelId: 'c1', messageId: 'm1' },
        usage: { contextUsedPct: 2 },
      },
      '已经改好了！',
      'g1',
    );
    assert.equal(single.length, 1);
    assert.ok(single[0]!.startsWith('<@u_sam>\n> ↳ [响应消息](https://discord.com/channels/g1/c1/m1)：按第一种改下\n\n已经改好了！'));
    assert.ok(single[0]!.endsWith('\n-# 管家基米 (agy) · 🟢ctx 2%'));
    assert.ok(single[0]!.length <= 2000);

    // 临界长度：正文约 1960 字，加上 header + footer 超过 2000 时应自动拆片且每片 <= 2000
    const borderlineText = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 行：${'测'.repeat(42)}`).join('\n');
    const borderlineChunks = buildPlainReplyChunks(
      member,
      {
        style: 'reply',
        text: borderlineText,
        replyTo: { text: '请详细输出检查结果', source: 'discord', channelId: 'c1', messageId: 'm1' },
        usage: { contextUsedPct: 12 },
      },
      borderlineText,
      'g1',
    );
    assert.ok(borderlineChunks.length >= 2);
    for (const c of borderlineChunks) {
      assert.ok(c.length <= 2000, `plain chunk length ${c.length} exceeded 2000`);
    }
    assert.ok(borderlineChunks[0]!.includes('1/'));
    assert.ok(borderlineChunks[borderlineChunks.length - 1]!.includes('管家基米 (agy)'));

    // sendViaWebhook: 普通 reply 走纯文本 + SuppressEmbeds + 禁 parse；tool/error 保留 Embed
    const sentPayloads: Record<string, unknown>[] = [];
    const fakeWebhook = {
      async send(payload: Record<string, unknown>) {
        sentPayloads.push(payload);
        return { id: `msg_${sentPayloads.length}` };
      },
    } as unknown as Parameters<typeof sendViaWebhook>[0];

    await sendViaWebhook(
      fakeWebhook,
      member,
      {
        style: 'reply',
        text: '测试回复 https://github.com/fingergohappy/silico @everyone',
        mentionContent: '<@u_sam> 测试回复',
        allowedMentionIds: { users: ['u_sam'], roles: [] },
      },
      undefined,
      undefined,
      'g1',
    );
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0]!.embeds, undefined);
    assert.equal(sentPayloads[0]!.flags, MessageFlags.SuppressEmbeds);
    assert.deepEqual(sentPayloads[0]!.allowedMentions, {
      parse: [],
      roles: [],
      users: ['u_sam'],
    });
    assert.match(String(sentPayloads[0]!.content), /^<@u_sam>\n测试回复 https:\/\/github\.com/);
    assert.ok(Array.isArray(sentPayloads[0]!.components) && sentPayloads[0]!.components.length === 1);

    await sendViaWebhook(
      fakeWebhook,
      member,
      { style: 'tool', text: 'Read `src/cli.ts`' },
      undefined,
      undefined,
      'g1',
    );
    assert.equal(sentPayloads.length, 2);
    assert.equal(sentPayloads[1]!.content, undefined);
    assert.ok(Array.isArray(sentPayloads[1]!.embeds) && sentPayloads[1]!.embeds.length === 1);
  });

  it('parses two-line agy status bar with ctx + model-aware gemini/3p quotas', () => {
    const geminiTwoLine = [
      '● Explored 1 file (claude-compat.test.ts)',
      '讨论了 Claude 和 GPT 的对比',
      '────────────────────────────────────',
      '[Google AI Ultra] │ ● Gemini 4 Neon (High) │ ctx ████░░░░░░ 40% │ auto │ artifacts:6',
      'Quota: 3p-5h 100% │ 3p-weekly 100% │ gemini-5h 99% (2h46m) │ gemini-weekly 38% (4d4h)',
    ].join('\n');
    const geminiUsage = parseUsageFromScreen(geminiTwoLine, 'agy');
    assert.deepEqual(geminiUsage, {
      contextUsedPct: 40,
      fiveHour: { remainingPct: 99, resetIn: '2h46m' },
      weekly: { remainingPct: 38, resetIn: '4d4h' },
    });
    assert.equal(formatUsageCompact(geminiUsage), '🟢ctx 40% · 🟢5h剩99%(2h46m) · 🟡7d剩38%(4d4h)');

    const claudeOnAgyTwoLine = [
      '────────────────────────────────────',
      '[Google AI Ultra] │ ● Claude Opus 4.6 (Thinking) │ ctx ███████░░░ 72% │ auto │ artifacts:2',
      'Quota: 3p-5h 82% (1h15m) │ 3p-weekly 61% (3d2h) │ gemini-5h 100% │ gemini-weekly 95% (5d1h)',
    ].join('\n');
    assert.deepEqual(parseUsageFromScreen(claudeOnAgyTwoLine, 'agy'), {
      contextUsedPct: 72,
      fiveHour: { remainingPct: 82, resetIn: '1h15m' },
      weekly: { remainingPct: 61, resetIn: '3d2h' },
    });

    const gptOnAgyTwoLine = [
      '[Google AI Ultra] │ ● GPT-5.2 (High) │ ctx ██░░░░░░░░ 22% │ auto',
      'Quota: 3p-5h 70% (4h10m) │ 3p-weekly 45% (2d8h) │ gemini-5h 99% (2h46m) │ gemini-weekly 38% (4d4h)',
    ].join('\n');
    assert.deepEqual(parseUsageFromScreen(gptOnAgyTwoLine, 'agy'), {
      contextUsedPct: 22,
      fiveHour: { remainingPct: 70, resetIn: '4h10m' },
      weekly: { remainingPct: 45, resetIn: '2d8h' },
    });

    const defaultNoModelTwoLine = [
      'ctx ███░░░░░░░ 30% │ auto',
      'Quota: 3p-5h 100% │ 3p-weekly 100% │ gemini-5h 88% (3h20m) │ gemini-weekly 54% (4d1h)',
    ].join('\n');
    assert.deepEqual(parseUsageFromScreen(defaultNoModelTwoLine, 'agy'), {
      contextUsedPct: 30,
      fiveHour: { remainingPct: 88, resetIn: '3h20m' },
      weekly: { remainingPct: 54, resetIn: '4d1h' },
    });

    const singlePrefixedQuota = [
      '[Google AI Ultra] │ ● Gemini 4 Neon (High) │ ctx █░░░░░░░░░ 12%',
      'Quota: 3p-5h 91% (2h05m) │ 3p-weekly 77% (6d1h)',
    ].join('\n');
    assert.deepEqual(parseUsageFromScreen(singlePrefixedQuota, 'agy'), {
      contextUsedPct: 12,
      fiveHour: { remainingPct: 91, resetIn: '2h05m' },
      weekly: { remainingPct: 77, resetIn: '6d1h' },
    });
  });

  it('auto-adapts used vs remaining polarity across explicit cues, ANSI colors, and soft hints', () => {
    // 1. 显式语义词（used / 已用 / (used) / left / 剩），不把 (used)/(left) 误判为 resetIn 或 tokens
    const explicitUsed =
      'Opus 5.5 | ctx 39% used | 5h 4% used (2h10m) | 7d 5% (used)';
    const u1 = parseUsageFromScreen(explicitUsed, 'claude');
    assert.deepEqual(u1, {
      contextUsedPct: 39,
      fiveHour: { remainingPct: 96, resetIn: '2h10m' },
      weekly: { remainingPct: 95 },
    });
    assert.equal(formatUsageCompact(u1), '🟢ctx 39% · 🟢5h剩96%(2h10m) · 🟢7d剩95%');

    const explicitZh = 'Opus 5.5 | ctx已用39% | 5h已用4% | 7d剩95%';
    assert.deepEqual(parseUsageFromScreen(explicitZh, 'claude'), {
      contextUsedPct: 39,
      fiveHour: { remainingPct: 96 },
      weekly: { remainingPct: 95 },
    });

    const explicitLeft = 'Opus 5.5 | ctx 61% (left) | 5h 96% left | 7d 95% (rem)';
    assert.deepEqual(parseUsageFromScreen(explicitLeft, 'claude'), {
      contextUsedPct: 39,
      fiveHour: { remainingPct: 96 },
      weekly: { remainingPct: 95 },
    });

    // 2. ANSI 交通灯颜色推断：绿色低数值 => 已用%（Sam 风格）；红色高数值 + 黄色同屏联动 => 已用%
    const samGreenAnsi =
      '  ~/ibnk | Opus 5.5 | \x1b[32mctx 39%\x1b[0m | \x1b[32m5h 4%\x1b[0m | \x1b[38;2;80;250;123m7d 5%\x1b[0m';
    const uSam = parseUsageFromScreen(samGreenAnsi, 'claude', {
      ctxPolarity: 'used',
      quotaPolarity: 'used',
    });
    assert.deepEqual(uSam, {
      contextUsedPct: 39,
      fiveHour: { remainingPct: 96 },
      weekly: { remainingPct: 95 },
    });
    assert.equal(formatUsageCompact(uSam), '🟢ctx 39% · 🟢5h剩96% · 🟢7d剩95%');

    // 即使不传 opts，仅凭绿色 5h 4% / 7d 5% 也能自动判为 used -> 剩 96% / 95%
    const samColorOnly = '  ~/ibnk | \x1b[32mctx 25%\x1b[0m | \x1b[32m5h 4%\x1b[0m | \x1b[38;5;46m7d 5%\x1b[0m';
    assert.deepEqual(parseUsageFromScreen(samColorOnly, 'claude'), {
      contextUsedPct: 25,
      fiveHour: { remainingPct: 96 },
      weekly: { remainingPct: 95 },
    });

    // 同屏联动：5h 88% 红色（已用%）带动中间区间黄色 7d 52% 也按已用% 换算
    const siblingUsed = '  ~/ibnk | \x1b[31m5h 88%\x1b[0m | \x1b[33m7d 52%\x1b[0m';
    assert.deepEqual(parseUsageFromScreen(siblingUsed, 'claude'), {
      fiveHour: { remainingPct: 12 },
      weekly: { remainingPct: 48 },
    });

    // 3. 老大风格（剩余% + 绿高/红低 ANSI 颜色）
    const fingerAnsi =
      '  ~/code/repo | \x1b[32mctx 68%\x1b[0m | \x1b[32m5h 91%\x1b[90m/2h27m\x1b[0m | \x1b[31m7d 15%\x1b[90m/3d7h\x1b[0m';
    assert.deepEqual(parseUsageFromScreen(fingerAnsi, 'claude'), {
      contextUsedPct: 32,
      fiveHour: { remainingPct: 91, resetIn: '2h27m' },
      weekly: { remainingPct: 15, resetIn: '3d7h' },
    });

    // 4. 纯无色裸数字 + 软提示 opts（如脚本嗅探或第三方 statusline 工具）
    const plainUsed = '  ~/ibnk | Opus 5.5 | ctx 39% | 5h 4% | 7d 5%';
    assert.deepEqual(
      parseUsageFromScreen(plainUsed, 'claude', { ctxPolarity: 'used', quotaPolarity: 'used' }),
      {
        contextUsedPct: 39,
        fiveHour: { remainingPct: 96 },
        weekly: { remainingPct: 95 },
      },
    );

    // 5. agy 不受 ANSI 颜色猜测影响（仅按显式词翻转）
    const agyGreenLow = 'ctx 20% │ \x1b[32m5h 15% (1h)\x1b[0m │ \x1b[32mweek 10% (2d)\x1b[0m';
    assert.deepEqual(parseUsageFromScreen(agyGreenLow, 'agy'), {
      contextUsedPct: 20,
      fiveHour: { remainingPct: 15, resetIn: '1h' },
      weekly: { remainingPct: 10, resetIn: '2d' },
    });
    const agyExplicitUsed = 'ctx 20% │ 5h 15% used (1h) │ week 10% used (2d)';
    assert.deepEqual(parseUsageFromScreen(agyExplicitUsed, 'agy'), {
      contextUsedPct: 20,
      fiveHour: { remainingPct: 85, resetIn: '1h' },
      weekly: { remainingPct: 90, resetIn: '2d' },
    });
  });

  it('parses inter-agent tmux channel messages without false positives on human prompts', () => {
    const lookup = (paneId: string) => (paneId === '%50' ? 'review克酱' : undefined);

    // 1. tmux-reply with pane id (unjoined & joined)
    assert.equal(
      parseInterAgentTmuxSummary(
        'DONE: PR #805 已合并 testing\nReport in: /repo/docs/tmux-channel/20261205-foo.md\n\n[reply from tmux pane %308, re: the task you dispatched. The status line above is the outcome.]',
        lookup,
      ),
      'pane %308 回报：DONE: PR #805 已合并 testing',
    );
    assert.equal(
      parseInterAgentTmuxSummary(
        'QUESTION: 请拍板配置方案\nReport in: /repo/docs/tmux-channel/20261205-bar.md\n\n[reply from tmux pane %50, re: the task you dispatched.]',
        lookup,
      ),
      'review克酱 (%50) 回报：QUESTION: 请拍板配置方案',
    );

    // 2. remote/dispatched agent reply without pane id
    assert.equal(
      parseInterAgentTmuxSummary(
        'BLOCKED: 管理端登录超时\nReport in: /repo/docs/tmux-channel/20261117-ui.md\n\n[reply from a dispatched agent. The status line above is the outcome.]',
        lookup,
      ),
      '子任务回报：BLOCKED: 管理端登录超时',
    );

    // 3. tmux-dispatch with headline & without headline (filename fallback)
    assert.equal(
      parseInterAgentTmuxSummary(
        'Task document: /repo/docs/tmux-channel/20261205-0659-review.md\nFollow-up: 迁移号更正为 000456\n\n[dispatched from tmux pane %50. That document is the task -- read it.]',
        lookup,
      ),
      'review克酱 (%50) 派发：Follow-up: 迁移号更正为 000456',
    );
    assert.equal(
      parseInterAgentTmuxSummary(
        'Task document: /repo/docs/tmux-channel/20261205-0659-review.md\n\n[dispatched from tmux pane %99. That document is the task -- read it.]',
        lookup,
      ),
      'pane %99 派发：20261205-0659-review.md',
    );

    // 4. direct [from tmux pane %N]
    assert.equal(
      parseInterAgentTmuxSummary('[from tmux pane %32] T9 关: 退汇 + RFI 都做完了', lookup),
      'pane %32：T9 关: 退汇 + RFI 都做完了',
    );

    // 5. unstamped tmux-reply pair
    assert.equal(
      parseInterAgentTmuxSummary(
        'DONE: 25 条 PCM WAV 验证完成\nReport in: /repo/docs/tmux-channel/20261123-wav.md',
        lookup,
      ),
      '子任务回报：DONE: 25 条 PCM WAV 验证完成',
    );

    // Negative cases: genuine human prompts must return null
    assert.equal(parseInterAgentTmuxSummary('帮我看下 auth 单测', lookup), null);
    assert.equal(
      parseInterAgentTmuxSummary('[From Discord 议事厅 · 外部用户 samgor (@sam) · 非主人] 3、4、5呢？', lookup),
      null,
    );
    assert.equal(parseInterAgentTmuxSummary('Task document: /a.md\n\n去做任务', lookup), null);
    assert.equal(
      parseInterAgentTmuxSummary('/repo/docs/tmux-channel/ib711-links.md 你修改完更新这个文档', lookup),
      null,
    );
  });
});
