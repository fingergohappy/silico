/**
 * 终端底栏上下文与额度快照解析与格式化（无外部依赖）：
 *  - 兼容 agy statusline（`ctx ███░░░░░ 32% (330k/1M) │ 5h ████████ 97% (2h33m) │ week █████░░░ 68% (5d15h)`）
 *  - 兼容 Claude Code statusline（`... | Opus 5.5/high | ctx 68% | 5h 91%/2h27m | 7d 66%/4d3h`）
 *  - 统一口径：`contextUsedPct` 永远为「已用%」（Claude 底栏的剩余%自动换算为 100 - remaining），
 *    `fiveHour` / `weekly` 为「剩余%」+ 重置倒计时。
 *  - 未开启自定义状态栏或抓不到任何字段时静默返回 undefined，不报错、不刷噪。
 */
import type { UsageSnapshot, UsageWindowSnapshot } from '../transports/types.ts';

// eslint-disable-next-line no-control-regex
const ANSI_RE = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]/g;

const CTX_USED_EXPLICIT_RE = /\bctx\b[^\d%]*\bused\b[^\d%]*(\d{1,3})%(?:\s*\(([^)]+)\))?/i;
const CTX_RE = /\bctx\b[\s:█▓▒░⣿⣾⣽⣻⢿⡿⣟⣯]*(\d{1,3})%(?:\s*\(([^)]+)\))?/i;
const FIVE_HOUR_MATCH_RE =
  /(?<![a-z0-9_-])(?:([a-z0-9]+)[-_])?5h\b[\s:█▓▒░⣿⣾⣽⣻⢿⡿⣟⣯]*(\d{1,3})%(?:\s*(?:\(([^)]+)\)|\/\s*([0-9a-zA-Z<>]+)))?/gi;
const WEEKLY_MATCH_RE =
  /(?<![a-z0-9_-])(?:([a-z0-9]+)[-_])?(?:weekly|week|7d)\b[\s:█▓▒░⣿⣾⣽⣻⢿⡿⣟⣯]*(\d{1,3})%(?:\s*(?:\(([^)]+)\)|\/\s*([0-9a-zA-Z<>]+)))?/gi;

const MODEL_BULLET_RE = /●\s*([^│|]+)/;
const QUOTA_TOKEN_RE = /(?:^|\s)(?:quota\s*:)?\s*(?:[a-z0-9]+[-_])?(?:5h|weekly|week|7d)\b/i;
const GEMINI_MODEL_RE = /\bgemini\b/i;
const THIRD_PARTY_MODEL_RE =
  /\b(?:claude|sonnet|opus|haiku|gpt(?:[- ]?\d[\w.-]*)?|chatgpt|openai|anthropic|o[134](?:[- ]?(?:mini|pro))?|deepseek|kimi|qwen|glm|3p)\b/i;

type QuotaGroup = 'gemini' | '3p';

interface ParsedWindowMatch {
  prefix?: string;
  window: UsageWindowSnapshot;
}

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function collectWindowMatches(re: RegExp, text: string): ParsedWindowMatch[] {
  const results: ParsedWindowMatch[] = [];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (!m[2]) continue;
    const pct = Number(m[2]);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) continue;
    const resetIn = (m[3] || m[4])?.trim() || undefined;
    results.push({
      prefix: m[1]?.toLowerCase(),
      window: {
        remainingPct: clampPct(pct),
        ...(resetIn ? { resetIn } : {}),
      },
    });
  }
  return results;
}

function pickWindow(matches: ParsedWindowMatch[], preferredGroup: QuotaGroup): UsageWindowSnapshot | undefined {
  if (!matches.length) return undefined;
  if (matches.length === 1) return matches[0]!.window;

  const preferred = matches.find((item) => item.prefix === preferredGroup);
  if (preferred) return preferred.window;

  if (preferredGroup === '3p') {
    const thirdParty = matches.find((item) => item.prefix && item.prefix !== 'gemini');
    if (thirdParty) return thirdParty.window;
  } else {
    const gemini = matches.find((item) => item.prefix?.startsWith('gemini'));
    if (gemini) return gemini.window;
  }

  const unprefixed = matches.find((item) => !item.prefix);
  return (unprefixed ?? matches[0]!).window;
}

function detectPreferredQuotaGroup(candidates: string[], isClaude: boolean): QuotaGroup {
  // 从底往上仅扫描状态栏样式行（排除 Quota 行和上方对话/工具输出，避免被 `gemini-5h` 或聊天正文误导）
  for (const line of candidates) {
    if (/^\s*quota\s*:/i.test(line)) continue;
    if (!/[|│]/.test(line) && !/\bctx\b/i.test(line)) continue;

    const bullet = MODEL_BULLET_RE.exec(line);
    if (bullet?.[1]) {
      const modelSeg = bullet[1].trim();
      if (THIRD_PARTY_MODEL_RE.test(modelSeg)) return '3p';
      if (GEMINI_MODEL_RE.test(modelSeg)) return 'gemini';
    }

    const segs = line.split(/[|│]/).map((s) => s.trim());
    for (const seg of segs) {
      if (!seg || QUOTA_TOKEN_RE.test(seg)) continue;
      if (THIRD_PARTY_MODEL_RE.test(seg)) return '3p';
      if (GEMINI_MODEL_RE.test(seg)) return 'gemini';
    }
  }

  return isClaude ? '3p' : 'gemini';
}

export function parseUsageFromScreen(
  screenTail: string,
  providerId?: string,
): UsageSnapshot | undefined {
  if (!screenTail) return undefined;
  const lines = screenTail
    .replace(ANSI_RE, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return undefined;

  const isClaude = providerId?.toLowerCase() === 'claude';
  const candidates = lines.slice(-8).reverse();
  const preferredGroup = detectPreferredQuotaGroup(candidates, isClaude);

  let contextUsedPct: number | undefined;
  let contextTokens: string | undefined;
  let fiveHour: UsageWindowSnapshot | undefined;
  let weekly: UsageWindowSnapshot | undefined;

  for (const line of candidates) {
    if (contextUsedPct === undefined) {
      const segs = line.split(/[|│]/).map((s) => s.trim());
      const scanTargets = segs.length > 1 ? [...segs, line] : [line];

      for (const seg of scanTargets) {
        const expUsed = CTX_USED_EXPLICIT_RE.exec(seg);
        if (expUsed?.[1]) {
          const pct = Number(expUsed[1]);
          if (pct >= 0 && pct <= 100) {
            contextUsedPct = clampPct(pct);
            contextTokens = expUsed[2]?.trim() || undefined;
            break;
          }
        } else {
          const m = CTX_RE.exec(seg);
          if (m?.[1]) {
            const pct = Number(m[1]);
            if (pct >= 0 && pct <= 100) {
              const hasTokens = Boolean(m[2]?.trim());
              const hasBar = /[█▓▒░⣿⣾⣽⣻⢿⡿⣟⣯]/.test(seg);
              contextUsedPct = isClaude && !hasTokens && !hasBar ? clampPct(100 - pct) : clampPct(pct);
              contextTokens = m[2]?.trim() || undefined;
              break;
            }
          }
        }
      }
    }

    if (!fiveHour) {
      fiveHour = pickWindow(collectWindowMatches(FIVE_HOUR_MATCH_RE, line), preferredGroup);
    }
    if (!weekly) {
      weekly = pickWindow(collectWindowMatches(WEEKLY_MATCH_RE, line), preferredGroup);
    }

    if (contextUsedPct !== undefined && fiveHour && weekly) {
      break;
    }
  }

  if (contextUsedPct !== undefined || fiveHour || weekly) {
    return {
      ...(contextUsedPct !== undefined ? { contextUsedPct } : {}),
      ...(contextTokens ? { contextTokens } : {}),
      ...(fiveHour ? { fiveHour } : {}),
      ...(weekly ? { weekly } : {}),
    };
  }

  return undefined;
}

function ctxDot(usedPct: number): string {
  if (usedPct >= 85) return '🔴';
  if (usedPct >= 65) return '🟡';
  return '🟢';
}

function remDot(remPct: number): string {
  if (remPct < 20) return '🔴';
  if (remPct < 40) return '🟡';
  return '🟢';
}

/** 单行紧凑摘要（适用于正式答复卡片 Footer 与 /crew 列表）。 */
export function formatUsageCompact(usage?: UsageSnapshot): string {
  if (!usage) return '';
  const parts: string[] = [];
  if (usage.contextUsedPct !== undefined) {
    parts.push(`${ctxDot(usage.contextUsedPct)}ctx ${usage.contextUsedPct}%`);
  }
  if (usage.fiveHour) {
    const r = usage.fiveHour.resetIn ? `(${usage.fiveHour.resetIn})` : '';
    parts.push(`${remDot(usage.fiveHour.remainingPct)}5h剩${usage.fiveHour.remainingPct}%${r}`);
  }
  if (usage.weekly) {
    const r = usage.weekly.resetIn ? `(${usage.weekly.resetIn})` : '';
    parts.push(`${remDot(usage.weekly.remainingPct)}7d剩${usage.weekly.remainingPct}%${r}`);
  }
  return parts.join(' · ');
}

/** 详细额度行（适用于 /keys 遥控面板顶部）。 */
export function formatUsageDetailLine(usage?: UsageSnapshot): string {
  if (!usage) return '';
  const parts: string[] = [];
  if (usage.contextUsedPct !== undefined) {
    const tok = usage.contextTokens ? ` (${usage.contextTokens})` : '';
    parts.push(`${ctxDot(usage.contextUsedPct)} 上下文 **${usage.contextUsedPct}%**${tok}`);
  }
  if (usage.fiveHour) {
    const r = usage.fiveHour.resetIn ? ` \`${usage.fiveHour.resetIn}\`` : '';
    parts.push(`${remDot(usage.fiveHour.remainingPct)} 5h剩 **${usage.fiveHour.remainingPct}%**${r}`);
  }
  if (usage.weekly) {
    const r = usage.weekly.resetIn ? ` \`${usage.weekly.resetIn}\`` : '';
    parts.push(`${remDot(usage.weekly.remainingPct)} 7d剩 **${usage.weekly.remainingPct}%**${r}`);
  }
  return parts.length ? `📊 额度：${parts.join(' · ')}` : '';
}
