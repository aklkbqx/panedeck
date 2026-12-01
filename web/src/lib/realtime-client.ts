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
export const WS_CLOSE_SESSION_REVOKED = 4401;

const SSE_EVENT_TYPES = [
  "connected",
  "state_changed",
  "vcp_confirmed",
  "kvm_changed",
  "audio_changed",
  "action_progress",
  "sync_status",
  "mode_diagnostics",
  "log_entry",
] as const;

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
  onStatus?: (status: RealtimeStatus, transport: RealtimeTransport) => void
): () => void {
  if (typeof window === "undefined" || typeof EventSource === "undefined") {
    onStatus?.("offline", "sse");
    return () => {};
  }
  onStatus?.("connecting", "sse");
  const es = new EventSource(`${origin}/api/events`, { withCredentials: true });
  es.onopen = () => onStatus?.("connected", "sse");
  es.onerror = () => onStatus?.("reconnecting", "sse");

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

function createWsSession(opts: SubscribeRealtimeOptions): RealtimeHandle {
  let closed = false;
  let currentServiceIndex: number | null = opts.serviceIndex ?? null;
  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let consecutiveFailures = 0;
  let sseCleanup: (() => void) | null = null;

  const sendJson = (msg: Record<string, unknown>) => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };

  const heartbeat = createWsHeartbeat(() => ws, sendJson);

  const clearTimers = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    heartbeat.stop();
  };

  const handleMessage = (raw: unknown) => {
    try {
      const parsed = JSON.parse(String(raw)) as { type?: string; payload?: Record<string, unknown> };
      if (parsed.type === "pong") {
        heartbeat.clearPong();
        return;
      }
      if (parsed.type) opts.onEvent(parsed.type, parsed.payload ?? {});
    } catch {
      // ignore malformed frame
    }
  };

  const connect = () => {
    if (closed || sseCleanup) return;
    opts.onStatusChange?.(attempt === 0 ? "connecting" : "reconnecting", "ws");
    const connectServiceIndex = currentServiceIndex;
    const socket = new WebSocket(buildWsUrl(origin, connectServiceIndex));
    ws = socket;

    socket.onopen = () => {
      if (closed) {
        socket.close();
        return;
      }
      attempt = 0;
      consecutiveFailures = 0;
      opts.onStatusChange?.("connected", "ws");
      // Only send subscribe if display selection changed while handshake was in-flight;
      // initial non-null selection was already conveyed via ?service=<idx> on upgrade URL.
      if (currentServiceIndex !== connectServiceIndex) {
        sendJson({ type: "subscribe", serviceIndex: currentServiceIndex });
      }
      heartbeat.start();
    };

    socket.onmessage = (ev) => handleMessage(ev.data);

    socket.onclose = (ev) => {
      clearTimers();
      if (ws === socket) ws = null;
      if (closed) return;
      if (ev.code === WS_CLOSE_SESSION_REVOKED) {
        closed = true;
        opts.onStatusChange?.("offline", "ws");
        opts.onEvent("session_revoked", { reason: ev.reason || "session_revoked" });
        return;
      }
      consecutiveFailures++;
      if (consecutiveFailures >= MAX_WS_FAILURES_BEFORE_SSE) {
        sseCleanup = openSseFallback(opts.onEvent, opts.onStatusChange);
        return;
      }
      opts.onStatusChange?.("reconnecting", "ws");
      reconnectTimer = setTimeout(connect, nextBackoffMs(attempt++));
    };
  };

  const onVisibilityOrOnline = () => {
    if (closed || document.visibilityState === "hidden") return;
    if (ws && ws.readyState === WebSocket.OPEN) {
      sendJson({ type: "request_state", serviceIndex: currentServiceIndex });
    } else if (!ws && !sseCleanup) {
      clearTimers();
      attempt = 0;
      connect();
    }
  };

  document.addEventListener("visibilitychange", onVisibilityOrOnline);
  window.addEventListener("online", onVisibilityOrOnline);
  connect();

  return {
    sendSubscribe(serviceIndex) {
      currentServiceIndex = serviceIndex;
      sendJson({ type: "subscribe", serviceIndex });
    },
    requestState(reqOpts) {
      sendJson({
        type: "request_state",
        ...(reqOpts?.full ? { full: true } : {}),
        serviceIndex: reqOpts?.serviceIndex ?? currentServiceIndex,
      });
    },
    close() {
      closed = true;
      clearTimers();
      document.removeEventListener("visibilitychange", onVisibilityOrOnline);
      window.removeEventListener("online", onVisibilityOrOnline);
      sseCleanup?.();
      sseCleanup = null;
      ws?.close(1000, "client_unmount");
      ws = null;
    },
  };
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
    const unsub = openSseFallback(opts.onEvent, opts.onStatusChange);
    return { sendSubscribe: () => {}, requestState: () => {}, close: unsub };
  }
  return createWsSession(opts);
}
