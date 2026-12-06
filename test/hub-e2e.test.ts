import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { CarbonDonHub } from '../src/core/hub.ts';
import { startHubHttpServer } from '../src/core/hub-http.ts';
import { MemberRegistry } from '../src/core/registry.ts';
import { agyProvider } from '../src/providers/agy/index.ts';
import { resetAgyModelCatalogCache } from '../src/providers/agy/models.ts';
import { claudeProvider } from '../src/providers/claude/index.ts';
import { clearProviders, registerProvider } from '../src/providers/registry.ts';
import type { ChatTransport, Member, OutboundMessage } from '../src/transports/types.ts';

class MockTransport implements ChatTransport {
  readonly id = 'mock';
  seq = 0;
  spawned: Member[] = [];
  renamed: { member: Member; oldAlias: string }[] = [];
  dismissed: { member: Member; reason: string }[] = [];
  posted: { member: Member; msg: OutboundMessage; messageId: string }[] = [];
  edited: { member: Member; messageId: string; msg: OutboundMessage }[] = [];
  deleted: { member: Member; messageId: string }[] = [];
  reactions: { channelId: string; messageId: string; emoji: string }[] = [];
  unreactions: { channelId: string; messageId: string; emoji: string }[] = [];
  notices: { channelId: string; messageId: string; text: string }[] = [];

  async start() {}
  async stop() {}

  async spawnPersona(member: Member) {
    this.spawned.push(member);
    const id = `msg_${++this.seq}`;
    return member.scope === 'solo'
      ? { threadId: `thread_${this.seq}`, joinMessageId: id }
      : { roleId: `role_${this.seq}`, joinMessageId: id };
  }

  async renamePersona(member: Member, oldAlias: string) {
    this.renamed.push({ member, oldAlias });
    return [`msg_${++this.seq}`];
  }

  async dismissPersona(member: Member, reasonText: string) {
    this.dismissed.push({ member, reason: reasonText });
    return { roleDeleted: true };
  }

  async postAs(member: Member, msg: OutboundMessage) {
    const id = `msg_${++this.seq}`;
    this.posted.push({ member, msg, messageId: id });
    return [id];
  }

  async editAs(member: Member, messageId: string, msg: OutboundMessage) {
    this.edited.push({ member, messageId, msg });
    return true;
  }

  async deleteAs(member: Member, messageId: string) {
    this.deleted.push({ member, messageId });
    return true;
  }

  async react(channelId: string, messageId: string, emoji: string) {
    this.reactions.push({ channelId, messageId, emoji });
  }

  async unreact(channelId: string, messageId: string, emoji: string) {
    this.unreactions.push({ channelId, messageId, emoji });
  }

  async replyNotice(channelId: string, messageId: string, text: string) {
    this.notices.push({ channelId, messageId, text });
  }

  async cleanupOrphanRoles() {
    return [];
  }
}

describe('CarbonDonHub End-to-End (MockTransport + HTTP Ingress)', () => {
  afterEach(() => {
    clearProviders();
  });

  it('isolates unjoined panes, mirrors agy replies after join, deduplicates echoes, and dismisses cleanly', async () => {
    registerProvider(agyProvider);
    registerProvider(claudeProvider);
    const dir = mkdtempSync(join(tmpdir(), 'cd-e2e-'));
    const fakeBinDir = join(dir, 'bin');
    mkdirSync(fakeBinDir, { recursive: true });
    const fakeAgyPath = join(fakeBinDir, 'agy');
    writeFileSync(
      fakeAgyPath,
      [
        '#!/bin/sh',
        'if [ "$1" = "models" ]; then',
        "  printf '%s\\n' \\",
        "    'gemini-4-neon-low\tGemini 4 Neon (Low)' \\",
        "    'gemini-4-neon-medium\tGemini 4 Neon (Medium)' \\",
        "    'gemini-4-neon-high\tGemini 4 Neon (High)' \\",
        "    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)' \\",
        "    'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)' \\",
        "    'gemini-4-carbon-high\tGemini 4 Carbon (High)'",
        'fi',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    chmodSync(fakeAgyPath, 0o755);
    const prevPath = process.env.PATH;
    process.env.PATH = `${fakeBinDir}${prevPath ? `${delimiter}${prevPath}` : ''}`;
    resetAgyModelCatalogCache();
    const transcript = join(dir, 'transcript.jsonl');
    writeFileSync(
      transcript,
      JSON.stringify({
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: '入群前的陈年历史不应推送',
      }) + '\n',
    );

    const transport = new MockTransport();
    const registry = new MemberRegistry(join(dir, 'state.json'));
    const injected: { paneId: string; text: string }[] = [];
    const sentRawKeys: { paneId: string; keys: string[] }[] = [];

    const hub = new CarbonDonHub({
      config: {
        allowedUsers: ['boss_1'],
        sessionAllowlist: [],
        reaperIntervalMs: 0,
        watcherIntervalMs: 0,
        cursorFile: join(dir, 'cursors.json'),
      },
      registry,
      transport,
      verifyPresence: async () => 'ok',
      sendKeysFn: async (paneId, text) => {
        injected.push({ paneId, text });
      },
      sendRawKeysFn: async (paneId, keys) => {
        sentRawKeys.push({ paneId, keys: [...keys] });
      },
      capturePaneFn: async () => 'Gemini 4 Neon (XHigh) │ ctx ▒░░░░░░░ 2% (24k/1M)',
      questionDismissDelayMs: 0,
      modelSwitchWaitMs: 0,
    });

    const secret = 'test-secret';
    const http = await startHubHttpServer({ host: '127.0.0.1', port: 0, secret, hub });

    try {
      const sendHook = async (payload: Record<string, unknown>) => {
        const body = JSON.stringify(payload);
        const sig = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
        const res = await fetch(`http://127.0.0.1:${http.port}/ingress`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Silico-Signature': sig,
            'X-Silico-Provider': 'agy',
          },
          body,
        });
        assert.equal(res.status, 200);
      };

      // 1. 未入群时收到 hook：只更新 SessionIndex，绝不往 Discord 发消息
      await sendHook({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        transcriptPath: transcript,
        cwd: dir,
        paneId: '%99',
      });
      await hub.watcher.tick();
      assert.equal(transport.posted.length, 0);
      assert.equal(hub.sessionIndex.get('%99')?.transcriptPath, transcript);

      // 2. 手动插入已入群小弟（模拟 joinMember 后的状态 + 游标锚定在当前 EOF）
      const m: Member = {
        id: 'm_test',
        alias: 'agy-e2e',
        providerId: 'agy',
        displayName: 'agy',
        emoji: '🔵',
        roleColor: 0x58a6ff,
        scope: 'group',
        notifyMode: 'reply',
        paneId: '%99',
        panePid: 1234,
        paneTty: '/dev/pts/9',
        paneDisplay: 'main:0.0',
        cwd: dir,
        sessionId: 'conv-1',
        transcriptPath: transcript,
        roleId: 'role_99',
        joinedAt: new Date().toISOString(),
        lastActiveAt: new Date().toISOString(),
      };
      registry.upsert(m);
      await hub.watcher.anchorNow(m);
      assert.equal(transport.posted.length, 0); // 旧历史不回放

      // 3. 老大从 Discord 发话 → 注入 tmux 并记住回声，reply 模式立即弹出精简「已收到，思考中…」动效状态卡
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'boss_msg_1',
        mentionedRoleIds: ['role_99'],
        text: '<@&role_99> 跑一下单测',
        attachments: [],
      });
      assert.equal(injected.length, 1);
      assert.equal(injected[0]?.text, '跑一下单测');
      assert.equal(transport.reactions[0]?.emoji, '🚀');
      assert.equal(transport.posted.length, 1);
      const compactCard = transport.posted[0]!;
      assert.equal(compactCard.msg.style, 'tool');
      assert.equal(compactCard.msg.quickActions, 'live_controls');
      assert.match(compactCard.msg.title ?? '', /已收到，思考中/);
      assert.match(compactCard.msg.footer ?? '', /仅答复模式/);

      // 4. agy 把老大刚才那句话 + 工具调用 + 最终答复写进 transcript.jsonl
      appendFileSync(
        transcript,
        [
          JSON.stringify({
            step_index: 1,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            content: '<USER_REQUEST>\n跑一下单测\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
          }),
          JSON.stringify({
            step_index: 3,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            content: '老大，单测全部通过了！',
          }),
        ].join('\n') + '\n',
      );
      await hub.watcher.tick();

      // reply 模式下：最终答复落地前自动删除临时精简状态卡，再发干干净净的最终答复！
      assert.ok(
        transport.deleted.some((d) => d.messageId === compactCard.messageId),
        'reply 模式精简状态卡应在最终答复前自动删除',
      );
      assert.equal(transport.posted.length, 2);
      assert.equal(transport.posted[1]?.msg.text, '老大，单测全部通过了！');
      assert.deepEqual(transport.posted[1]?.msg.replyTo, {
        text: '跑一下单测',
        source: 'discord',
        channelId: 'ch_warroom',
        messageId: 'boss_msg_1',
      });
      // 完整三段状态反应流转：📨(已投递) → 👀(已收到处理中) → ✅(已回复完成)
      assert.deepEqual(
        transport.reactions.filter((r) => r.messageId === 'boss_msg_1').map((r) => r.emoji),
        ['🚀', '👀', '✅'],
      );

      // 4b. reply 模式先发精简状态卡 → 中途点 👀 原地展开同一张卡为完整实时进展（补全已走步骤）→ 取消 👀 停更 → 完成定格
      const beforeWatchPost = transport.posted.length;
      const beforeWatchEdit = transport.edited.length;
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'boss_watch_1',
        mentionedRoleIds: ['role_99'],
        text: '<@&role_99> 帮我排查构建',
        attachments: [],
      });
      assert.equal(transport.posted.length, beforeWatchPost + 1);
      const liveCard = transport.posted[beforeWatchPost]!;
      assert.equal(liveCard.msg.style, 'tool');
      assert.equal(liveCard.msg.accentColor, m.roleColor);
      assert.equal(liveCard.msg.quickActions, 'live_controls');
      assert.equal(liveCard.msg.watchToggle, 'expand');
      assert.match(liveCard.msg.title ?? '', /已收到，思考中/);

      // 先写盘一步思考 + 工具调用（此时老大还没点 👀，精简卡原地更新为「执行工具中」，但不泄露完整思考/工具详情）
      appendFileSync(
        transcript,
        JSON.stringify({
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          thinking: 'Inspecting package.json scripts',
          content: '我先看下 package.json',
          tool_calls: [{ name: 'read_file', args: { Path: '/tmp/package.json' } }],
        }) + '\n',
      );
      await hub.watcher.tick();
      assert.equal(transport.posted.length, beforeWatchPost + 1);
      const compactToolEdit = transport.edited[transport.edited.length - 1]!;
      assert.equal(compactToolEdit.messageId, liveCard.messageId);
      assert.match(compactToolEdit.msg.title ?? '', /执行工具中/);
      assert.doesNotMatch(compactToolEdit.msg.text ?? '', /Inspecting package\.json/);

      // 老大中途点 👀 → 原地把同一张卡展开为完整实况卡片，并补全前面缓冲好的思考与正在执行的 read_file！
      await hub.handleReaction({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'boss_watch_1',
        emoji: '👀',
        added: true,
      });
      assert.equal(transport.posted.length, beforeWatchPost + 1);
      const expandedEdit = transport.edited[transport.edited.length - 1]!;
      assert.equal(expandedEdit.messageId, liveCard.messageId);
      assert.equal(expandedEdit.msg.style, 'tool');
      assert.equal(expandedEdit.msg.accentColor, m.roleColor);
      assert.equal(expandedEdit.msg.quickActions, 'live_controls');
      assert.deepEqual(expandedEdit.msg.replyTo, {
        text: '帮我排查构建',
        source: 'discord',
        channelId: 'ch_warroom',
        messageId: 'boss_watch_1',
      });
      assert.match(expandedEdit.msg.title ?? '', /实时进展 · 执行工具中/);
      assert.match(expandedEdit.msg.text ?? '', /Inspecting package\.json/);
      assert.match(expandedEdit.msg.text ?? '', /⏳ `read_file/);

      // 也支持直接点击卡片上的 [👀 看过程] / [🙈 收起] 按钮原地切换（不依赖 Discord 原消息，终端触发的轮次也能展开！）
      const collapseBtnRes = await hub.toggleLiveWatch({ memberId: m.id, expand: false });
      assert.equal(collapseBtnRes.ok, true);
      const collapsedEdit = transport.edited[transport.edited.length - 1]!;
      assert.equal(collapsedEdit.messageId, liveCard.messageId);
      assert.equal(collapsedEdit.msg.watchToggle, 'expand');
      assert.match(collapsedEdit.msg.title ?? '', /执行工具中/);

      // 或者直接对实况卡片本身点 👀 反应，同样能展开完整过程！
      await hub.handleReaction({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: liveCard.messageId,
        emoji: '👀',
        added: true,
      });
      const cardReactEdit = transport.edited[transport.edited.length - 1]!;
      assert.equal(cardReactEdit.messageId, liveCard.messageId);
      assert.equal(cardReactEdit.msg.watchToggle, 'collapse');
      assert.match(cardReactEdit.msg.title ?? '', /实时进展 · 执行工具中/);
      assert.match(cardReactEdit.msg.text ?? '', /Inspecting package\.json/);

      // 正在执行中尝试切思考强度 → 命中运行中防误触保护，不注入命令
      const busySwitch = await hub.switchMemberEffort('%99', 'medium');
      assert.equal(busySwitch.ok, false);
      assert.match(busySwitch.error, /正在思考或执行工具中/);

      // 工具返回结果 + 下一步思考/命令 → 原地 editAs 刷新同一张卡片（不新增 postAs 消息！）
      appendFileSync(
        transcript,
        [
          JSON.stringify({
            step_index: 5,
            source: 'MODEL',
            type: 'GENERIC',
            content: 'Created At: 2026-12-02\nShowing lines 1-30 of 30',
          }),
          JSON.stringify({
            step_index: 6,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run build' } }],
          }),
        ].join('\n') + '\n',
      );
      await hub.watcher.tick();
      assert.equal(transport.posted.length, beforeWatchPost + 1);
      assert.ok(transport.edited.length > beforeWatchEdit);
      const latestLiveEdit = transport.edited[transport.edited.length - 1]!;
      assert.equal(latestLiveEdit.messageId, liveCard.messageId);
      assert.match(latestLiveEdit.msg.text ?? '', /✅ `read_file/);
      assert.match(latestLiveEdit.msg.text ?? '', /Showing lines 1-30/);
      assert.match(latestLiveEdit.msg.text ?? '', /⏳ `run_command\(npm run build\)/);

      // 老大取消 👀 → 同一张卡片原地标为「已暂停跟踪」，后续中间步骤不再 edit
      await hub.handleReaction({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'boss_watch_1',
        emoji: '👀',
        added: false,
      });
      const pausedEdit = transport.edited[transport.edited.length - 1]!;
      assert.equal(pausedEdit.messageId, liveCard.messageId);
      assert.match(pausedEdit.msg.title ?? '', /已暂停跟踪/);

      const editsAfterPause = transport.edited.length;
      appendFileSync(
        transcript,
        JSON.stringify({
          step_index: 7,
          source: 'MODEL',
          type: 'GENERIC',
          content: 'Created At: 2026-12-02\nCommand exited with code 0',
        }) + '\n',
      );
      await hub.watcher.tick();
      assert.equal(transport.edited.length, editsAfterPause);

      // 最终答复到来 → 先把同一张实况卡定格为「已完成」，再发出干干净净的最终答复卡片
      const postsBeforeFinal = transport.posted.length;
      appendFileSync(
        transcript,
        JSON.stringify({
          step_index: 8,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: '排查完成，构建绿了！',
        }) + '\n',
      );
      await hub.watcher.tick();
      const doneEdit = transport.edited[transport.edited.length - 1]!;
      assert.equal(doneEdit.messageId, liveCard.messageId);
      assert.equal(doneEdit.msg.accentColor, m.roleColor);
      assert.equal(doneEdit.msg.quickActions, 'clear');
      assert.match(doneEdit.msg.title ?? '', /已完成/);
      assert.equal(transport.posted.length, postsBeforeFinal + 1);
      assert.equal(transport.posted[postsBeforeFinal]?.msg.text, '排查完成，构建绿了！');
      assert.deepEqual(transport.posted[postsBeforeFinal]?.msg.replyTo, {
        text: '帮我排查构建',
        source: 'discord',
        channelId: 'ch_warroom',
        messageId: 'boss_watch_1',
      });
      assert.equal(registry.findByPane('%99')?.notifyMode, 'reply');

      // 本轮结束后即可热切换思考强度，注入 `/effort medium` 并返回刷新后的遥控视图
      const injectedBeforeEffort = injected.length;
      const effortRes = await hub.switchMemberEffort('%99', 'medium');
      assert.equal(effortRes.ok, true);
      assert.equal(injected.length, injectedBeforeEffort + 1);
      assert.equal(injected[injectedBeforeEffort]?.text, '/effort medium');

      // 4b2. 终端直接输入新问题 → 不串用上一轮 Discord 引用，过程与回复带上 terminal 引用
      const postsBeforeTerm = transport.posted.length;
      appendFileSync(
        transcript,
        [
          JSON.stringify({
            step_index: 81,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            content: '<USER_REQUEST>\n看下本地 git status\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 82,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            content: '工作区很干净。',
          }),
        ].join('\n') + '\n',
      );
      await hub.watcher.tick();
      const termPosts = transport.posted.slice(postsBeforeTerm);
      assert.equal(termPosts.length, 2);
      assert.equal(termPosts[0]?.msg.style, 'user_echo');
      assert.equal(termPosts[1]?.msg.style, 'reply');
      assert.deepEqual(termPosts[1]?.msg.replyTo, {
        text: '看下本地 git status',
        source: 'terminal',
      });

      // 4b3. 后台任务/子代理二次唤醒（PreInvocation 无新 USER_INPUT）+ 进程热重启后，仍能从持久化 lastPrompt 恢复原消息引用！
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'boss_persist_1',
        mentionedRoleIds: ['role_99'],
        text: '<@&role_99> 帮我盯住后台构建',
        attachments: [],
      });
      await sendHook({
        hookEventName: 'Stop',
        conversationId: 'conv-1',
        transcriptPath: transcript,
        cwd: dir,
        paneId: '%99',
      });
      await sendHook({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        transcriptPath: transcript,
        cwd: dir,
        paneId: '%99',
      });
      // 模拟守护进程在中途热重启：新起一个 Hub 实例加载同一份 state.json 与 cursors.json
      const restartedTransport = new MockTransport();
      const restartedRegistry = new MemberRegistry(join(dir, 'state.json'));
      const restartedHub = new CarbonDonHub({
        config: {
          allowedUsers: ['boss_1'],
          sessionAllowlist: [],
          reaperIntervalMs: 0,
          watcherIntervalMs: 0,
          cursorFile: join(dir, 'cursors.json'),
        },
        registry: restartedRegistry,
        transport: restartedTransport,
        verifyPresence: async () => 'ok',
        modelSwitchWaitMs: 0,
      });
      appendFileSync(
        transcript,
        JSON.stringify({
          step_index: 83,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: '后台构建已绿，重启后也带着原问题！',
        }) + '\n',
      );
      await restartedHub.watcher.tick();
      assert.equal(restartedTransport.posted.length, 1);
      assert.deepEqual(restartedTransport.posted[0]?.msg.replyTo, {
        text: '帮我盯住后台构建',
        source: 'discord',
        channelId: 'ch_warroom',
        messageId: 'boss_persist_1',
      });
      restartedHub.watcher.stop();

      // 若连持久化 lastPrompt 都没有（如半路入群），自动从 transcript 回捞最近一条 USER_INPUT
      restartedRegistry.patch('m_test', { lastPrompt: undefined });
      const fallbackTransport = new MockTransport();
      const fallbackHub = new CarbonDonHub({
        config: {
          allowedUsers: ['boss_1'],
          sessionAllowlist: [],
          reaperIntervalMs: 0,
          watcherIntervalMs: 0,
          cursorFile: join(dir, 'cursors.json'),
        },
        registry: restartedRegistry,
        transport: fallbackTransport,
        verifyPresence: async () => 'ok',
        modelSwitchWaitMs: 0,
      });
      appendFileSync(
        transcript,
        JSON.stringify({
          step_index: 84,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: '半路入群兜底回捞回复',
        }) + '\n',
      );
      await fallbackHub.watcher.tick();
      assert.equal(fallbackTransport.posted.length, 1);
      assert.deepEqual(fallbackTransport.posted[0]?.msg.replyTo, {
        text: '看下本地 git status',
        source: 'terminal',
      });
      fallbackHub.watcher.stop();
      // 让原 hub 游标与运行态收口，避免影响后续模型切换与 ask_question 断言
      await hub.watcher.anchorNow(registry.findByPane('%99')!);
      hub.liveProgress.clear('m_test');

      // 4c. 聊天口令 !alt-m 直接向 agy 发送 M-m 并贴 ⌨️ 反应，非法按键返回提示
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'boss_key_1',
        mentionedRoleIds: ['role_99'],
        text: '<@&role_99> !alt-m',
        attachments: [],
      });
      assert.deepEqual(sentRawKeys[sentRawKeys.length - 1], { paneId: '%99', keys: ['M-m'] });
      assert.ok(transport.reactions.some((r) => r.messageId === 'boss_key_1' && r.emoji === '🎛️'));

      const keyView = await hub.getMemberKeysView('%99');
      assert.match(keyView?.screenTail ?? '', /Gemini 4 Neon \(XHigh\)/);
      assert.equal(keyView?.modelState?.currentModelLabel, 'Gemini 4 Neon');
      assert.equal(keyView?.modelState?.currentEffort, 'xhigh');
      assert.ok((keyView?.modelState?.models.length ?? 0) > 0, 'should parse agy models catalog');
      assert.ok(keyView?.shortcuts.some((s) => s.id === 'alt_m'));

      // 切模型（切到 Carbon，保留或降级到支持的档位）
      const carbonFam = keyView?.modelState?.models.find((f) => /carbon/i.test(f.label));
      assert.ok(carbonFam, 'should find Carbon model family in agy catalog');
      const injectedBeforeModel = injected.length;
      const modelRes = await hub.switchMemberModel('%99', carbonFam!.id);
      assert.equal(modelRes.ok, true);
      assert.equal(injected.length, injectedBeforeModel + 1);
      assert.match(injected[injectedBeforeModel]?.text ?? '', /^\/model gemini-4-carbon-/);

      // 4d. agy 调用 ask_question → 渲染交互选择题卡片 → 老大在 Discord 选择并提交 → Esc + 注入结构化答案 + 定格卡片
      const postsBeforeAsk = transport.posted.length;
      const injectedBeforeAsk = injected.length;
      appendFileSync(
        transcript,
        JSON.stringify({
          step_index: 9,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: '请老大拍板下面两个问题：',
          tool_calls: [
            {
              name: 'ask_question',
              args: {
                questions: [
                  { question: '画风？', is_multi_select: false, options: ['暗黑风', '极简风'] },
                  { question: '入口？', is_multi_select: true, options: ['面板', '口令'] },
                ],
              },
            },
          ],
        }) + '\n',
      );
      await hub.watcher.tick();
      const askPosts = transport.posted.slice(postsBeforeAsk);
      assert.equal(askPosts.length, 2); // 先发说明正文，再发交互选择题卡片
      assert.equal(askPosts[0]?.msg.text, '请老大拍板下面两个问题：');
      const askCard = askPosts[1]!;
      const askId = askCard.msg.questionPrompt?.askId;
      assert.ok(askId);

      // 同步查询待回答提问（用于零延迟弹出 Modal 表单）
      assert.equal(hub.getPendingQuestion(askId!)?.questions.length, 2);

      // 只传第 1 题就提交 → 提示先选第 2 题
      const partialSubmit = await hub.handleQuestionSubmit({
        askId: askId!,
        selections: { 0: [0] },
      });
      assert.equal(partialSubmit.ok, false);

      // Modal 表单一次性提交全部题目（含多选 + 补充说明）→ agy 两道题发送 2 次 Escape + 注入单行精确答案 + 原地定格卡片为 submitted
      const rawKeysBeforeSubmit = sentRawKeys.length;
      const fullSubmit = await hub.handleQuestionSubmit({
        askId: askId!,
        selections: { 0: [0], 1: [0, 1] },
        note: '顺便跑一下测试',
      });
      assert.equal(fullSubmit.ok, true);
      assert.deepEqual(sentRawKeys.slice(rawKeysBeforeSubmit), [
        { paneId: '%99', keys: ['Escape'] },
        { paneId: '%99', keys: ['Escape'] },
      ]);
      assert.equal(injected.length, injectedBeforeAsk + 1);
      const answerInjected = injected[injected.length - 1]!.text;
      assert.ok(!answerInjected.includes('\n'), 'answer should be single-line for reliable TUI queue');
      assert.match(answerInjected, /暗黑风/);
      assert.match(answerInjected, /面板、口令/);
      assert.match(answerInjected, /顺便跑一下测试/);
      const frozenAskEdit = transport.edited[transport.edited.length - 1]!;
      assert.equal(frozenAskEdit.messageId, askCard.messageId);
      assert.equal(frozenAskEdit.msg.questionPrompt?.status, 'submitted');

      // 4e. Claude Code PreToolUse(AskUserQuestion) 实时弹出提问卡片并抑制伴随的 permission_prompt 通知
      const claudeMember: Member = {
        id: 'm_claude',
        alias: '小助手',
        providerId: 'claude',
        displayName: 'Claude Code',
        emoji: '🟠',
        roleColor: 0xfb6f5f,
        scope: 'group',
        notifyMode: 'verbose',
        paneId: '%71',
        panePid: 2345,
        paneTty: '/dev/pts/10',
        paneDisplay: 'work · claude · %71',
        cwd: dir,
        sessionId: 'claude-s1',
        roleId: 'role_71',
        joinedAt: new Date().toISOString(),
        lastActiveAt: new Date().toISOString(),
      };
      registry.upsert(claudeMember);
      const postsBeforeClaudeAsk = transport.posted.length;
      await hub.handleHookIngress('claude', {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-s1',
        cwd: dir,
        paneId: '%71',
        tool_name: 'AskUserQuestion',
        tool_input: {
          questions: [
            {
              header: '测试问题',
              question: '先做哪件事？',
              multiSelect: false,
              options: [{ label: '写代码' }, { label: '写测试' }],
            },
          ],
        },
      });
      // 伴随发出的 permission_prompt 通知应被抑制，不再重复刷「需要授权」
      await hub.handleHookIngress('claude', {
        hook_event_name: 'Notification',
        session_id: 'claude-s1',
        cwd: dir,
        paneId: '%71',
        notification_type: 'permission_prompt',
        message: 'Claude needs your permission to use AskUserQuestion',
      });
      const claudeAskPosts = transport.posted.slice(postsBeforeClaudeAsk);
      assert.equal(claudeAskPosts.length, 1);
      assert.ok(claudeAskPosts[0]?.msg.questionPrompt?.askId);
      assert.equal(claudeAskPosts[0]?.msg.questionPrompt?.questions[0]?.question, '先做哪件事？');
      // 终端答完后 PostToolUse(AskUserQuestion) 立刻定格卡片为 resolved_terminal
      await hub.handleHookIngress('claude', {
        hook_event_name: 'PostToolUse',
        session_id: 'claude-s1',
        cwd: dir,
        paneId: '%71',
        tool_name: 'AskUserQuestion',
      });
      const resolvedClaudeEdit = transport.edited[transport.edited.length - 1]!;
      assert.equal(resolvedClaudeEdit.messageId, claudeAskPosts[0]!.messageId);
      assert.equal(resolvedClaudeEdit.msg.questionPrompt?.status, 'resolved_terminal');
      registry.remove(claudeMember.id);

      // 5. 通过本地 HTTP API 发送图片附件（silico send）
      const sampleImg = join(dir, 'preview.png');
      writeFileSync(sampleImg, Buffer.from('fake-png-bytes'));
      const sendRes = await fetch(`http://127.0.0.1:${http.port}/v1/members/say`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ target: '%99', text: '看下预览图', files: [sampleImg] }),
      });
      assert.equal(sendRes.status, 200);
      const lastPosted = transport.posted[transport.posted.length - 1]!;
      assert.equal(lastPosted.msg.text, '看下预览图');
      assert.equal(lastPosted.msg.files?.[0]?.path, sampleImg);

      // 6. 通过本地 HTTP API 改名（终端说「discord 改名叫 阿强」）
      const rnRes = await fetch(`http://127.0.0.1:${http.port}/v1/members/rename`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ target: '%99', name: '阿强' }),
      });
      assert.equal(rnRes.status, 200);
      assert.equal(registry.findByPane('%99')?.alias, '阿强');
      assert.equal(transport.renamed.length, 1);
      assert.equal(transport.renamed[0]?.oldAlias, 'agy-e2e');

      // 6. 老大 Reply 这条消息发「退下」→ 自动退场并删 Role
      const replyId = transport.posted[0]!.messageId;
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'boss_msg_2',
        replyToMessageId: replyId,
        mentionedRoleIds: [],
        text: '退下',
        attachments: [],
      });
      assert.equal(transport.dismissed.length, 1);
      assert.equal(registry.list().length, 0);
    } finally {
      await http.close();
      if (prevPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = prevPath;
      }
      resetAgyModelCatalogCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('queues mid-turn follow-ups without clobbering active prompt/live-card, supports Claude mid-turn steer, and serializes rapid sends', async () => {
    registerProvider(agyProvider);
    registerProvider(claudeProvider);
    const dir = mkdtempSync(join(tmpdir(), 'cd-queue-e2e-'));
    try {
      const agyTranscript = join(dir, 'agy-transcript.jsonl');
      const claudeTranscript = join(dir, 'claude-transcript.jsonl');
      writeFileSync(agyTranscript, '');
      writeFileSync(claudeTranscript, '');

      const registry = new MemberRegistry();
      const transport = new MockTransport();
      const sendEvents: string[] = [];
      const rawKeyTimeline: string[] = [];
      const sendSubmitKeys: { paneId: string; text: string; submitKeys?: readonly string[] }[] = [];

      const hub = new CarbonDonHub({
        config: {
          allowedUsers: ['boss_1'],
          sessionAllowlist: [],
          homeDir: dir,
          reaperIntervalMs: 60_000,
          watcherIntervalMs: 60_000,
        },
        registry,
        transport,
        verifyPresence: async () => 'ok',
        sendKeysFn: async (paneId, text, opts) => {
          sendEvents.push(`start:${paneId}:${text}`);
          rawKeyTimeline.push(`start:${paneId}:${text}`);
          sendSubmitKeys.push({ paneId, text, submitKeys: opts?.submitKeys });
          await new Promise((r) => setTimeout(r, 25));
          sendEvents.push(`end:${paneId}:${text}`);
        },
        sendRawKeysFn: async (paneId, keys) => {
          rawKeyTimeline.push(`raw:${paneId}:${keys.join(',')}`);
        },
        questionDismissDelayMs: 0,
      });

      const agyMember: Member = {
        id: 'm_agy_q',
        alias: '基米',
        providerId: 'agy',
        displayName: 'agy',
        emoji: '🔵',
        roleColor: 0x58a6ff,
        paneId: '%71',
        panePid: 4001,
        paneTty: '/dev/pts/71',
        paneDisplay: 'dev:0.0',
        cwd: dir,
        sessionId: 'conv-q-1',
        transcriptPath: agyTranscript,
        scope: 'group',
        roleId: 'role_agy',
        notifyMode: 'verbose',
        joinedAt: new Date().toISOString(),
        lastActiveAt: new Date().toISOString(),
      };
      const claudeMember: Member = {
        id: 'm_claude_q',
        alias: '阿强',
        providerId: 'claude',
        displayName: 'Claude Code',
        emoji: '🟠',
        roleColor: 0xfb6f5f,
        paneId: '%72',
        panePid: 4002,
        paneTty: '/dev/pts/72',
        paneDisplay: 'dev:0.1',
        cwd: dir,
        sessionId: 'sess-c-1',
        transcriptPath: claudeTranscript,
        scope: 'group',
        roleId: 'role_claude',
        notifyMode: 'verbose',
        joinedAt: new Date().toISOString(),
        lastActiveAt: new Date().toISOString(),
      };
      registry.upsert(agyMember);
      registry.upsert(claudeMember);
      await hub.watcher.anchorNow(agyMember);
      await hub.watcher.anchorNow(claudeMember);

      // 1) agy Hub 托管延迟队列：msg1 执行中，msg2 & msg3 留在 Hub 队列不提前 send-keys，
      //    并在第一轮实况卡片里直接展示队列预览 + [📋 队列 (2)]，支持置顶/取消，本轮结束后自动发下一条！
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'agy_m1',
        mentionedRoleIds: ['role_agy'],
        text: '<@&role_agy> 先修接口',
        attachments: [],
      });
      await hub.handleHookIngress('agy', {
        hookEventName: 'PreInvocation',
        paneId: '%71',
        conversationId: 'conv-q-1',
        transcriptPath: agyTranscript,
        cwd: dir,
      });
      const turn1CardCount = transport.posted.length;
      const turn1CardId = transport.posted[turn1CardCount - 1]!.messageId;
      assert.equal(sendEvents.filter((e) => e.startsWith('start:%71:')).length, 1);

      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'agy_m2',
        mentionedRoleIds: ['role_agy'],
        text: '<@&role_agy> 修完顺便跑测试',
        attachments: [],
      });
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'agy_m3',
        mentionedRoleIds: ['role_agy'],
        text: '<@&role_agy> 顺手重启 mbp',
        attachments: [],
      });
      // msg2 & msg3 应停留在 Hub 托管队列中（未提前 sendKeys），获得 ⏳，且实况卡原地更新展示 2 条待发队列
      assert.equal(sendEvents.filter((e) => e.startsWith('start:%71:')).length, 1);
      assert.deepEqual(
        transport.reactions.filter((r) => r.messageId === 'agy_m2').map((r) => r.emoji),
        ['⏳'],
      );
      assert.deepEqual(
        transport.reactions.filter((r) => r.messageId === 'agy_m3').map((r) => r.emoji),
        ['⏳'],
      );
      assert.equal(transport.posted.length, turn1CardCount);
      const liveAfterQueue = transport.edited[transport.edited.length - 1]!;
      assert.equal(liveAfterQueue.messageId, turn1CardId);
      assert.equal(liveAfterQueue.msg.queuedCount, 2);
      assert.equal(liveAfterQueue.msg.quickActions, 'live_controls');
      assert.match(liveAfterQueue.msg.text ?? '', /待发队列（2 条/);
      assert.match(liveAfterQueue.msg.text ?? '', /1\. 修完顺便跑测试/);
      assert.match(liveAfterQueue.msg.text ?? '', /2\. 顺手重启 mbp/);

      // 通过队列面板置顶 msg3 并取消 msg2 → msg2 得 🚫，实况卡刷新只剩 1 条 msg3
      const qView0 = hub.getMemberQueueView('m_agy_q');
      assert.equal(qView0?.items.length, 2);
      const idM2 = qView0!.items[0]!.id;
      const idM3 = qView0!.items[1]!.id;
      const prom = await hub.handleQueueAction({ memberId: 'm_agy_q', action: 'promote', itemId: idM3 });
      assert.equal(prom.ok, true);
      assert.equal(prom.view?.items[0]?.id, idM3);
      const canc = await hub.handleQueueAction({ memberId: 'm_agy_q', action: 'cancel', itemId: idM2 });
      assert.equal(canc.ok, true);
      assert.equal(canc.view?.items.length, 1);
      assert.deepEqual(
        transport.reactions.filter((r) => r.messageId === 'agy_m2').map((r) => r.emoji),
        ['⏳', '🚫'],
      );

      // 第一轮结束（Stop hook 先于 transcript 落盘）：只把 agy_m1 标 ✅，不误 pop agy_m3
      await hub.handleHookIngress('agy', {
        hookEventName: 'Stop',
        paneId: '%71',
        conversationId: 'conv-q-1',
        transcriptPath: agyTranscript,
        cwd: dir,
      });
      assert.deepEqual(
        transport.reactions.filter((r) => r.messageId === 'agy_m1').map((r) => r.emoji),
        ['🚀', '👀', '✅'],
      );
      assert.deepEqual(
        transport.reactions.filter((r) => r.messageId === 'agy_m3').map((r) => r.emoji),
        ['⏳'],
      );

      // 第一轮最终答复落盘 → 引用仍准确指向 agy_m1，且 Hub 自动将队头 agy_m3 注入终端（⏳ → 📨）！
      appendFileSync(
        agyTranscript,
        [
          JSON.stringify({
            step_index: 1,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            content: '<USER_REQUEST>\n先修接口\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            content: '接口已修好！',
          }),
        ].join('\n') + '\n',
      );
      await hub.watcher.tick();
      const reply1 = transport.posted.find((p) => p.msg.text === '接口已修好！');
      assert.equal(reply1?.msg.replyTo?.messageId, 'agy_m1');
      // Hub 已自动把 agy_m3 注入终端并把反应从 ⏳ 切为 📨
      assert.ok(sendEvents.includes('end:%71:顺手重启 mbp'));
      assert.deepEqual(
        transport.reactions.filter((r) => r.messageId === 'agy_m3').map((r) => r.emoji),
        ['⏳', '🚀'],
      );

      // 第二轮执行并完成 → agy_m3 收到 👀 → ✅，答复引用准确指向 agy_m3
      appendFileSync(
        agyTranscript,
        [
          JSON.stringify({
            step_index: 3,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            content: '<USER_REQUEST>\n顺手重启 mbp\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 4,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            content: 'mbp 已重启上线！',
          }),
        ].join('\n') + '\n',
      );
      await hub.watcher.tick();
      const reply2 = transport.posted.find((p) => p.msg.text === 'mbp 已重启上线！');
      assert.equal(reply2?.msg.replyTo?.messageId, 'agy_m3');
      assert.deepEqual(
        transport.reactions.filter((r) => r.messageId === 'agy_m3').map((r) => r.emoji),
        ['⏳', '🚀', '👀', '✅'],
      );

      // 2) Claude Code `!!` 快捷插队并发串行化 + 中途插队（mid-turn steer）
      sendEvents.length = 0;
      await Promise.all([
        hub.handleInboundMessage({
          userId: 'boss_1',
          channelId: 'ch_warroom',
          messageId: 'cl_m1',
          mentionedRoleIds: ['role_claude'],
          text: '<@&role_claude> 查一下日志',
          attachments: [],
        }),
        hub.handleInboundMessage({
          userId: 'boss_1',
          channelId: 'ch_warroom',
          messageId: 'cl_m2',
          mentionedRoleIds: ['role_claude'],
          text: '<@&role_claude> !! 顺便看下内存占用',
          attachments: [],
        }),
      ]);
      // 严格串行：`!!` 立即插队直达终端，且第一条完整 end 之后第二条才 start，绝不粘包
      assert.deepEqual(sendEvents, [
        'start:%72:查一下日志',
        'end:%72:查一下日志',
        'start:%72:顺便看下内存占用',
        'end:%72:顺便看下内存占用',
      ]);
      assert.deepEqual(
        transport.reactions.filter((r) => r.messageId === 'cl_m1').map((r) => r.emoji),
        ['🚀'],
      );
      assert.deepEqual(
        transport.reactions.filter((r) => r.messageId === 'cl_m2').map((r) => r.emoji),
        ['⚡'],
      );

      // Claude 在单轮中途直接吃进插队追问（mid-turn steer），合并答复后两条都打 ✅
      appendFileSync(
        claudeTranscript,
        [
          JSON.stringify({ type: 'user', message: { content: '查一下日志' } }),
          JSON.stringify({
            type: 'assistant',
            message: {
              id: 'm_c1',
              stop_reason: 'tool_use',
              content: [{ type: 'tool_use', name: 'Bash', input: { command: 'tail -n 20 app.log' } }],
            },
          }),
          JSON.stringify({ type: 'user', message: { content: '顺便看下内存占用' } }),
          JSON.stringify({
            type: 'assistant',
            message: {
              id: 'm_c2',
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: '日志正常，内存占用 42%。' }],
            },
          }),
        ].join('\n') + '\n',
      );
      await hub.watcher.tick();
      assert.deepEqual(
        transport.reactions.filter((r) => r.messageId === 'cl_m1').map((r) => r.emoji),
        ['🚀', '👀', '✅'],
      );
      assert.deepEqual(
        transport.reactions.filter((r) => r.messageId === 'cl_m2').map((r) => r.emoji),
        ['⚡', '👀', '✅'],
      );
      // 两条都去重，不应出现误回显 user_echo
      assert.equal(
        transport.posted.filter((p) => p.member.id === 'm_claude_q' && p.msg.style === 'user_echo').length,
        0,
      );

      // 3) Esc 中断暂停待发队列，不盲目自动发下一条；点 send_now 后立即放行
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'cl_m3',
        mentionedRoleIds: ['role_claude'],
        text: '<@&role_claude> 跑个长任务',
        attachments: [],
      });
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'cl_m4',
        mentionedRoleIds: ['role_claude'],
        text: '<@&role_claude> 跑完整理报告',
        attachments: [],
      });
      sendEvents.length = 0;
      const escRes = await hub.sendKeysToMember('m_claude_q', 'esc');
      assert.equal(escRes.ok, true);
      const pausedView = hub.getMemberQueueView('m_claude_q');
      assert.equal(pausedView?.paused, true);
      assert.equal(pausedView?.items.length, 1);
      assert.equal(sendEvents.length, 0);

      const sendNowRes = await hub.handleQueueAction({
        memberId: 'm_claude_q',
        action: 'send_now',
        itemId: pausedView!.items[0]!.id,
      });
      assert.equal(sendNowRes.ok, true);
      assert.equal(sendNowRes.view?.paused, false);
      assert.equal(sendNowRes.view?.items.length, 0);
      assert.ok(sendEvents.includes('end:%72:跑完整理报告'));

      // 4) agy 忙碌时 `!!` 立即插队应自动走 Alt+M (M-m) submitKeys，空闲发送走默认 Enter
      sendSubmitKeys.length = 0;
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'agy_imm_1',
        mentionedRoleIds: ['role_agy'],
        text: '<@&role_agy> 先跑个构建',
        attachments: [],
      });
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'agy_imm_2',
        mentionedRoleIds: ['role_agy'],
        text: '<@&role_agy> !! 等等先别部署',
        attachments: [],
      });
      assert.equal(sendSubmitKeys.length, 2);
      assert.equal(sendSubmitKeys[0]?.submitKeys, undefined);
      assert.deepEqual(sendSubmitKeys[1]?.submitKeys, ['M-m']);
      assert.deepEqual(
        transport.reactions.filter((r) => r.messageId === 'agy_imm_2').map((r) => r.emoji),
        ['⚡'],
      );

      // 5) 队列里的消息支持两种快捷发送：send_enter（普通 Enter 进 agy 原生队列）vs send_now（Alt+M M-m 立即发）
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'agy_q_1',
        mentionedRoleIds: ['role_agy'],
        text: '<@&role_agy> 排队第一条走回车',
        attachments: [],
      });
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'agy_q_2',
        mentionedRoleIds: ['role_agy'],
        text: '<@&role_agy> 排队第二条走AltM',
        attachments: [],
      });
      assert.equal(hub.getMemberQueueView('m_agy_q')?.items.length, 2);

      sendSubmitKeys.length = 0;
      const enterRes = await hub.handleQueueAction({ memberId: 'm_agy_q', action: 'send_enter' });
      assert.equal(enterRes.ok, true);
      assert.equal(sendSubmitKeys.length, 1);
      assert.equal(sendSubmitKeys[0]?.submitKeys, undefined);
      assert.ok(
        transport.reactions.some((r) => r.messageId === 'agy_q_1' && r.emoji === '🚀'),
      );

      const altMRes = await hub.handleQueueAction({ memberId: 'm_agy_q', action: 'send_now' });
      assert.equal(altMRes.ok, true);
      assert.equal(sendSubmitKeys.length, 2);
      assert.deepEqual(sendSubmitKeys[1]?.submitKeys, ['M-m']);
      assert.ok(
        transport.reactions.some((r) => r.messageId === 'agy_q_2' && r.emoji === '⚡'),
      );

      // 6) Claude 忙碌时点击 [⏹️ 打断并重发 #1]（send_interrupt）：先发 Esc 中断当前轮，再注入队列 #1
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'cl_int_1',
        mentionedRoleIds: ['role_claude'],
        text: '<@&role_claude> 改用方案 B 别重构了',
        attachments: [],
      });
      assert.equal(hub.getMemberQueueView('m_claude_q')?.items.length, 1);
      rawKeyTimeline.length = 0;
      const intRes = await hub.handleQueueAction({ memberId: 'm_claude_q', action: 'send_interrupt' });
      assert.equal(intRes.ok, true);
      assert.match(intRes.notice, /Esc/);
      assert.equal(intRes.view?.items.length, 0);
      const escIdx = rawKeyTimeline.indexOf('raw:%72:Escape');
      const injectIdx = rawKeyTimeline.indexOf('start:%72:改用方案 B 别重构了');
      assert.ok(escIdx >= 0 && injectIdx > escIdx, `expected Escape before inject, got ${JSON.stringify(rawKeyTimeline)}`);
      assert.ok(
        transport.reactions.some((r) => r.messageId === 'cl_int_1' && r.emoji === '⚡'),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('switches member scope bidirectionally (group <-> solo) preserving queue, live card, and rolling back on spawn failure', async () => {
    registerProvider(agyProvider);
    const dir = mkdtempSync(join(tmpdir(), 'cd-scope-e2e-'));
    const transcript = join(dir, 'agy.jsonl');
    writeFileSync(
      transcript,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER',
          type: 'USER_INPUT',
          content: '帮我查一下登录态',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: '已经定位到 token 过期逻辑。',
        }),
      ].join('\n') + '\n',
    );

    const retired: { oldMember: Member; newMember: Member }[] = [];
    let failNextSpawn = false;
    const transport = new MockTransport();
    const baseSpawn = transport.spawnPersona.bind(transport);
    transport.spawnPersona = async (member: Member) => {
      if (failNextSpawn) {
        failNextSpawn = false;
        throw new Error('discord rate limited');
      }
      const res = await baseSpawn(member);
      if (member.scope === 'solo') {
        return { ...res, soloRoomKind: 'channel' as const };
      }
      return res;
    };
    (transport as unknown as ChatTransport).retireOldScopePersona = async (
      oldMember: Member,
      newMember: Member,
    ) => {
      retired.push({ oldMember, newMember });
      return { roleDeleted: true, soloChannelDeleted: oldMember.scope === 'solo' };
    };
    (transport as unknown as ChatTransport).getMainChannelId = () => 'ch_warroom';

    const registry = new MemberRegistry(join(dir, 'state.json'));
    const hub = new CarbonDonHub({
      config: {
        allowedUsers: ['boss_1'],
        sessionAllowlist: [],
        reaperIntervalMs: 0,
        watcherIntervalMs: 0,
        cursorFile: join(dir, 'cursors.json'),
      },
      registry,
      transport,
      verifyPresence: async () => 'ok',
      sendKeysFn: async () => {},
      sendRawKeysFn: async () => {},
    });

    try {
      const m = registry.upsert({
        id: 'm_scope_1',
        alias: '基米',
        providerId: 'agy',
        displayName: 'agy',
        emoji: '🔵',
        roleColor: 0x58a6ff,
        avatarUrl: 'https://cdn.example/a.png',
        scope: 'group',
        notifyMode: 'verbose',
        paneId: '%81',
        panePid: 181,
        paneTty: '/dev/pts/81',
        paneDisplay: 'work:0.0',
        cwd: dir,
        sessionId: 'sess_scope_1',
        transcriptPath: transcript,
        roleId: 'role_initial',
        joinMessageId: 'join_initial',
        joinedAt: new Date().toISOString(),
        lastActiveAt: new Date().toISOString(),
      });

      // 1) 在群聊里发两条消息：第 1 条进行中（长出实况卡片），第 2 条进入待发队列
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'sc_m1',
        mentionedRoleIds: ['role_initial'],
        text: '<@&role_initial> 第一条任务',
        attachments: [],
      });
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'sc_m2',
        mentionedRoleIds: ['role_initial'],
        text: '<@&role_initial> 第二条排队任务',
        attachments: [],
      });
      assert.equal(hub.getMemberQueueView(m.id)?.items.length, 1);

      // 2) 若建新房失败，自动回滚，旧群聊身份与状态完好无损
      failNextSpawn = true;
      const failed = await hub.switchMemberScope(m.id, 'solo');
      assert.equal(failed.ok, false);
      assert.equal(registry.get(m.id)?.scope, 'group');
      assert.equal(registry.get(m.id)?.roleId, 'role_initial');
      assert.equal(retired.length, 0);

      // 3) 群聊 → 单聊：保留代号/头像/档位/队列，旧卡定格，新单聊频道续播实况卡并回放历史，旧 Role 回收
      const toSolo = await hub.switchMemberScope(m.id, 'solo');
      assert.equal(toSolo.ok, true);
      if (!toSolo.ok) throw new Error('expected ok');
      assert.equal(toSolo.changed, true);
      assert.equal(toSolo.member.scope, 'solo');
      assert.equal(toSolo.member.alias, '基米');
      assert.equal(toSolo.member.avatarUrl, 'https://cdn.example/a.png');
      assert.equal(toSolo.member.roleId, undefined);
      assert.ok(toSolo.member.threadId);
      assert.equal(retired.length, 1);
      assert.equal(retired[0]?.oldMember.roleId, 'role_initial');
      assert.equal(registry.knownRoleIds().has('role_initial'), false);
      // 队列完好保留
      assert.equal(hub.getMemberQueueView(m.id)?.items.length, 1);
      // 新单聊频道里应有续播的实况卡片 + 回放的历史消息
      const soloPosts = transport.posted.filter((p) => p.member.scope === 'solo');
      assert.ok(soloPosts.some((p) => p.msg.title?.includes('实时进展')));
      assert.ok(soloPosts.some((p) => p.msg.title?.includes('最近历史')));

      // 4) 单聊 → 群聊：清理旧单聊频道并剥离 lastPrompt 里的死频道链接，同时保留队列
      const soloChannelId = toSolo.member.threadId!;
      registry.patch(m.id, {
        lastPrompt: {
          text: '单聊里的问题',
          source: 'discord',
          channelId: soloChannelId,
          messageId: 'solo_msg_1',
        },
      });
      const toGroup = await hub.switchMemberScope(m.id, 'group');
      assert.equal(toGroup.ok, true);
      if (!toGroup.ok) throw new Error('expected ok');
      assert.equal(toGroup.changed, true);
      assert.equal(toGroup.member.scope, 'group');
      assert.equal(toGroup.member.threadId, undefined);
      assert.ok(toGroup.member.roleId);
      assert.equal(toGroup.member.lastPrompt?.text, '单聊里的问题');
      assert.equal(toGroup.member.lastPrompt?.channelId, undefined);
      assert.equal(registry.knownSoloChannelIds().has(soloChannelId), false);
      assert.equal(hub.getMemberQueueView(m.id)?.items.length, 1);

      // 5) 幂等：已在群聊再次切群聊返回 changed: false 且不重复 spawn
      const spawnBefore = transport.spawned.length;
      const noop = await hub.switchMemberScope(m.id, 'group');
      assert.equal(noop.ok, true);
      if (noop.ok) assert.equal(noop.changed, false);
      assert.equal(transport.spawned.length, spawnBefore);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports editing and retracting queued messages via native Discord edit/delete and queue actions', async () => {
    registerProvider(agyProvider);
    const dir = mkdtempSync(join(tmpdir(), 'cd-queue-edit-'));
    const transcript = join(dir, 'transcript.jsonl');
    writeFileSync(transcript, '');
    const transport = new MockTransport();
    const registry = new MemberRegistry(join(dir, 'state.json'));
    const injected: { paneId: string; text: string }[] = [];

    const hub = new CarbonDonHub({
      config: {
        allowedUsers: ['boss_1'],
        sessionAllowlist: [],
        reaperIntervalMs: 0,
        watcherIntervalMs: 0,
        cursorFile: join(dir, 'cursors.json'),
      },
      registry,
      transport,
      verifyPresence: async () => 'ok',
      sendKeysFn: async (paneId, text) => {
        injected.push({ paneId, text });
      },
    });

    try {
      const m: Member = {
        id: 'm_qedit',
        alias: '基米',
        providerId: 'agy',
        displayName: 'agy',
        emoji: '🔵',
        roleColor: 0x58a6ff,
        scope: 'group',
        notifyMode: 'reply',
        paneId: '%88',
        panePid: 8800,
        paneTty: '/dev/pts/88',
        paneDisplay: 'work:0.0',
        cwd: dir,
        sessionId: 'conv-qedit',
        transcriptPath: transcript,
        roleId: 'role_88',
        joinedAt: new Date().toISOString(),
        lastActiveAt: new Date().toISOString(),
      };
      registry.upsert(m);
      await hub.watcher.anchorNow(m);

      // 1) 发送首条消息，让小弟进入忙碌态
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_main',
        messageId: 'msg_active',
        mentionedRoleIds: ['role_88'],
        text: '<@&role_88> 先跑一下单测',
        attachments: [],
      });
      assert.equal(injected.length, 1);

      // 2) 忙碌期间连发 3 条排队消息（#1 带附件）
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_main',
        messageId: 'msg_q1',
        mentionedRoleIds: ['role_88'],
        text: '<@&role_88> 原来的第一条',
        attachments: [
          {
            name: 'shot.png',
            url: 'https://cdn.example/shot.png',
            contentType: 'image/png',
            isImage: true,
            localPath: '/tmp/shot.png',
          },
        ],
      });
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_main',
        messageId: 'msg_q2',
        mentionedRoleIds: ['role_88'],
        text: '<@&role_88> 原来的第二条',
        attachments: [],
      });
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_main',
        messageId: 'msg_q3',
        mentionedRoleIds: ['role_88'],
        text: '<@&role_88> 原来的第三条',
        attachments: [],
      });
      assert.equal(injected.length, 1);
      assert.equal(hub.getMemberQueueView(m.id)?.items.length, 3);

      // 3) 原生 Discord 编辑 #1 → 剥离 <@&role_88>、保留附件路径、贴 ✏️
      await hub.handleInboundMessageEdit({
        userId: 'boss_1',
        channelId: 'ch_main',
        messageId: 'msg_q1',
        text: '<@&role_88> 改成了新的第一条',
      });
      const afterEdit1 = hub.getMemberQueueView(m.id)!;
      assert.equal(afterEdit1.items[0]!.editableText, '改成了新的第一条');
      assert.ok(transport.reactions.some((r) => r.messageId === 'msg_q1' && r.emoji === '✏️'));

      // 4) 原生 Discord 删除 #2 → 自动从队列移除
      await hub.handleInboundMessageDelete({
        channelId: 'ch_main',
        messageId: 'msg_q2',
      });
      const afterDel2 = hub.getMemberQueueView(m.id)!;
      assert.equal(afterDel2.items.length, 2);
      assert.equal(afterDel2.items[0]!.messageId, 'msg_q1');
      assert.equal(afterDel2.items[1]!.messageId, 'msg_q3');

      // 5) 通过面板/Modal action 编辑 #2（即原 msg_q3）
      const q3Id = afterDel2.items[1]!.id;
      const editRes = await hub.handleQueueAction({
        memberId: m.id,
        action: 'edit',
        itemId: q3Id,
        text: '弹窗修改后的第三条',
      });
      assert.equal(editRes.ok, true);
      assert.equal(editRes.view?.items[1]!.editableText, '弹窗修改后的第三条');

      // 6) 首轮完成 → 自动出队 #1，验证注入的是修改后的正文 + 原附件路径
      appendFileSync(
        transcript,
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: '单测跑完了',
        }) + '\n',
      );
      await hub.watcher.tick();
      assert.equal(injected.length, 2);
      assert.match(injected[1]!.text, /改成了新的第一条/);
      assert.match(injected[1]!.text, /图片在: \/tmp\/shot\.png/);

      // 7) 实况卡快捷撤回 #1（不传 itemId，默认撤回队头即 msg_q3）
      const cancelRes = await hub.handleQueueAction({
        memberId: m.id,
        action: 'cancel',
      });
      assert.equal(cancelRes.ok, true);
      assert.equal(hub.getMemberQueueView(m.id)?.items.length, 0);
    } finally {
      hub.watcher.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('awaits in-flight TranscriptWatcher.tick() and processes mid-flight writes before resolving', async () => {
    registerProvider(agyProvider);
    const dir = mkdtempSync(join(tmpdir(), 'cd-watcher-race-'));
    const transcript = join(dir, 'transcript.jsonl');
    writeFileSync(transcript, '');
    const registry = new MemberRegistry(join(dir, 'state.json'));
    const m: Member = {
      id: 'm_race',
      alias: '基米',
      providerId: 'agy',
      displayName: 'agy',
      emoji: '🔵',
      roleColor: 0x58a6ff,
      scope: 'group',
      notifyMode: 'reply',
      paneId: '%91',
      panePid: 9100,
      paneTty: '/dev/pts/91',
      paneDisplay: 'work:0.0',
      cwd: dir,
      sessionId: 'conv-race',
      transcriptPath: transcript,
      roleId: 'role_91',
      joinedAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    };
    registry.upsert(m);

    const { TranscriptWatcher } = await import('../src/core/transcript-watcher.ts');
    const seen: string[] = [];
    let releaseFirst!: () => void;
    let enteredFirst!: () => void;
    const firstEntered = new Promise<void>((r) => {
      enteredFirst = r;
    });
    const watcher = new TranscriptWatcher({
      registry,
      onEntries: async (_member, entries) => {
        for (const e of entries) {
          seen.push(e.text);
        }
        if (seen.length === 1) {
          enteredFirst();
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
        }
      },
    });

    try {
      await watcher.anchorNow(m);
      appendFileSync(
        transcript,
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '第一条' }) + '\n',
      );
      const tick1 = watcher.tick();
      await firstEntered;

      // 第一轮 tick 仍在处理中时写入第二条，并并发调用 await watcher.tick()
      appendFileSync(
        transcript,
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '第二条' }) + '\n',
      );
      const tick2 = watcher.tick();
      releaseFirst();

      await Promise.all([tick1, tick2]);
      assert.deepEqual(seen, ['第一条', '第二条']);
    } finally {
      watcher.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serializes anchorNow() with in-flight and concurrent ticks so pre-anchor entries never leak after anchorNow resolves', async () => {
    registerProvider(agyProvider);
    const dir = mkdtempSync(join(tmpdir(), 'cd-watcher-anchor-race-'));
    const transcript = join(dir, 'transcript.jsonl');
    writeFileSync(transcript, '');
    const registry = new MemberRegistry(join(dir, 'state.json'));
    const m: Member = {
      id: 'm_anchor_race',
      alias: '基米',
      providerId: 'agy',
      displayName: 'agy',
      emoji: '🔵',
      roleColor: 0x58a6ff,
      scope: 'group',
      notifyMode: 'reply',
      paneId: '%92',
      panePid: 9200,
      paneTty: '/dev/pts/92',
      paneDisplay: 'work:0.0',
      cwd: dir,
      sessionId: 'conv-anchor-race',
      transcriptPath: transcript,
      roleId: 'role_92',
      joinedAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    };
    registry.upsert(m);

    const { TranscriptWatcher } = await import('../src/core/transcript-watcher.ts');
    const seen: string[] = [];
    let releaseFirst!: () => void;
    let enteredFirst!: () => void;
    const firstEntered = new Promise<void>((r) => {
      enteredFirst = r;
    });
    const watcher = new TranscriptWatcher({
      registry,
      onEntries: async (_member, entries) => {
        for (const e of entries) seen.push(e.text);
        if (seen.length === 1) {
          enteredFirst();
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
        }
      },
    });

    try {
      await watcher.anchorNow(m);
      appendFileSync(
        transcript,
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '锚定前旧消息1' }) + '\n',
      );
      const tickInFlight = watcher.tick();
      await firstEntered;

      // 在 tick 仍在执行期间写入第二条旧消息，随后并发调用 anchorNow() + tick()
      appendFileSync(
        transcript,
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '锚定前旧消息2' }) + '\n',
      );
      const anchorP = watcher.anchorNow(m);
      const concurrentTick = watcher.tick();
      releaseFirst();
      await Promise.all([tickInFlight, anchorP, concurrentTick]);

      // anchorNow() 彻底完成后，不应再有任何旧消息延迟吐出
      const countAfterAnchor = seen.length;
      appendFileSync(
        transcript,
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '锚定后新消息' }) + '\n',
      );
      await watcher.tick();
      assert.deepEqual(seen.slice(countAfterAnchor), ['锚定后新消息']);
    } finally {
      watcher.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-promotes quiet member to reply on Discord message without leaking stale history, shows compact card, and syncs final reply', async () => {
    registerProvider(claudeProvider);
    const dir = mkdtempSync(join(tmpdir(), 'cd-quiet-promote-'));
    const transcript = join(dir, 'session.jsonl');
    writeFileSync(
      transcript,
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '入群前旧消息' }] },
      }) + '\n',
    );

    const transport = new MockTransport();
    const registry = new MemberRegistry(join(dir, 'state.json'));
    const injected: { paneId: string; text: string }[] = [];
    const hub = new CarbonDonHub({
      config: {
        allowedUsers: ['u_boss'],
        sessionAllowlist: [],
        reaperIntervalMs: 0,
        watcherIntervalMs: 0,
        cursorFile: join(dir, 'cursors.json'),
      },
      registry,
      transport,
      verifyPresence: async () => 'ok',
      sendKeysFn: async (paneId, text) => {
        injected.push({ paneId, text });
      },
      capturePaneFn: async () => '',
      liveEditThrottleMs: 0,
      permissionCaptureDelayMs: 0,
    });

    const member: Member = {
      id: 'm_quiet_52',
      alias: 'admin审PR',
      providerId: 'claude',
      displayName: 'Claude Code',
      emoji: '📖',
      roleColor: 0x58a6ff,
      scope: 'group',
      notifyMode: 'quiet',
      paneId: '%52',
      panePid: 5200,
      paneTty: '/dev/pts/52',
      paneDisplay: 'review · claude · %52',
      cwd: dir,
      sessionId: 'sess-52',
      transcriptPath: transcript,
      roleId: 'role_52',
      joinedAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    };
    registry.upsert(member);

    try {
      await hub.watcher.anchorNow(member);

      // quiet 期间终端产生了若干旧对话，不应在后续从 Discord 提问时漏出
      appendFileSync(
        transcript,
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: 'quiet 期间终端私聊提问' },
        }) +
          '\n' +
          JSON.stringify({
            type: 'assistant',
            message: {
              role: 'assistant',
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: 'quiet 期间终端私聊回复（绝不能漏到 Discord）' }],
            },
          }) +
          '\n',
      );
      await hub.watcher.tick();
      assert.equal(transport.posted.length, 0, 'quiet member should not mirror terminal chatter');

      // 老大从 Discord 主动 @ 该 quiet 小弟提问
      await hub.handleInboundMessage({
        guildId: 'g_1',
        channelId: 'ch_main',
        messageId: 'msg_boss_1',
        userId: 'u_boss',
        text: '<@&role_52> 前端审完了吗？',
        mentionedRoleIds: ['role_52'],
        attachments: [],
      });

      assert.equal(registry.get(member.id)?.notifyMode, 'reply', 'should auto-promote quiet -> reply');
      assert.equal(injected.length, 1);
      assert.equal(injected[0]?.text, '前端审完了吗？');

      // 立刻弹出精简「处理中」状态卡片
      const compactCard = transport.posted.find((p) => p.msg.style === 'tool');
      assert.ok(compactCard, 'should post compact processing card immediately');
      assert.match(compactCard.msg.title ?? '', /已收到|思考/);

      // 此时刷新 watcher 不应吐出 quiet 期间积压的旧终端回复
      await hub.watcher.tick();
      assert.ok(
        !transport.posted.some((p) => (p.msg.text ?? '').includes('绝不能漏到 Discord')),
        'stale terminal replies from quiet period must not leak',
      );

      // 模拟 Claude 写入本轮用户回显与最终答复并触发 Stop hook
      appendFileSync(
        transcript,
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: '前端审完了吗？' },
        }) +
          '\n' +
          JSON.stringify({
            type: 'assistant',
            message: {
              role: 'assistant',
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: '老大，前端 #369 还在跑门禁。' }],
            },
          }) +
          '\n',
      );
      await hub.handleHookIngress('claude', {
        hook_event_name: 'Stop',
        session_id: 'sess-52',
        transcript_path: transcript,
        cwd: dir,
        paneId: '%52',
      });
      await hub.watcher.tick();

      const replyPost = transport.posted.find(
        (p) => p.msg.style === 'reply' && (p.msg.text ?? '').includes('前端 #369 还在跑门禁'),
      );
      assert.ok(replyPost, 'final reply should sync to Discord');
      assert.ok(
        transport.deleted.some((d) => d.messageId === compactCard.messageId),
        'compact processing card should be auto-deleted after reply lands',
      );
    } finally {
      hub.watcher.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renders interactive permission card with terminal screen, supports refresh/allow/deny, and auto-freezes on terminal resolution', async () => {
    registerProvider(claudeProvider);
    const dir = mkdtempSync(join(tmpdir(), 'cd-perm-card-'));
    const transport = new MockTransport();
    const registry = new MemberRegistry(join(dir, 'state.json'));
    const sentRawKeys: { paneId: string; keys: string[] }[] = [];
    let currentScreen = 'Do you want to proceed?\n  rm -rf "$HOME/.cache/lint"\n❯ 1. Yes\n  2. No';

    const hub = new CarbonDonHub({
      config: {
        allowedUsers: ['u_boss'],
        sessionAllowlist: [],
        reaperIntervalMs: 0,
        watcherIntervalMs: 0,
      },
      registry,
      transport,
      verifyPresence: async () => 'ok',
      sendRawKeysFn: async (paneId, keys) => {
        sentRawKeys.push({ paneId, keys: [...keys] });
      },
      capturePaneFn: async () => currentScreen,
      permissionCaptureDelayMs: 0,
      liveEditThrottleMs: 0,
    });

    const member: Member = {
      id: 'm_perm_50',
      alias: 'review克酱',
      providerId: 'claude',
      displayName: 'Claude Code',
      emoji: '🍵',
      roleColor: 0xf47067,
      scope: 'solo',
      notifyMode: 'reply',
      paneId: '%50',
      panePid: 5000,
      paneTty: '/dev/pts/50',
      paneDisplay: 'review · claude · %50',
      cwd: dir,
      sessionId: 'sess-50',
      threadId: 'ch_solo_50',
      soloRoomKind: 'channel',
      joinedAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    };
    registry.upsert(member);

    try {
      // 1. 收到 permission_prompt → 发带终端弹窗内容与按钮的交互授权卡
      await hub.handleHookIngress('claude', {
        hook_event_name: 'Notification',
        session_id: 'sess-50',
        cwd: dir,
        paneId: '%50',
        notification_type: 'permission_prompt',
        message: 'Claude needs your permission',
      });
      const card1 = transport.posted[transport.posted.length - 1]!;
      assert.ok(card1.msg.permissionPrompt?.permId);
      assert.equal(card1.msg.permissionPrompt?.status, 'pending');
      assert.match(card1.msg.permissionPrompt?.screenTail ?? '', /rm -rf/);

      // 2. 点击刷新 → 原地更新截屏内容
      const permId1 = card1.msg.permissionPrompt!.permId;
      currentScreen = 'Updated prompt:\n  git push --force\n❯ 1. Yes\n  2. No';
      const refRes = await hub.handlePermissionAction({ permId: permId1, action: 'refresh' });
      assert.equal(refRes.ok, true);
      const refEdit = transport.edited[transport.edited.length - 1]!;
      assert.equal(refEdit.messageId, card1.messageId);
      assert.match(refEdit.msg.permissionPrompt?.screenTail ?? '', /git push --force/);

      // 3. 点击允许 → 发送 Enter，定格为 approved，重复点击返回失败
      const allowRes = await hub.handlePermissionAction({ permId: permId1, action: 'allow' });
      assert.equal(allowRes.ok, true);
      assert.deepEqual(sentRawKeys[sentRawKeys.length - 1], { paneId: '%50', keys: ['Enter'] });
      const allowEdit = transport.edited[transport.edited.length - 1]!;
      assert.equal(allowEdit.messageId, card1.messageId);
      assert.equal(allowEdit.msg.permissionPrompt?.status, 'approved');
      const dupRes = await hub.handlePermissionAction({ permId: permId1, action: 'allow' });
      assert.equal(dupRes.ok, false);

      // 4. 点击拒绝 → 发送 Escape，且不会把正在跑的实况轮次标成 interrupted
      hub.liveProgress.beginTurn(member.id, { active: true, compact: true });
      await hub.handleHookIngress('claude', {
        hook_event_name: 'Notification',
        session_id: 'sess-50',
        cwd: dir,
        paneId: '%50',
        notification_type: 'permission_prompt',
        message: 'Claude needs your permission',
      });
      const card2 = transport.posted[transport.posted.length - 1]!;
      const permId2 = card2.msg.permissionPrompt!.permId;
      const denyRes = await hub.handlePermissionAction({ permId: permId2, action: 'deny' });
      assert.equal(denyRes.ok, true);
      assert.deepEqual(sentRawKeys[sentRawKeys.length - 1], { paneId: '%50', keys: ['Escape'] });
      assert.notEqual(hub.liveProgress.get(member.id)?.interrupted, true);
      assert.equal(
        transport.edited[transport.edited.length - 1]?.msg.permissionPrompt?.status,
        'denied',
      );

      // 5. 终端自行处理或超时后收到 PostToolUse → 自动定格为 resolved_terminal
      await hub.handleHookIngress('claude', {
        hook_event_name: 'Notification',
        session_id: 'sess-50',
        cwd: dir,
        paneId: '%50',
        notification_type: 'permission_prompt',
        message: 'Claude needs your permission',
      });
      const card3 = transport.posted[transport.posted.length - 1]!;
      await hub.handleHookIngress('claude', {
        hook_event_name: 'PostToolUse',
        session_id: 'sess-50',
        cwd: dir,
        paneId: '%50',
        tool_name: 'Bash',
      });
      const termEdit = transport.edited[transport.edited.length - 1]!;
      assert.equal(termEdit.messageId, card3.messageId);
      assert.equal(termEdit.msg.permissionPrompt?.status, 'resolved_terminal');
    } finally {
      hub.watcher.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges user agent-commands.json + provider built-ins + discovered skills and executes slash commands safely', async () => {
    registerProvider(claudeProvider);
    registerProvider(agyProvider);
    const dir = mkdtempSync(join(tmpdir(), 'cd-agent-cmds-'));
    const homeDir = join(dir, 'silico-home');
    const projDir = join(dir, 'proj');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(join(projDir, '.claude', 'commands', 'git'), { recursive: true });
    mkdirSync(join(projDir, '.claude', 'skills', 'ship-pr'), { recursive: true });
    mkdirSync(join(projDir, '.gemini', 'skills', 'my-agy-skill'), { recursive: true });

    writeFileSync(
      join(homeDir, 'agent-commands.json'),
      JSON.stringify({
        common: [{ command: '/compact 保留关键结论', label: '精简压缩', emoji: '✂️' }],
        claude: ['/custom-cl'],
        agy: ['/custom-agy'],
      }),
    );
    writeFileSync(
      join(projDir, '.claude', 'commands', 'git', 'sync.md'),
      '---\ndescription: 同步主分支代码\n---\n# sync',
    );
    writeFileSync(
      join(projDir, '.claude', 'skills', 'ship-pr', 'SKILL.md'),
      '---\nname: ship-pr\ndescription: 一键提交并创建 PR\n---\n',
    );
    writeFileSync(
      join(projDir, '.gemini', 'skills', 'my-agy-skill', 'SKILL.md'),
      '---\nname: my-agy-skill\ndescription: 自定义 agy 技能\n---\n',
    );

    const transport = new MockTransport();
    const registry = new MemberRegistry(join(dir, 'state.json'));
    const sent: { paneId: string; text: string }[] = [];

    const hub = new CarbonDonHub({
      config: {
        homeDir,
        allowedUsers: ['u_boss'],
        sessionAllowlist: [],
        reaperIntervalMs: 0,
        watcherIntervalMs: 0,
      },
      registry,
      transport,
      verifyPresence: async () => 'ok',
      sendKeysFn: async (paneId, text) => {
        sent.push({ paneId, text });
      },
      capturePaneFn: async () => '',
      modelSwitchWaitMs: 0,
    });

    const claudeMember: Member = {
      id: 'm_cl_cmd',
      alias: '克酱',
      providerId: 'claude',
      displayName: 'Claude Code',
      emoji: '🟠',
      roleColor: 0xfb6f5f,
      scope: 'solo',
      notifyMode: 'reply',
      paneId: '%61',
      panePid: 6100,
      paneTty: '/dev/pts/61',
      paneDisplay: 'work · claude · %61',
      cwd: projDir,
      threadId: 'ch_cl',
      joinedAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    };
    const agyMember: Member = {
      ...claudeMember,
      id: 'm_agy_cmd',
      alias: '基米',
      providerId: 'agy',
      displayName: 'agy',
      emoji: '🔵',
      paneId: '%62',
      threadId: 'ch_agy',
    };
    registry.upsert(claudeMember);
    registry.upsert(agyMember);

    try {
      const clCmds = hub.getMemberSlashCommands(claudeMember);
      const agyCmds = hub.getMemberSlashCommands(agyMember);

      // 1. 用户配置排在最前，且按 provider 隔离
      assert.equal(clCmds[0]?.command, '/custom-cl');
      assert.equal(clCmds[1]?.command, '/compact 保留关键结论');
      assert.ok(!clCmds.some((c) => c.command === '/custom-agy'));
      assert.equal(agyCmds[0]?.command, '/custom-agy');
      assert.equal(agyCmds[1]?.command, '/compact 保留关键结论');
      assert.ok(!agyCmds.some((c) => c.command === '/custom-cl'));

      // 2. Provider 内置命令区分（Claude 有 /clear，agy 有 /new）
      assert.ok(clCmds.some((c) => c.command === '/clear' && c.source === 'builtin'));
      assert.ok(!clCmds.some((c) => c.command === '/new'));
      assert.ok(agyCmds.some((c) => c.command === '/new' && c.source === 'builtin'));

      // 3. 本地 commands/ 与 skills/ 自动扫描发现
      assert.ok(clCmds.some((c) => c.command === '/git:sync' && c.source === 'discovered'));
      assert.ok(clCmds.some((c) => c.command === '/ship-pr' && c.source === 'discovered'));
      assert.ok(agyCmds.some((c) => c.command === '/my-agy-skill' && c.source === 'discovered'));

      // 4. 执行斜杠命令（自动补前导 /，运行中安全拦截）
      const r1 = await hub.runMemberSlashCommand(claudeMember.id, 'compact');
      assert.equal(r1.ok, true);
      assert.deepEqual(sent.at(-1), { paneId: '%61', text: '/compact' });

      const r2 = await hub.runMemberSlashCommand(agyMember.id, '/new');
      assert.equal(r2.ok, true);
      assert.deepEqual(sent.at(-1), { paneId: '%62', text: '/new' });

      hub.liveProgress.beginTurn(claudeMember.id, { active: true, compact: true });
      const rBusy = await hub.runMemberSlashCommand(claudeMember.id, '/clear');
      assert.equal(rBusy.ok, false);
    } finally {
      hub.watcher.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies Claude task-notification and inter-agent tmux channel replies as background instead of user_echo', async () => {
    registerProvider(claudeProvider);
    const dir = mkdtempSync(join(tmpdir(), 'cd-bg-'));
    const claudeTranscript = join(dir, 'claude-bg.jsonl');
    writeFileSync(claudeTranscript, '');

    const registry = new MemberRegistry(join(dir, 'state.json'));
    const transport = new MockTransport();
    const hub = new CarbonDonHub({
      config: {
        allowedUsers: ['boss_1'],
        sessionAllowlist: [],
        reaperIntervalMs: 0,
        watcherIntervalMs: 0,
        cursorFile: join(dir, 'cursors.json'),
      },
      registry,
      transport,
      verifyPresence: async () => 'ok',
      sendKeysFn: async () => {},
      modelSwitchWaitMs: 0,
    });

    const leadMember: Member = {
      id: 'm_lead',
      alias: 'review克酱',
      providerId: 'claude',
      displayName: 'Claude Code',
      emoji: '🟠',
      roleColor: 0xfb6f5f,
      scope: 'group',
      notifyMode: 'reply',
      roleId: 'role_lead',
      paneId: '%50',
      panePid: 5000,
      paneTty: '/dev/pts/50',
      paneDisplay: 'work · claude · %50',
      cwd: dir,
      sessionId: 'claude-bg',
      transcriptPath: claudeTranscript,
      joinedAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    };
    const peerMember: Member = {
      ...leadMember,
      id: 'm_worker',
      alias: 'lane小弟',
      roleId: 'role_worker',
      paneId: '%308',
      panePid: 3080,
      paneTty: '/dev/pts/308',
      paneDisplay: 'work · claude · %308',
      sessionId: undefined,
      transcriptPath: undefined,
    };
    registry.upsert(leadMember);
    registry.upsert(peerMember);
    await hub.watcher.anchorNow(leadMember);

    try {
      // 1. 先由老大发一条 Discord 指令建立 lastPrompt
      await hub.handleInboundMessage({
        userId: 'boss_1',
        channelId: 'ch_warroom',
        messageId: 'boss_old_1',
        mentionedRoleIds: ['role_lead'],
        text: '<@&role_lead> 帮我看下前两个单子',
        attachments: [],
      });
      appendFileSync(
        claudeTranscript,
        [
          JSON.stringify({
            type: 'user',
            origin: { kind: 'human' },
            message: { role: 'user', content: '帮我看下前两个单子' },
          }),
          JSON.stringify({
            type: 'assistant',
            message: { id: 'a1', stop_reason: 'end_turn', content: [{ type: 'text', text: '正在看，稍后回报。' }] },
          }),
        ].join('\n') + '\n',
      );
      await hub.watcher.tick();

      // 2. Claude 原生 <task-notification> 唤醒并完成回复 → 不发 user_echo，且 replyTo 切为 background（不沿用旧 Discord 提问）
      const beforeBg = transport.posted.length;
      appendFileSync(
        claudeTranscript,
        [
          JSON.stringify({
            type: 'user',
            origin: { kind: 'task-notification', producer: 'session-task' },
            promptSource: 'system',
            turnOrigin: 'task_notification',
            message: {
              role: 'user',
              content:
                '<task-notification>\n<task-id>buqnz682s</task-id>\n<status>completed</status>\n<summary>Background command "Retry IB-721 merge" completed (exit code 0)</summary>\n</task-notification>',
            },
          }),
          JSON.stringify({
            type: 'assistant',
            message: { id: 'a2', stop_reason: 'end_turn', content: [{ type: 'text', text: 'IB-721 已合入 testing。' }] },
          }),
        ].join('\n') + '\n',
      );
      await hub.watcher.tick();
      const bgPosts = transport.posted.slice(beforeBg);
      assert.equal(bgPosts.filter((p) => p.msg.style === 'user_echo').length, 0);
      const bgReply = bgPosts.find((p) => p.msg.style === 'reply');
      assert.deepEqual(bgReply?.msg.replyTo, {
        text: 'Background command "Retry IB-721 merge" completed (exit code 0)',
        source: 'background',
      });

      // 3. 无后续发言的静默 <task-notification> 不应弹出空实况卡或任何消息
      const beforeSilent = transport.posted.length;
      appendFileSync(
        claudeTranscript,
        JSON.stringify({
          type: 'user',
          origin: { kind: 'task-notification', producer: 'session-task' },
          promptSource: 'system',
          turnOrigin: 'task_notification',
          message: {
            role: 'user',
            content:
              '<task-notification>\n<task-id>b4ok</task-id>\n<summary>Monitor event: "watch expired"</summary>\n</task-notification>',
          },
        }) + '\n',
      );
      await hub.watcher.tick();
      assert.equal(transport.posted.length, beforeSilent);

      // 4. 跨 pane tmux-reply / tmux-dispatch → 不发 user_echo，且 replyTo 切为 background（并解析在场小弟别名）
      const beforeTmux = transport.posted.length;
      appendFileSync(
        claudeTranscript,
        [
          JSON.stringify({
            type: 'user',
            origin: { kind: 'human' },
            promptSource: 'typed',
            turnOrigin: 'human',
            message: {
              role: 'user',
              content:
                '<pasted_content id="2a84">\nDONE: IB-613 两缺陷已修\nReport in: /repo/docs/tmux-channel/20261205-ib613.md\n\n[reply from tmux pane %308, re: the task you dispatched.]\n</pasted_content id="2a84">',
            },
          }),
          JSON.stringify({
            type: 'assistant',
            message: { id: 'a3', stop_reason: 'end_turn', content: [{ type: 'text', text: '收到，准备合入 IB-613。' }] },
          }),
        ].join('\n') + '\n',
      );
      await hub.watcher.tick();
      const tmuxPosts = transport.posted.slice(beforeTmux);
      assert.equal(tmuxPosts.filter((p) => p.msg.style === 'user_echo').length, 0);
      const tmuxReply = tmuxPosts.find((p) => p.msg.style === 'reply');
      assert.deepEqual(tmuxReply?.msg.replyTo, {
        text: 'lane小弟 (%308) 回报：DONE: IB-613 两缺陷已修',
        source: 'background',
      });

      // 5. 真人本地终端输入仍正常回显 user_echo 与 source: 'terminal'
      const beforeTerm = transport.posted.length;
      appendFileSync(
        claudeTranscript,
        [
          JSON.stringify({
            type: 'user',
            origin: { kind: 'human' },
            promptSource: 'typed',
            turnOrigin: 'human',
            message: { role: 'user', content: '看下还有没有别的单子' },
          }),
          JSON.stringify({
            type: 'assistant',
            message: { id: 'a4', stop_reason: 'end_turn', content: [{ type: 'text', text: '都清空了。' }] },
          }),
        ].join('\n') + '\n',
      );
      await hub.watcher.tick();
      const termPosts = transport.posted.slice(beforeTerm);
      assert.equal(termPosts.filter((p) => p.msg.style === 'user_echo').length, 1);
      const termReply = termPosts.find((p) => p.msg.style === 'reply');
      assert.deepEqual(termReply?.msg.replyTo, {
        text: '看下还有没有别的单子',
        source: 'terminal',
      });
    } finally {
      hub.watcher.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
