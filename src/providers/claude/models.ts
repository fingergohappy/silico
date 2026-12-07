/**
 * Claude Code 模型与思考强度适配器：
 *  - 提供标准别名（Opus / Sonnet / Haiku / Default），并读取会话所属配置目录（`~/.claude` 或
 *    `~/.claude-team` 等，由 transcriptPath 反推）的 settings.json 中的型号展示名与默认强度；
 *  - 从终端状态栏（如 `Opus 5.5/high`）或会话 `.jsonl` 识别当前模型与思考强度；
 *  - 构造 `/model <alias>` 与 `/effort <level>` TUI 热切换命令。
 */
import { existsSync, openSync, readFileSync, readSync, closeSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ParseUsageOptions, UsagePolarity } from '../../core/usage.ts';
import type { ModelFamilyOption, ModelStateSnapshot } from '../types.ts';
import { claudeConfigDirFromEnv, claudeConfigDirFromTranscript } from './config-dirs.ts';

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const CLAUDE_HAIKU_EFFORTS = ['low', 'medium', 'high'] as const;
const VALID_EFFORTS = new Set<string>(['low', 'medium', 'high', 'xhigh', 'max', 'auto']);
const STATUS_SEG_RE =
  /^(?:Claude\s+)?(Opus|Sonnet|Haiku)(?:\s+[\d.]+)?(?:\s*\([^)]*\))?(?:\s*\/\s*(low|medium|high|xhigh|max|auto))?$/i;
const BANNER_RE =
  /(?:Claude\s+)?(Opus|Sonnet|Haiku)(?:\s+[\d.]+)?(?:\s*\([^)]*\))?\s+with\s+(low|medium|high|xhigh|max|auto)\s+effort/i;

type ClaudeSettingsPartial = {
  model?: string;
  effortLevel?: string;
  modelSettings?: Record<string, { effortLevel?: string }>;
  statusLine?: string | { type?: string; command?: string };
};

/** 会话所属配置目录：优先由 transcriptPath 反推，其次 CLAUDE_CONFIG_DIR，缺省 ~/.claude。 */
export function resolveClaudeSettingsPath(
  env: NodeJS.ProcessEnv = process.env,
  transcriptPath?: string,
): string {
  const configDir = claudeConfigDirFromTranscript(transcriptPath) ?? claudeConfigDirFromEnv(env);
  return join(configDir, 'settings.json');
}

export function readClaudeSettings(
  env: NodeJS.ProcessEnv = process.env,
  transcriptPath?: string,
): ClaudeSettingsPartial {
  const path = resolveClaudeSettingsPath(env, transcriptPath);
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as ClaudeSettingsPartial)
      : {};
  } catch {
    return {};
  }
}

function prettifyModelKey(key: string): string {
  // claude-opus-5-5 -> Claude Opus 5.5
  const m = /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)/i.exec(key);
  if (m) {
    const tier = m[1]![0]!.toUpperCase() + m[1]!.slice(1).toLowerCase();
    return `Claude ${tier} ${m[2]}.${m[3]}`;
  }
  return key;
}

export function listClaudeModelFamilies(
  env: NodeJS.ProcessEnv = process.env,
  settings: ClaudeSettingsPartial = readClaudeSettings(env),
): ModelFamilyOption[] {
  const settingKeys = Object.keys(settings.modelSettings ?? {});

  const opusKey = settingKeys.find((k) => /opus/i.test(k));
  const sonnetKey = settingKeys.find((k) => /sonnet/i.test(k));
  const haikuKey = settingKeys.find((k) => /haiku/i.test(k));

  return [
    {
      id: 'opus',
      label: opusKey ? prettifyModelKey(opusKey) : 'Claude Opus',
      description: '深度架构与复杂推理（/model opus）',
      efforts: CLAUDE_EFFORTS,
      defaultEffort: 'high',
    },
    {
      id: 'sonnet',
      label: sonnetKey ? prettifyModelKey(sonnetKey) : 'Claude Sonnet',
      description: '均衡速度与质量（/model sonnet）',
      efforts: CLAUDE_EFFORTS,
      defaultEffort: 'high',
    },
    {
      id: 'haiku',
      label: haikuKey ? prettifyModelKey(haikuKey) : 'Claude Haiku',
      description: '轻量极速（/model haiku）',
      efforts: CLAUDE_HAIKU_EFFORTS,
      defaultEffort: 'medium',
    },
    {
      id: 'default',
      label: 'Default（账号默认）',
      description: '恢复账号默认模型（/model default）',
      efforts: CLAUDE_EFFORTS,
      defaultEffort: 'high',
    },
  ];
}

function readLastClaudeModelFromTranscript(transcriptPath?: string): string | undefined {
  if (!transcriptPath || !existsSync(transcriptPath)) return undefined;
  try {
    const size = statSync(transcriptPath).size;
    if (!size) return undefined;
    const readLen = Math.min(size, 65536);
    const buf = Buffer.alloc(readLen);
    const fd = openSync(transcriptPath, 'r');
    try {
      readSync(fd, buf, 0, readLen, size - readLen);
    } finally {
      closeSync(fd);
    }
    const text = buf.toString('utf8');
    const matches = [...text.matchAll(/"model"\s*:\s*"(claude-[^"]+)"/gi)];
    return matches[matches.length - 1]?.[1];
  } catch {
    return undefined;
  }
}

function matchFamilyId(text: string): 'opus' | 'sonnet' | 'haiku' | undefined {
  const lower = text.toLowerCase();
  if (lower.includes('opus')) return 'opus';
  if (lower.includes('sonnet')) return 'sonnet';
  if (lower.includes('haiku')) return 'haiku';
  return undefined;
}

export function detectClaudeModelFromScreen(
  screenTail: string,
  families: readonly ModelFamilyOption[],
): {
  currentModelLabel?: string;
  currentFamilyId?: string;
  currentEffort?: string;
} | null {
  const lines = screenTail
    .replace(ANSI_RE, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .reverse();

  let detectedLabel: string | undefined;
  let detectedFamilyId: string | undefined;
  let detectedEffort: string | undefined;

  for (const line of lines.slice(0, 14)) {
    // 状态栏（cl / clt 的 statusline-command.sh 同格式）：~/repo | main | Opus 5.5/high | ctx 90%
    // 1M 上下文时 display_name 形如 "Opus 5.5 (1M context)"
    const segs = line.split(/[|│]/).map((s) => s.trim());
    for (const seg of segs) {
      const m = STATUS_SEG_RE.exec(seg);
      if (m) {
        const famId = m[1]!.toLowerCase();
        const fam = families.find((f) => f.id === famId);
        return {
          currentModelLabel: seg.split('/')[0]?.trim() || fam?.label,
          currentFamilyId: fam?.id ?? famId,
          currentEffort: m[2]?.toLowerCase() ?? detectedEffort,
        };
      }
    }

    // 启动横幅：Opus 5.5 with high effort · Claude Ultra
    const banner = BANNER_RE.exec(line);
    if (banner) {
      const famId = banner[1]!.toLowerCase();
      const fam = families.find((f) => f.id === famId);
      return {
        currentModelLabel: banner[0].replace(/\s+with\s+\w+\s+effort$/i, '').trim() || fam?.label,
        currentFamilyId: fam?.id ?? famId,
        currentEffort: detectedEffort ?? banner[2]!.toLowerCase(),
      };
    }

    // 兜底匹配刚执行的 `/effort` / `/model` 终端回显
    if (!detectedEffort) {
      const effM = /effort(?:\s+level)?\s+(?:set\s+to|is)\s+(low|medium|high|xhigh|max|auto)\b/i.exec(
        line,
      );
      if (effM?.[1]) detectedEffort = effM[1].toLowerCase();
    }
    if (!detectedFamilyId) {
      const modM = /(?:set\s+model\s+to|switched\s+to)\s+([^\n]+)/i.exec(line);
      if (modM?.[1]) {
        const famId = matchFamilyId(modM[1]);
        if (famId) {
          detectedFamilyId = famId;
          detectedLabel = families.find((f) => f.id === famId)?.label ?? modM[1].trim();
        }
      }
    }
  }

  if (detectedLabel || detectedFamilyId || detectedEffort) {
    return {
      currentModelLabel: detectedLabel,
      currentFamilyId: detectedFamilyId,
      currentEffort: detectedEffort,
    };
  }
  return null;
}

export async function inspectClaudeModelState(ctx: {
  paneId: string;
  screenTail: string;
  transcriptPath?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<ModelStateSnapshot> {
  const settings = readClaudeSettings(ctx.env, ctx.transcriptPath);
  const families = listClaudeModelFamilies(ctx.env, settings);

  const fromScreen = detectClaudeModelFromScreen(ctx.screenTail, families);
  let currentFamilyId = fromScreen?.currentFamilyId;
  let currentModelLabel = fromScreen?.currentModelLabel;
  let currentEffort = fromScreen?.currentEffort;
  let currentModelId: string | undefined;

  if (!currentFamilyId) {
    const transcriptModel = readLastClaudeModelFromTranscript(ctx.transcriptPath) ?? settings.model;
    if (transcriptModel) {
      currentModelId = transcriptModel;
      currentFamilyId = matchFamilyId(transcriptModel);
      currentModelLabel =
        families.find((f) => f.id === currentFamilyId)?.label ?? prettifyModelKey(transcriptModel);
    }
  }

  if (!currentEffort) {
    // 按 modelSettings 匹配对应型号的默认 effortLevel，否则回退全局 effortLevel
    const matchedSettingKey = currentFamilyId
      ? Object.keys(settings.modelSettings ?? {}).find((k) =>
          k.toLowerCase().includes(currentFamilyId!),
        )
      : undefined;
    const rawEff =
      (matchedSettingKey ? settings.modelSettings?.[matchedSettingKey]?.effortLevel : undefined) ??
      settings.effortLevel;
    if (rawEff && VALID_EFFORTS.has(rawEff.toLowerCase())) {
      currentEffort = rawEff.toLowerCase();
    }
  }

  const matchedFamily = families.find((f) => f.id === currentFamilyId);
  const availableEfforts = matchedFamily?.efforts ?? CLAUDE_EFFORTS;

  return {
    currentModelLabel,
    currentFamilyId,
    currentModelId,
    currentEffort,
    models: families,
    availableEfforts,
    supportsModelSwitch: true,
    supportsEffortSwitch: true,
  };
}

export function buildClaudeSwitchModelCommand(args: { family: ModelFamilyOption }): string | null {
  const id = args.family.id.trim();
  return id ? `/model ${id}` : null;
}

export function buildClaudeSwitchEffortCommand(effort: string): string | null {
  const clean = effort.trim().toLowerCase();
  if (!VALID_EFFORTS.has(clean)) return null;
  return `/effort ${clean}`;
}

const INTERPRETER_NAMES = new Set([
  'env',
  'bash',
  'sh',
  'zsh',
  'dash',
  'fish',
  'node',
  'bun',
  'deno',
  'tsx',
  'python',
  'python3',
  'ruby',
  'perl',
]);

const statusLinePolarityCache = new Map<string, ParseUsageOptions>();
const MAX_STATUSLINE_CACHE = 32;
const MAX_STATUSLINE_SCRIPT_BYTES = 256 * 1024;

function tokenizeShellCommand(cmd: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < cmd.length) {
        cur += cmd[++i]!;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else if (ch === '\\' && i + 1 < cmd.length) {
      cur += cmd[++i]!;
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function expandHomeToken(token: string, env: NodeJS.ProcessEnv): string {
  const home = env.HOME || homedir();
  if (token === '~') return home;
  if (token.startsWith('~/')) return join(home, token.slice(2));
  if (token.startsWith('$HOME/')) return join(home, token.slice(6));
  if (token.startsWith('${HOME}/')) return join(home, token.slice(8));
  return token;
}

function analyzeStatusLineScriptSource(source: string): ParseUsageOptions {
  const out: ParseUsageOptions = {};

  // 1. ctx 上下文口径：优先看是否主动取 remaining_percentage 或对 used_percentage 做 100 - 换算
  if (
    /context_window\.remaining_percentage/i.test(source) ||
    /\bctx_(?:remaining|rem|left)\b/i.test(source)
  ) {
    out.ctxPolarity = 'remaining';
  } else if (/context_window\.used_percentage/i.test(source)) {
    // 只有对 ctx 变量显式做 100 - 减法时才视为 remaining
    const ctxSub = /ctx[^\n;]*100\s*-\s*[a-zA-Z0-9_$"'().]+/i.test(source);
    out.ctxPolarity = ctxSub ? 'remaining' : 'used';
  }

  // 2. 5h / 7d 订阅额度口径：Claude 官方 JSON 仅暴露 used_percentage，未做 100 - 换算即为 used
  const hasRateLimits = /\b(?:rate_limits|five_hour|seven_day)\b/i.test(source);
  if (hasRateLimits) {
    const rateIdx = source.search(/\b(?:rate_limits|five_hour|seven_day)\b/i);
    const rateSection = rateIdx >= 0 ? source.slice(Math.max(0, rateIdx - 200)) : source;
    const convertsToRemaining =
      /\bcolor_for_remaining\b/i.test(source) ||
      /\b(?:five|week|seven)[_-]?(?:remaining|rem|left)\b/i.test(rateSection) ||
      /100\s*-\s*[a-zA-Z0-9_$"'().]+/.test(rateSection);
    const quotaPolarity: UsagePolarity = convertsToRemaining ? 'remaining' : 'used';
    out.quotaPolarity = quotaPolarity;
  }

  return out;
}

/**
 * 读取 Claude Code `settings.json` 的 `statusLine.command` 并自动嗅探其百分比口径（used vs remaining）：
 *  - 本地可读脚本文本：按脚本源码判断（mtime 缓存，零重复 IO）；
 *  - 第三方/编译型工具（如 `npx ccstatusline`、`claude-hud`）：按 Claude 官方 `used_percentage` 惯例给出软默认 `used`；
 *  - 未配置 `statusLine`：返回 `{}`，不干预纯文本解析默认行为。
 */
export function detectClaudeStatusLinePolarity(
  env: NodeJS.ProcessEnv = process.env,
  transcriptPath?: string,
): ParseUsageOptions {
  const settings = readClaudeSettings(env, transcriptPath);
  const rawCmd =
    typeof settings.statusLine === 'string'
      ? settings.statusLine.trim()
      : typeof settings.statusLine?.command === 'string'
        ? settings.statusLine.command.trim()
        : '';
  if (!rawCmd) return {};

  const tokens = tokenizeShellCommand(rawCmd);
  if (!tokens.length) return {};

  // 跳过前置环境变量赋值与解释器名，识别内联脚本（-c/-e）或本地脚本文件路径
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) idx++;
  while (idx < tokens.length) {
    const base = tokens[idx]!.split('/').pop()?.toLowerCase() ?? '';
    if (INTERPRETER_NAMES.has(base)) {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
        const flag = tokens[idx]!;
        if ((flag === '-c' || flag === '-e') && idx + 1 < tokens.length) {
          const inline = analyzeStatusLineScriptSource(tokens[idx + 1]!);
          return Object.keys(inline).length
            ? inline
            : { quotaPolarity: 'used', ctxPolarity: 'used' };
        }
        idx++;
      }
      continue;
    }
    break;
  }

  const candidate = tokens[idx];
  if (candidate) {
    const resolved = expandHomeToken(candidate, env);
    if (existsSync(resolved)) {
      try {
        const st = statSync(resolved);
        if (st.isFile() && st.size > 0 && st.size <= MAX_STATUSLINE_SCRIPT_BYTES) {
          const cacheKey = `${resolved}:${st.mtimeMs}`;
          const cached = statusLinePolarityCache.get(cacheKey);
          if (cached) return cached;

          const buf = readFileSync(resolved);
          const headLen = Math.min(buf.length, 1024);
          let isBinary = false;
          for (let i = 0; i < headLen; i++) {
            if (buf[i] === 0) {
              isBinary = true;
              break;
            }
          }
          if (!isBinary) {
            const analyzed = analyzeStatusLineScriptSource(buf.toString('utf8'));
            const result: ParseUsageOptions = {
              quotaPolarity: analyzed.quotaPolarity ?? 'used',
              ctxPolarity: analyzed.ctxPolarity ?? 'used',
            };
            if (statusLinePolarityCache.size >= MAX_STATUSLINE_CACHE) {
              statusLinePolarityCache.clear();
            }
            statusLinePolarityCache.set(cacheKey, result);
            return result;
          }
        }
      } catch {
        // 无法读取时回退第三方工具默认口径
      }
    }
  }

  // 非本地文本脚本（如 npx ccstatusline / claude-hud / 编译型二进制）：Claude 官方字段为 used_percentage
  return { quotaPolarity: 'used', ctxPolarity: 'used' };
}
