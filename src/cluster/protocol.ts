/**
 * 集群通信协议（主 Hub ↔ 轻量 Node 节点，单条 Tailscale WebSocket + HMAC 鉴权）：
 *  - Pane 引用编码：本机为 `%31`，远端节点为 `mbp@%31`（不含 `:`，兼容 Discord customId 冒号分隔）
 *  - RPC（Hub → Node）：discoverPanes / detectPane / peekPane / fetchHistory / verifyPresence /
 *                       sendKeys / sendRawKeys / capturePane / inspectModelState /
 *                       saveInboundFiles / anchorMember / readOutboundFiles
 *  - 推送（Node → Hub）：hook / entries / cli_request
 *  - 同步（Hub → Node）：sync_members / kick_watcher / forget_pane
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ChatEntry, ModelStateSnapshot } from '../providers/types.ts';
import type { Member, MemberScope, NotifyMode, PaneContextPreview } from '../transports/types.ts';

export const LOCAL_NODE_ID = 'local';

/** 归一化节点 ID：空值 / 'local' / 与本机 nodeName 相同均视为本机（undefined）。 */
export function normalizeNodeId(nodeId: string | undefined, localNodeName?: string): string | undefined {
  const clean = nodeId?.trim();
  if (!clean || clean === LOCAL_NODE_ID) return undefined;
  if (localNodeName && clean.toLowerCase() === localNodeName.trim().toLowerCase()) return undefined;
  return clean;
}

/** 构造带节点前缀的稳定 pane 引用（本机 `%31`，远端 `mbp@%31`），绝不含 `:` 以免与 customId 冲突。 */
export function encodePaneRef(paneId: string, nodeId?: string): string {
  const cleanNode = nodeId?.trim();
  if (!cleanNode || cleanNode === LOCAL_NODE_ID) return paneId;
  return `${cleanNode}@${paneId}`;
}

/** 解析 `mbp@%31` / `mbp:%31` / `%31` → `{ nodeId?, paneId }`。 */
export function parsePaneRef(ref: string): { nodeId?: string; paneId: string } {
  const trimmed = ref.trim();
  const at = trimmed.indexOf('@');
  if (at > 0 && trimmed.slice(at + 1).startsWith('%')) {
    const node = trimmed.slice(0, at).trim();
    const pane = trimmed.slice(at + 1).trim();
    return { nodeId: node === LOCAL_NODE_ID ? undefined : node, paneId: pane };
  }
  const colon = trimmed.indexOf(':');
  if (colon > 0 && trimmed.slice(colon + 1).startsWith('%')) {
    const node = trimmed.slice(0, colon).trim();
    const pane = trimmed.slice(colon + 1).trim();
    return { nodeId: node === LOCAL_NODE_ID ? undefined : node, paneId: pane };
  }
  return { paneId: trimmed };
}

/** 用于内部 Map（EchoGuard / SessionIndex / Cursor）的唯一键：本机 `%31`，远端 `mbp:%31`。 */
export function paneStorageKey(paneId: string, nodeId?: string): string {
  const cleanNode = nodeId?.trim();
  if (!cleanNode || cleanNode === LOCAL_NODE_ID) return paneId;
  return `${cleanNode}:${paneId}`;
}

/** 校验节点名称：字母数字连字符下划线，1~24 字符。 */
export function sanitizeNodeName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24);
  return cleaned || 'node';
}

/** WS 握手签名：`sha256=HMAC(secret, `${nodeId}:${ts}`)`，允许 ±5 分钟时钟漂移。 */
export function signNodeHandshake(secret: string, nodeId: string, ts: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${nodeId}:${ts}`).digest('hex')}`;
}

export function verifyNodeHandshake(
  secret: string,
  nodeId: string,
  ts: string,
  sig: string,
  nowMs = Date.now(),
): boolean {
  if (!secret || !nodeId || !ts || !sig.startsWith('sha256=')) return false;
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(nowMs - tsNum) > 5 * 60_000) return false;
  const expected = signNodeHandshake(secret, nodeId, ts);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/* ───────────────────────── RPC 类型定义 ───────────────────────── */

export type RemoteDetectedPane = {
  paneId: string;
  panePid: number;
  paneTty: string;
  session: string;
  windowName: string;
  display: string;
  cwd: string;
  providerId: string;
  providerLabel: string;
  emoji: string;
  agentPid?: number;
  sessionId?: string;
  transcriptPath?: string;
};

export type RemoteTmuxPane = {
  paneId: string;
  session: string;
  window: number;
  windowName: string;
  index: number;
  fg: string;
  pid: number;
  tty: string;
  title: string;
  cwd: string;
  display: string;
};

export type RemotePresenceState =
  | 'ok'
  | 'pane_dead'
  | 'fingerprint_mismatch'
  | 'agent_gone';

export type NodeInfo = {
  nodeId: string;
  hostname: string;
  platform: string;
  connectedAt: string;
  online: boolean;
};

export type SerializedFilePayload = {
  name: string;
  /** base64 编码的文件内容（用于跨机传图/传附件） */
  base64: string;
};

export type NodeRpcMap = {
  discoverPanes: {
    params: { sessionAllowlist?: string[] };
    result: RemoteDetectedPane[];
  };
  detectPane: {
    params: { paneId: string; resolveSession?: boolean };
    result: RemoteDetectedPane | null;
  };
  peekPane: {
    params: { paneId: string };
    result: Omit<PaneContextPreview, 'pane'> & { pane: RemoteDetectedPane } | null;
  };
  fetchHistory: {
    params: {
      providerId: string;
      paneId: string;
      sessionId?: string;
      transcriptPath?: string;
      cwd?: string;
      limit: number;
    };
    result: { entries: ChatEntry[]; source?: string };
  };
  verifyPresence: {
    params: { member: Member };
    result: RemotePresenceState;
  };
  sendKeys: {
    params: {
      paneId: string;
      text: string;
      enter?: boolean;
      enterDelayMs?: number;
      bracketedPaste?: boolean;
      submitKeys?: string[];
    };
    result: { ok: true } | { ok: false; error: string };
  };
  sendRawKeys: {
    params: { paneId: string; keys: string[] };
    result: { ok: true } | { ok: false; error: string };
  };
  capturePane: {
    params: { paneId: string; lines?: number; ansi?: boolean };
    result: string;
  };
  inspectModelState: {
    params: {
      providerId: string;
      paneId: string;
      screenTail: string;
      transcriptPath?: string;
    };
    result: ModelStateSnapshot | null;
  };
  saveInboundFiles: {
    params: { files: SerializedFilePayload[] };
    result: { localPaths: (string | null)[] };
  };
  anchorMember: {
    params: { member: Member };
    result: { ok: true };
  };
  listAllPanes: {
    params: { sessionAllowlist?: string[] };
    result: RemoteTmuxPane[];
  };
  tmuxNewSession: {
    params: {
      name: string;
      windowName?: string;
      cwd?: string;
      command?: string;
      waitMs?: number;
    };
    result:
      | { ok: true; pane: RemoteTmuxPane; screenTail?: string }
      | { ok: false; error: string };
  };
  tmuxNewWindow: {
    params: {
      session: string;
      windowName?: string;
      cwd?: string;
      command?: string;
      waitMs?: number;
    };
    result:
      | { ok: true; pane: RemoteTmuxPane; screenTail?: string }
      | { ok: false; error: string };
  };
  tmuxRunCommand: {
    params: { paneId: string; command: string; waitMs?: number };
    result:
      | { ok: true; pane: RemoteTmuxPane; screenTail: string }
      | { ok: false; error: string };
  };
  tmuxKill: {
    params: { kind: 'pane' | 'session'; target: string };
    result: { ok: true } | { ok: false; error: string };
  };
};

export type NodeRpcMethod = keyof NodeRpcMap;

/* ───────────────────────── WS 双向帧协议 ───────────────────────── */

/** Hub → Node */
export type HubToNodeFrame =
  | {
      type: 'rpc_req';
      id: string;
      method: NodeRpcMethod;
      params: unknown;
    }
  | {
      type: 'cli_res';
      id: string;
      status: number;
      body: unknown;
    }
  | {
      type: 'sync_members';
      members: Member[];
      liveWatchingIds: string[];
    }
  | {
      type: 'kick_watcher';
    }
  | {
      type: 'forget_pane';
      paneId: string;
    };

/** Node → Hub */
export type NodeToHubFrame =
  | {
      type: 'hello';
      nodeId: string;
      hostname: string;
      platform: string;
    }
  | {
      type: 'rpc_res';
      id: string;
      ok: true;
      result: unknown;
    }
  | {
      type: 'rpc_res';
      id: string;
      ok: false;
      error: string;
    }
  | {
      type: 'hook';
      providerId: string;
      payload: Record<string, unknown>;
    }
  | {
      type: 'entries';
      memberId: string;
      paneId: string;
      entries: ChatEntry[];
    }
  | {
      type: 'cli_req';
      id: string;
      action: 'members' | 'join' | 'leave' | 'rename' | 'say' | 'dm_guests' | 'dm_send';
      body?: {
        paneId?: string;
        target?: string;
        alias?: string;
        name?: string;
        scope?: MemberScope;
        task?: string;
        providerId?: string;
        notifyMode?: NotifyMode;
        note?: string;
        text?: string;
        to?: string;
        draft?: boolean;
        files?: SerializedFilePayload[];
        mentions?: string[];
      };
    };
