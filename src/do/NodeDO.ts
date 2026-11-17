import { DurableObject } from "cloudflare:workers";
import type { Env, ControlDO } from "./ControlDO";
import { PROTOCOL_VERSION, MSG, HEARTBEAT_MS, READ_TIMEOUT_MS, INVOKE_TIMEOUT_MS } from "../lib/constants";
import { newID } from "../lib/util";
import type { Message, RemoteError } from "../lib/protocol";
import { AppError } from "../lib/errors";
import { economyFromEnv, type EconomyConfig } from "../lib/economy";

interface AttachedMeta {
  nodeId: string;
  generation: string;
  ready?: boolean;
  /** Last inbound frame time; the alarm uses it to detect a dead peer. */
  lastSeenAt?: number;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  ws: WebSocket;
  timeoutHandle: ReturnType<typeof setTimeout>;
}

/** Error returned to callers when a node replies with tool.error. */
export class NodeRemoteError extends Error {
  readonly remote: RemoteError;
  constructor(remote: RemoteError) {
    super(remote.message || remote.code);
    this.remote = remote;
    // Self-describing name survives DO RPC (which keeps only name+message).
    this.name = "NodeRemoteError:" + JSON.stringify(remote);
  }
}

/**
 * NodeDO — one instance per AgentDock node (DO id = nodeID).
 *
 * Holds the node's WebSocket using Hibernation API. All connection state that
 * must survive hibernation lives in `ws.serializeAttachment()` or DO storage;
 * in-memory fields are best-effort. Online state is mirrored into ControlDO via
 * RPC so the node list can query it.
 *
 * P2: handshake + heartbeat + online registration.
 * P3: pending-RPC state machine for tool.invoke/result/error.
 */
export class NodeDO extends DurableObject<Env> {
  /**
   * In-flight RPCs. Held in memory only for the duration of invoke(): the active
   * WS + a timeout alarm keep the DO awake, so this survives until resolution.
   * Keyed by request_id; maps to a deferred + the originating socket.
   */
  private pending = new Map<string, PendingCall>();

  // 节省模式状态（内存即可，休眠丢失无妨——alarm 仍按最后设定的时间兜底）
  private economy: EconomyConfig | null = null;
  private lastTouchAt = 0;

  private getEconomy(): EconomyConfig {
    if (!this.economy) this.economy = economyFromEnv(this.env as unknown as Record<string, unknown>);
    return this.economy;
  }

  /**
   * Alarm window. In economy mode the alarm is a coarse safety net that fires
   * every few minutes; it must never be shorter than the read timeout of a
   * 30s-heartbeat peer, otherwise it kills healthy connections (see D14).
   */
  private alarmWindowMs(): number {
    const eco = this.getEconomy();
    return eco.enabled && eco.alarmWindowMs > 0 ? eco.alarmWindowMs : READ_TIMEOUT_MS;
  }

  private async armAlarm(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + this.alarmWindowMs());
  }

  /**
   * Record an inbound frame. Economy mode deliberately does NOT write the alarm
   * per message (that was the -90% saving); the alarm only needs to run once per
   * window and reads lastSeenAt to decide whether the peer is actually dead.
   */
  private markSeen(ws: WebSocket): void {
    const meta = ws.deserializeAttachment() as AttachedMeta | null;
    if (!meta) return;
    const now = Date.now();
    meta.lastSeenAt = now;
    ws.serializeAttachment(meta);
    if (!this.getEconomy().enabled) this.armAlarm().catch(() => {});
  }

  /** 节流后的心跳落库：节省模式下避免每条心跳都写 2 行。 */
  private maybeTouch(nodeId: string): void {
    const eco = this.getEconomy();
    const now = Date.now();
    if (eco.enabled && eco.touchIntervalMs > 0 && now - this.lastTouchAt < eco.touchIntervalMs) return;
    this.lastTouchAt = now;
    this.controlStub().touchNode(nodeId).catch(() => {});
  }

  // Best-effort in-memory (lost on hibernation); authoritative state is attachment.
  private controlStub(): DurableObjectStub<ControlDO> {
    return this.env.CONTROL.get(this.env.CONTROL.idFromName("global"));
  }

  async ping(): Promise<{ ok: true; nodeDO: true }> {
    return { ok: true, nodeDO: true };
  }

  /**
   * WebSocket upgrade entrypoint. The Worker validates the device token and
   * forwards the upgrade request here (with X-Node-Id header). We create the
   * WebSocketPair and hand the server side to attach().
   */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 400 });
    }
    const nodeId = request.headers.get("X-Node-Id") ?? "";
    if (!nodeId) return new Response("missing node id", { status: 400 });

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    await this.attach(server, nodeId);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Called by the Worker after validating the device token. Takes the server socket. */
  async attach(ws: WebSocket, nodeId: string): Promise<{ ok: true; generation: string }> {
    const generation = newID("gen");
    const meta: AttachedMeta = { nodeId, generation, lastSeenAt: Date.now() };
    ws.serializeAttachment(meta);
    this.ctx.acceptWebSocket(ws);

    // Mark online in control plane. If a previous connection existed, this
    // generation supersedes it; the old socket is closed in webSocketMessage/Close.
    await this.closePrevious(ws, nodeId, generation);
    await this.controlStub().setNodeOnline(nodeId, generation);
    await this.armAlarm();
    return { ok: true, generation };
  }

  private async closePrevious(current: WebSocket, nodeId: string, generation: string): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === current) continue;
      const meta = ws.deserializeAttachment() as AttachedMeta | null;
      if (meta?.nodeId === nodeId) {
        try { ws.close(4000, "new connection"); } catch { /* already closed */ }
      }
    }
  }

  // ---- Hibernation callbacks -------------------------------------------------

  async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string): Promise<void> {
    const meta = ws.deserializeAttachment() as AttachedMeta | null;
    if (!meta) { ws.close(1008, "no attachment"); return; }

    let msg: Message;
    try {
      const text = typeof message === "string" ? message : new TextDecoder().decode(message);
      msg = JSON.parse(text) as Message;
    } catch {
      ws.close(1007, "invalid json");
      return;
    }
    this.markSeen(ws);

    // Handshake must be the first frame. Attachment stores handshake state.
    const state = (ws.deserializeAttachment() as AttachedMeta & { ready?: boolean })!;
    if (!state.ready) {
      if (msg.type !== MSG.NODE_HELLO || !msg.hello || msg.protocol_version !== PROTOCOL_VERSION || msg.hello.protocol_version !== PROTOCOL_VERSION) {
        ws.close(1008, "expected node.hello v2");
        return;
      }
      try {
        await this.controlStub().updateHello(meta.nodeId, {
          device_id: msg.hello.device_id,
          version: msg.hello.version,
          protocol_version: msg.hello.protocol_version,
          os: msg.hello.os,
          arch: msg.hello.arch,
          capabilities: msg.hello.capabilities ?? [],
          bridge_capabilities: msg.hello.bridge_capabilities ?? [],
          tool_contract_hash: msg.hello.tool_contract_hash ?? "",
          tools: msg.hello.tools ?? [],
          ui_resources: msg.hello.ui_resources ?? [],
        });
      } catch (e) {
        const reason = e instanceof Error ? e.message.slice(0, 100) : "hello rejected";
        ws.close(1008, reason);
        return;
      }
      state.ready = true;
      ws.serializeAttachment(state);
      const publicUrl = this.env.PUBLIC_URL || "";
      ws.send(JSON.stringify({ type: MSG.NODE_READY, protocol_version: PROTOCOL_VERSION, heartbeat_ms: HEARTBEAT_MS, public_url: publicUrl }));
      return;
    }

    // Heartbeat: touch + ack. 节省模式下 touch 节流。
    if (msg.type === MSG.NODE_HEARTBEAT) {
      this.maybeTouch(meta.nodeId);
      ws.send(JSON.stringify({ type: MSG.NODE_HEARTBEAT }));
      return;
    }

    // P3: resolve in-flight RPCs.
    if (msg.type === MSG.TOOL_RESULT && msg.request_id) {
      this.resolvePending(msg.request_id, msg.result ?? null);
      return;
    }
    if (msg.type === MSG.TOOL_ERROR && msg.request_id) {
      this.rejectPending(msg.request_id, new NodeRemoteError(msg.error ?? { code: "NODE_BAD_RESPONSE", message: "empty error" }));
      return;
    }
  }

  async webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> {
    // Any RPCs waiting on this socket must fail immediately.
    for (const [id, p] of this.pending) {
      if (p.ws === ws) {
        clearTimeout(p.timeoutHandle);
        this.pending.delete(id);
        p.reject(new AppError("AGENTDOCK_CONNECTION_UNAVAILABLE", "node disconnected", 503));
      }
    }
    const meta = ws.deserializeAttachment() as AttachedMeta | null;
    if (meta) {
      // Only mark offline if this is still the current generation.
      const current = this.ctx.getWebSockets().find((w) => {
        const m = w.deserializeAttachment() as AttachedMeta | null;
        return m?.nodeId === meta.nodeId && m.generation === meta.generation && w !== ws;
      });
      if (!current) {
        this.controlStub().setNodeOffline(meta.nodeId, meta.generation).catch(() => {});
      }
    }
    if (this.ctx.getWebSockets().length === 0) await this.ctx.storage.deleteAlarm();
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    try { ws.close(1011, "websocket error"); } catch { /* ignore */ }
  }

  /**
   * Alarm safety net. Fires once per window and closes only sockets whose last
   * inbound frame is older than the read timeout. A healthy node keeps sending
   * 30s heartbeats, so it survives even when the window is minutes long.
   */
  async alarm(): Promise<void> {
    await this.runAlarmCheck();
  }

  /** Testable body of alarm(); `alarm` itself is a reserved name and cannot be RPC-called. */
  async runAlarmCheck(): Promise<{ healthy: boolean; closed: number }> {
    const now = Date.now();
    let healthy = false;
    let closed = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment() as AttachedMeta | null;
      if (!meta) continue;
      const lastSeen = meta.lastSeenAt ?? 0;
      if (now - lastSeen <= READ_TIMEOUT_MS) {
        healthy = true;
        continue;
      }
      closed++;
      this.controlStub().setNodeOffline(meta.nodeId, meta.generation).catch(() => {});
      try { ws.close(1001, "heartbeat timeout"); } catch { /* ignore */ }
    }
    // Closing the last stale socket deletes the alarm in webSocketClose(), so
    // only a still-healthy peer needs another window.
    if (healthy) await this.armAlarm();
    return { healthy, closed };
  }

  // ---- P3: RPC bridge --------------------------------------------------------

  /** Get the current ready, online socket (or null). */
  private readySocket(): WebSocket | null {
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment() as AttachedMeta | null;
      if (meta?.ready) return ws;
    }
    return null;
  }

  /**
   * Invoke an operation on the connected node and wait for its response.
   * Runs inside the DO so it can resolve from webSocketMessage callbacks.
   */
  async invoke(operation: string, args: unknown, opts: { timeoutMs?: number; traceparent?: string; tracestate?: string } = {}): Promise<unknown> {
    const ws = this.readySocket();
    if (!ws) throw new AppError("AGENTDOCK_CONNECTION_UNAVAILABLE", "node offline or not ready", 503);
    if (!operation) throw new AppError("VALIDATION", "operation required", 400);

    const requestId = newID("req");
    const timeoutMs = opts.timeoutMs ?? INVOKE_TIMEOUT_MS;

    const promise = new Promise<unknown>((resolve, reject) => {
      const timeoutHandle = setTimeout(() => {
        const p = this.pending.get(requestId);
        if (p) {
          this.pending.delete(requestId);
          try { p.ws.send(JSON.stringify({ type: MSG.TOOL_CANCEL, request_id: requestId })); } catch { /* ignore */ }
          reject(new AppError("AGENTDOCK_INVOKE_TIMEOUT", "node request timed out", 504));
        }
      }, timeoutMs);

      this.pending.set(requestId, { resolve, reject, ws, timeoutHandle });
    });

    const message: Message = {
      type: MSG.TOOL_INVOKE,
      request_id: requestId,
      operation,
      arguments: args,
    };
    if (opts.traceparent) message.traceparent = opts.traceparent;
    if (opts.tracestate) message.tracestate = opts.tracestate;

    try {
      ws.send(JSON.stringify(message));
    } catch (e) {
      const p = this.pending.get(requestId);
      if (p) { clearTimeout(p.timeoutHandle); this.pending.delete(requestId); }
      throw new AppError("AGENTDOCK_CONNECTION_UNAVAILABLE", "failed to send to node", 503);
    }

    return promise;
  }

  private resolvePending(requestId: string, value: unknown): void {
    const p = this.pending.get(requestId);
    if (!p) return;
    clearTimeout(p.timeoutHandle);
    this.pending.delete(requestId);
    p.resolve(value);
  }

  private rejectPending(requestId: string, err: unknown): void {
    const p = this.pending.get(requestId);
    if (!p) return;
    clearTimeout(p.timeoutHandle);
    this.pending.delete(requestId);
    p.reject(err);
  }

  private failAllPending(reason: string): void {
    for (const [requestId, p] of this.pending) {
      clearTimeout(p.timeoutHandle);
      p.reject(new AppError("AGENTDOCK_CONNECTION_UNAVAILABLE", reason, 503));
      this.pending.delete(requestId);
    }
  }

  /** Query current connection status (used by ControlDO/RPC in later phases). */
  async status(): Promise<{ online: boolean; ready: boolean; sockets: number; pending: number }> {
    return {
      online: this.ctx.getWebSockets().length > 0,
      ready: this.readySocket() !== null,
      sockets: this.ctx.getWebSockets().length,
      pending: this.pending.size,
    };
  }
}
