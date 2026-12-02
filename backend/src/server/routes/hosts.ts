import { Elysia, t } from "elysia";
import type { HostPowerAction } from "../../config";
import { createHostPowerManager, type HostPowerManager } from "../../hosts/power-manager";
import type { AppContext } from "../context";

export type HostRoutesContext = AppContext & {
  powerManager?: HostPowerManager;
};

type RouteSet = { status?: number | string; headers: Record<string, string | number | string[] | undefined> };
type RouteServer = Parameters<AppContext["resolvePeerIp"]>[1];

function requireContextualStepUp(
  ctx: AppContext,
  request: Request,
  server: RouteServer,
  set: { status?: number | string },
  reason: string,
  targetLabel?: string
) {
  const peerIp = ctx.resolvePeerIp(request, server);
  const authCtx = ctx.auth.authenticateRequest(request, peerIp);
  const stepErr = ctx.requireStepUp(authCtx, set);
  if (!stepErr) return { ok: true as const, authCtx, peerIp };
  return {
    ok: false as const,
    response: {
      ...stepErr,
      reason,
      ...(targetLabel ? { targetLabel } : {}),
    },
  };
}

async function handleHostWake(
  ctx: AppContext,
  pm: HostPowerManager,
  hostId: string,
  body: { wait?: boolean; awaitRemote?: boolean; timeoutMs?: number; force?: boolean } | undefined,
  request: Request,
  server: RouteServer,
  set: RouteSet
) {
  const peerIp = ctx.resolvePeerIp(request, server);
  const clientIp = ctx.auth.extractClientIp(request, peerIp);
  const sidPrefix = ctx.auth.authenticateRequest(request, peerIp).session?.sid.slice(0, 8);
  const rawBody = (body ?? {}) as Record<string, unknown>;
  if (rawBody.mac !== undefined || rawBody.wolMac !== undefined) {
    ctx.auth.audit.record({
      kind: "host_wol",
      ok: false,
      clientIp,
      sidPrefix,
      detail: `${hostId}:raw_mac_not_allowed`,
    });
    set.status = 400;
    return { ok: false as const, error: "raw_mac_not_allowed" };
  }
  const res = await pm.wakeHost(hostId, {
    wait: Boolean(body?.wait),
    awaitRemote: Boolean(body?.awaitRemote),
    timeoutMs: typeof body?.timeoutMs === "number" ? body.timeoutMs : undefined,
    force: Boolean(body?.force),
    clientIp,
  });
  ctx.auth.audit.record({
    kind: "host_wol",
    ok: res.ok,
    clientIp,
    sidPrefix,
    detail: `${hostId}:${res.via}:${res.error ?? "ok"}`,
  });
  if (res.rateLimited) {
    set.status = 429;
    set.headers["Retry-After"] = String(res.retryAfterSec ?? 60);
    return res;
  }
  if (!res.ok) {
    set.status =
      res.error === "host_not_found"
        ? 404
        : res.error === "wol_module_disabled"
          ? 403
          : res.error === "wol_mac_not_configured"
            ? 400
            : 502;
    return res;
  }
  if (!body?.wait) set.status = 202;
  return res;
}

async function handleHostPower(
  ctx: AppContext,
  pm: HostPowerManager,
  hostId: string,
  body: { action: HostPowerAction; confirm?: boolean; delaySec?: number },
  request: Request,
  server: RouteServer,
  set: RouteSet
) {
  const cfg = ctx.store.read();
  const host = cfg.hosts.find((h) => h.id === hostId);
  const action = body.action;
  const targetLabel = host?.label ?? hostId;
  const needsStepUp =
    action === "reboot" || action === "shutdown" || (action === "sleep" && cfg.securityTier === "tunnel");

  const peerIp = ctx.resolvePeerIp(request, server);
  let sidPrefix: string | undefined;
  if (needsStepUp) {
    const check = requireContextualStepUp(ctx, request, server, set, `power_${action}`, targetLabel);
    if (!check.ok) return check.response;
    sidPrefix = check.authCtx.session?.sid.slice(0, 8);
  } else {
    sidPrefix = ctx.auth.authenticateRequest(request, peerIp).session?.sid.slice(0, 8);
  }

  if ((action === "reboot" || action === "shutdown") && body.confirm !== true) {
    set.status = 400;
    return { ok: false as const, error: "confirm_required", action, hostId };
  }

  const res = await pm.powerHost(hostId, action, { delaySec: body.delaySec });
  ctx.auth.audit.record({
    kind: `host_power_${action}`,
    ok: res.ok,
    clientIp: ctx.auth.extractClientIp(request, peerIp),
    sidPrefix,
    detail: `${hostId}:${res.error ?? "ok"}`,
  });
  if (res.rateLimited) {
    set.status = 429;
    set.headers["Retry-After"] = String(res.retryAfterSec ?? 60);
    return res;
  }
  if (!res.ok) set.status = res.httpStatus ?? 502;
  return res;
}

async function handleDetectMac(
  ctx: AppContext,
  pm: HostPowerManager,
  body: { hostId?: string; host?: string; peerUrl?: string },
  request: Request,
  server: RouteServer,
  set: RouteSet
) {
  const cfg = ctx.store.read();
  const configuredHost = body.hostId ? cfg.hosts.find((h) => h.id === body.hostId) : undefined;
  const inputHost = body.host?.trim() ?? "";
  const inputPeerUrl = body.peerUrl?.trim().replace(/\/+$/, "") ?? "";
  const savedPeerUrl = configuredHost?.peerUrl?.trim().replace(/\/+$/, "") ?? "";
  const overridesSavedTarget =
    Boolean(configuredHost && inputHost && inputHost !== (configuredHost.ip ?? "")) ||
    Boolean(configuredHost && inputPeerUrl && inputPeerUrl !== savedPeerUrl);
  const requiresStepUp = !configuredHost || overridesSavedTarget;
  const peerIp = ctx.resolvePeerIp(request, server);
  let sidPrefix: string | undefined;
  if (requiresStepUp) {
    const targetLabel = body.host?.trim() || body.peerUrl?.trim() || body.hostId;
    const check = requireContextualStepUp(ctx, request, server, set, "detect_mac_unconfigured", targetLabel);
    if (!check.ok) return check.response;
    sidPrefix = check.authCtx.session?.sid.slice(0, 8);
  } else {
    sidPrefix = ctx.auth.authenticateRequest(request, peerIp).session?.sid.slice(0, 8);
  }
  const clientIp = ctx.auth.extractClientIp(request, peerIp);
  const res = await pm.detectHostMac({
    hostId: body.hostId,
    host: body.host,
    peerUrl: body.peerUrl,
    clientIp,
  });
  ctx.auth.audit.record({
    kind: "host_detect_mac",
    ok: res.ok,
    clientIp,
    sidPrefix,
    detail: `${body.hostId ?? body.host ?? body.peerUrl ?? "unknown"}:${res.source}:${res.error ?? "ok"}`,
  });
  if (res.rateLimited) {
    set.status = 429;
    set.headers["Retry-After"] = String(res.retryAfterSec ?? 60);
    return res;
  }
  if (!res.ok) set.status = res.error === "invalid_private_lan_target" ? 400 : 404;
  return res;
}

export function createHostRoutes(ctx: HostRoutesContext) {
  const pm: HostPowerManager =
    ctx.powerManager ??
    createHostPowerManager({
      getConfig: () => ctx.store.read(),
      emitEvent: ctx.emitEvent,
      logger: ctx.logger,
      ddc: ctx.ddc,
      fetchImpl: ctx.fetchImpl,
      sleepMs: ctx.waitMs,
      discoverPeers: ctx.discoverPeers,
      runtimeMode: ctx.runtimeMode,
    });

  return new Elysia({ prefix: "/api/hosts" })
    .get("/status", async ({ query }) => ({
      ok: true as const,
      hostsStatus: await pm.getAllHostStatuses({ bypassCache: query.fresh === "1" }),
    }))
    .post(
      "/:id/wake",
      ({ params, body, request, server, set }) =>
        handleHostWake(ctx, pm, params.id, body ?? undefined, request, server, set as RouteSet),
      {
        body: t.Optional(
          t.Object(
            {
              wait: t.Optional(t.Boolean()),
              awaitRemote: t.Optional(t.Boolean()),
              timeoutMs: t.Optional(t.Number({ minimum: 15_000, maximum: 180_000 })),
              force: t.Optional(t.Boolean()),
            },
            { additionalProperties: true }
          )
        ),
      }
    )
    .delete("/:id/wake", ({ params, request, server }) => {
      const peerIp = ctx.resolvePeerIp(request, server);
      const clientIp = ctx.auth.extractClientIp(request, peerIp);
      const sidPrefix = ctx.auth.authenticateRequest(request, peerIp).session?.sid.slice(0, 8);
      const res = pm.cancelWake(params.id);
      ctx.auth.audit.record({
        kind: "host_wol_cancel",
        ok: res.ok,
        clientIp,
        sidPrefix,
        detail: `${params.id}:${res.cancelled ? "cancelled" : "idle"}`,
      });
      return { ...res, hostId: params.id };
    })
    .post(
      "/:id/power",
      ({ params, body, request, server, set }) =>
        handleHostPower(ctx, pm, params.id, body as { action: HostPowerAction; confirm?: boolean; delaySec?: number }, request, server, set as RouteSet),
      {
        body: t.Object({
          action: t.Union([t.Literal("lock"), t.Literal("sleep"), t.Literal("reboot"), t.Literal("shutdown")]),
          confirm: t.Optional(t.Boolean()),
          delaySec: t.Optional(t.Number({ minimum: 0, maximum: 30 })),
        }),
      }
    )
    .post(
      "/detect-mac",
      ({ body, request, server, set }) => handleDetectMac(ctx, pm, body, request, server, set as RouteSet),
      {
        body: t.Object({
          hostId: t.Optional(t.String({ maxLength: 48 })),
          host: t.Optional(t.String({ maxLength: 128 })),
          peerUrl: t.Optional(t.String({ maxLength: 160 })),
        }),
      }
    );
}
