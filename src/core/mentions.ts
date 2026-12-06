/**
 * 协作群与群聊 @提及 纯函数工具集（零平台 SDK 依赖）：
 *  - 从回复正文提取 @name（自动跳过围栏代码块、行内代码、引用行、邮箱、npm scope）；
 *  - 将 @name 安全替换为 Discord `<@&roleId>` / `<@userId>`；
 *  - 将 Discord `<@&roleId>` / `<@!?userId>` 还原为可读 `@名称`，避免终端 Agent 看到裸雪花 ID；
 *  - 从外部 Bot / Webhook 的 content + embeds 中提取纯净聊天正文（过滤系统卡片与引用横幅）。
 */

const MENTION_TOKEN_RE = /(^|[^\p{L}\p{N}._/])@([\p{L}\p{N}_-]{1,32})(?![\p{L}\p{N}_/-])/gu;

const SYSTEM_EMBED_PREFIXES = [
  '📡',
  '🛠️',
  '🟢',
  '👋',
  '🏷️',
  '🛂',
  '💬 已转',
  '👥 已转',
  '🤝 已派',
  '🛑 已达',
];

const QUOTE_BANNER_LINE_RE = /^>\s*(?:↳|💻|🔗|↩️|🔁|⌨️|❓|⚙️)\s*/u;

/** 剥离 Webhook 马甲显示名前导 Emoji 与空格（如「🟠 sam-后端」→「sam-后端」）。 */
export function stripLeadingPersonaEmoji(raw: string): string {
  return raw
    .replace(/^[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u200D\u20E3\s]+/u, '')
    .trim();
}

type Segment = { kind: 'text' | 'code'; value: string };

/** 将文本切分为普通正文与代码段（围栏代码块 ```...``` 和行内代码 `...`），保证只改正文不动代码。 */
function splitCodeSegments(text: string): Segment[] {
  const segments: Segment[] = [];
  let i = 0;
  let textStart = 0;

  const pushText = (end: number) => {
    if (end > textStart) {
      segments.push({ kind: 'text', value: text.slice(textStart, end) });
    }
  };

  while (i < text.length) {
    // 围栏代码块（行首 ``` 或 ~~~，允许最多 3 空格缩进）
    const atLineStart = i === 0 || text[i - 1] === '\n';
    if (atLineStart) {
      const rest = text.slice(i);
      const fence = /^ {0,3}(`{3,}|~{3,})/.exec(rest);
      if (fence) {
        pushText(i);
        const marker = fence[1]!;
        const markerChar = marker[0]!;
        const firstNl = text.indexOf('\n', i + fence[0].length);
        if (firstNl < 0) {
          segments.push({ kind: 'code', value: text.slice(i) });
          return segments;
        }
        const closeRe = new RegExp(`^ {0,3}${markerChar}{${marker.length},}[ \\t]*$`, 'm');
        const afterFirst = text.slice(firstNl + 1);
        const closeMatch = closeRe.exec(afterFirst);
        if (closeMatch) {
          const closeEnd = firstNl + 1 + closeMatch.index + closeMatch[0].length;
          segments.push({ kind: 'code', value: text.slice(i, closeEnd) });
          i = closeEnd;
          textStart = i;
          continue;
        }
        segments.push({ kind: 'code', value: text.slice(i) });
        return segments;
      }
    }

    // 行内代码 `...`
    if (text[i] === '`') {
      let tickCount = 1;
      while (text[i + tickCount] === '`') tickCount++;
      const delim = '`'.repeat(tickCount);
      const closeIdx = text.indexOf(delim, i + tickCount);
      if (closeIdx >= 0) {
        pushText(i);
        const end = closeIdx + tickCount;
        segments.push({ kind: 'code', value: text.slice(i, end) });
        i = end;
        textStart = i;
        continue;
      }
    }

    i++;
  }

  pushText(text.length);
  return segments;
}

/** 剥离围栏代码块、行内代码与引用行（`> ...`），用于安全提取真正的 @提及。 */
export function stripNonMentionRegions(text: string): string {
  const segments = splitCodeSegments(text);
  const plain = segments
    .map((seg) => (seg.kind === 'code' ? ' ' : seg.value))
    .join('');
  return plain
    .split('\n')
    .filter((line) => !/^\s*>/.test(line))
    .join('\n');
}

/**
 * 提取正文中的 `@name` 提及列表（跳过代码块、行内代码、引用块、邮箱及 `@scope/pkg`），
 * 按首次出现顺序去重（不区分大小写）。
 */
export function extractMentions(text: string): string[] {
  const clean = stripNonMentionRegions(text);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of clean.matchAll(MENTION_TOKEN_RE)) {
    const name = m[2];
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/**
 * 在非代码区域内将 `@name` 替换为目标平台提及标签（如 `<@&roleId>` 或 `<@userId>`）。
 */
export function replaceMentionsForDiscord(
  text: string,
  lookup: (name: string) => string | undefined,
): string {
  const segments = splitCodeSegments(text);
  return segments
    .map((seg) => {
      if (seg.kind === 'code') return seg.value;
      return seg.value.replace(MENTION_TOKEN_RE, (full, prefix: string, name: string) => {
        const mapped = lookup(name);
        return mapped ? `${prefix}${mapped}` : full;
      });
    })
    .join('');
}

/**
 * 处理入站 Discord 文本中的 `<@&roleId>` 和 `<@!?userId>`：
 *  - stripRoleIds 中的 Role 标签直接剥离（用于路由点名自身）；
 *  - 其余已知 Role/User ID 翻译为可读 `@名称`，避免终端 Agent 看到裸数字雪花 ID。
 */
export function resolveDiscordMentionTokens(
  text: string,
  opts: {
    stripRoleIds?: string[];
    roleNames?: Record<string, string>;
    userNames?: Record<string, string>;
  } = {},
): string {
  const stripSet = new Set(opts.stripRoleIds ?? []);
  const roleNames = opts.roleNames ?? {};
  const userNames = opts.userNames ?? {};

  let out = text.replace(/<@&([^>\s]+)>/g, (full, id: string) => {
    if (stripSet.has(id)) return '';
    const name = roleNames[id];
    return name ? `@${name}` : full;
  });

  out = out.replace(/<@!?([^>\s]+)>/g, (full, id: string) => {
    const name = userNames[id];
    return name ? `@${name}` : full;
  });

  return out.replace(/[ \t]{2,}/g, ' ').trim();
}

function isSystemEmbed(embed: { authorName?: string; title?: string }): boolean {
  const head = (embed.authorName || embed.title || '').trim();
  if (!head) return false;
  return SYSTEM_EMBED_PREFIXES.some((prefix) => head.startsWith(prefix));
}

function stripLeadingQuoteBanner(desc: string): string {
  const lines = desc.split('\n');
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) {
      i++;
      continue;
    }
    if (QUOTE_BANNER_LINE_RE.test(trimmed)) {
      i++;
      continue;
    }
    break;
  }
  return lines.slice(i).join('\n').trim();
}

const SUBTEXT_FOOTER_LINE_RE = /^-#\s+(?:\d+\/\d+|.+\([^)]+\)\s*·\s*.+)$/;

function stripContentQuoteBanner(text: string): string {
  const lines = text.split('\n');
  const leadingMentions: string[] = [];
  let i = 0;
  let sawQuoteBanner = false;

  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) {
      i++;
      continue;
    }
    if (!sawQuoteBanner && isOnlyDiscordMentions(trimmed)) {
      leadingMentions.push(trimmed);
      i++;
      continue;
    }
    if (QUOTE_BANNER_LINE_RE.test(trimmed)) {
      sawQuoteBanner = true;
      i++;
      continue;
    }
    break;
  }

  const body = lines.slice(i).join('\n').trim();
  if (!body) return text.trim();
  if (!sawQuoteBanner) return text.trim();
  return leadingMentions.length ? `${leadingMentions.join(' ')}\n${body}` : body;
}

function stripTrailingSubtextFooter(text: string): string {
  const lines = text.split('\n');
  while (lines.length && !lines[lines.length - 1]!.trim()) {
    lines.pop();
  }
  if (lines.length && SUBTEXT_FOOTER_LINE_RE.test(lines[lines.length - 1]!.trim())) {
    lines.pop();
  }
  return lines.join('\n').trim();
}

function isOnlyDiscordMentions(text: string): boolean {
  const withoutMentions = text.replace(/<@(?:&|!)?[^>\s]+>/g, '').trim();
  return withoutMentions.length === 0;
}

/**
 * 从外部 Bot / Webhook 消息的 content + embeds 提取可供协作路由的纯正文：
 *  - 忽略系统/实况进度卡片（避免把对方 `📡 实时进展` 里的引用横幅误当成正式回复）；
 *  - 剥离 Embed 顶部或纯文本回复顶部的 `> ↩️` / `> 🔁` / `> 🔗` 引用横幅与末尾 `-# ` 额度注脚；
 *  - 若 content 仅包含 `<@&id>` / `<@id>` 标签而正文在 Embed 里，则只取 Embed 正文（保留标签给路由器用 msg.mentionedRoleIds）。
 */
export function extractExternalCollabText(
  content: string,
  embeds: { authorName?: string; title?: string; description?: string }[],
): string {
  const cleanContent = content.trim();
  const embedBodies: string[] = [];

  for (const e of embeds) {
    if (isSystemEmbed(e)) continue;
    const rawDesc = e.description?.trim();
    if (!rawDesc) continue;
    const body = stripLeadingQuoteBanner(rawDesc);
    if (body) embedBodies.push(body);
  }

  if (!embedBodies.length) {
    // 若消息带了系统卡片且 content 也为空，返回空串直接跳过
    if (embeds.length > 0 && (!cleanContent || isOnlyDiscordMentions(cleanContent))) {
      return '';
    }
    return stripTrailingSubtextFooter(stripContentQuoteBanner(cleanContent));
  }

  const joinedEmbed = embedBodies.join('\n\n');
  if (!cleanContent || isOnlyDiscordMentions(cleanContent)) {
    return joinedEmbed;
  }

  // 若 content 已与 embed 正文高度重复（如第三方 Bot 同时发了相同文字），避免重复注入
  const normContent = cleanContent.replace(/<@(?:&|!)?[^>\s]+>/g, '').replace(/\s+/g, ' ').trim();
  const normEmbed = joinedEmbed.replace(/\s+/g, ' ').trim();
  if (!normContent || normEmbed.startsWith(normContent) || normContent.startsWith(normEmbed)) {
    return joinedEmbed.length >= cleanContent.length ? joinedEmbed : cleanContent;
  }

  return `${cleanContent}\n\n${joinedEmbed}`;
}
