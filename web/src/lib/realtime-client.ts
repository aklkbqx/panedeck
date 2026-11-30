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

export function buildWsUrl(httpOrigin: string): string {
  const clean = httpOrigin.replace(/\/+$/, "");
  if (clean.startsWith("https://")) return `wss://${clean.slice("https://".length)}/api/ws`;
  if (clean.startsWith("http://")) return `ws://${clean.slice("http://".length)}/api/ws`;
  return `ws://${clean}/api/ws`;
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

function createWsSession(opts: SubscribeRealtimeOptions): RealtimeHandle {
  let closed = false;
  let currentServiceIndex: number | null = opts.serviceIndex ?? null;
  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let pongTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let consecutiveFailures = 0;
  let sseCleanup: (() => void) | null = null;

  const clearTimers = () => {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (pingTimer) clearInterval(pingTimer);
    if (pongTimer) clearTimeout(pongTimer);
    reconnectTimer = null;
    pingTimer = null;
    pongTimer = null;
  };

  const sendJson = (msg: Record<string, unknown>) => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  };

  const startHeartbeat = () => {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      sendJson({ type: "ping", ts: Date.now() });
      if (pongTimer) clearTimeout(pongTimer);
      pongTimer = setTimeout(() => {
        ws?.close(4000, "pong_timeout");
      }, PONG_TIMEOUT_MS);
    }, HEARTBEAT_INTERVAL_MS);
  };

  const handleMessage = (raw: unknown) => {
    try {
      const parsed = JSON.parse(String(raw)) as { type?: string; payload?: Record<string, unknown> };
      if (parsed.type === "pong") {
        if (pongTimer) {
          clearTimeout(pongTimer);
          pongTimer = null;
        }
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
    const socket = new WebSocket(buildWsUrl(origin));
    ws = socket;

    socket.onopen = () => {
      if (closed) {
        socket.close();
        return;
      }
      attempt = 0;
      consecutiveFailures = 0;
      opts.onStatusChange?.("connected", "ws");
      if (currentServiceIndex !== null) {
        sendJson({ type: "subscribe", serviceIndex: currentServiceIndex });
      }
      startHeartbeat();
    };

    socket.onmessage = (ev) => handleMessage(ev.data);

    socket.onclose = () => {
      clearTimers();
      if (ws === socket) ws = null;
      if (closed) return;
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
