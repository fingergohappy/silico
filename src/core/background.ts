/**
 * 识别跨 pane / 跨 Agent 的 tmux-dispatch / tmux-reply 协同消息（零平台与 Provider 依赖）。
 *
 * 这类消息通过 `tmux send-keys` 写入目标 Agent 输入框，原生 transcript 会记成普通人类输入；
 * 在 Hub 侧识别后应归类为后台任务触发（`source: 'background'`），避免冒充老大终端发言（`user_echo`）
 * 或误重置协作群防循环计数。
 */

const REPLY_STAMP_RE = /\[reply from (?:tmux pane (%\d+)|a dispatched agent)\b[^\]]*\]/i;
const DISPATCH_STAMP_RE = /\[dispatched from tmux pane (%\d+)\b[^\]]*\]/i;
const FROM_PANE_PREFIX_RE = /^\[from tmux pane (%\d+)\]\s*([\s\S]*)$/i;
const UNSTAMPED_TMUX_REPLY_RE =
  /^(DONE|BLOCKED|QUESTION):\s*([^\r\n]+)\r?\nReport in:\s*\S*docs\/tmux-channel\/\S+/m;

function clipSingleLine(text: string, max = 180): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function formatPaneLabel(paneId: string, resolvePaneAlias?: (paneId: string) => string | undefined): string {
  const alias = resolvePaneAlias?.(paneId)?.trim();
  return alias ? `${alias} (${paneId})` : `pane ${paneId}`;
}

function extractPathBasename(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/[.,;:!?)'"]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

/**
 * 若文本为跨 Agent 的 tmux 派发/回报消息，返回精简单行摘要；否则返回 `null`。
 */
export function parseInterAgentTmuxSummary(
  text: string,
  resolvePaneAlias?: (paneId: string) => string | undefined,
): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const replyMatch = REPLY_STAMP_RE.exec(trimmed);
  if (replyMatch) {
    const paneId = replyMatch[1];
    const sender = paneId ? `${formatPaneLabel(paneId, resolvePaneAlias)} 回报` : '子任务回报';
    const stripped = trimmed.replace(new RegExp(REPLY_STAMP_RE.source, 'gi'), '');
    const body = stripped
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && !/^Report in:/i.test(line));
    return clipSingleLine(body ? `${sender}：${body}` : sender);
  }

  const dispatchMatch = DISPATCH_STAMP_RE.exec(trimmed);
  if (dispatchMatch) {
    const paneId = dispatchMatch[1]!;
    const sender = `${formatPaneLabel(paneId, resolvePaneAlias)} 派发`;
    const stripped = trimmed.replace(new RegExp(DISPATCH_STAMP_RE.source, 'gi'), '');
    const lines = stripped
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const headline = lines.find((line) => !/^Task document:/i.test(line));
    let detail = headline;
    if (!detail) {
      const docLine = lines.find((line) => /^Task document:/i.test(line));
      const docPath = docLine?.replace(/^Task document:\s*/i, '').trim();
      if (docPath) detail = extractPathBasename(docPath);
    }
    return clipSingleLine(detail ? `${sender}：${detail}` : `${sender}任务`);
  }

  const fromPaneMatch = FROM_PANE_PREFIX_RE.exec(trimmed);
  if (fromPaneMatch) {
    const paneId = fromPaneMatch[1]!;
    const sender = formatPaneLabel(paneId, resolvePaneAlias);
    const rest = fromPaneMatch[2] ?? '';
    const firstLine = rest
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    return clipSingleLine(firstLine ? `${sender}：${firstLine}` : `${sender} 消息`);
  }

  const unstampedMatch = UNSTAMPED_TMUX_REPLY_RE.exec(trimmed);
  if (unstampedMatch) {
    const status = unstampedMatch[1]!.toUpperCase();
    const headline = unstampedMatch[2]!.trim();
    return clipSingleLine(`子任务回报：${status}: ${headline}`);
  }

  return null;
}
