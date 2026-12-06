/**
 * Agent Provider 适配器契约。
 *
 * 铁律：core/、transports/、cli.ts 与 setup.ts 不得认识任何某家 Agent 的私有字段、
 * 路径或 hook 格式。新增一个 Agent（如 codex / pi）只需在 src/providers/<id>/ 实现
 * 本接口并在 src/providers/builtins.ts 注册一行即可。
 */
import type { ProcNode } from '../infra/process-tree.ts';

export type DetectContext = {
  paneId: string;
  panePid: number;
  paneTty: string;
  fgCommand: string;
  cwd: string;
  processTree: ProcNode[];
};

export type DetectResult = {
  providerId: string;
  confidence: number;
  label: string;
  /** 命中的前景 Agent 进程 PID（用于通过 /proc/<pid>/fd 精确反查原生会话） */
  pid?: number;
};

export type NormalizedHookEventType =
  | 'session_start'
  | 'user_prompt'
  | 'tool_use'
  | 'question'
  | 'turn_done'
  | 'waiting'
  | 'permission'
  | 'error'
  | 'session_end';

export type NormalizedHookEvent = {
  providerId: string;
  paneId?: string;
  sessionId?: string;
  transcriptPath?: string;
  cwd?: string;
  type: NormalizedHookEventType;
  summary?: string;
  /** 仅当 type === 'question' 时存在：来自 PreToolUse/PermissionRequest(AskUserQuestion) 的完整题目与选项 */
  questions?: PromptQuestion[];
  ts: string;
};

export type PromptQuestionOption = {
  label: string;
  description?: string;
};

export type PromptQuestion = {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: PromptQuestionOption[];
};

export type ChatEntry = {
  role: 'user' | 'assistant' | 'tool' | 'thinking' | 'tool_result' | 'question' | 'background';
  text: string;
  /** 仅当 role === 'assistant' 时有意义：true 表示本轮最终答复（非中间过渡/工具调用） */
  isFinal?: boolean;
  /** 工具调用的可读单行摘要（如 `Bash(npm test)`） */
  toolLabel?: string;
  /** 仅当 role === 'tool_result' 时有意义：标记工具执行是否报错 */
  isError?: boolean;
  /** 仅当 role === 'question' 时有意义：来自 ask_question / AskUserQuestion 的结构化选项 */
  questions?: PromptQuestion[];
  ts?: string;
};

export type TranscriptRef = {
  paneId: string;
  sessionId?: string;
  transcriptPath?: string;
  cwd?: string;
};

export type TranscriptPollResult = {
  nextCursor: unknown;
  entries: ChatEntry[];
  source?: string;
};

export type HookInstallContext = {
  /** hooks/silico-hook.sh 的绝对路径 */
  hookScriptPath: string;
  /** 用于测试重定向 HOME，默认 process.env */
  env?: NodeJS.ProcessEnv;
};

export type HookInstallReport = {
  providerId: string;
  path: string;
  action: 'created' | 'updated' | 'unchanged' | 'removed' | 'skipped';
  note?: string;
};

export type ProviderShortcut = {
  /** 稳定标识（如 'esc', 'alt_m', 'shift_tab', 'ctrl_c', 'ctrl_o', 'up', 'down', 'enter'） */
  id: string;
  /** 按钮展示短标签（手机窄屏友好） */
  label: string;
  /** 简短用途说明 */
  description: string;
  emoji?: string;
  tone?: 'primary' | 'secondary' | 'danger';
  /** primary = Provider 专属高频快捷键行；nav = 方向/确认行 */
  group?: 'primary' | 'nav';
  /** 传给 tmux send-keys 的按键序列（不自动补回车） */
  tmuxKeys: readonly string[];
  /** 聊天口令别名（不含前导 !，大小写不敏感） */
  aliases?: readonly string[];
};

export type ModelFamilyOption = {
  /** 稳定标识（如 agy: 'gemini-4-neon' / 'gemini-pro-orchestrator-neon'；claude: 'opus'） */
  id: string;
  /** 展示名（如 'Gemini 4 Neon' / 'Claude Opus 5.5'） */
  label: string;
  /** 可选简短副标题（供下拉菜单说明） */
  description?: string;
  /** 该模型支持的思考强度档位（有序）；空数组代表推理预算固定、不可调档 */
  efforts: readonly string[];
  /** 切到此模型且当前档位不适用时的默认档位 */
  defaultEffort?: string;
  /** 可选：将 effort 映射为具体模型 ID（如 agy 的 gemini-4-neon-high） */
  variantIds?: Readonly<Record<string, string>>;
};

export type ModelStateSnapshot = {
  /** 当前模型展示名（如 'Gemini 4 Neon' / 'Opus 5.5'） */
  currentModelLabel?: string;
  /** 当前命中的模型系列 ID（用于下拉框高亮当前项） */
  currentFamilyId?: string;
  /** 当前完整模型 ID（若已知） */
  currentModelId?: string;
  /** 当前思考强度（小写：low / medium / high / xhigh / max / auto） */
  currentEffort?: string;
  /** 可选模型列表 */
  models: readonly ModelFamilyOption[];
  /** 当前模型允许切换的思考强度档位（空数组表示不支持调档） */
  availableEfforts: readonly string[];
  supportsModelSwitch: boolean;
  supportsEffortSwitch: boolean;
};

export type AgentSlashCommand = {
  /** 完整斜杠命令（以 `/` 开头，可附默认参数，如 `/compact` 或 `/compact 保留结论`） */
  command: string;
  /** 展示名（缺省使用 command） */
  label?: string;
  /** 简短说明（用于下拉选项描述） */
  description?: string;
  /** 可选 Emoji 前缀 */
  emoji?: string;
  /** 来源：user=配置文件注册 | builtin=Provider 内置 | discovered=本地扫描到的 commands/skills */
  source?: 'user' | 'builtin' | 'discovered';
};

export interface AgentProvider {
  readonly id: string;
  readonly displayName: string;
  readonly emoji: string;
  /** Discord 临时 Role 的默认十六进制色值 */
  readonly roleColor: number;
  /** 该 Agent 适配的快捷键清单（供遥控面板与 !key 聊天口令使用） */
  readonly shortcuts?: readonly ProviderShortcut[];
  /** Provider 原生内置常用斜杠命令（如 Claude 的 /compact /clear，agy 的 /compact /new /plan） */
  readonly slashCommands?: readonly AgentSlashCommand[];
  /** 可选：动态扫描该 Provider 本地自定义命令（commands/）与已安装 Skills */
  discoverSlashCommands?(ctx: {
    cwd?: string;
    transcriptPath?: string;
    env?: NodeJS.ProcessEnv;
  }): AgentSlashCommand[];

  /** 判定某个 tmux pane 前台是否正在运行本 Agent */
  detect(ctx: DetectContext): DetectResult | null;

  /** 将各自私有 Hook JSON 归一化为统一事件 */
  normalizeHook(raw: unknown): NormalizedHookEvent | null;

  /** 增量读取原生会话文件的新增对话项 */
  pollTranscript(
    ref: TranscriptRef,
    cursor: unknown,
    env?: NodeJS.ProcessEnv,
  ): Promise<TranscriptPollResult | null>;

  /** 按需拉取最近 N 条对话历史（用于 /history 与上下文预览） */
  fetchHistory(
    ref: TranscriptRef,
    limit: number,
    env?: NodeJS.ProcessEnv,
  ): Promise<{ entries: ChatEntry[]; source?: string }>;

  /**
   * 在尚未收到 hook 时，尝试直接根据进程 PID / cwd 反查原生会话路径。
   * `allowCwdFallback` 仅用于上下文预览；持续镜像时传 false 避免同目录多实例串线。
   */
  resolveNativeSession?(ctx: {
    paneId: string;
    agentPid?: number;
    cwd: string;
    allowCwdFallback?: boolean;
    env?: NodeJS.ProcessEnv;
  }):
    | Promise<{ sessionId?: string; transcriptPath?: string } | null>
    | { sessionId?: string; transcriptPath?: string }
    | null;

  /**
   * 幂等安装本 Agent 的全局 Hook 配置。
   * 一个 Agent 可能有多套配置目录（如 Claude Code 的 ~/.claude 与 CLAUDE_CONFIG_DIR=~/.claude-team），
   * 此时每个目录各返回一条报告。
   */
  installHook(ctx: HookInstallContext): HookInstallReport | HookInstallReport[];

  /** 干净摘除本工具写入的 Hook 配置（绝不碰用户原有其他配置） */
  uninstallHook(ctx: HookInstallContext): HookInstallReport | HookInstallReport[];

  /**
   * 可选：本 Agent 的全局 skills 目录（可多个，按优先级排序）。
   * setup 会在每个目录下建 silico 软链；指向同一真实目录的条目只处理一次。
   */
  globalSkillDirs?(env?: NodeJS.ProcessEnv): string[];

  /** 向本 Agent TUI 注入文本时的可选格式/回车延迟/提交键微调（immediate=true 表示忙碌时立即插队发送） */
  formatInput?(
    text: string,
    opts?: { immediate?: boolean },
  ): { keys: string; enter?: boolean; enterDelayMs?: number; submitKeys?: readonly string[] };

  /**
   * 退出交互选择题弹窗需要发送几次 Escape：
   *  - agy 逐题展示 ask_question，每题需 1 次 Escape 跳过；
   *  - Claude Code 一次 Escape 即可退出整组 AskUserQuestion（且连按两次会误触 rewind 菜单）。
   */
  dismissQuestionEscCount?(questionCount: number): number;

  /** 可选：读取当前模型/思考强度以及可切换的选项清单（供遥控面板展示） */
  inspectModelState?(ctx: {
    paneId: string;
    screenTail: string;
    transcriptPath?: string;
    env?: NodeJS.ProcessEnv;
  }): Promise<ModelStateSnapshot>;

  /** 可选：构造热切换模型的 TUI 命令（如 '/model gemini-4-neon-high' 或 '/model opus'） */
  buildSwitchModelCommand?(args: {
    family: ModelFamilyOption;
    effort?: string;
  }): string | null;

  /** 可选：构造热切换思考强度的 TUI 命令（如 '/effort high'） */
  buildSwitchEffortCommand?(effort: string): string | null;

  /** 可选：daemon 启动时后台静默预热可用模型缓存 */
  warmModelCatalog?(): void;
}
