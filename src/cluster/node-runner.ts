/**
 * 轻量级远端节点运行器（`silico node`）：
 *  - 运行在 MBP / Mac mini / 远端 Linux 上，无需 Discord Bot Token、不连 Discord；
 *  - 本地启动 127.0.0.1:7390 接住本机 `silico-hook.sh` 与 `silico join/leave/rename/say`；
 *  - 维护一条主动连往主 Hub（Tailscale `HUB_URL`）的 WebSocket，合盖休眠/切网后自动指数退避重连；
 *  - 用本机原生 `fs.watch`（macOS FSEvents / Linux inotify）实时监听已入群成员的会话变化并推回主 Hub。
 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { WebSocket, type RawData } from 'ws';
import { assertNodeConfig, loadConfig } from '../config.ts';
import {
  detectSinglePane,
  discoverAgentPanes,
  verifyMemberPresence,
  type DetectedPane,
  type PresenceState,
} from '../core/discover.ts';
import {
  MAX_CLUSTER_FRAME_RAW_BYTES,
  pruneOldInboxMedia,
  saveInboundAttachment,
  validateOutboundFiles,
} from '../core/media.ts';
import { MemberRegistry } from '../core/registry.ts';
import { SessionIndex } from '../core/session-index.ts';
import { TranscriptWatcher } from '../core/transcript-watcher.ts';
import { readRawBody, sendJson, verifyBearer, verifyHmac } from '../infra/http-utils.ts';
import { logger } from '../infra/logger.ts';
import {
  capturePane,
  createSession,
  createWindow,
  killPane,
  killSession,
  listPanes,
  sendKeys,
  sendRawKeys,
  type TmuxPane,
} from '../infra/tmux.ts';
import { registerBuiltinProviders } from '../providers/builtins.ts';
import { getProvider, listProviders } from '../providers/registry.ts';
import type { Member, MemberScope, NotifyMode } from '../transports/types.ts';
import {
  sanitizeNodeName,
  signNodeHandshake,
  type HubToNodeFrame,
  type NodeRpcMap,
  type NodeRpcMethod,
  type NodeToHubFrame,
  type RemoteDetectedPane,
  type SerializedFilePayload,
} from './protocol.ts';

const log = logger('cluster:node');

const MAX_HTTP_BODY = 4 * 1024 * 1024;
const MAX_WS_PAYLOAD = 32 * 1024 * 1024;
const CLI_FORWARD_TIMEOUT_MS = 15_000;

export type CarbonDonNodeOptions = {
  nodeId: string;
  hubUrl: string;
  secret: string;
  homeDir: string;
  localHost?: string;
  localPort?: number;
  sessionAllowlist?: string[];
  watcherIntervalMs?: number;
  /** 客户端心跳看门狗超时（默认 50s，传 0 关闭）；超时未收到主 Hub ping/帧则主动断开重连 */
  heartbeatTimeoutMs?: number;
  cursorFile?: string;
  /** 可选注入依赖，便于单元测试 mock tmux/进程发现 */
  discoverPanesFn?: (allowlist?: string[]) => Promise<DetectedPane[]>;
  detectSinglePaneFn?: (paneId: string) => Promise<DetectedPane | null>;
  verifyPresenceFn?: (member: Member) => Promise<PresenceState>;
  sendKeysFn?: typeof sendKeys;
  sendRawKeysFn?: typeof sendRawKeys;
  capturePaneFn?: typeof capturePane;
  listAllPanesFn?: () => Promise<TmuxPane[]>;
  createSessionFn?: typeof createSession;
  createWindowFn?: typeof createWindow;
  killPaneFn?: typeof killPane;
  killSessionFn?: typeof killSession;
  shellInitDelayMs?: number;
};

type PendingCli = {
  resolve: (res: { status: number; body: unknown }) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

/** 补齐 macOS launchd 环境下可能缺失的 Homebrew / ~/.local/bin PATH。 */
function ensureCommonBinPaths(): void {
  const home = homedir();
  const extras = ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.local', 'bin')];
  const current = (process.env.PATH ?? '').split(':').filter(Boolean);
  const next = [...current];
  for (const dir of extras) {
    if (!next.includes(dir)) next.push(dir);
  }
  process.env.PATH = next.join(':');
}

export class CarbonDonNode {
  readonly nodeId: string;
  readonly registry = new MemberRegistry(); // 内存镜像：仅保存主 Hub 同步过来的本节点活跃成员
  readonly sessionIndex = new SessionIndex();
  readonly watcher: TranscriptWatcher;

  #opts: CarbonDonNodeOptions;
  #ws?: WebSocket;
  #http?: Server;
  #httpPort = 0;
  #startedAt = Date.now();
  #liveWatching = new Set<string>();
  #pendingCli = new Map<string, PendingCli>();
  #reconnectTimer?: NodeJS.Timeout;
  #reconnectDelayMs = 1000;
  #livenessTimer?: NodeJS.Timeout;
  #heartbeatTimeoutMs: number;
  #stopped = false;

  #discoverPanesFn: (allowlist?: string[]) => Promise<DetectedPane[]>;
  #detectSinglePaneFn: (paneId: string) => Promise<DetectedPane | null>;
  #verifyPresenceFn: (member: Member) => Promise<PresenceState>;
  #sendKeysFn: typeof sendKeys;
  #sendRawKeysFn: typeof sendRawKeys;
  #capturePaneFn: typeof capturePane;
  #listAllPanesFn: () => Promise<TmuxPane[]>;
  #createSessionFn: typeof createSession;
  #createWindowFn: typeof createWindow;
  #killPaneFn: typeof killPane;
  #killSessionFn: typeof killSession;
  #shellInitDelayMs: number;

  constructor(opts: CarbonDonNodeOptions) {
    this.#opts = opts;
    this.nodeId = sanitizeNodeName(opts.nodeId);
    this.#discoverPanesFn = opts.discoverPanesFn ?? discoverAgentPanes;
    this.#detectSinglePaneFn = opts.detectSinglePaneFn ?? detectSinglePane;
    this.#verifyPresenceFn = opts.verifyPresenceFn ?? verifyMemberPresence;
    this.#sendKeysFn = opts.sendKeysFn ?? sendKeys;
    this.#sendRawKeysFn = opts.sendRawKeysFn ?? sendRawKeys;
    this.#capturePaneFn = opts.capturePaneFn ?? capturePane;
    this.#listAllPanesFn = opts.listAllPanesFn ?? listPanes;
    this.#createSessionFn = opts.createSessionFn ?? createSession;
    this.#createWindowFn = opts.createWindowFn ?? createWindow;
    this.#killPaneFn = opts.killPaneFn ?? killPane;
    this.#killSessionFn = opts.killSessionFn ?? killSession;
    this.#shellInitDelayMs = opts.shellInitDelayMs ?? 300;
    this.#heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? 50_000;

    this.watcher = new TranscriptWatcher({
      registry: this.registry,
      cursorFile: opts.cursorFile,
      isLiveWatching: (memberId) => this.#liveWatching.has(memberId),
      onEntries: async (member, entries) => {
        this.#send({
          type: 'entries',
          memberId: member.id,
          paneId: member.paneId,
          entries,
        });
      },
    });
  }

  get httpPort(): number {
    return this.#httpPort;
  }

  get isConnected(): boolean {
    return Boolean(this.#ws && this.#ws.readyState === WebSocket.OPEN);
  }

  async start(): Promise<void> {
    this.#stopped = false;
    ensureCommonBinPaths();
    for (const p of listProviders()) p.warmModelCatalog?.();
    pruneOldInboxMedia(this.#opts.homeDir);

    await this.#startLocalHttp();
    this.watcher.start(this.#opts.watcherIntervalMs ?? 20_000);
    this.#connectWs();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#clearLiveness();
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    this.watcher.stop();

    for (const p of this.#pendingCli.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('节点正在关闭'));
    }
    this.#pendingCli.clear();

    if (this.#ws) {
      try {
        this.#ws.close(1000, 'node shutdown');
      } catch {
        /* ignore */
      }
      this.#ws = undefined;
    }

    await new Promise<void>((resolve) => {
      if (!this.#http) return resolve();
      this.#http.close(() => resolve());
    });
    this.#http = undefined;
  }

  #send(frame: NodeToHubFrame): boolean {
    if (!this.#ws || this.#ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.#ws.send(JSON.stringify(frame));
      return true;
    } catch (err) {
      log.warn('发送帧到主 Hub 失败', { type: frame.type, err: String(err) });
      return false;
    }
  }

  #clearLiveness(): void {
    if (this.#livenessTimer) clearTimeout(this.#livenessTimer);
    this.#livenessTimer = undefined;
  }

  #resetLiveness(ws: WebSocket): void {
    this.#clearLiveness();
    if (this.#stopped || this.#heartbeatTimeoutMs <= 0) return;
    this.#livenessTimer = setTimeout(() => {
      this.#livenessTimer = undefined;
      if (this.#ws !== ws || this.#stopped) return;
      log.warn('节点心跳看门狗超时，主动断开半开连接准备重连', {
        nodeId: this.nodeId,
        timeoutMs: this.#heartbeatTimeoutMs,
      });
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }, this.#heartbeatTimeoutMs);
    this.#livenessTimer.unref?.();
  }

  #isSessionAllowed(session: string): boolean {
    const allow = this.#opts.sessionAllowlist ?? [];
    return !allow.length || allow.includes(session);
  }

  #connectWs(): void {
    if (this.#stopped) return;
    const ts = String(Date.now());
    const sig = signNodeHandshake(this.#opts.secret, this.nodeId, ts);

    const ws = new WebSocket(this.#opts.hubUrl, {
      maxPayload: MAX_WS_PAYLOAD,
      handshakeTimeout: 10_000,
      headers: {
        'x-silico-node': this.nodeId,
        'x-silico-ts': ts,
        'x-silico-signature': sig,
      },
    });
    this.#ws = ws;

    ws.on('open', () => {
      this.#reconnectDelayMs = 1000;
      this.#resetLiveness(ws);
      log.info('已连接主 Hub', { nodeId: this.nodeId, hubUrl: this.#opts.hubUrl });
      this.#send({
        type: 'hello',
        nodeId: this.nodeId,
        hostname: hostname(),
        platform: process.platform,
      });
    });

    ws.on('ping', () => {
      this.#resetLiveness(ws);
    });

    ws.on('message', (raw: RawData) => {
      this.#resetLiveness(ws);
      void this.#handleHubFrame(raw).catch((err) =>
        log.error('处理主 Hub 指令异常', err),
      );
    });

    ws.on('close', (code, reason) => {
      if (this.#ws === ws) {
        this.#clearLiveness();
        this.#ws = undefined;
      }
      for (const p of this.#pendingCli.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('与主 Hub 的连接已断开'));
      }
      this.#pendingCli.clear();
      if (!this.#stopped) {
        log.warn('与主 Hub 断开，准备自动重连', {
          code,
          reason: reason.toString('utf8') || undefined,
          retryInMs: this.#reconnectDelayMs,
        });
        this.#scheduleReconnect();
      }
    });

    ws.on('error', (err) => {
      if (!this.#stopped) {
        log.debug('WS 连接错误', { err: err.message });
      }
    });
  }

  #scheduleReconnect(): void {
    if (this.#stopped || this.#reconnectTimer) return;
    const delay = this.#reconnectDelayMs;
    this.#reconnectDelayMs = Math.min(15_000, this.#reconnectDelayMs * 2);
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      this.#connectWs();
    }, delay);
    this.#reconnectTimer.unref?.();
  }

  async #handleHubFrame(raw: RawData): Promise<void> {
    let frame: HubToNodeFrame;
    try {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      frame = JSON.parse(text) as HubToNodeFrame;
    } catch {
      return;
    }

    switch (frame.type) {
      case 'sync_members': {
        this.#liveWatching = new Set(frame.liveWatchingIds);
        const nextIds = new Set(frame.members.map((m) => m.id));
        for (const old of this.registry.list()) {
          if (!nextIds.has(old.id)) {
            this.registry.remove(old.id);
          }
        }
        for (const m of frame.members) {
          this.registry.upsert(m);
        }
        this.watcher.kick();
        return;
      }

      case 'kick_watcher': {
        this.watcher.kick();
        return;
      }

      case 'forget_pane': {
        this.watcher.forget(frame.paneId);
        return;
      }

      case 'cli_res': {
        const pending = this.#pendingCli.get(frame.id);
        if (!pending) return;
        this.#pendingCli.delete(frame.id);
        clearTimeout(pending.timer);
        pending.resolve({ status: frame.status, body: frame.body });
        return;
      }

      case 'rpc_req': {
        try {
          const result = await this.#execRpc(frame.method, frame.params);
          this.#send({ type: 'rpc_res', id: frame.id, ok: true, result });
        } catch (err) {
          this.#send({
            type: 'rpc_res',
            id: frame.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }
    }
  }

  async #execRpc(method: NodeRpcMethod, rawParams: unknown): Promise<unknown> {
    switch (method) {
      case 'discoverPanes': {
        const p = rawParams as NodeRpcMap['discoverPanes']['params'];
        const allow = p.sessionAllowlist?.length
          ? p.sessionAllowlist
          : (this.#opts.sessionAllowlist ?? []);
        const detected = await this.#discoverPanesFn(allow);
        return Promise.all(detected.map((d) => this.#toRemoteDetected(d, false)));
      }

      case 'detectPane': {
        const p = rawParams as NodeRpcMap['detectPane']['params'];
        const detected = await this.#detectSinglePaneFn(p.paneId);
        if (!detected || !this.#isSessionAllowed(detected.pane.session)) return null;
        return this.#toRemoteDetected(detected, Boolean(p.resolveSession));
      }

      case 'peekPane': {
        const p = rawParams as NodeRpcMap['peekPane']['params'];
        const detected = await this.#detectSinglePaneFn(p.paneId);
        if (!detected || !this.#isSessionAllowed(detected.pane.session)) return null;
        const { pane, provider, agentPid } = detected;
        const indexed = this.sessionIndex.get(pane.paneId);
        const existing = this.registry.findByPane(pane.paneId);
        let sessionId = existing?.sessionId ?? indexed?.sessionId;
        let transcriptPath = existing?.transcriptPath ?? indexed?.transcriptPath;

        if (!sessionId && !transcriptPath && provider.resolveNativeSession) {
          const resolved = await provider.resolveNativeSession({
            paneId: pane.paneId,
            agentPid,
            cwd: pane.cwd,
            allowCwdFallback: true,
          });
          if (resolved) {
            sessionId = resolved.sessionId ?? sessionId;
            transcriptPath = resolved.transcriptPath ?? transcriptPath;
          }
        }

        const recentTurns: { role: 'user' | 'assistant'; text: string }[] = [];
        if (sessionId || transcriptPath) {
          try {
            const hist = await provider.fetchHistory(
              { paneId: pane.paneId, sessionId, transcriptPath, cwd: pane.cwd },
              60,
            );
            for (const e of hist.entries) {
              if (e.role === 'user' || (e.role === 'assistant' && e.isFinal !== false)) {
                recentTurns.push({ role: e.role, text: e.text });
              }
            }
          } catch {
            /* 回退截屏 */
          }
        }

        let screenTail = '';
        try {
          screenTail = await this.#capturePaneFn(pane.paneId, 45);
        } catch {
          screenTail = '(无法抓取终端屏幕)';
        }

        return {
          pane: await this.#toRemoteDetected(detected, false),
          recentTurns: recentTurns.slice(-60),
          screenTail,
        };
      }

      case 'fetchHistory': {
        const p = rawParams as NodeRpcMap['fetchHistory']['params'];
        const provider = getProvider(p.providerId);
        if (!provider) return { entries: [] };
        return provider.fetchHistory(
          {
            paneId: p.paneId,
            sessionId: p.sessionId,
            transcriptPath: p.transcriptPath,
            cwd: p.cwd,
          },
          Math.max(1, Math.min(p.limit, 20)),
        );
      }

      case 'verifyPresence': {
        const p = rawParams as NodeRpcMap['verifyPresence']['params'];
        return this.#verifyPresenceFn(p.member);
      }

      case 'sendKeys': {
        const p = rawParams as NodeRpcMap['sendKeys']['params'];
        try {
          await this.#sendKeysFn(p.paneId, p.text, {
            enter: p.enter,
            enterDelayMs: p.enterDelayMs,
            bracketedPaste: p.bracketedPaste,
            submitKeys: p.submitKeys,
          });
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'sendRawKeys': {
        const p = rawParams as NodeRpcMap['sendRawKeys']['params'];
        try {
          if ((this.#opts.sessionAllowlist ?? []).length) {
            const targetPane = (await this.#listAllPanesFn()).find((x) => x.paneId === p.paneId);
            if (!targetPane) return { ok: false, error: `找不到 pane ${p.paneId}` };
            if (!this.#isSessionAllowed(targetPane.session)) {
              return {
                ok: false,
                error: `session "${targetPane.session}" 不在本节点 SESSION_ALLOWLIST 中`,
              };
            }
          }
          await this.#sendRawKeysFn(p.paneId, p.keys);
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'capturePane': {
        const p = rawParams as NodeRpcMap['capturePane']['params'];
        if ((this.#opts.sessionAllowlist ?? []).length) {
          const targetPane = (await this.#listAllPanesFn()).find((x) => x.paneId === p.paneId);
          if (!targetPane || !this.#isSessionAllowed(targetPane.session)) return '';
        }
        return this.#capturePaneFn(
          p.paneId,
          p.lines ?? 24,
          p.ansi ? { ansi: true } : undefined,
        ).catch(() => '');
      }

      case 'inspectModelState': {
        const p = rawParams as NodeRpcMap['inspectModelState']['params'];
        const provider = getProvider(p.providerId);
        if (!provider?.inspectModelState) return null;
        return (
          (await provider
            .inspectModelState({
              paneId: p.paneId,
              screenTail: p.screenTail,
              transcriptPath: p.transcriptPath,
            })
            .catch(() => null)) ?? null
        );
      }

      case 'saveInboundFiles': {
        const p = rawParams as NodeRpcMap['saveInboundFiles']['params'];
        const localPaths = p.files.map((f) => {
          try {
            const buf = Buffer.from(f.base64, 'base64');
            return saveInboundAttachment(this.#opts.homeDir, f.name, buf);
          } catch {
            return null;
          }
        });
        return { localPaths };
      }

      case 'anchorMember': {
        const p = rawParams as NodeRpcMap['anchorMember']['params'];
        this.registry.upsert(p.member);
        await this.watcher.anchorNow(p.member);
        return { ok: true };
      }

      case 'listAllPanes': {
        const p = rawParams as NodeRpcMap['listAllPanes']['params'];
        const allow = p.sessionAllowlist?.length
          ? p.sessionAllowlist
          : (this.#opts.sessionAllowlist ?? []);
        const allowSet = allow.length ? new Set(allow) : null;
        const all = await this.#listAllPanesFn();
        return allowSet ? all.filter((pane) => allowSet.has(pane.session)) : all;
      }

      case 'tmuxNewSession': {
        const p = rawParams as NodeRpcMap['tmuxNewSession']['params'];
        const allow = this.#opts.sessionAllowlist ?? [];
        if (allow.length && !allow.includes(p.name.trim())) {
          return { ok: false, error: `session "${p.name}" 不在本节点 SESSION_ALLOWLIST 中` };
        }
        try {
          const pane = await this.#createSessionFn({
            name: p.name,
            windowName: p.windowName,
            cwd: p.cwd,
          });
          let screenTail: string | undefined;
          const cmd = p.command?.trim();
          if (cmd) {
            if (this.#shellInitDelayMs > 0) {
              await new Promise((r) => setTimeout(r, this.#shellInitDelayMs));
            }
            await this.#sendKeysFn(pane.paneId, cmd, {
              enter: true,
              enterDelayMs: 60,
              bracketedPaste: false,
            });
            const waitMs = Math.max(0, Math.min(p.waitMs ?? 800, 10_000));
            if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
            screenTail = await this.#capturePaneFn(pane.paneId, 45).catch(() => '');
          }
          const latest = (await this.#listAllPanesFn()).find((x) => x.paneId === pane.paneId) ?? pane;
          return { ok: true, pane: latest, screenTail };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'tmuxNewWindow': {
        const p = rawParams as NodeRpcMap['tmuxNewWindow']['params'];
        const allow = this.#opts.sessionAllowlist ?? [];
        if (allow.length && !allow.includes(p.session.trim())) {
          return { ok: false, error: `session "${p.session}" 不在本节点 SESSION_ALLOWLIST 中` };
        }
        try {
          const pane = await this.#createWindowFn({
            session: p.session,
            windowName: p.windowName,
            cwd: p.cwd,
          });
          let screenTail: string | undefined;
          const cmd = p.command?.trim();
          if (cmd) {
            if (this.#shellInitDelayMs > 0) {
              await new Promise((r) => setTimeout(r, this.#shellInitDelayMs));
            }
            await this.#sendKeysFn(pane.paneId, cmd, {
              enter: true,
              enterDelayMs: 60,
              bracketedPaste: false,
            });
            const waitMs = Math.max(0, Math.min(p.waitMs ?? 800, 10_000));
            if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
            screenTail = await this.#capturePaneFn(pane.paneId, 45).catch(() => '');
          }
          const latest = (await this.#listAllPanesFn()).find((x) => x.paneId === pane.paneId) ?? pane;
          return { ok: true, pane: latest, screenTail };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'tmuxRunCommand': {
        const p = rawParams as NodeRpcMap['tmuxRunCommand']['params'];
        try {
          const allBefore = await this.#listAllPanesFn();
          const targetPane = allBefore.find((x) => x.paneId === p.paneId);
          if (!targetPane) return { ok: false, error: `找不到 pane ${p.paneId}` };
          const allow = this.#opts.sessionAllowlist ?? [];
          if (allow.length && !allow.includes(targetPane.session)) {
            return {
              ok: false,
              error: `session "${targetPane.session}" 不在本节点 SESSION_ALLOWLIST 中`,
            };
          }
          const cmd = p.command.trim();
          if (!cmd) return { ok: false, error: '命令不能为空' };
          await this.#sendKeysFn(p.paneId, cmd, {
            enter: true,
            enterDelayMs: 60,
            bracketedPaste: false,
          });
          const waitMs = Math.max(0, Math.min(p.waitMs ?? 800, 10_000));
          if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
          const latest = (await this.#listAllPanesFn()).find((x) => x.paneId === p.paneId) ?? targetPane;
          const screenTail = await this.#capturePaneFn(p.paneId, 45).catch(() => '');
          return { ok: true, pane: latest, screenTail };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'tmuxKill': {
        const p = rawParams as NodeRpcMap['tmuxKill']['params'];
        try {
          if (p.kind === 'session') {
            if (!this.#isSessionAllowed(p.target.trim())) {
              return {
                ok: false,
                error: `session "${p.target}" 不在本节点 SESSION_ALLOWLIST 中`,
              };
            }
            await this.#killSessionFn(p.target);
          } else {
            if ((this.#opts.sessionAllowlist ?? []).length) {
              const targetPane = (await this.#listAllPanesFn()).find((x) => x.paneId === p.target);
              if (!targetPane) return { ok: false, error: `找不到 pane ${p.target}` };
              if (!this.#isSessionAllowed(targetPane.session)) {
                return {
                  ok: false,
                  error: `session "${targetPane.session}" 不在本节点 SESSION_ALLOWLIST 中`,
                };
              }
            }
            await this.#killPaneFn(p.target);
          }
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
    }
  }

  async #toRemoteDetected(d: DetectedPane, resolveSession: boolean): Promise<RemoteDetectedPane> {
    const indexed = this.sessionIndex.get(d.pane.paneId);
    let sessionId = indexed?.sessionId;
    let transcriptPath = indexed?.transcriptPath;
    if (resolveSession && !transcriptPath && d.provider.resolveNativeSession) {
      const resolved = await d.provider.resolveNativeSession({
        paneId: d.pane.paneId,
        agentPid: d.agentPid,
        cwd: d.pane.cwd,
        allowCwdFallback: false,
      });
      if (resolved) {
        sessionId = resolved.sessionId ?? sessionId;
        transcriptPath = resolved.transcriptPath ?? transcriptPath;
      }
    }
    return {
      paneId: d.pane.paneId,
      panePid: d.pane.pid,
      paneTty: d.pane.tty,
      session: d.pane.session,
      windowName: d.pane.windowName,
      display: d.pane.display,
      cwd: d.pane.cwd,
      providerId: d.provider.id,
      providerLabel: d.provider.displayName,
      emoji: d.provider.emoji,
      agentPid: d.agentPid,
      sessionId,
      transcriptPath,
    };
  }

  async #forwardCli(
    action: Extract<NodeToHubFrame, { type: 'cli_req' }>['action'],
    body?: Extract<NodeToHubFrame, { type: 'cli_req' }>['body'],
  ): Promise<{ status: number; body: unknown }> {
    if (!this.isConnected) {
      return {
        status: 503,
        body: { ok: false, error: `本机节点 ${this.nodeId} 尚未连上主 Hub（${this.#opts.hubUrl}）` },
      };
    }
    const id = `c_${randomBytes(6).toString('hex')}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingCli.delete(id);
        resolve({ status: 504, body: { ok: false, error: '等待主 Hub 响应超时' } });
      }, CLI_FORWARD_TIMEOUT_MS);
      timer.unref?.();

      this.#pendingCli.set(id, { resolve, reject, timer });
      const ok = this.#send({ type: 'cli_req', id, action, body });
      if (!ok) {
        clearTimeout(timer);
        this.#pendingCli.delete(id);
        resolve({ status: 503, body: { ok: false, error: '发送到主 Hub 失败' } });
      }
    });
  }

  async #startLocalHttp(): Promise<void> {
    const host = this.#opts.localHost ?? '127.0.0.1';
    const port = this.#opts.localPort ?? 7390;

    const server = createServer(async (req, res) => {
      const url = req.url ?? '/';
      const method = req.method ?? 'GET';

      try {
        if (method === 'GET' && url === '/health') {
          const panes = await this.#discoverPanesFn(this.#opts.sessionAllowlist ?? []).catch(
            () => [],
          );
          sendJson(res, 200, {
            ok: true,
            mode: 'node',
            nodeId: this.nodeId,
            connected: this.isConnected,
            members: this.registry.list().length,
            panes: panes.length,
            uptimeSec: Math.floor((Date.now() - this.#startedAt) / 1000),
          });
          return;
        }

        if (method === 'POST' && url === '/ingress') {
          const raw = await readRawBody(req, MAX_HTTP_BODY);
          if (!verifyHmac(raw, req.headers['x-silico-signature'], this.#opts.secret)) {
            sendJson(res, 401, { ok: false, error: 'invalid signature' });
            return;
          }
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
          } catch {
            sendJson(res, 400, { ok: false, error: 'invalid json' });
            return;
          }
          const providerId =
            (typeof req.headers['x-silico-provider'] === 'string'
              ? req.headers['x-silico-provider']
              : undefined) ?? (typeof payload.provider === 'string' ? payload.provider : '');
          if (!providerId) {
            sendJson(res, 400, { ok: false, error: 'missing provider' });
            return;
          }

          // 本地先更新 SessionIndex，再透传给主 Hub
          const provider = getProvider(providerId);
          const ev = provider?.normalizeHook(payload);
          if (ev) {
            this.sessionIndex.record({
              paneId: ev.paneId,
              providerId: ev.providerId,
              sessionId: ev.sessionId,
              transcriptPath: ev.transcriptPath,
              cwd: ev.cwd,
            });
            if (ev.paneId) {
              const localMember = this.registry.findByPane(ev.paneId);
              if (localMember && (ev.sessionId || ev.transcriptPath)) {
                this.registry.patch(localMember.id, {
                  sessionId: ev.sessionId ?? localMember.sessionId,
                  transcriptPath: ev.transcriptPath ?? localMember.transcriptPath,
                });
              }
            }
          }

          this.#send({ type: 'hook', providerId, payload });
          this.watcher.kick();
          sendJson(res, 200, { ok: true });
          return;
        }

        if (!verifyBearer(req, this.#opts.secret)) {
          sendJson(res, 401, { ok: false, error: 'unauthorized' });
          return;
        }

        if (method === 'GET' && url === '/v1/members') {
          const out = await this.#forwardCli('members');
          sendJson(res, out.status, out.body);
          return;
        }

        if (method === 'POST' && url === '/v1/members/join') {
          const raw = await readRawBody(req, MAX_HTTP_BODY);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            paneId?: string;
            alias?: string;
            scope?: MemberScope;
            task?: string;
            providerId?: string;
            notifyMode?: NotifyMode;
          };
          if (!body.paneId) {
            sendJson(res, 400, { ok: false, error: 'missing paneId' });
            return;
          }
          const out = await this.#forwardCli('join', body);
          sendJson(res, out.status, out.body);
          return;
        }

        if (method === 'POST' && url === '/v1/members/leave') {
          const raw = await readRawBody(req, MAX_HTTP_BODY);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            target?: string;
            paneId?: string;
            note?: string;
          };
          const out = await this.#forwardCli('leave', body);
          sendJson(res, out.status, out.body);
          return;
        }

        if (method === 'POST' && url === '/v1/members/rename') {
          const raw = await readRawBody(req, MAX_HTTP_BODY);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            target?: string;
            paneId?: string;
            name?: string;
          };
          const out = await this.#forwardCli('rename', body);
          sendJson(res, out.status, out.body);
          return;
        }

        if (method === 'POST' && url === '/v1/members/say') {
          const raw = await readRawBody(req, MAX_HTTP_BODY);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            target?: string;
            paneId?: string;
            text?: string;
            files?: string[];
            mentions?: string[];
          };
          const filePaths = Array.isArray(body.files)
            ? body.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
            : [];
          const mentions = Array.isArray(body.mentions)
            ? body.mentions.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
            : undefined;
          let serializedFiles: SerializedFilePayload[] | undefined;
          if (filePaths.length) {
            const validated = validateOutboundFiles(filePaths);
            if (!validated.ok) {
              sendJson(res, 400, { ok: false, error: validated.error });
              return;
            }
            const buffers = await Promise.all(validated.files.map((f) => readFile(f.path!)));
            const totalRawBytes = buffers.reduce((sum, b) => sum + b.byteLength, 0);
            if (totalRawBytes > MAX_CLUSTER_FRAME_RAW_BYTES) {
              const mb = (totalRawBytes / (1024 * 1024)).toFixed(1);
              sendJson(res, 400, {
                ok: false,
                error: `远端单次发送附件总大小（${mb}MB）超过集群单帧上限（22MB），请分批发送`,
              });
              return;
            }
            serializedFiles = validated.files.map((f, idx) => ({
              name: f.name,
              base64: buffers[idx]!.toString('base64'),
            }));
          }
          const out = await this.#forwardCli('say', {
            target: body.target,
            paneId: body.paneId,
            text: body.text,
            files: serializedFiles,
            mentions,
          });
          sendJson(res, out.status, out.body);
          return;
        }

        if (method === 'GET' && url === '/v1/dm/guests') {
          const out = await this.#forwardCli('dm_guests');
          sendJson(res, out.status, out.body);
          return;
        }

        if (method === 'POST' && url === '/v1/dm/send') {
          const raw = await readRawBody(req, MAX_HTTP_BODY);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            to?: string;
            text?: string;
            target?: string;
            paneId?: string;
            draft?: boolean;
          };
          const out = await this.#forwardCli('dm_send', {
            to: body.to,
            text: body.text,
            target: body.target,
            paneId: body.paneId,
            draft: Boolean(body.draft),
          });
          sendJson(res, out.status, out.body);
          return;
        }

        sendJson(res, 404, { ok: false, error: 'not found' });
      } catch (err) {
        log.error('节点本地 HTTP 处理异常', err);
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });

    this.#http = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        const addr = server.address();
        this.#httpPort = typeof addr === 'object' && addr ? addr.port : port;
        log.info('节点本地控制面已启动', {
          nodeId: this.nodeId,
          host,
          port: this.#httpPort,
        });
        resolve();
      });
    });
  }
}

export async function runNodeDaemon(): Promise<void> {
  registerBuiltinProviders();
  const cfg = loadConfig();
  assertNodeConfig(cfg);

  const nodeId = sanitizeNodeName(cfg.nodeName || hostname().split('.')[0] || 'node');
  const node = new CarbonDonNode({
    nodeId,
    hubUrl: cfg.hubUrl!,
    secret: cfg.hubSecret,
    homeDir: cfg.homeDir,
    localHost: cfg.hubHost,
    localPort: cfg.hubPort,
    sessionAllowlist: cfg.sessionAllowlist,
    watcherIntervalMs: cfg.watcherIntervalMs,
    cursorFile: join(cfg.homeDir, 'cursors.json'),
  });

  await node.start();
  log.info('silico 远端工作节点已启动', {
    nodeId: node.nodeId,
    localHttp: `http://${cfg.hubHost}:${node.httpPort}`,
    hubUrl: cfg.hubUrl,
  });

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    log.info(`收到 ${signal}，正在关闭节点...`);
    await node.stop().catch(() => {});
    process.exit(0);
  };

  process.on('unhandledRejection', (reason) => {
    log.error('未捕获 Promise 异常（已兜底不退出）', reason);
  });
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}
