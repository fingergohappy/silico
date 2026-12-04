---
Last-Updated: 2026-12-04
Status: Updated (renamed from carbon-don → silico)
---

# 设计文档：SiliCo · 硅基事务所 (`silico`)

> **One carbon boss, a crew of silicon agents.**
> 一个碳基老大坐镇私人 Discord 作战室（**硅基事务所**），用 **Hook + 原生会话** 驱动消息自动同步，用 **Skill + Discord 斜杠指令** 双向管理进退场，并同时支持 **同群多马甲（不切框）**、**专属子区单聊（免 `@`）** 与 **跨机集群** 三种模式。

---

## 1. 目标与边界

### 1.1 核心目标
1. **群聊 / 单聊自由选择**：
   - **群聊模式（默认，`group`）**：多个小弟汇集在同一个 Discord 作战频道（`#warroom`），以独立头像与名字发言，老大无需来回切换聊天框，Reply 或 `@小弟` 即可精准批示。
   - **单聊模式（`solo`）**：在 `#warroom` 下自动拉出专属 Thread（子区），进去直接打字无需 `@`，退场自动归档锁定（侧栏收起，历史永久保留）。
2. **Hook + 原生会话为主通道（参考 `agent-remote`）**：
   - 首批一等公民：**Claude Code + `agy`**（本机均已实机核实 Hook 与 JSONL 会话格式）。
   - 小弟说完回复自动推到 Discord，**不靠 Agent 记着调 `say`**，不怕 compact 失忆。
   - 仅已 `join` 进花名册的 `pane_id` 才会推送，其它日常终端静默不受打扰。
3. **双向进退群 + 自动兜底回收**：
   - **进群**：终端里对 Agent 说「加入 discord」（触发 Skill 调 `silico join`），或在 Discord 里直接敲 `/join` 挑选本机活着的 tmux pane。
   - **退群**：终端对 Agent 说「退出 discord」（调 `silico leave`），或在 Discord 里敲 `/leave`（自动补全）、Reply `退下`、点「🚪 退下」按钮；终端关闭或退回裸 shell 时 30s 巡检自动回收。
4. **双适配器解耦**：左侧 `providers/` 屏蔽 Agent 差异，右侧 `transports/` 屏蔽聊天平台差异，中间 `core/` 零外部 SDK 依赖。

### 1.2 与 `agent-remote` 的定位区别

| 维度 | `agent-remote` | `silico` |
|------|---------------|--------------|
| 平台与形态 | Telegram 单 Bot + 一 pane 一 Topic | Discord 硅基事务所（同群多马甲 + 可选专属 Thread 单聊 + 多机集群） |
| 首批支持 | Claude Code / Codex / Pi | **Claude Code + `agy`**（架构可插拔扩展 Codex / Pi） |
| 进退入口 | 仅 TG `/agents` 与 `/unbind` | **终端 Skill 口头进退 + Discord `/agents` `/leave` 按钮双向** |
| 默认粒度 | 全量镜像含工具行 | **群聊默认只推最终答复**（防刷屏）；单聊可展开或 `/mode` 切换 |

### 1.3 非目标（MVP 阶段不做）
- 不真建/真删多个 Discord Bot 账号，不碰用户态协议（零风控）。
- 退群默认**只摘路由、不杀 tmux 进程**，也不发废话唤醒空转 Agent。
- 不自建独立对话审计库：Discord 频道与归档 Thread 本身即历史。
- `PreToolUse` 阻塞式权限审批按钮放到 **M2** 作为 `--approval` 可选开关。

---

## 2. 技术栈（纯 TypeScript 单仓）

- **运行时**：Node ≥ 20.12.0（安装预构建 Release）；若从源码运行/测试，建议 Node ≥ 22.18.0（开发期原生运行 `.ts`，发版 `tsc` 编到 `dist/`）。
- **单仓四入口**：
  - `src/main.ts`：常驻 daemon（Discord Gateway + 本地 HTTP 控制面 + Hook Ingress + TranscriptWatcher + Reaper）。
  - `src/cli.ts`：轻量 CLI（`silico join / leave / crew / setup / doctor / say / send` 等），不引入 `discord.js`，毫秒级启动。
  - `src/cluster/node-runner.ts`：远端轻量节点入口（`silico node`），**无需 Discord Token**，通过 WebSocket 接入主 Hub。
  - `hooks/silico-hook.sh`：极薄 Hook 转发脚本（补 `TMUX_PANE` → HMAC 签名 → POST 本机 ingress，失败静默退出 0，绝不拖垮 Agent）。
- **主依赖**：`discord.js` v14（Gateway / REST / Application Webhook / Threads / Slash Commands + Autocomplete / Components）、`ws`（集群 WebSocket）、`undici`（HTTP 客户端）。
- **状态落盘**：`~/.config/silico/state.json` + `cursors.json` + `collab-trust.json` + `dm-reception.json`（`0600` 权限、原子写）。

---

## 3. 双适配器总体架构

```text
  左侧：Agent 适配器 (src/providers/)         中间：纯净核心 (src/core/)           右侧：IM 适配器 (src/transports/)
 ┌─────────────────────────────┐        ┌──────────────────────────────┐        ┌──────────────────────────────┐
 │ · providers/claude          │        │ · SessionIndex (pane↔会话文件) │        │ · transports/discord (M1)    │
 │   - ~/.claude/settings.json │        │ · MemberRegistry (作战室花名) │        │   - 1 Bot (Gateway/命令/按钮) │
 │   - projects/<cwd>/*.jsonl  │───────▶│ · TranscriptWatcher (三层触发)│◀──────▶│   - 1 App Webhook (动态马甲)  │
 │ · providers/agy             │ 统一    │ · Router (单聊→Reply→@→单人)  │  统一   │   - 群聊: 临时 Mention Role  │
 │   - ~/.gemini/config/hooks  │ 事件与  │ · TmuxInjector (四重守卫注入) │ 消息与  │   - 单聊: 专属 Thread 归档    │
 │   - brain/.../transcript*   │ 对话项  │ · Reaper (30s巡检 + 孤儿清理)  │ 身份   │   - 2000字切片 / .md 附件     │
 │ · (未来可插 codex / pi)      │        │ · Hub HTTP (/v1/* + /ingress)│ 接口   │ · (未来可选 slack/mattermost) │
 └─────────────────────────────┘        └──────────────┬───────────────┘        └──────────────────────────────┘
                                                       │
                                                       ▼
                                         底层设施 (src/infra/)
                                         tmux · process-tree · state-fs · logger
```

> **多机集群扩展**：`src/cluster/` 在核心两侧之外新增一条 WebSocket 通道。主 Hub（`silico daemon`）运行 `ClusterHubServer`，远端工作节点（`silico node`）运行 `CarbonDonNode`，通过 HMAC-SHA256 鉴权的 WebSocket 把多台机器的 `tmux` pane 汇聚到同一个 Discord 事务所。

### 3.1 左侧接口：`AgentProvider`（`src/providers/types.ts`）
`core/` 不得认识任何某家私有字段（如 `PLANNER_RESPONSE`、`USER_REQUEST`、`transcript_path`）：

```ts
export type ChatEntry = {
  role: 'user' | 'assistant' | 'tool';
  text: string;
  /** 本条是否为一轮结束的最终答复（群聊默认 reply 模式只推 isFinal 或 user） */
  isFinal?: boolean;
  ts?: string;
};

export type NormalizedHookEvent = {
  providerId: string;
  paneId?: string;
  sessionId?: string;
  transcriptPath?: string;
  cwd?: string;
  type: 'session_start' | 'user_prompt' | 'turn_done' | 'tool_use' | 'permission' | 'error' | 'session_end';
  summary?: string;
  ts: string;
};

export interface AgentProvider {
  readonly id: 'claude' | 'agy' | string;
  readonly displayName: string;
  detect(ctx: DetectContext): DetectResult | null;
  normalizeHook(raw: unknown): NormalizedHookEvent | null;
  pollTranscript(ref: TranscriptRef, cursor: unknown): Promise<TranscriptPollResult | null>;
  fetchHistory(ref: TranscriptRef, limit: number): Promise<ChatEntry[]>;
  formatInput?(text: string): { keys: string; enter?: boolean; enterDelayMs?: number };
}
```

#### 首批两个 Provider 的实机规格（已验证）
- **`providers/claude`**：
  - 进程识别：`comm` 命中 `claude` 或 node 包装器命令行特征（复用 `agent-remote` 三道前台门槛）。
  - Hook：`~/.claude/settings.json`（`SessionStart` / `UserPromptSubmit` / `PostToolUse` / `Stop` / `Notification` / `SessionEnd`）。
  - 会话：`~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`，按 byte offset 增量读。
- **`providers/agy`**：
  - 进程识别：实机确认 `comm = agy`，`stat = Sl+`，直接挂在 tmux pane shell 下，`$TMUX_PANE` 完整透传。
  - Hook：`~/.gemini/config/hooks.json`（`SessionStart` / `PreInvocation` / `PostToolUse` / `Stop`，camelCase JSON 自带 `conversationId`、`transcriptPath`、`cwd`、`terminationReason`、`fullyIdle`）。
  - 会话：`transcript.jsonl` 按 byte offset 增量读；提取 `USER_INPUT` 中的 `<USER_REQUEST>...</USER_REQUEST>` 与 `PLANNER_RESPONSE`（无 `tool_calls` 且 `content` 非空）的最终答复；若 `truncated_fields` 含 `"content"` 则回读同目录 `transcript_full.jsonl` 对应 `step_index`。

### 3.2 右侧接口：`ChatTransport`（`src/transports/types.ts`）
`core/` 不得 import `discord.js`，全链路可用内存 `MockTransport` 单测：

- **出站方法**：
  - `spawnPersona(member)`：
    - `scope === 'group'` → 创建临时可提及 Role `@<alias>`，用 Application Webhook 在主群发入群卡片（附「🚪 退下」按钮）。
    - `scope === 'solo'` → 在主群下创建专属 Public Thread `<alias>`，用同一 Webhook 带 `threadId` 在子区内发入群卡片（附「🚪 退下」按钮），**不建 Role**。
  - `dismissPersona(member, reason)`：
    - Webhook 发退场提示 → 禁用入群卡按钮 → `group` 删除临时 Role / `solo` 归档并锁定 Thread（`archived: true, locked: true`）。
  - `postAs(member, payload)`：以该小弟的 `username` + `avatar_url`（以及 `solo` 时的 `threadId`）发送正文或附件；适配器内部自动处理 2,000 字切片与超长转 `.md` 附件，返回 `messageIds[]` 给 Core 写入 Reply 索引。
  - `react(channelOrThreadId, messageId, emoji)` / `replyNotice(channelOrThreadId, messageId, text)`。
  - `cleanupOrphanRoles(activeRoleIds)`：启动对账清理遗留 Role。
- **入站回调**：
  - `onUserMessage({ userId, channelId, threadId?, messageId, replyToMessageId?, mentionedRoleIds, text, attachments })`
  - `onCommand({ kind, userId, channelId, threadId?, args })`
  - `onAction({ kind: 'dismiss' | 'join_pane', userId, targetId, interaction })`

---

## 4. 核心流程设计

### 4.1 全局会话索引（`SessionIndex`）与隔离
- `silico setup` 幂等安装 Claude Code 和 `agy` 的 hooks（不破坏现有配置，含 `agent-remote` 等其他 hook）。
- 任意 pane 触发 hook 时，daemon 都会悄悄记录 `paneId → { providerId, sessionId, transcriptPath, cwd, updatedAt }` 到内存 `SessionIndex`。
- **强隔离**：只有出现在 `MemberRegistry`（即已 `join`）的 `paneId` 才会触发推送与镜像；未入群的终端完全不向 Discord 发任何消息。
- **精准绑定**：当你已经和 Claude / `agy` 聊了 10 轮后才说「加入 discord」，因为 `silico join` 本身由工具调用触发（或之前已有 hook），`SessionIndex` 里已经钉死了该 `paneId` 的精确 `transcriptPath`，哪怕同目录开 3 个窗口也绝不串线。

### 4.2 入群（双向）
- **终端侧（Skill 触发）**：
  - 「加入 discord」/「叫 auth 加入 discord」→ `silico join [--name auth] [--solo] [--task "..."]`
  - CLI 读 `$TMUX_PANE`（未透传时沿父进程树反查 `tmux list-panes`），采集 `panePid`、`paneTty`、`cwd`、前台 Agent 类型，调 `POST http://127.0.0.1:7390/v1/members/join`。
  - 同一 `paneId` 重复 `join` 幂等更新。
  - **游标起点**：首次入群从 `transcriptPath` **当前文件末尾**起跟，不把入群前的旧历史灌爆群；想补看之前对话可用 `/history`。
- **Discord 侧（`/agents` 指令）**：
  - 在群里敲 `/agents`，daemon 实时扫描本机及集群节点 tmux 中活着的 Claude / `agy` pane，以可视化面板展示，可选 `group | solo | collab` 和 `alias`，点选即拉入群。

### 4.3 自动推送（`TranscriptWatcher`）与防刷屏策略
沿用 `agent-remote` 经验证的三层触发：**Hook 到达 `kick()`（防抖 250ms） + `fs.watch(transcriptPath)` + 低频 20s 兜底轮询**，游标持久化在 `cursors.json`。

| 模式 (`notifyMode`) | 推什么 | 默认用于 |
|---------------------|--------|---------|
| **`reply`（群聊默认）** | 每轮最终答复 + 报错/等待 + 终端用户输入精简回显（`> 👤 终端: ...`） | `group` 模式 |
| **`verbose`** | 以上全部 + 工具调用摘要（折叠/代码块） | 可通过 `/mode` 按小弟开启，`solo` 模式可选 |
| **`quiet`** | 只推报错与阻塞，不推日常答复（仍可注入与 `/history`） | 临时免打扰 |

- **回声去重（Echo Guard）**：通过 Discord 注入进 tmux 的老大发言，当它随后出现在原生 `transcript.jsonl` 的 `user` 记录里时，由 `EchoGuard`（按 `paneId + 归一化文本 + 时间窗`）识别并跳过回显，绝不重复发一遍！

### 4.4 老大遥控注入（`Router` + `TmuxInjector`）
- **鉴权**：仅处理 `ALLOWED_USERS` 白名单里的老大消息。
- **路由优先级（绝不瞎猜）**：
  - **P0（单聊专属房间）**：消息来自某个 `solo` 小弟的专属 `threadId` → 直接投给该小弟（免 Reply、免 `@`）。
  - **P1（Reply 精准路由）**：消息回复了某条历史消息 → 查 `messageToMember[replyToMessageId]`；若命中但已退场则明确报错提示，不落空。
  - **P2（Role `@` 点名）**：匹配 `mentionedRoleIds`，支持一次 `@` 多个小弟并发投递。
  - **P3（文本 `@alias` 兜底）**：兼容 Role 降级或手敲 `@alias`。
  - **P4（主群无指定目标）**：主群内只有 **1** 个在场小弟时直接投递；有 **≥ 2** 个小弟时不猜测，提示请 Reply / `@小弟` / `/all`。
- **注入前四重安全校验**：
  1. `paneAlive(paneId)` 为真；
  2. `panePid(paneId)` 与入群指纹一致；
  3. 进程树前台作业校验通过（确为对应 `claude` / `agy` 且未挂起，**绝不向裸 shell 注入**）；
  4. 若配置 `SESSION_ALLOWLIST`，校验 session 在白名单内。
- **投递与回执**：
  - 多行/长文本走 `tmux load-buffer` + `paste-buffer -p -r -d -t %paneId`，延迟 150ms 后单独发送 `Enter`；
  - 若消息带图片/文件附件，自动下载到临时目录并把本地绝对路径拼在文本末尾交给 Agent；
  - 注入成功给老大消息贴 `📨` reaction（安静不刷屏）；失败则直接回复报错并视情况自动回收。

### 4.5 退群与自动回收（三路汇聚同一幂等逻辑）
1. **Agent 自主退群**：终端说「退出 discord」→ Skill 调 `silico leave [--note "临别摘要"]`。
2. **Discord 主动请出**：
   - `/leave`（动态补全下拉选小弟或 `all`）
   - Reply 它某条消息发 `退下` 或 `/leave`
   - 点入群卡片或 `/crew` 花名册上的 **「🚪 退下」** 按钮
3. **自动巡检兜底（`Reaper`）**：每 30 秒检查所有在场小弟的 pane 与前台状态，离线即自动调用 `dismissMember` 回收 Role / 归档 Thread；daemon 启动时自动对账清理遗留孤儿 Role。

---

## 5. Discord 指令一览

| 指令 / 手势 | 作用 |
|------------|------|
| **专属子区直接打字** | 单聊模式直接注入对应小弟 |
| **主群 Reply / `@小弟` + 打字** | 精准注入给对应小弟（支持多 `@`） |
| **主群 Reply + `退下` / `/leave`** | 让该小弟立刻退出群聊 |
| `/agents` | 浏览集群所有运行中的 Agent，按机器 + session 筛选、预览上下文、一键拉入大厅/单聊/协作群或退场 |
| `/leave [target] [all]` | 让指定小弟或全员退下（动态补全） |
| `/end` | 在单聊频道/子区一键结束当前单聊并清理房间 |
| `/rename <target> <name>` | 给指定小弟改名 |
| `/crew` | 查看在场花名册（含群聊/单聊状态、pane、cwd、快捷退下按钮） |
| `/mode <target> <reply\|verbose\|quiet>` | 切换指定小弟的推送粒度 |
| `/keys [target] [key]` | 打开遥控面板：热切模型、切换 effort、发送 Esc / Alt+M 等快捷键 |
| `/tmux <list\|new-session\|new-window\|run\|kill>` | 跨机远程操控任意节点的 tmux 会话、窗口、执行命令与实时看屏 |
| `/history <target> [n]` | 按需拉取某小弟最近 N 条原生对话历史 |
| `/all <text>` | 显式广播给主群所有在场小弟 |
| `/clear [count]` | 一键清空当前频道/子区消息（可选最近 N 条） |
| `/collab <bind\|unbind\|join\|back\|trust\|status>` | 热绑定/解绑共享协作频道、派驻/撤回成员、管理信任白名单与熔断轮数 |
| `/dm <bind\|off\|status>` | 配置 Bot 私信接待员与个人代理模式 |
| `/ping` | 检查 daemon、Discord、tmux 与集群节点状态 |

---

## 6. Skill 设计（`skills/silico/SKILL.md`）

极简通用 Skill，软链至 `~/.claude/skills/silico` 与 `~/.gemini/config/skills/silico`：
- **入群/切换**：用户说「加入事务所」「加入 silico」「单聊加入 silico」「转单聊」「派去协作群」等 → 调 `silico join [--name ...] [--solo|--group|--collab]`。
- **发图/文件**：用户说「把这张图发到事务所」→ 调 `silico send /path/to/image.png [--text "说明"]`。
- **改名**：用户说「事务所改名叫基米」→ 调 `silico rename 基米`。
- **退群**：用户说「退出 discord」「退出 silico」「做完就退出事务所」等 → 调 `silico leave [--note "..."]`。
- **无需操心汇报**：常规对话与最终回复由 Hook + 原生会话自动同步进 Discord，Agent 像平时一样正常回答即可。

---

## 7. 目录结构

```text
silico/
├── docs/
│   └── design.md                  # 本文档
├── hooks/
│   └── silico-hook.sh             # Claude / agy 统一薄 hook 转发脚本
├── skills/
│   └── silico/
│       └── SKILL.md               # Claude / agy 共用 Skill（join / leave / send / rename / switch）
├── src/
│   ├── main.ts                    # daemon 入口
│   ├── cli.ts                     # CLI 入口（join / leave / crew / setup / doctor / send / say / dm ...）
│   ├── setup.ts                   # 幂等安装 hooks、skills、CLI 与开机自启
│   ├── service.ts                 # 跨平台开机自启服务（Linux systemd / macOS launchd）
│   ├── config.ts                  # ~/.config/silico/.env 解析
│   ├── core/
│   │   ├── hub.ts                 # CarbonDonHub 核心业务编排层
│   │   ├── session-index.ts       # 全局 paneId ↔ transcriptPath 轻量索引
│   │   ├── registry.ts            # MemberRegistry（花名册、消息索引、持久化）
│   │   ├── transcript-watcher.ts  # Hook kick + fs.watch + 轮询 + 游标持久化
│   │   ├── echo-guard.ts          # Discord 注入消息的回声去重
│   │   ├── router.ts              # P0(单聊) → P1(Reply) → P2(@Role) → P3 → P4
│   │   ├── injector.ts            # 四重在场校验 + tmux 注入
│   │   ├── reaper.ts              # 30s 巡检回收 + 启动孤儿 Role 清理
│   │   ├── hub-http.ts            # 127.0.0.1 控制面（/v1/* + /ingress HMAC）
│   │   ├── discover.ts            # 本机 tmux Agent 发现
│   │   ├── avatars.ts             # 头像池与 Discord CDN 同步
│   │   ├── media.ts               #  inbound/outbound 图片与文件处理
│   │   ├── mentions.ts            # @alias / @role / collab  mention 解析
│   │   └── queue.ts               # 待发消息队列与编辑/撤回
│   ├── cluster/
│   │   ├── hub-bridge.ts          # 主 Hub WebSocket 服务端
│   │   ├── node-runner.ts         # 远端轻量节点运行器（CarbonDonNode）
│   │   └── protocol.ts            # 集群帧协议与 pane 引用序列化
│   ├── providers/
│   │   ├── types.ts               # AgentProvider 接口
│   │   ├── registry.ts
│   │   ├── builtins.ts            # 注册内置 provider
│   │   ├── shortcuts.ts           # 模型/effort/快捷键映射
│   │   ├── detect-foreground.ts   # 通用前台进程树识别
│   │   ├── transcript-io.ts       # byte offset 增量行读取器
│   │   ├── claude/                # Claude Code provider
│   │   └── agy/                   # agy provider
│   ├── transports/
│   │   ├── types.ts               # ChatTransport 抽象接口
│   │   └── discord/
│   │       ├── adapter.ts         # ChatTransport 实现
│   │       ├── webhook.ts         # App Webhook 自动 ensure、切片、附件、按钮
│   │       ├── roles.ts           # 临时 Role 增删与孤儿清理
│   │       ├── threads.ts         # 单聊专属 Thread/Channel 创建与归档锁定
│   │       ├── commands.ts        # Slash Commands + 动态 Autocomplete
│   │       └── format.ts          # 2000字分片 & Markdown 渲染
│   └── infra/
│       ├── tmux.ts                # tmux CLI 封装（paste-buffer -p -r -d）
│       ├── process-tree.ts        # ps 进程树采集与父进程反查 paneId
│       ├── state-fs.ts            # 原子写 JSON + 0600 权限
│       └── logger.ts
└── test/                          # node:test 单测与集成测试
```

---

## 8. Discord 一次性准备清单

1. 新建私人 Discord Server，准备一个主群频道（如 `#事务所大厅`）。
2. 在 [Discord Developer Portal](https://discord.com/developers/applications) 新建 Application（如 `SiliCo` 或 `硅基管家`）→ **Bot**：
   - 获取并保存 **Bot Token**；
   - 开启 Privileged Gateway Intent：**`MESSAGE CONTENT INTENT`**（否则 Bot 收不到聊天正文）。
3. 在 **OAuth2 → URL Generator**：
   - Scopes：`bot`、`applications.commands`；
   - Bot Permissions：
     - `View Channels`
     - `Manage Channels`（用于创建独立单聊频道；未开启时自动降级为 Thread 子区）
     - `Manage Roles`
     - `Manage Webhooks`
     - `Manage Messages`
     - `Send Messages`
     - `Send Messages in Threads`
     - `Create Public Threads`
     - `Manage Threads`
     - `Embed Links`
     - `Attach Files`
     - `Read Message History`
     - `Add Reactions`
4. 打开邀请链接把 Bot 拉进 Server，在 Discord 设置 → 高级中开启 **开发者模式**，复制 **Server ID**、**Channel ID**、**你的 User ID** 填入 `.env`。

> 多机集群场景下，建议把主 Hub 的 `CLUSTER_HOST` 绑定到 Tailscale 内网 IP，并确保节点机可通过该 IP 访问 `CLUSTER_PORT`（默认 `7391`）。

---

## 9. 里程碑规划

- **M0 — 立项与设计（已完成）**：仓库骨架 + 定稿设计文档 + Discord 环境准备。
- **M1 — 最小闭环（MVP，已实现）**：
  - `infra/` + `providers/claude` + `providers/agy`（含 `silico setup` 自动装 hook）
  - `core/`（SessionIndex / MemberRegistry / TranscriptWatcher / EchoGuard / Router / TmuxInjector / Reaper / Hub HTTP）
  - `transports/discord/`（Gateway + App Webhook + 临时 Role + 单聊 Thread/Channel + `/agents` `/leave` `/crew` `/mode` `/all` `/ping` + 退下按钮）
  - `cli.ts`（`join / leave / crew / setup / doctor`）+ `skills/silico/SKILL.md`
- **M1.5 — 集群与协作（已实现）**：
  - `src/cluster/` 多机 WebSocket 集群（Hub + Node）
  - `/tmux` 跨机远程 tmux 控制台
  - `/keys` 模型/effort/快捷键遥控面板
  - `/collab` 共享协作群与 hop guard 防循环
  - `/dm` Bot 私信接待员与个人代理模式
  - 待发消息队列编辑/撤回与呼吸灯实时进度卡片
  - `silico service` 跨平台开机自启
- **M2 — 体验打磨（进行中 / 部分实现）**：
  - `/history` 补拉入群前历史、群聊/单聊中途互切（`/solo` `/group`，已实现）
  - 可选 `--approval` 开关：Claude Code & `agy` `PreToolUse` 按钮审批
  - 更完善的代理配置与部署文档
- **M3 — 按需扩展（未来）**：
  - 新增 `providers/codex` / `providers/pi`
  - Agent ↔ Agent 群内互 `@`（已在 `/collab` 中部分支持）
  - 多作战频道（按项目进不同频道）
