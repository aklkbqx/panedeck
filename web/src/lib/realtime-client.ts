import { fetchAuthStatus } from "./api-auth";
import { origin } from "./api-client";
import { isBrowserDemoMode, subscribeDemoEvents } from "./demo-transport";

export type RealtimeTransport = "ws" | "sse" | "demo";
export type RealtimeStatus = "connecting" | "connected" | "reconnecting" | "offline";

export interface RealtimeHandle {
  sendSubscribe(serviceIndex: number | null): void;
  requestState(opts?: { full?: boolean; serviceIndex?: number | null }): void;
  close(): void;
}

export interface SubscribeRealtimeOptions {
  serviceIndex?: number | null;
  onEvent: (type: string, payload: Record<string, unknown>) => void;
  onStatusChange?: (status: RealtimeStatus, transport: RealtimeTransport) => void;
}

const HEARTBEAT_INTERVAL_MS = 20_000;
const PONG_TIMEOUT_MS = 8_000;
const MAX_WS_FAILURES_BEFORE_SSE = 3;
const WS_RECOVERY_INTERVAL_MS = 30_000;
const SSE_AUTH_CHECK_MIN_INTERVAL_MS = 5_000;
export const WS_CLOSE_SESSION_REVOKED = 4401;

const SSE_EVENT_TYPES = [
  "connected",
  "state_changed",
  "state_snapshot",
  "vcp_confirmed",
  "kvm_changed",
  "audio_changed",
  "action_progress",
  "sync_status",
  "mode_diagnostics",
  "log_entry",
  "host_wake_progress",
  "host_status_changed",
  "remote_sessions_changed",
] as const;

function buildSseUrl(httpOrigin: string, serviceIndex?: number | null): string {
  const base = `${httpOrigin}/api/events`;
  if (typeof serviceIndex === "number" && Number.isInteger(serviceIndex) && serviceIndex >= 0) {
    return `${base}?service=${serviceIndex}`;
  }
  return base;
}

export function buildWsUrl(httpOrigin: string, serviceIndex?: number | null): string {
  const clean = httpOrigin.replace(/\/+$/, "");
  const base = clean.startsWith("https://")
    ? `wss://${clean.slice("https://".length)}/api/ws`
    : clean.startsWith("http://")
      ? `ws://${clean.slice("http://".length)}/api/ws`
      : `ws://${clean}/api/ws`;
  if (typeof serviceIndex === "number" && Number.isInteger(serviceIndex) && serviceIndex >= 0) {
    return `${base}?service=${serviceIndex}`;
  }
  return base;
}

export function nextBackoffMs(attempt: number): number {
  return Math.min(15_000, 1000 * 2 ** Math.max(0, attempt));
}

function openSseFallback(
  onEvent: (type: string, payload: Record<string, unknown>) => void,
  onStatus?: (status: RealtimeStatus, transport: RealtimeTransport) => void,
  serviceIndex?: number | null
): () => void {
  if (typeof window === "undefined" || typeof EventSource === "undefined") {
    onStatus?.("offline", "sse");
    return () => {};
  }
  let closed = false;
  let lastAuthCheckMs = 0;
  let hasOpenedOnce = false;
  onStatus?.("connecting", "sse");
  const es = new EventSource(buildSseUrl(origin, serviceIndex), { withCredentials: true });
  es.onopen = () => {
    onStatus?.("connected", "sse");
    onEvent("state_changed", { reason: hasOpenedOnce ? "sse_reconnect" : "sse_open" });
    hasOpenedOnce = true;
  };
  es.onerror = () => {
    onStatus?.("reconnecting", "sse");
    const now = Date.now();
    if (now - lastAuthCheckMs < SSE_AUTH_CHECK_MIN_INTERVAL_MS) return;
    lastAuthCheckMs = now;
    void fetchAuthStatus().then((st) => {
      if (closed || !st) return;
      if (st.authRequired && !st.authenticated) {
        onStatus?.("offline", "sse");
        onEvent("session_revoked", { reason: "sse_unauthorized" });
      }
    });
  };

  const listeners = SSE_EVENT_TYPES.map((type) => {
    const fn = (ev: MessageEvent) => {
      try {
        onEvent(type, ev.data ? (JSON.parse(ev.data) as Record<string, unknown>) : {});
      } catch {
        onEvent(type, {});
      }
    };
    es.addEventListener(type, fn as EventListener);
    return { type, fn };
  });

  return () => {
    closed = true;
    for (const { type, fn } of listeners) es.removeEventListener(type, fn as EventListener);
    es.close();
  };
}

function createWsHeartbeat(
  getSocket: () => WebSocket | null,
  sendJson: (msg: Record<string, unknown>) => void
) {
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let pongTimer: ReturnType<typeof setTimeout> | null = null;

  const clearPong = () => {
    if (pongTimer) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
  };

  const stop = () => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    clearPong();
  };

  const start = () => {
    stop();
    pingTimer = setInterval(() => {
      const ws = getSocket();
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      sendJson({ type: "ping", ts: Date.now() });
      clearPong();
      pongTimer = setTimeout(() => {
        getSocket()?.close(4000, "pong_timeout");
      }, PONG_TIMEOUT_MS);
    }, HEARTBEAT_INTERVAL_MS);
  };

  return { start, stop, clearPong };
}

class RealtimeWsSession implements RealtimeHandle {
  private readonly opts: SubscribeRealtimeOptions;
  private closed = false;
  private currentServiceIndex: number | null;
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private wsRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private consecutiveFailures = 0;
  private sseCleanup: (() => void) | null = null;
  private readonly heartbeat: ReturnType<typeof createWsHeartbeat>;

  constructor(opts: SubscribeRealtimeOptions) {
    this.opts = opts;
    this.currentServiceIndex = opts.serviceIndex ?? null;
    this.heartbeat = createWsHeartbeat(
      () => this.ws,
      (msg) => this.sendJson(msg)
    );
    document.addEventListener("visibilitychange", this.onVisibilityOrOnline);
    window.addEventListener("online", this.onVisibilityOrOnline);
    this.connect();
  }

  private sendJson(msg: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.wsRecoveryTimer) {
      clearTimeout(this.wsRecoveryTimer);
      this.wsRecoveryTimer = null;
    }
    this.heartbeat.stop();
  }

  private stopSseFallback(): void {
    if (!this.sseCleanup) return;
    this.sseCleanup();
    this.sseCleanup = null;
  }

  private scheduleWsRecoveryFromSse(): void {
    if (this.closed || !this.sseCleanup || this.wsRecoveryTimer) return;
    this.wsRecoveryTimer = setTimeout(() => {
      this.wsRecoveryTimer = null;
      if (!this.closed && this.sseCleanup && !this.ws) this.connect();
    }, WS_RECOVERY_INTERVAL_MS);
  }

  private handleMessage(raw: unknown): void {
    try {
      const parsed = JSON.parse(String(raw)) as { type?: string; payload?: Record<string, unknown> };
      if (parsed.type === "pong") {
        this.heartbeat.clearPong();
        return;
      }
      if (parsed.type) this.opts.onEvent(parsed.type, parsed.payload ?? {});
    } catch {
      // ignore malformed frame
    }
  }

  private handleClose(socket: WebSocket, ev: CloseEvent): void {
    if (this.ws !== socket) return;
    this.ws = null;
    this.clearTimers();
    if (this.closed) return;
    if (ev.code === WS_CLOSE_SESSION_REVOKED) {
      this.closed = true;
      this.stopSseFallback();
      this.opts.onStatusChange?.("offline", "ws");
      this.opts.onEvent("session_revoked", { reason: ev.reason || "session_revoked" });
      return;
    }
    if (this.sseCleanup) {
      this.scheduleWsRecoveryFromSse();
      return;
    }
    this.consecutiveFailures++;
    if (ev.code === 1006 && this.consecutiveFailures === 1) {
      void fetchAuthStatus()
        .then((st) => {
          if (this.closed || !st) return;
          if (st.authRequired && !st.authenticated) {
            this.closed = true;
            this.clearTimers();
            this.stopSseFallback();
            this.opts.onStatusChange?.("offline", "ws");
            this.opts.onEvent("session_revoked", { reason: "session_expired" });
          }
        })
        .catch(() => undefined);
    }
    if (this.consecutiveFailures >= MAX_WS_FAILURES_BEFORE_SSE) {
      this.sseCleanup = openSseFallback(
        this.opts.onEvent,
        this.opts.onStatusChange,
        this.currentServiceIndex
      );
      this.scheduleWsRecoveryFromSse();
      return;
    }
    this.opts.onStatusChange?.("reconnecting", "ws");
    this.reconnectTimer = setTimeout(() => this.connect(), nextBackoffMs(this.attempt++));
  }

  private connect(): void {
    if (this.closed || this.ws) return;
    if (!this.sseCleanup) {
      this.opts.onStatusChange?.(this.attempt === 0 ? "connecting" : "reconnecting", "ws");
    }
    const connectServiceIndex = this.currentServiceIndex;
    const socket = new WebSocket(buildWsUrl(origin, connectServiceIndex));
    this.ws = socket;

    socket.onopen = () => {
      if (this.closed || this.ws !== socket) {
        socket.close();
        return;
      }
      this.stopSseFallback();
      this.clearTimers();
      this.attempt = 0;
      this.consecutiveFailures = 0;
      this.opts.onStatusChange?.("connected", "ws");
      if (this.currentServiceIndex !== connectServiceIndex) {
        this.sendJson({ type: "subscribe", serviceIndex: this.currentServiceIndex });
      }
      this.heartbeat.start();
    };
    socket.onmessage = (ev) => {
      if (this.closed || this.ws !== socket) return;
      this.handleMessage(ev.data);
    };
    socket.onclose = (ev) => this.handleClose(socket, ev);
  }

  private readonly onVisibilityOrOnline = (): void => {
    if (this.closed || document.visibilityState === "hidden") return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendJson({ type: "request_state", serviceIndex: this.currentServiceIndex });
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.CONNECTING) {
      const stale = this.ws;
      this.ws = null;
      try {
        stale.close();
      } catch {
        // Ignore close failure on stale connecting socket after sleep/network switch
      }
    }
    if (this.sseCleanup) {
      this.opts.onEvent("state_changed", { reason: "sse_visibility_sync" });
    }
    if (!this.ws) {
      this.clearTimers();
      this.attempt = 0;
      this.connect();
    }
  };

  sendSubscribe(serviceIndex: number | null): void {
    this.currentServiceIndex = serviceIndex;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendJson({ type: "subscribe", serviceIndex });
    } else if (this.sseCleanup) {
      this.stopSseFallback();
      this.sseCleanup = openSseFallback(
        this.opts.onEvent,
        this.opts.onStatusChange,
        this.currentServiceIndex
      );
    }
  }

  requestState(reqOpts?: { full?: boolean; serviceIndex?: number | null }): void {
    this.sendJson({
      type: "request_state",
      ...(reqOpts?.full ? { full: true } : {}),
      serviceIndex: reqOpts?.serviceIndex ?? this.currentServiceIndex,
    });
  }

  close(): void {
    this.closed = true;
    this.clearTimers();
    document.removeEventListener("visibilitychange", this.onVisibilityOrOnline);
    window.removeEventListener("online", this.onVisibilityOrOnline);
    this.stopSseFallback();
    this.ws?.close(1000, "client_unmount");
    this.ws = null;
  }
}

function createWsSession(opts: SubscribeRealtimeOptions): RealtimeHandle {
  return new RealtimeWsSession(opts);
}

export function subscribeRealtime(opts: SubscribeRealtimeOptions): RealtimeHandle {
  if (isBrowserDemoMode()) {
    opts.onStatusChange?.("connected", "demo");
    const unsub = subscribeDemoEvents(opts.onEvent);
    return {
      sendSubscribe: () => {},
      requestState: () => {},
      close: unsub,
    };
  }
  if (typeof window === "undefined" || typeof WebSocket === "undefined") {
    let activeSvc = opts.serviceIndex ?? null;
    let sseUnsub = openSseFallback(opts.onEvent, opts.onStatusChange, activeSvc);
    return {
      sendSubscribe: (serviceIndex) => {
        activeSvc = serviceIndex;
        sseUnsub();
        sseUnsub = openSseFallback(opts.onEvent, opts.onStatusChange, activeSvc);
      },
      requestState: () => {},
      close: () => sseUnsub(),
    };
  }
  return createWsSession(opts);
}
