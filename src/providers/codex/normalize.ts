/**
 * Codex CLI Hook JSON（hooks 引擎 + 遗留 notify）→ NormalizedHookEvent。
 *
 * hooks 引擎事件（codex ≥ 0.124，含 0.177.4 实测 schema）：
 *  - SessionStart      { session_id, transcript_path, cwd, source, model }
 *  - UserPromptSubmit  { session_id, transcript_path, cwd, prompt, turn_id }
 *  - PreToolUse        { tool_name, tool_input, tool_use_id }
 *  - PostToolUse       { tool_name, tool_input, tool_response, tool_use_id }
 *  - PermissionRequest { tool_name, tool_input }
 *  - Stop              { stop_hook_active, last_assistant_message }
 *  - Interrupt         { turn_id }
 *  - SessionEnd        { reason }
 *  - Notification      { message, notification_type }（前向兼容）
 *
 * 遗留 notify（codex < 0.124）：
 *  - { type: 'agent-turn-complete' | 'agent-turn-failed' | 'turn-failed' | 'agent-turn-aborted' | 'turn-aborted' }
 */
import type { NormalizedHookEvent } from '../types.ts';
import { parseCodexAskQuestions, summarizeCodexTool } from './history.ts';

type CodexHookRaw = {
  hook_event_name?: string;
  session_id?: string;
  transcript_path?: string | null;
  cwd?: string;
  reason?: string;
  tool_name?: string;
  tool_input?: unknown;
  message?: string;
  notification_type?: string;
  last_assistant_message?: string | null;
  paneId?: string;
  // 遗留 notify 字段
  type?: string;
  sessionId?: string;
  'last-assistant-message'?: string;
};

const QUESTION_TOOLS = new Set(['request_user_input', 'request_user_input_async']);
const PERMISSION_HINT = /permission|approve|allow|授权|权限/i;
const PERMISSION_TYPES = new Set(['permission_prompt', 'worker_permission_prompt', 'computer_use_approval']);
const WAITING_TYPES = new Set(['idle_prompt', 'elicitation_dialog', 'agent_needs_input']);

function firstLine(s: string | null | undefined, max = 120): string {
  if (!s) return '';
  const line = s.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function normalizeTranscriptPath(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

export function normalizeCodexHook(raw: unknown): NormalizedHookEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as CodexHookRaw;

  const base = {
    providerId: 'codex',
    paneId: r.paneId,
    sessionId: r.session_id || r.sessionId,
    transcriptPath: normalizeTranscriptPath(r.transcript_path),
    cwd: r.cwd,
    ts: new Date().toISOString(),
  };

  if (r.hook_event_name) {
    switch (r.hook_event_name) {
      case 'SessionStart':
        return { ...base, type: 'session_start' };
      case 'UserPromptSubmit':
        return { ...base, type: 'user_prompt' };
      case 'PreToolUse': {
        if (r.tool_name && QUESTION_TOOLS.has(r.tool_name)) {
          const questions = parseCodexAskQuestions(r.tool_input);
          if (questions.length) {
            return { ...base, type: 'question', summary: r.tool_name, questions };
          }
        }
        return null;
      }
      case 'PostToolUse':
        return { ...base, type: 'tool_use', summary: r.tool_name };
      case 'PermissionRequest': {
        if (r.tool_name && QUESTION_TOOLS.has(r.tool_name)) {
          const questions = parseCodexAskQuestions(r.tool_input);
          if (questions.length) {
            return { ...base, type: 'question', summary: r.tool_name, questions };
          }
        }
        const summary = r.tool_name
          ? summarizeCodexTool(r.tool_name, r.tool_input)
          : firstLine(r.message) || '等待授权';
        return { ...base, type: 'permission', summary: summary || '等待授权' };
      }
      case 'Stop':
        return { ...base, type: 'turn_done' };
      case 'Interrupt':
        return { ...base, type: 'turn_done', summary: 'interrupted' };
      case 'Notification': {
        const msg = firstLine(r.message);
        const kind = r.notification_type?.trim();
        if (kind) {
          if (PERMISSION_TYPES.has(kind)) return { ...base, type: 'permission', summary: msg || '等待授权' };
          if (WAITING_TYPES.has(kind)) return { ...base, type: 'waiting', summary: msg || '等待输入' };
          return null;
        }
        if (msg && PERMISSION_HINT.test(msg)) {
          return { ...base, type: 'permission', summary: msg };
        }
        return { ...base, type: 'waiting', summary: msg || '等待输入' };
      }
      case 'SessionEnd': {
        const reason = r.reason?.trim();
        if (reason === 'clear' || reason === 'resume') return null;
        return { ...base, type: 'session_end', summary: firstLine(reason) || undefined };
      }
      default:
        return null;
    }
  }

  // 遗留 notify 通路
  if (typeof r.type === 'string' && r.type) {
    const detail = firstLine(r['last-assistant-message'] ?? r.last_assistant_message);
    switch (r.type) {
      case 'agent-turn-complete':
        return { ...base, type: 'turn_done', ...(detail ? { summary: detail } : {}) };
      case 'agent-turn-failed':
      case 'turn-failed':
        return { ...base, type: 'error', summary: detail || '任务执行失败' };
      case 'agent-turn-aborted':
      case 'turn-aborted':
        return { ...base, type: 'turn_done', summary: detail || 'interrupted' };
      default:
        return null;
    }
  }

  return null;
}
