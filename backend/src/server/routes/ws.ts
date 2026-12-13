import { Elysia, t } from "elysia";
import { APP_VERSION } from "../../config";
import { createSlidingRateLimiter, type SlidingRateLimiter } from "../../remote/ticket-store";
import type { AppContext } from "../context";
import { WS_CLOSE_SESSION_REVOKED, type WsSocketLike } from "../realtime-hub";
import type { StateBroadcaster } from "../state-broadcaster";
import { handleStateQuery } from "./telemetry-state";

type WsClientMessage =
  | { type: "ping"; ts?: number }
  | { type: "subscribe"; serviceIndex?: number | null }
  | { type: "request_state"; full?: boolean; serviceIndex?: number | null };

interface WsUpgradeMeta {
  serviceIndex: number | null;
  sid?: string;
  viaBearer: boolean;
}

interface WsConnRuntimeMeta {
  sid?: string;
  viaBearer: boolean;
  stateLimiter: SlidingRateLimiter;
}

const MAX_WS_SERVICE_INDEX = 7;
const MAX_WS_PAYLOAD_BYTES = 4_096;
const WS_UPGRADE_RATE_LIMIT = 30;
const WS_UPGRADE_RATE_WINDOW_MS = 60_000;
const MAX_WS_PER_SID = 8;
const WS_STATE_REQ_RATE_LIMIT = 12;
const WS_STATE_REQ_WINDOW_MS = 10_000;

export function parseWsServiceParam(raw: string | null): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_WS_SERVICE_INDEX) return null;
  return n;
}

function canonicalServiceIndex(serviceIndex: number | null): number | null {
  return serviceIndex === 0 ? null : serviceIndex;
}

function countActiveSocketsForSid(ctx: AppContext, sid: string): number {
  let count = 0;
  for (const meta of ctx.realtimeHub.wsClients.values()) {
    if (!meta.viaBearer && meta.sid === sid) count++;
  }
  return count;
}

function guardWsUpgrade(
  ctx: AppContext,
  request: Request,
  set: { status?: number | string; headers: Record<string, string | number> },
  server: Parameters<AppContext["resolvePeerIp"]>[1],
  upgradeMeta: WeakMap<Request, WsUpgradeMeta>,
  upgradeLimiter: SlidingRateLimiter
) {
  if (upgradeMeta.has(request)) return undefined;
  const reqUrl = new URL(request.url);
  if (reqUrl.searchParams.has("token")) {
    set.status = 410;
    return { ok: false, error: "query_token_removed" };
  }
  const origin = request.headers.get("origin");
  if (origin && !ctx.isAllowedOrigin(origin, request.headers.get("host") || reqUrl.host)) {
    set.status = 403;
    return { ok: false, error: "origin_not_allowed" };
  }
  const fetchSite = request.headers.get("sec-fetch-site")?.toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    set.status = 403;
    return { ok: false, error: "cross_site_blocked" };
  }

  const peerIp = ctx.resolvePeerIp(request, server);
  const clientIp = ctx.auth.extractClientIp(request, peerIp);
  const rl = upgradeLimiter.consume(clientIp || "unknown");
  if (!rl.allowed) {
    set.status = 429;
    set.headers["Retry-After"] = String(rl.retryAfterSec);
    return { ok: false, error: "rate_limited" };
  }

  let sid: string | undefined;
  let viaBearer = false;
  if (ctx.auth.enabled) {
    const authCtx = ctx.auth.authenticateRequest(request, peerIp);
    if (authCtx.rateLimited) {
      set.status = 429;
      set.headers["Retry-After"] = "60";
      return { ok: false, error: "rate_limited" };
    }
    if (!authCtx.authenticated) {
      set.status = 401;
      return { ok: false, error: "unauthorized" };
    }
    if (!authCtx.viaBearer && !origin) {
      set.status = 403;
      return { ok: false, error: "origin_required" };
    }
    sid = authCtx.session?.sid;
    viaBearer = authCtx.viaBearer;
    if (!viaBearer && sid && countActiveSocketsForSid(ctx, sid) >= MAX_WS_PER_SID) {
      set.status = 429;
      return { ok: false, error: "too_many_session_ws_clients" };
    }
  }

  upgradeMeta.set(request, {
    serviceIndex: canonicalServiceIndex(parseWsServiceParam(reqUrl.searchParams.get("service"))),
    sid,
    viaBearer,
  });
  return undefined;
}

function isCookieSessionStillActive(ctx: AppContext, connMeta: WsConnRuntimeMeta | undefined): boolean {
  if (!ctx.auth.enabled || !connMeta || connMeta.viaBearer || !connMeta.sid) return true;
  return ctx.auth.isSessionActive(connMeta.sid);
}

async function handleWsMessage(
  ctx: AppContext,
  raw: WsSocketLike,
  msg: WsClientMessage,
  connMeta: WsConnRuntimeMeta | undefined
) {
  const { realtimeHub } = ctx;
  if (!isCookieSessionStillActive(ctx, connMeta)) {
    realtimeHub.removeWsClient(raw);
    try {
      raw.close(WS_CLOSE_SESSION_REVOKED, "session_expired");
    } catch {
      // ignore already-closed socket
    }
    return;
  }

  if (msg.type === "ping") {
    realtimeHub.touchWsPong(raw);
    realtimeHub.sendToSocket(raw, "pong", {
      ...(typeof msg.ts === "number" ? { ts: msg.ts } : {}),
      serverTs: Date.now(),
    });
    return;
  }
  if (connMeta && !connMeta.stateLimiter.consume("state").allowed) {
    realtimeHub.sendToSocket(raw, "error", { error: "rate_limited" });
    return;
  }
  if (msg.type === "subscribe") {
    const svc = canonicalServiceIndex(typeof msg.serviceIndex === "number" ? msg.serviceIndex : null);
    realtimeHub.setWsServiceIndex(raw, svc);
    const snapshot = await handleStateQuery(ctx, svc !== null ? { service: String(svc) } : {});
    if (realtimeHub.wsClients.has(raw)) {
      realtimeHub.sendToSocket(raw, "state_snapshot", { state: snapshot });
    }
    return;
  }
  if (msg.type === "request_state") {
    const svc = canonicalServiceIndex(typeof msg.serviceIndex === "number" ? msg.serviceIndex : null);
    const query: Record<string, string | undefined> = {
      ...(msg.full ? { full: "1" } : {}),
      ...(svc !== null ? { service: String(svc) } : {}),
    };
    const snapshot = await handleStateQuery(ctx, query);
    if (realtimeHub.wsClients.has(raw)) {
      realtimeHub.sendToSocket(raw, "state_snapshot", { state: snapshot });
    }
  }
}

export function createWsRoutes(ctx: AppContext, stateBroadcaster: StateBroadcaster) {
  const { realtimeHub } = ctx;
  const upgradeMeta = new WeakMap<Request, WsUpgradeMeta>();
  const connMetaMap = new WeakMap<WsSocketLike, WsConnRuntimeMeta>();
  const upgradeLimiter = createSlidingRateLimiter(
    WS_UPGRADE_RATE_LIMIT,
    WS_UPGRADE_RATE_WINDOW_MS,
    () => Date.now()
  );

  return new Elysia({ prefix: "/api" }).ws("/ws", {
    maxPayloadLength: MAX_WS_PAYLOAD_BYTES,
    body: t.Union([
      t.Object({ type: t.Literal("ping"), ts: t.Optional(t.Number()) }),
      t.Object({
        type: t.Literal("subscribe"),
        serviceIndex: t.Optional(t.Union([t.Integer({ minimum: 0, maximum: MAX_WS_SERVICE_INDEX }), t.Null()])),
      }),
      t.Object({
        type: t.Literal("request_state"),
        full: t.Optional(t.Boolean()),
        serviceIndex: t.Optional(t.Union([t.Integer({ minimum: 0, maximum: MAX_WS_SERVICE_INDEX }), t.Null()])),
      }),
    ]),
    beforeHandle({ request, set, server }) {
      return guardWsUpgrade(ctx, request, set, server, upgradeMeta, upgradeLimiter);
    },
    open(ws) {
      const raw = ws.raw as unknown as WsSocketLike;
      const req = (ws.data as { request?: Request } | undefined)?.request;
      const meta = req ? upgradeMeta.get(req) : undefined;
      if (req) upgradeMeta.delete(req);
      if (ctx.auth.enabled && !meta) {
        ws.close(WS_CLOSE_SESSION_REVOKED, "missing_upgrade_meta");
        return;
      }
      const serviceIndex = canonicalServiceIndex(
        meta?.serviceIndex ??
          (req ? parseWsServiceParam(new URL(req.url).searchParams.get("service")) : null)
      );

      if (
        !realtimeHub.addWsClient(raw, {
          serviceIndex,
          sid: meta?.sid,
          viaBearer: meta?.viaBearer,
        })
      ) {
        ws.close(1008, "too_many_ws_clients");
        return;
      }
      connMetaMap.set(raw, {
        sid: meta?.sid,
        viaBearer: Boolean(meta?.viaBearer),
        stateLimiter: createSlidingRateLimiter(
          WS_STATE_REQ_RATE_LIMIT,
          WS_STATE_REQ_WINDOW_MS,
          () => Date.now()
        ),
      });
      realtimeHub.sendToSocket(raw, "connected", {
        service: "panedeck",
        version: APP_VERSION,
        transport: "ws",
        serviceIndex,
      });
      stateBroadcaster.syncRunningState();
      void handleStateQuery(ctx, serviceIndex !== null ? { service: String(serviceIndex) } : {})
        .then((snapshot) => {
          if (realtimeHub.wsClients.has(raw)) {
            realtimeHub.sendToSocket(raw, "state_snapshot", { state: snapshot });
          }
        })
        .catch(() => undefined);
    },
    async message(ws, msg) {
      const raw = ws.raw as unknown as WsSocketLike;
      try {
        await handleWsMessage(ctx, raw, msg, connMetaMap.get(raw));
      } catch (err) {
        ctx.logger.warn(
          "http",
          "ws.message_error",
          `WS message handler error: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
    close(ws) {
      const raw = ws.raw as unknown as WsSocketLike;
      connMetaMap.delete(raw);
      realtimeHub.removeWsClient(raw);
      stateBroadcaster.syncRunningState();
    },
  });
}
