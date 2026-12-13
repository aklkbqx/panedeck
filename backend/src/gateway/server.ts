import { Elysia, t } from "elysia";
import { isLoopbackIp, normalizeIp, safeStringEqual } from "../auth-net";
import {
  APP_VERSION,
  BLOCKED_WAKE_PROBE_PORTS,
  normalizeAllowedPeerUrl,
  sanitizeHostIp,
} from "../config";
import { loadOrInitGatewayToken } from "../remote/providers/shared";
import { parseInboundSignalMessage } from "../remote/signal-guard";
import {
  MAX_SIGNAL_TEXT_BYTES,
  REMOTE_FRAME,
  type RemoteSignalSocketLike,
} from "../remote/types";
import type { CaptureHandle, CaptureOptions } from "./capture";
import {
  GatewaySessionBridge,
  type GatewayAgentWsFactory,
  type GatewaySessionSpec,
  type GatewaySocketTransport,
} from "./session-bridge";

export interface RemoteGatewayDeps {
  token?: string;
  tokenFilePath?: string;
  maxSessions?: number;
  allowLoopbackAgent?: boolean;
  allowLocalCapture?: boolean;
  fetchImpl?: typeof fetch;
  wsFactory?: GatewayAgentWsFactory;
  captureFactory?: (opts: CaptureOptions) => CaptureHandle;
  getPeerIp?: (request: Request) => string | null;
  nowMs?: () => number;
  idleSessionTtlMs?: number;
  idleSweepIntervalMs?: number;
}

interface ActiveSocketBinding {
  sessionId: string;
  transport: GatewaySocketTransport;
}

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const DEFAULT_MAX_GATEWAY_SESSIONS = 4;

function resolveGatewayPeerIp(
  request: Request,
  server: { requestIP?: (req: Request) => { address?: string } | null } | null | undefined,
  custom?: (request: Request) => string | null
): string {
  if (custom) return normalizeIp(custom(request));
  return normalizeIp(server?.requestIP?.(request)?.address ?? "");
}

function validateGatewayAgentUrl(
  rawUrl: string | undefined,
  allowLoopbackAgent: boolean
): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || parsed.hash) return null;

  if (parsed.port) {
    const portNum = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    if (BLOCKED_WAKE_PROBE_PORTS.has(portNum)) return null;
  }

  const host = normalizeIp(parsed.hostname);
  const strictLoopbackIpv4 = /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){2}$/;
  const isStrictLoopbackHost =
    host === "localhost" || host === "::1" || strictLoopbackIpv4.test(host);
  if (allowLoopbackAgent && isStrictLoopbackHost) {
    return parsed.origin;
  }

  const normalizedPeer = normalizeAllowedPeerUrl(trimmed);
  if (!normalizedPeer) return null;
  try {
    const peerUrl = new URL(normalizedPeer);
    if (!sanitizeHostIp(peerUrl.hostname)) return null;
    return peerUrl.origin;
  } catch {
    return null;
  }
}

function makeSocketTransport(raw: RemoteSignalSocketLike): GatewaySocketTransport {
  return {
    sendJson(msg) {
      try {
        raw.send(JSON.stringify(msg));
      } catch {
        // socket closed/closing
      }
    },
    sendBinary(bytes) {
      try {
        raw.send(bytes);
      } catch {
        // socket closed/closing
      }
    },
    close(code, reason) {
      try {
        raw.close(code, reason);
      } catch {
        // ignore close error
      }
    },
  };
}

function extractWsSessionId(ws: { data?: unknown }): string {
  const data = ws.data as { params?: { id?: string }; request?: Request } | undefined;
  const fromParams = data?.params?.id?.trim();
  if (fromParams) return decodeURIComponent(fromParams);
  const reqUrl = data?.request?.url;
  if (reqUrl) {
    const m = /\/sessions\/([^/]+)\/signal$/.exec(new URL(reqUrl).pathname);
    if (m?.[1]) return decodeURIComponent(m[1]);
  }
  return "";
}

/**
 * Out-of-process loopback Remote Video Gateway (`WSS-WebCodecs H.264`).
 * Strictly accepts loopback IPC callers with constant-time `X-Gateway-Token` auth
 * and SSRF-validated private LAN `agentUrl` targets.
 */
export function createRemoteGatewayApp(deps: RemoteGatewayDeps = {}) {
  const token = loadOrInitGatewayToken({
    token: deps.token,
    tokenFilePath: deps.tokenFilePath,
    createIfMissing: true,
  });
  const maxSessions = Math.max(1, Math.min(16, deps.maxSessions ?? DEFAULT_MAX_GATEWAY_SESSIONS));
  const allowLoopbackAgent =
    deps.allowLoopbackAgent ?? process.env.PANEDECK_GATEWAY_ALLOW_LOOPBACK_AGENT === "1";
  const allowLocalCapture =
    deps.allowLocalCapture ?? process.env.PANEDECK_GATEWAY_ALLOW_LOCAL_CAPTURE === "1";

  const sessions = new Map<string, GatewaySessionBridge>();
  const socketBindings = new WeakMap<object, ActiveSocketBinding>();
  const nowFn = deps.nowMs ?? (() => Date.now());
  const idleSessionTtlMs = Math.max(100, deps.idleSessionTtlMs ?? 300_000);
  const idleSweepIntervalMs = Math.max(50, deps.idleSweepIntervalMs ?? 30_000);

  const sweepOrphanSessions = () => {
    const now = nowFn();
    for (const [id, bridge] of sessions) {
      const idleSince = bridge.unattachedSinceMs;
      if (idleSince !== null && now - idleSince >= idleSessionTtlMs) {
        sessions.delete(id);
        bridge.close();
      }
    }
  };
  const sweepTimer = setInterval(sweepOrphanSessions, idleSweepIntervalMs);
  if (typeof (sweepTimer as { unref?: () => void }).unref === "function") {
    (sweepTimer as { unref: () => void }).unref();
  }

  const createSessionHandler = ({
    body,
    set,
  }: {
    body: {
      remoteSessionId: string;
      provider?: string;
      targetHost?: string;
      agentUrl?: string;
      agentToken?: string;
      hostOs?: string;
      maxBitrateKbps?: number;
      maxFps?: number;
      viewport?: {
        width: number;
        height: number;
        dpr?: number;
        refreshHz?: number;
        mode?: "virtual-fit" | "native";
      };
    };
    set: { status?: number | string };
  }, routePrefix: "/internal/sessions" | "/internal/rdp/sessions") => {
    const remoteSessionId = body.remoteSessionId.trim();
    if (!SESSION_ID_RE.test(remoteSessionId)) {
      set.status = 400;
      return { ok: false as const, error: "invalid_remote_session_id" };
    }
    if (!sessions.has(remoteSessionId) && sessions.size >= maxSessions) {
      sweepOrphanSessions();
    }
    if (!sessions.has(remoteSessionId) && sessions.size >= maxSessions) {
      set.status = 429;
      return { ok: false as const, error: "max_gateway_sessions_reached" };
    }

    let safeAgentUrl: string | undefined;
    if (typeof body.agentUrl === "string" && body.agentUrl.trim()) {
      const validated = validateGatewayAgentUrl(body.agentUrl, allowLoopbackAgent);
      if (!validated) {
        set.status = 400;
        return { ok: false as const, error: "invalid_agent_url_ssrf_blocked" };
      }
      safeAgentUrl = validated;
    }

    const existing = sessions.get(remoteSessionId);
    if (existing) {
      existing.close();
      sessions.delete(remoteSessionId);
    }

    const spec: GatewaySessionSpec = {
      remoteSessionId,
      provider: body.provider?.trim() || "apollo-webrtc",
      targetHost: body.targetHost?.trim() || "127.0.0.1",
      ...(safeAgentUrl ? { agentUrl: safeAgentUrl } : {}),
      ...(typeof body.agentToken === "string" && body.agentToken.trim()
        ? { agentToken: body.agentToken.trim() }
        : {}),
      ...(typeof body.hostOs === "string" && body.hostOs.trim()
        ? { hostOs: body.hostOs.trim() }
        : {}),
      ...(typeof body.maxBitrateKbps === "number" ? { maxBitrateKbps: body.maxBitrateKbps } : {}),
      ...(typeof body.maxFps === "number" ? { maxFps: body.maxFps } : {}),
      ...(body.viewport ? { viewport: body.viewport } : {}),
    };

    const bridge = new GatewaySessionBridge(spec, {
      fetchImpl: deps.fetchImpl,
      wsFactory: deps.wsFactory,
      captureFactory: deps.captureFactory,
      allowLocalCapture,
      nowMs: deps.nowMs,
    });
    sessions.set(remoteSessionId, bridge);

    return {
      ok: true as const,
      wsPath: `${routePrefix}/${encodeURIComponent(remoteSessionId)}/signal`,
      transport: "wss-webcodecs" as const,
    };
  };

  const handleSessionSignalPost = (
    sessionId: string,
    body: Record<string, unknown>,
    set: { status?: number | string }
  ) => {
    const bridge = sessions.get(sessionId);
    if (!bridge) {
      set.status = 404;
      return { ok: false as const, error: "gateway_session_closed" };
    }
    bridge.handleSignalMessage(body);
    return { ok: true as const };
  };

  const handleSessionGracePost = (
    sessionId: string,
    set: { status?: number | string }
  ) => {
    const bridge = sessions.get(sessionId);
    if (!bridge) {
      set.status = 404;
      return { ok: false as const, error: "gateway_session_closed" };
    }
    bridge.enterGrace();
    return { ok: true as const };
  };

  const handleSessionResumePost = (
    sessionId: string,
    set: { status?: number | string }
  ) => {
    const bridge = sessions.get(sessionId);
    if (!bridge) {
      set.status = 404;
      return { ok: false as const, error: "gateway_session_closed" };
    }
    bridge.resume();
    return { ok: true as const };
  };

  const handleSessionDelete = (sessionId: string) => {
    const bridge = sessions.get(sessionId);
    if (bridge) {
      sessions.delete(sessionId);
      bridge.close();
    }
    return { ok: true as const, sessionId };
  };

  const handleDeleteAll = () => {
    const count = sessions.size;
    for (const bridge of sessions.values()) {
      bridge.close();
    }
    sessions.clear();
    return { ok: true as const, closed: count };
  };

  const buildSignalWsHandlers = () => ({
    maxPayloadLength: MAX_SIGNAL_TEXT_BYTES,
    beforeHandle({
      params,
      set,
    }: {
      params: { id: string };
      set: { status?: number | string };
    }) {
      if (!sessions.has(params.id)) {
        set.status = 404;
        return { ok: false as const, error: "session_not_found" };
      }
      return undefined;
    },
    open(ws: { raw: unknown; data?: unknown }) {
      const raw = ws.raw as unknown as RemoteSignalSocketLike;
      const sessionId = extractWsSessionId(ws);
      const bridge = sessions.get(sessionId);
      if (!bridge) {
        try {
          raw.send(JSON.stringify({ type: "error", error: "session_not_found" }));
          raw.close(4404, "session_not_found");
        } catch {
          // ignore
        }
        return;
      }
      const transport = makeSocketTransport(raw);
      socketBindings.set(raw as unknown as object, { sessionId, transport });
      bridge.attachSocket(transport);
    },
    message(ws: { raw: unknown }, rawMsg: unknown) {
      const raw = ws.raw as unknown as RemoteSignalSocketLike;
      const binding = socketBindings.get(raw as unknown as object);
      if (!binding) return;
      const bridge = sessions.get(binding.sessionId);
      if (!bridge) {
        binding.transport.sendJson({ type: "error", error: "gateway_session_closed" });
        binding.transport.close?.(4404, "session_closed");
        return;
      }
      const parsed = parseInboundSignalMessage(rawMsg);
      if (parsed.kind === "error") {
        binding.transport.sendJson({ type: "error", error: parsed.error });
        return;
      }
      if (parsed.kind === "binary") {
        const res = bridge.forwardBinaryInput(parsed.bytes);
        const op = parsed.bytes[0];
        if (
          !res.ok &&
          op !== REMOTE_FRAME.MOUSE_REL &&
          op !== REMOTE_FRAME.WHEEL &&
          op !== REMOTE_FRAME.MOUSE_ABS
        ) {
          binding.transport.sendJson({
            type: "error",
            error: res.error ?? "agent_input_send_failed",
          });
        }
        return;
      }
      bridge.handleSignalMessage(parsed.payload);
    },
    close(ws: { raw: unknown }) {
      const raw = ws.raw as unknown as RemoteSignalSocketLike;
      const binding = socketBindings.get(raw as unknown as object);
      if (!binding) return;
      socketBindings.delete(raw as unknown as object);
      const bridge = sessions.get(binding.sessionId);
      bridge?.detachSocket(binding.transport);
    },
  });

  const createSessionSchema = t.Object({
    remoteSessionId: t.String({ minLength: 4, maxLength: 64 }),
    provider: t.Optional(t.String({ maxLength: 64 })),
    targetHost: t.Optional(t.String({ maxLength: 128 })),
    agentUrl: t.Optional(t.String({ maxLength: 256 })),
    agentToken: t.Optional(t.String({ maxLength: 256 })),
    hostOs: t.Optional(t.String({ maxLength: 32 })),
    maxBitrateKbps: t.Optional(t.Number({ minimum: 500, maximum: 80_000 })),
    maxFps: t.Optional(t.Number({ minimum: 10, maximum: 240 })),
    viewport: t.Optional(
      t.Object({
        width: t.Number({ minimum: 240, maximum: 7680 }),
        height: t.Number({ minimum: 240, maximum: 4320 }),
        dpr: t.Optional(t.Number({ minimum: 0.5, maximum: 4 })),
        refreshHz: t.Optional(t.Number({ minimum: 15, maximum: 240 })),
        mode: t.Optional(t.Union([t.Literal("virtual-fit"), t.Literal("native")])),
      })
    ),
  });

  const app = new Elysia()
    .onBeforeHandle({ as: "global" }, ({ request, set, server }) => {
      const peerIp = resolveGatewayPeerIp(request, server, deps.getPeerIp);
      if (!peerIp || !isLoopbackIp(peerIp)) {
        set.status = 403;
        return { ok: false as const, error: "forbidden_non_loopback" };
      }
      const provided = (request.headers.get("x-gateway-token") ?? "").trim();
      if (!token || !provided || !safeStringEqual(provided, token)) {
        set.status = 401;
        return { ok: false as const, error: "unauthorized" };
      }
      return undefined;
    })
    .get("/health", () => ({
      ok: true as const,
      ready: true,
      version: APP_VERSION,
      transport: "wss-webcodecs" as const,
      activeSessions: sessions.size,
    }))
    .get("/internal/rdp/health", () => ({
      ok: true as const,
      ready: true,
      version: APP_VERSION,
      transport: "wss-webcodecs" as const,
      activeSessions: sessions.size,
    }))
    .post(
      "/internal/sessions",
      (ctx) =>
        createSessionHandler(
          {
            body: ctx.body as Parameters<typeof createSessionHandler>[0]["body"],
            set: ctx.set,
          },
          "/internal/sessions"
        ),
      { body: createSessionSchema }
    )
    .post(
      "/internal/rdp/sessions",
      (ctx) =>
        createSessionHandler(
          {
            body: ctx.body as Parameters<typeof createSessionHandler>[0]["body"],
            set: ctx.set,
          },
          "/internal/rdp/sessions"
        ),
      { body: createSessionSchema }
    )
    .post(
      "/internal/sessions/:id/signal",
      ({ params, body, set }) => handleSessionSignalPost(params.id, body, set),
      { body: t.Record(t.String(), t.Unknown()) }
    )
    .post(
      "/internal/rdp/sessions/:id/signal",
      ({ params, body, set }) => handleSessionSignalPost(params.id, body, set),
      { body: t.Record(t.String(), t.Unknown()) }
    )
    .post("/internal/sessions/:id/grace", ({ params, set }) =>
      handleSessionGracePost(params.id, set)
    )
    .post("/internal/rdp/sessions/:id/grace", ({ params, set }) =>
      handleSessionGracePost(params.id, set)
    )
    .post("/internal/sessions/:id/resume", ({ params, set }) =>
      handleSessionResumePost(params.id, set)
    )
    .post("/internal/rdp/sessions/:id/resume", ({ params, set }) =>
      handleSessionResumePost(params.id, set)
    )
    .post(
      "/internal/rdp/sessions/:id/input",
      ({ params, body, set }) => {
        const bridge = sessions.get(params.id);
        if (!bridge) {
          set.status = 404;
          return { ok: false as const, error: "gateway_session_closed" };
        }
        const frameB64 = typeof body?.frameB64 === "string" ? body.frameB64 : "";
        if (!frameB64) {
          set.status = 400;
          return { ok: false as const, error: "invalid_input_frame" };
        }
        const bytes = new Uint8Array(Buffer.from(frameB64, "base64"));
        const res = bridge.forwardBinaryInput(bytes);
        if (!res.ok) {
          set.status = 400;
          return { ok: false as const, error: res.error ?? "input_dispatch_failed" };
        }
        return { ok: true as const };
      },
      { body: t.Object({ frameB64: t.String({ minLength: 1, maxLength: 8192 }) }) }
    )
    .delete("/internal/sessions/:id", ({ params }) => handleSessionDelete(params.id))
    .delete("/internal/rdp/sessions/:id", ({ params }) => handleSessionDelete(params.id))
    .delete("/internal/sessions", () => handleDeleteAll())
    .delete("/internal/rdp/sessions", () => handleDeleteAll())
    .ws("/internal/sessions/:id/signal", buildSignalWsHandlers())
    .ws("/internal/rdp/sessions/:id/signal", buildSignalWsHandlers());

  return {
    app,
    token,
    get activeSessionCount() {
      return sessions.size;
    },
    close: () => {
      clearInterval(sweepTimer);
      for (const bridge of sessions.values()) {
        bridge.close();
      }
      sessions.clear();
    },
  };
}
