import { Elysia, t } from "elysia";
import { APP_VERSION } from "../../config";
import type { AppContext } from "../context";
import type { WsSocketLike } from "../realtime-hub";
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

const MAX_WS_SERVICE_INDEX = 7;

export function parseWsServiceParam(raw: string | null): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_WS_SERVICE_INDEX) return null;
  return n;
}

function guardWsUpgrade(
  ctx: AppContext,
  request: Request,
  set: { status?: number | string; headers: Record<string, string | number> },
  server: Parameters<AppContext["resolvePeerIp"]>[1],
  upgradeMeta: WeakMap<Request, WsUpgradeMeta>
) {
  const reqUrl = new URL(request.url);
  if (reqUrl.searchParams.has("token")) {
    set.status = 410;
    return { ok: false, error: "query_token_removed" };
  }
  const origin = request.headers.get("origin");
  if (origin && !ctx.isAllowedOrigin(origin, request.headers.get("host"))) {
    set.status = 403;
    return { ok: false, error: "origin_not_allowed" };
  }
  const fetchSite = request.headers.get("sec-fetch-site")?.toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    set.status = 403;
    return { ok: false, error: "cross_site_blocked" };
  }

  let sid: string | undefined;
  let viaBearer = false;
  if (ctx.auth.enabled) {
    const peerIp = ctx.resolvePeerIp(request, server);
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
    sid = authCtx.session?.sid;
    viaBearer = authCtx.viaBearer;
  }

  upgradeMeta.set(request, {
    serviceIndex: parseWsServiceParam(reqUrl.searchParams.get("service")),
    sid,
    viaBearer,
  });
  return undefined;
}

async function handleWsMessage(ctx: AppContext, raw: WsSocketLike, msg: WsClientMessage) {
  const { realtimeHub } = ctx;
  if (msg.type === "ping") {
    realtimeHub.touchWsPong(raw);
    realtimeHub.sendToSocket(raw, "pong", {
      ...(typeof msg.ts === "number" ? { ts: msg.ts } : {}),
      serverTs: Date.now(),
    });
    return;
  }
  if (msg.type === "subscribe") {
    const svc = typeof msg.serviceIndex === "number" ? msg.serviceIndex : null;
    realtimeHub.setWsServiceIndex(raw, svc);
    const snapshot = await handleStateQuery(ctx, svc !== null ? { service: String(svc) } : {});
    if (realtimeHub.wsClients.has(raw)) {
      realtimeHub.sendToSocket(raw, "state_snapshot", { state: snapshot });
    }
    return;
  }
  if (msg.type === "request_state") {
    const svc = typeof msg.serviceIndex === "number" ? msg.serviceIndex : null;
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

  return new Elysia({ prefix: "/api" }).ws("/ws", {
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
      return guardWsUpgrade(ctx, request, set, server, upgradeMeta);
    },
    open(ws) {
      const raw = ws.raw as unknown as WsSocketLike;
      const req = (ws.data as { request?: Request } | undefined)?.request;
      const meta = req ? upgradeMeta.get(req) : undefined;
      if (req) upgradeMeta.delete(req);
      const serviceIndex =
        meta?.serviceIndex ??
        (req ? parseWsServiceParam(new URL(req.url).searchParams.get("service")) : null);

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
      await handleWsMessage(ctx, ws.raw as unknown as WsSocketLike, msg);
    },
    close(ws) {
      realtimeHub.removeWsClient(ws.raw as unknown as WsSocketLike);
      stateBroadcaster.syncRunningState();
    },
  });
}
