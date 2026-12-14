/**
 * 终端底栏上下文与额度快照解析与格式化（无外部依赖）：
 *  - 兼容 agy statusline（`ctx ███░░░░░ 32% (330k/1M) │ 5h ████████ 97% (2h33m) │ week █████░░░ 68% (5d15h)`）
 *  - 兼容各类 Claude Code statusline（无论本地底栏展示「剩余%」还是「已用%」，无需用户手动配置）
 *  - 三层自动极性识别：
 *      1. 显式语义词（used/已用 vs left/rem/remaining/剩/剩余，支持数字前后与括号内）；
 *      2. 终端 ANSI 红/绿交通灯颜色语义推断（绿低/红高 ⇒ 已用%，绿高/红低 ⇒ 剩余%，同屏 5h/7d 联动）；
 *      3. Claude settings.json statusLine 脚本自动嗅探（通过 opts 传入软提示）；
 *  - 统一展示口径：`contextUsedPct` 永远为「已用%」，`fiveHour` / `weekly` 永远换算为「剩余%」展示。
 *  - 未开启自定义状态栏或抓不到任何字段时静默返回 undefined，不报错、不刷噪。
 */
import type { UsageSnapshot, UsageWindowSnapshot } from '../transports/types.ts';

// eslint-disable-next-line no-control-regex
const ANSI_RE = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]/g;

export type UsagePolarity = 'used' | 'remaining';

export type ParseUsageOptions = {
  /** 无法通过文本关键词或 ANSI 颜色确定时，5h/7d 额度的软默认口径 */
  quotaPolarity?: UsagePolarity;
  /** 无法通过文本关键词、进度条/token 或 ANSI 颜色确定时，ctx 上下文的软默认口径 */
  ctxPolarity?: UsagePolarity;
};

type ColorClass = 'green' | 'red' | 'yellow' | 'other';

interface ParsedLine {
  plain: string;
  colors: (ColorClass | undefined)[];
}

const USED_WORD_RE = /^(?:used|usage|已用|用)$/i;
const REM_WORD_RE = /^(?:left|rem|remaining|avail|available|剩|剩余)$/i;

const POLARITY_PREFIX = '(used|usage|已用|用|left|rem|remaining|avail|available|剩余|剩)';
const POLARITY_SUFFIX =
  '(?:(used|usage|left|rem|remaining|avail|available)(?![a-z0-9_])|(已用|用|剩余|剩))';
const BAR_OR_SEP = '[\\s:█▓▒░⣿⣾⣽⣻⢿⡿⣟⣯]*';

const CTX_MATCH_RE = new RegExp(
  `(?<![a-z0-9_-])(?:ctx|context)(?![a-z0-9_])${BAR_OR_SEP}(?:${POLARITY_PREFIX}${BAR_OR_SEP})?(\\d{1,3})%(?:\\s*(?:${POLARITY_SUFFIX}|\\(([^)]+)\\)))?(?:\\s*(?:${POLARITY_SUFFIX}|\\(([^)]+)\\)))?`,
  'i',
);

const FIVE_HOUR_MATCH_RE = new RegExp(
  `(?<![a-z0-9_-])(?:([a-z0-9]+)[-_])?5h(?![a-z0-9_])${BAR_OR_SEP}(?:${POLARITY_PREFIX}${BAR_OR_SEP})?(\\d{1,3})%(?:\\s*(?:${POLARITY_SUFFIX}|\\(([^)]+)\\)|\\/\\s*([0-9a-zA-Z<>]+)))?(?:\\s*(?:${POLARITY_SUFFIX}|\\(([^)]+)\\)|\\/\\s*([0-9a-zA-Z<>]+)))?`,
  'gi',
);

const WEEKLY_MATCH_RE = new RegExp(
  `(?<![a-z0-9_-])(?:([a-z0-9]+)[-_])?(?:weekly|week|7d)(?![a-z0-9_])${BAR_OR_SEP}(?:${POLARITY_PREFIX}${BAR_OR_SEP})?(\\d{1,3})%(?:\\s*(?:${POLARITY_SUFFIX}|\\(([^)]+)\\)|\\/\\s*([0-9a-zA-Z<>]+)))?(?:\\s*(?:${POLARITY_SUFFIX}|\\(([^)]+)\\)|\\/\\s*([0-9a-zA-Z<>]+)))?`,
  'gi',
);

const MODEL_BULLET_RE = /●\s*([^│|]+)/;
const QUOTA_TOKEN_RE = /(?:^|\s)(?:quota\s*:)?\s*(?:[a-z0-9]+[-_])?(?:5h|weekly|week|7d)\b/i;
const GEMINI_MODEL_RE = /\bgemini\b/i;
const THIRD_PARTY_MODEL_RE =
  /\b(?:claude|sonnet|opus|haiku|gpt(?:[- ]?\d[\w.-]*)?|chatgpt|openai|anthropic|o[134](?:[- ]?(?:mini|pro))?|deepseek|kimi|qwen|glm|3p)\b/i;

type QuotaGroup = 'gemini' | '3p';

interface ParsedWindowMatch {
  prefix?: string;
  pct: number;
  resetIn?: string;
  explicitPolarity?: UsagePolarity;
  color?: ColorClass;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function parsePolarityWord(raw?: string): UsagePolarity | undefined {
  if (!raw) return undefined;
  const clean = raw.trim();
  if (!clean) return undefined;
  if (USED_WORD_RE.test(clean)) return 'used';
  if (REM_WORD_RE.test(clean)) return 'remaining';
  return undefined;
}

function classifyRgb(r: number, g: number, b: number): ColorClass {
  if (g >= 110 && g - r >= 40 && g - b >= 20) return 'green';
  if (r >= 150 && r - g >= 55 && r - b >= 40) return 'red';
  if (r >= 160 && g >= 130 && b < 110 && Math.abs(r - g) < 70) return 'yellow';
  return 'other';
}

function classifyXterm256(n: number): ColorClass {
  if (n === 2 || n === 10) return 'green';
  if (n === 1 || n === 9) return 'red';
  if (n === 3 || n === 11) return 'yellow';
  if (n >= 16 && n <= 231) {
    const idx = n - 16;
    const levels = [0, 95, 135, 175, 215, 255];
    const r = levels[Math.floor(idx / 36)]!;
    const g = levels[Math.floor((idx % 36) / 6)]!;
    const b = levels[idx % 6]!;
    return classifyRgb(r, g, b);
  }
  return 'other';
}

function applySgr(codes: number[], current: ColorClass | undefined): ColorClass | undefined {
  let color = current;
  if (!codes.length) return undefined;
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i]!;
    if (c === 0 || c === 39) {
      color = undefined;
    } else if (c === 32 || c === 92) {
      color = 'green';
    } else if (c === 31 || c === 91) {
      color = 'red';
    } else if (c === 33 || c === 93) {
      color = 'yellow';
    } else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) {
      color = 'other';
    } else if (c === 38) {
      const mode = codes[i + 1];
      if (mode === 5 && i + 2 < codes.length) {
        color = classifyXterm256(codes[i + 2]!);
        i += 2;
      } else if (mode === 2 && i + 4 < codes.length) {
        color = classifyRgb(codes[i + 2]!, codes[i + 3]!, codes[i + 4]!);
        i += 4;
      }
    }
  }
  return color;
}

function stripAnsiWithColors(raw: string): ParsedLine {
  const plainParts: string[] = [];
  const colors: (ColorClass | undefined)[] = [];
  let curColor: ColorClass | undefined;
  let lastIndex = 0;

  ANSI_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ANSI_RE.exec(raw)) !== null) {
    if (m.index > lastIndex) {
      const chunk = raw.slice(lastIndex, m.index);
      plainParts.push(chunk);
      for (let i = 0; i < chunk.length; i++) colors.push(curColor);
    }
    const seq = m[0];
    if (seq.endsWith('m') && (seq.startsWith('\u001b[') || seq.startsWith('\u009b'))) {
      const body = seq.startsWith('\u001b[') ? seq.slice(2, -1) : seq.slice(1, -1);
      if (/^[0-9;]*$/.test(body)) {
        const codes = body === '' ? [0] : body.split(';').map((s) => (s === '' ? 0 : Number(s)));
        curColor = applySgr(codes, curColor);
      }
    }
    lastIndex = m.index + seq.length;
  }

  if (lastIndex < raw.length) {
    const chunk = raw.slice(lastIndex);
    plainParts.push(chunk);
    for (let i = 0; i < chunk.length; i++) colors.push(curColor);
  }

  const fullPlain = plainParts.join('');
  const trimmedStart = fullPlain.length - fullPlain.trimStart().length;
  const trimmed = fullPlain.trim();
  return {
    plain: trimmed,
    colors: colors.slice(trimmedStart, trimmedStart + trimmed.length),
  };
}

function inferPolarityFromColor(pct: number, color?: ColorClass): UsagePolarity | undefined {
  if (color === 'green') {
    if (pct <= 35) return 'used';
    if (pct >= 65) return 'remaining';
  } else if (color === 'red') {
    if (pct >= 65) return 'used';
    if (pct <= 35) return 'remaining';
  }
  return undefined;
}

function pickColorForMatch(
  line: ParsedLine,
  matchIndex: number,
  matchText: string,
  pctDigits: string,
): ColorClass | undefined {
  const pctToken = `${pctDigits}%`;
  const pctRel = matchText.indexOf(pctToken);
  if (pctRel >= 0) {
    const color = line.colors[matchIndex + pctRel];
    if (color === 'green' || color === 'red' || color === 'yellow') return color;
  }
  // 兜底：若数字本身无色但同匹配内有彩色进度条字符（如 `5h ███ 4%`），取进度条颜色
  for (let i = 0; i < matchText.length; i++) {
    const ch = matchText[i]!;
    if (/[█▓▒░⣿⣾⣽⣻⢿⡿⣟⣯]/.test(ch)) {
      const color = line.colors[matchIndex + i];
      if (color === 'green' || color === 'red' || color === 'yellow') return color;
    }
  }
  return undefined;
}

function collectWindowMatches(re: RegExp, line: ParsedLine): ParsedWindowMatch[] {
  const results: ParsedWindowMatch[] = [];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line.plain)) !== null) {
    const pctStr = m[3];
    if (!pctStr) continue;
    const pct = Number(pctStr);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) continue;

    let explicitPolarity =
      parsePolarityWord(m[2]) ??
      parsePolarityWord(m[4]) ??
      parsePolarityWord(m[5]) ??
      parsePolarityWord(m[8]) ??
      parsePolarityWord(m[9]);

    let resetIn: string | undefined;
    for (const paren of [m[6], m[10]]) {
      const clean = paren?.trim();
      if (!clean) continue;
      const pPol = parsePolarityWord(clean);
      if (pPol) {
        explicitPolarity ??= pPol;
      } else if (!resetIn) {
        resetIn = clean;
      }
    }
    if (!resetIn) {
      resetIn = (m[7] || m[11])?.trim() || undefined;
    }

    const color = pickColorForMatch(line, m.index, m[0], pctStr);
    results.push({
      prefix: m[1]?.toLowerCase(),
      pct: clampPct(pct),
      ...(resetIn ? { resetIn } : {}),
      ...(explicitPolarity ? { explicitPolarity } : {}),
      ...(color ? { color } : {}),
    });
  }
  return results;
}

function pickWindowMatch(
  matches: ParsedWindowMatch[],
  preferredGroup: QuotaGroup,
): ParsedWindowMatch | undefined {
  if (!matches.length) return undefined;
  if (matches.length === 1) return matches[0];

  const preferred = matches.find((item) => item.prefix === preferredGroup);
  if (preferred) return preferred;

  if (preferredGroup === '3p') {
    const thirdParty = matches.find((item) => item.prefix && item.prefix !== 'gemini');
    if (thirdParty) return thirdParty;
  } else {
    const gemini = matches.find((item) => item.prefix?.startsWith('gemini'));
    if (gemini) return gemini;
  }

  const unprefixed = matches.find((item) => !item.prefix);
  return unprefixed ?? matches[0];
}

function detectPreferredQuotaGroup(candidates: ParsedLine[], isClaude: boolean): QuotaGroup {
  // 从底往上仅扫描状态栏样式行（排除 Quota 行和上方对话/工具输出，避免被 `gemini-5h` 或聊天正文误导）
  for (const { plain: line } of candidates) {
    if (/^\s*quota\s*:/i.test(line)) continue;
    if (!/[|│·]/.test(line) && !/\b(?:ctx|context)\b/i.test(line)) continue;

    const bullet = MODEL_BULLET_RE.exec(line);
    if (bullet?.[1]) {
      const modelSeg = bullet[1].trim();
      if (THIRD_PARTY_MODEL_RE.test(modelSeg)) return '3p';
      if (GEMINI_MODEL_RE.test(modelSeg)) return 'gemini';
    }

    const segs = line.split(/[|│·]/).map((s) => s.trim());
    for (const seg of segs) {
      if (!seg || QUOTA_TOKEN_RE.test(seg)) continue;
      if (THIRD_PARTY_MODEL_RE.test(seg)) return '3p';
      if (GEMINI_MODEL_RE.test(seg)) return 'gemini';
    }
  }

  return isClaude ? '3p' : 'gemini';
}

function splitLineSegments(line: ParsedLine): { text: string; start: number }[] {
  const segs: { text: string; start: number }[] = [];
  let segStart = 0;
  for (let i = 0; i <= line.plain.length; i++) {
    const ch = line.plain[i];
    if (i === line.plain.length || ch === '|' || ch === '│' || ch === '·') {
      const raw = line.plain.slice(segStart, i);
      const lead = raw.length - raw.trimStart().length;
      const text = raw.trim();
      if (text) segs.push({ text, start: segStart + lead });
      segStart = i + 1;
    }
  }
  return segs;
}

export function parseUsageFromScreen(
  screenTail: string,
  providerId?: string,
  opts?: ParseUsageOptions,
): UsageSnapshot | undefined {
  if (!screenTail) return undefined;
  const parsedLines = screenTail
    .split(/\r?\n/)
    .map((l) => stripAnsiWithColors(l))
    .filter((l) => l.plain.length > 0);
  if (!parsedLines.length) return undefined;

  const provider = providerId?.toLowerCase();
  const isClaude = provider === 'claude';
  const isAgy = provider === 'agy';
  const candidates = parsedLines.slice(-8).reverse();
  const preferredGroup = detectPreferredQuotaGroup(candidates, isClaude);

  let contextUsedPct: number | undefined;
  let contextTokens: string | undefined;
  let fiveHourMatch: ParsedWindowMatch | undefined;
  let weeklyMatch: ParsedWindowMatch | undefined;

  for (const line of candidates) {
    if (contextUsedPct === undefined) {
      const segs = splitLineSegments(line);
      const scanTargets =
        segs.length > 1 ? [...segs, { text: line.plain, start: 0 }] : [{ text: line.plain, start: 0 }];

      for (const seg of scanTargets) {
        const m = CTX_MATCH_RE.exec(seg.text);
        if (!m?.[2]) continue;
        const pct = Number(m[2]);
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) continue;

        let explicitPolarity =
          parsePolarityWord(m[1]) ??
          parsePolarityWord(m[3]) ??
          parsePolarityWord(m[4]) ??
          parsePolarityWord(m[6]) ??
          parsePolarityWord(m[7]);

        let tokens: string | undefined;
        for (const paren of [m[5], m[8]]) {
          const clean = paren?.trim();
          if (!clean) continue;
          const pPol = parsePolarityWord(clean);
          if (pPol) {
            explicitPolarity ??= pPol;
          } else if (!tokens) {
            tokens = clean;
          }
        }

        const hasTokens = Boolean(tokens);
        const hasBar = /[█▓▒░⣿⣾⣽⣻⢿⡿⣟⣯]/.test(seg.text);
        const color = pickColorForMatch(line, seg.start + m.index, m[0], m[2]);
        const polarity: UsagePolarity =
          explicitPolarity ??
          (hasTokens || hasBar ? 'used' : undefined) ??
          (!isAgy ? inferPolarityFromColor(pct, color) : undefined) ??
          (!isAgy ? opts?.ctxPolarity : undefined) ??
          (isClaude ? 'remaining' : 'used');

        contextUsedPct = polarity === 'remaining' ? clampPct(100 - pct) : clampPct(pct);
        contextTokens = tokens;
        break;
      }
    }

    if (!fiveHourMatch) {
      fiveHourMatch = pickWindowMatch(collectWindowMatches(FIVE_HOUR_MATCH_RE, line), preferredGroup);
    }
    if (!weeklyMatch) {
      weeklyMatch = pickWindowMatch(collectWindowMatches(WEEKLY_MATCH_RE, line), preferredGroup);
    }

    if (contextUsedPct !== undefined && fiveHourMatch && weeklyMatch) {
      break;
    }
  }

  const fiveConfident = fiveHourMatch
    ? (fiveHourMatch.explicitPolarity ??
      (!isAgy ? inferPolarityFromColor(fiveHourMatch.pct, fiveHourMatch.color) : undefined))
    : undefined;
  const weekConfident = weeklyMatch
    ? (weeklyMatch.explicitPolarity ??
      (!isAgy ? inferPolarityFromColor(weeklyMatch.pct, weeklyMatch.color) : undefined))
    : undefined;

  const finalizeWindow = (
    match: ParsedWindowMatch | undefined,
    ownConfident: UsagePolarity | undefined,
    siblingConfident: UsagePolarity | undefined,
  ): UsageWindowSnapshot | undefined => {
    if (!match) return undefined;
    const polarity: UsagePolarity =
      ownConfident ??
      siblingConfident ??
      (!isAgy ? opts?.quotaPolarity : undefined) ??
      'remaining';
    const remainingPct = polarity === 'used' ? clampPct(100 - match.pct) : clampPct(match.pct);
    return {
      remainingPct,
      ...(match.resetIn ? { resetIn: match.resetIn } : {}),
    };
  };

  const fiveHour = finalizeWindow(fiveHourMatch, fiveConfident, weekConfident);
  const weekly = finalizeWindow(weeklyMatch, weekConfident, fiveConfident);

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
