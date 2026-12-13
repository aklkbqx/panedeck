import type { RemoteProvider } from "../../config";
import { normalizeRelayTransportError } from "../../hosts/relay-error-normalize";
import {
  REMOTE_FRAME,
  REMOTE_WS_OPEN,
  type IceServerConfig,
  type RemoteProviderOpenParams,
  type RemoteProviderSessionHandle,
  type RemoteTransportKind,
} from "../types";
import {
  gatewayFetch,
  validateBinaryInputFrame,
  type ResolvedGatewayEndpoint,
} from "./shared";

export interface GatewaySocketLike {
  readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (ev: unknown) => void): void;
  removeEventListener?: (type: string, listener: (ev: unknown) => void) => void;
}

export type GatewayWsFactory = (
  url: string,
  headers: Record<string, string>
) => GatewaySocketLike;

export function defaultGatewayWsFactory(
  url: string,
  headers: Record<string, string>
): GatewaySocketLike {
  const BunWebSocket = WebSocket as unknown as new (
    u: string,
    opts?: { headers?: Record<string, string> }
  ) => GatewaySocketLike & { binaryType?: string };
  const ws = new BunWebSocket(url, { headers });
  ws.binaryType = "arraybuffer";
  return ws;
}

export function buildGatewayWsUrl(
  endpoint: ResolvedGatewayEndpoint,
  wsPath: string,
  allowCustomUnixWs = false
): string | null {
  const cleanPath = wsPath.startsWith("/") ? wsPath : `/${wsPath}`;
  if (endpoint.kind === "unix") {
    return allowCustomUnixWs && endpoint.unixSocketPath
      ? `ws+unix://${endpoint.unixSocketPath}:${cleanPath}`
      : null;
  }
  if (endpoint.baseUrl.startsWith("https://")) {
    return `wss://${endpoint.baseUrl.slice("https://".length)}${cleanPath}`;
  }
  if (endpoint.baseUrl.startsWith("http://")) {
    return `ws://${endpoint.baseUrl.slice("http://".length)}${cleanPath}`;
  }
  return null;
}

/**
 * Opens an upstream WebSocket and waits for the `open` handshake before resolving.
 * Prevents returning a live session handle when the gateway/agent rejects upgrade (401/403) or is unreachable.
 */
export function openGatewayWsWithTimeout(opts: {
  wsFactory: GatewayWsFactory;
  url: string;
  headers: Record<string, string>;
  timeoutMs?: number;
  errorPrefix?: string;
}): Promise<{ ok: true; ws: GatewaySocketLike } | { ok: false; error: string }> {
  const timeoutMs = opts.timeoutMs ?? 2_500;
  const prefix = opts.errorPrefix ?? "gateway_ws";
  let ws: GatewaySocketLike;
  try {
    ws = opts.wsFactory(opts.url, opts.headers);
  } catch (err) {
    return Promise.resolve({
      ok: false,
      error: normalizeRelayTransportError(err, `${prefix}_connect_failed`),
    });
  }
  if (ws.readyState === REMOTE_WS_OPEN) {
    return Promise.resolve({ ok: true, ws });
  }
  if (ws.readyState >= 2) {
    return Promise.resolve({ ok: false, error: `${prefix}_closed_before_open` });
  }
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener?.("open", onOpen);
      ws.removeEventListener?.("error", onError);
      ws.removeEventListener?.("close", onClose);
    };
    const finish = (res: { ok: true; ws: GatewaySocketLike } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const onOpen = () => finish({ ok: true, ws });
    const onError = (ev: unknown) => {
      const rawErr =
        ev instanceof Error
          ? ev
          : ev && typeof ev === "object" && "message" in ev && typeof (ev as { message?: unknown }).message === "string"
            ? new Error((ev as { message: string }).message)
            : null;
      const msg = normalizeRelayTransportError(rawErr, `${prefix}_connect_error`);
      try {
        ws.close(1011, "connect_error");
      } catch {
        // ignore
      }
      finish({ ok: false, error: msg });
    };
    const onClose = (ev: unknown) => {
      const code =
        ev && typeof ev === "object" && "code" in ev && typeof (ev as { code?: unknown }).code === "number"
          ? (ev as { code: number }).code
          : 0;
      finish({ ok: false, error: code ? `${prefix}_closed_${code}` : `${prefix}_closed_before_open` });
    };
    const timer = setTimeout(() => {
      try {
        ws.close(1011, "connect_timeout");
      } catch {
        // ignore
      }
      finish({ ok: false, error: `${prefix}_connect_timeout` });
    }, timeoutMs);
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
  });
}

export function createGatewaySessionHandle(opts: {
  remoteSessionId: string;
  provider: RemoteProvider;
  endpoint: ResolvedGatewayEndpoint;
  token: string;
  fetchImpl: typeof fetch;
  ws: GatewaySocketLike | null;
  initialTransport?: RemoteTransportKind;
  onTransportChanged?: (transport: RemoteTransportKind) => void;
  onSignalMessage?: (msg: Record<string, unknown>) => void;
}): RemoteProviderSessionHandle {
  let transport: RemoteTransportKind = opts.initialTransport ?? "webrtc-direct";
  let closed = false;
  const sessionBase = `/internal/sessions/${encodeURIComponent(opts.remoteSessionId)}`;

  const sendViaWsOrHttp = async (
    msg: Record<string, unknown>
  ): Promise<{ ok: boolean; error?: string }> => {
    if (closed) return { ok: false, error: "session_closed" };
    if (msg.type === "wss_fallback_activate") {
      transport = "wss-webcodecs";
      opts.onTransportChanged?.(transport);
    }
    if (opts.ws && opts.ws.readyState === REMOTE_WS_OPEN) {
      try {
        opts.ws.send(JSON.stringify(msg));
        return { ok: true };
      } catch {
        // fall through to HTTP IPC
      }
    }
    const res = await gatewayFetch<{
      ok?: boolean;
      signal?: Record<string, unknown>;
      displayInfo?: Record<string, unknown>;
    }>(opts.endpoint, opts.token, `${sessionBase}/signal`, {
      method: "POST",
      body: msg,
      fetchImpl: opts.fetchImpl,
    });
    if (res.ok && res.data) {
      if (res.data.signal && typeof res.data.signal === "object") {
        opts.onSignalMessage?.(res.data.signal);
      }
      if (res.data.displayInfo && typeof res.data.displayInfo === "object") {
        opts.onSignalMessage?.({ type: "display_info", ...res.data.displayInfo });
      }
    }
    return res.ok ? { ok: true } : { ok: false, error: res.error ?? "gateway_signal_failed" };
  };

  return {
    provider: opts.provider,
    get transport() {
      return transport;
    },
    sendSignal: sendViaWsOrHttp,
    async sendBinary(data: Uint8Array) {
      if (closed) return { ok: false, error: "session_closed" };
      const valid = validateBinaryInputFrame(data);
      if (!valid.ok) return { ok: false, error: valid.error ?? "invalid_input_frame" };
      if (!opts.ws || opts.ws.readyState !== REMOTE_WS_OPEN) {
        return { ok: false, error: "gateway_ws_not_open" };
      }
      try {
        opts.ws.send(data);
        return { ok: true };
      } catch {
        return { ok: false, error: "gateway_ws_send_failed" };
      }
    },
    async enterGraceWindow(graceMs: number) {
      if (closed) return;
      await gatewayFetch(opts.endpoint, opts.token, `${sessionBase}/grace`, {
        method: "POST",
        body: { graceMs, releaseAll: true },
        timeoutMs: 1_500,
        fetchImpl: opts.fetchImpl,
      });
    },
    async resume(iceServers: IceServerConfig[]) {
      if (closed) return { ok: false, error: "session_closed" };
      const res = await gatewayFetch(opts.endpoint, opts.token, `${sessionBase}/resume`, {
        method: "POST",
        body: { iceServers },
        timeoutMs: 2_500,
        fetchImpl: opts.fetchImpl,
      });
      return res.ok ? { ok: true } : { ok: false, error: res.error ?? "gateway_resume_failed" };
    },
    async pause() {
      if (closed) return;
      await sendViaWsOrHttp({ type: "stream_pause", releaseAll: true });
    },
    async unpause() {
      if (closed) return;
      await sendViaWsOrHttp({ type: "stream_resume", requestIdr: true });
    },
    async releaseAllInput() {
      if (closed) return;
      if (opts.ws && opts.ws.readyState === REMOTE_WS_OPEN) {
        try {
          opts.ws.send(new Uint8Array([REMOTE_FRAME.RELEASE_ALL]));
          return;
        } catch {
          // fallback to HTTP signal
        }
      }
      await sendViaWsOrHttp({ type: "release_all" });
    },
    async close(reason: string) {
      if (closed) return;
      closed = true;
      try {
        opts.ws?.close(1000, reason.slice(0, 64));
      } catch {
        // ignore close errors
      }
      await gatewayFetch(opts.endpoint, opts.token, sessionBase, {
        method: "DELETE",
        body: { reason },
        timeoutMs: 1_500,
        fetchImpl: opts.fetchImpl,
      });
    },
  };
}

export function attachGatewayWsListeners(
  ws: GatewaySocketLike,
  params: RemoteProviderOpenParams
): void {
  ws.addEventListener("error", () => {
    // Prevent unhandled socket errors; close listener handles session teardown
  });
  ws.addEventListener("message", (ev: unknown) => {
    const data = (ev as { data?: unknown })?.data;
    if (data instanceof Uint8Array || data instanceof ArrayBuffer || Buffer.isBuffer(data)) {
      const bytes =
        data instanceof Uint8Array
          ? data
          : data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array(data as Buffer);
      if (bytes.byteLength === 0) return;
      params.onBinaryMessage(bytes);
      return;
    }
    if (typeof data !== "string") return;
    try {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      if (
        parsed.type === "transport_changed" &&
        (parsed.transport === "webrtc-direct" ||
          parsed.transport === "webrtc-turn" ||
          parsed.transport === "wss-webcodecs")
      ) {
        params.onTransportChanged?.(parsed.transport);
      }
      params.onSignalMessage(parsed);
    } catch {
      // ignore malformed gateway frame
    }
  });
  ws.addEventListener("close", () => {
    params.onClosed?.("gateway_ws_closed");
  });
}
