/**
 * Discord 消息排版工具：
 *  - 2000 字限制智能切片，跨片保持 ``` 代码块闭合；
 *  - 超长内容（> 6000 字）转为 `.md` 附件；
 *  - Webhook 用户名清洗（Discord 禁止 webhook username 含 "discord" / "clyde" 字样）。
 */

export const DISCORD_MAX_CONTENT = 1950;
export const DISCORD_EMBED_MAX = 3900;
export const ATTACHMENT_THRESHOLD = 12000;

const FILE_LINK_RE = /\[([^\]]+)\]\(file:\/\/[^)]+\)/g;
const BR_TAG_RE = /<br\s*\/?>/gi;
const HEADING_DEEP_RE = /^\s*#{4,6}\s+(.+)$/;
const HR_LINE_RE = /^\s*(?:-\s*){3,}$|^\s*(?:\*\s*){3,}$|^\s*(?:_\s*){3,}$/;
const TASK_DONE_RE = /^(\s*[-*+]\s+)\[[xX]\]\s+/;
const TASK_TODO_RE = /^(\s*[-*+]\s+)\[ \]\s+/;

function cleanInlineMarkdown(line: string, opts?: { brReplacement?: string }): string {
  const brReplacement = opts?.brReplacement ?? '\n';
  // 按行内反引号分段，绝不破坏 `...` 代码片段里的 <br> 或 file://
  const parts = line.split(/(`+[^`]*`+)/g);
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) continue; // 行内代码片段原样保留
    parts[i] = parts[i]!.replace(FILE_LINK_RE, '`$1`').replace(BR_TAG_RE, brReplacement);
  }
  return parts.join('');
}

function stripOuterBold(text: string): string {
  const trimmed = text.trim();
  const m = /^\*\*([\s\S]+)\*\*$/.exec(trimmed);
  return m ? m[1]!.trim() : trimmed;
}

function wrapBold(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  if (/^\*\*[\s\S]+\*\*$/.test(trimmed)) return trimmed;
  return `**${trimmed}**`;
}

function splitRawTableCells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);

  const cells: string[] = [];
  let buf = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '\\' && i + 1 < s.length && s[i + 1] === '|') {
      buf += '|';
      i++;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      buf += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells;
}

function splitTableCells(line: string): string[] {
  return splitRawTableCells(line).map((cell) =>
    cleanInlineMarkdown(cell, { brReplacement: ' / ' }).trim(),
  );
}

function isTableSeparatorRow(line: string, expectedCols: number): boolean {
  if (!line.includes('|')) return false;
  const cells = splitRawTableCells(line);
  if (cells.length < 2) return false;
  if (Math.abs(cells.length - expectedCols) > 1) return false;
  let hasMultiDash = false;
  for (const c of cells) {
    if (!/^:?-{1,}:?$/.test(c)) return false;
    if (c.includes('--')) hasMultiDash = true;
  }
  return hasMultiDash || cells.length >= 2;
}

function renderTableAsList(headers: string[], rows: string[][]): string[] {
  const cleanHeaders = headers.map((h) => stripOuterBold(h));
  const colCount = cleanHeaders.length;
  const out: string[] = [];

  if (colCount === 2) {
    if (cleanHeaders[0] && cleanHeaders[1]) {
      out.push(`-# ${cleanHeaders[0]} · ${cleanHeaders[1]}`);
    }
    for (const row of rows) {
      const c0 = (row[0] ?? '').trim();
      const c1 = (row[1] ?? '').trim();
      if (c0 && c1) out.push(`- ${wrapBold(c0)}：${c1}`);
      else if (c0) out.push(`- ${wrapBold(c0)}`);
      else if (c1) out.push(`- ${c1}`);
    }
    return out;
  }

  // 3+ 列：整张表统一采用紧凑单行或缩进子项，避免同一张表半紧半松
  const rowEntries = rows.map((row) => {
    const c0 = (row[0] ?? '').trim();
    const pairs: { h: string; v: string }[] = [];
    for (let k = 1; k < Math.max(colCount, row.length); k++) {
      const v = (row[k] ?? '').trim();
      if (!v) continue;
      pairs.push({ h: cleanHeaders[k] ?? '', v });
    }
    const compactLine = c0
      ? pairs.length
        ? `- ${wrapBold(c0)} — ${pairs.map((p) => (p.h ? `${p.h}：${p.v}` : p.v)).join(' · ')}`
        : `- ${wrapBold(c0)}`
      : pairs.length
        ? `- ${pairs.map((p) => (p.h ? `${p.h}：${p.v}` : p.v)).join(' · ')}`
        : '';
    return { c0, pairs, compactLine };
  });

  const useCompact =
    colCount <= 4 && rowEntries.every((entry) => entry.compactLine.length <= 72);

  if (useCompact) {
    for (const entry of rowEntries) {
      if (entry.compactLine) out.push(entry.compactLine);
    }
    return out;
  }

  for (const entry of rowEntries) {
    if (entry.c0) {
      out.push(`- ${wrapBold(entry.c0)}`);
      for (const p of entry.pairs) {
        out.push(p.h ? `  - ${p.h}：${p.v}` : `  - ${p.v}`);
      }
    } else if (entry.pairs.length) {
      const [first, ...rest] = entry.pairs;
      out.push(first!.h ? `- ${wrapBold(first!.h)}：${first!.v}` : `- ${first!.v}`);
      for (const p of rest) {
        out.push(p.h ? `  - ${p.h}：${p.v}` : `  - ${p.v}`);
      }
    }
  }
  return out;
}

/**
 * 清洗 Discord 不支持的 Markdown 语法（严格跳过围栏代码块与行内代码）：
 *  - `[foo.ts](file:///abs/path#L10-L20)` → `` `foo.ts` ``
 *  - GFM 表格（`| A | B |` + `|---|---|`）→ 手机/电脑均清晰可读的结构化列表
 *  - `####`~`######` 深层标题 → `**标题**`
 *  - `---` / `***` / `___` 分割线 → `──────────`
 *  - `- [x]` / `- [ ]` 复选框 → `- ☑️ ` / `- ☐ `
 *  - `<br>` → 换行（表格内转 ` / `）
 */
export function cleanDiscordMarkdown(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let openFence: { char: '`' | '~'; len: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();

    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const rest = fenceMatch[2] ?? '';
      const char = marker[0] as '`' | '~';
      if (!openFence) {
        openFence = { char, len: marker.length };
        out.push(rawLine);
        continue;
      }
      if (openFence.char === char && marker.length >= openFence.len && rest.trim() === '') {
        openFence = null;
        out.push(rawLine);
        continue;
      }
    }

    if (openFence) {
      out.push(rawLine);
      continue;
    }

    // 尝试识别 GFM 表格（表头行 + 分隔行 + >=1 数据行）
    if (rawLine.includes('|') && i + 1 < lines.length) {
      const headerCells = splitTableCells(rawLine);
      if (headerCells.length >= 2 && isTableSeparatorRow(lines[i + 1]!, headerCells.length)) {
        const bodyRows: string[][] = [];
        let j = i + 2;
        while (j < lines.length) {
          const rowLine = lines[j]!;
          const rowTrimmed = rowLine.trim();
          if (
            !rowTrimmed ||
            !rowLine.includes('|') ||
            /^ {0,3}(?:`{3,}|~{3,})/.test(rowLine) ||
            /^#+\s/.test(rowTrimmed) ||
            rowTrimmed.startsWith('>')
          ) {
            break;
          }
          bodyRows.push(splitTableCells(rowLine));
          j++;
        }
        if (bodyRows.length > 0) {
          out.push(...renderTableAsList(headerCells, bodyRows));
          i = j - 1;
          continue;
        }
      }
    }

    // #### ~ ###### 标题降级为加粗
    const deepHeading = HEADING_DEEP_RE.exec(rawLine);
    if (deepHeading?.[1]) {
      out.push(wrapBold(cleanInlineMarkdown(deepHeading[1].trim())));
      continue;
    }

    // 水平分割线
    if (HR_LINE_RE.test(trimmed)) {
      out.push('──────────');
      continue;
    }

    // 任务复选框 + 行内清洗
    let line = rawLine
      .replace(TASK_DONE_RE, '$1☑️ ')
      .replace(TASK_TODO_RE, '$1☐ ');
    line = cleanInlineMarkdown(line);
    out.push(line);
  }

  return out.join('\n').trim();
}

export function formatWebhookUsername(emoji: string, alias: string): string {
  // Discord 规则：webhook username 不允许包含 "clyde" 或 "discord"（不区分大小写）
  const safeAlias = alias
    .replace(/discord/gi, 'dc')
    .replace(/clyde/gi, 'clyd')
    .trim();
  const combined = `${emoji} ${safeAlias || 'agent'}`.trim();
  return combined.slice(0, 80);
}

/**
 * 按行与段落边界切分长文本，若切分点落在围栏代码块内，自动闭合并在下一片重开。
 */
export function splitDiscordMessage(text: string, limit = DISCORD_MAX_CONTENT): string[] {
  const normalized = text.trim();
  if (!normalized) return [];
  if (normalized.length <= limit) return [normalized];

  const lines = normalized.split('\n');
  const chunks: string[] = [];
  let buf: string[] = [];
  let bufLen = 0;
  let openFence: string | null = null;

  const fenceMatch = (line: string): string | null => {
    const m = /^(`{3,})(\S*)/.exec(line.trim());
    return m ? `${m[1]}${m[2] ?? ''}` : null;
  };

  const flush = () => {
    if (!buf.length) return;
    let body = buf.join('\n');
    if (openFence) body += '\n```';
    chunks.push(body);
    buf = [];
    bufLen = 0;
    if (openFence) {
      buf.push(openFence);
      bufLen = openFence.length;
    }
  };

  for (const line of lines) {
    const reserve = openFence ? 10 : 0;
    // 单行本身就超限：硬切
    if (line.length > limit - 20) {
      flush();
      let rest = line;
      while (rest.length > limit - 20) {
        chunks.push(rest.slice(0, limit - 20));
        rest = rest.slice(limit - 20);
      }
      if (rest) {
        buf.push(rest);
        bufLen = rest.length;
      }
      continue;
    }

    const addLen = (buf.length ? 1 : 0) + line.length;
    if (buf.length && bufLen + addLen + reserve > limit) {
      flush();
    }

    const fm = fenceMatch(line);
    if (fm) {
      if (openFence) openFence = null;
      else openFence = fm;
    }

    buf.push(line);
    bufLen += (buf.length > 1 ? 1 : 0) + line.length;
  }

  if (buf.length) {
    let body = buf.join('\n');
    if (openFence) body += '\n```';
    chunks.push(body);
  }
  return chunks;
}
