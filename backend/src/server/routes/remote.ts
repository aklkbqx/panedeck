import { Elysia, t } from "elysia";
import type { AuthContext } from "../../auth";
import { summarizeDeviceLabel } from "../../auth-net";
import {
  clearConnAuthTimer,
  createRemoteController,
  dispatchRemoteSignalMessage,
  guardRemoteWsUpgrade,
  initRemoteSignalConnection,
  isBearerBlockedInTunnel,
  MAX_SIGNAL_TEXT_BYTES,
  safeCloseSignalSocket,
  sanitizeViewportInput,
  WS_CLOSE_REMOTE_UNAUTHORIZED,
  type RemoteController,
  type RemoteRouteContext,
  type RemoteSignalSocketLike,
  type RemoteWsConnState,
  type RemoteWsUpgradeMeta,
} from "../../remote";

interface RouteSetLike {
  status?: number | string;
  headers: Record<string, string | number | string[] | undefined>;
}

function requireRemoteStepUp(
  ctx: RemoteRouteContext,
  authCtx: AuthContext,
  set: { status?: number | string },
  opts: { reason: string; targetLabel?: string }
): {
  ok: false;
  error: "step_up_required";
  code: "STEP_UP_REQUIRED";
  reason: string;
  targetLabel?: string;
} | null {
  const err = ctx.requireStepUp(authCtx, set);
  if (!err) return null;
  return {
    ...err,
    reason: opts.reason,
    ...(opts.targetLabel ? { targetLabel: opts.targetLabel } : {}),
  };
}

function resolveOrCreateController(ctx: RemoteRouteContext): RemoteController {
  if (ctx.remoteController) return ctx.remoteController;
  const fallback: RemoteController = createRemoteController({
    fetchImpl: ctx.fetchImpl,
    onSessionsChanged: (reason) => {
      ctx.emitEvent("remote_sessions_changed", {
        reason,
        sessions: fallback.listSessions(),
      });
    },
    onLockHost: async (hostId) => {
      await ctx.powerManager?.powerHost?.(hostId, "lock", { reason: "remote_idle_lock" });
    },
    onAudit: (entry) => ctx.auth.audit.record(entry),
  });
  return fallback;
}

function authenticateRemoteRoute(
  ctx: RemoteRouteContext,
  request: Request,
  server: Parameters<RemoteRouteContext["resolvePeerIp"]>[1],
  set: RouteSetLike
) {
  const peerIp = ctx.resolvePeerIp(request, server);
  const clientIp = ctx.auth.extractClientIp(request, peerIp);
  const cfg = ctx.store.read();
  if (!ctx.auth.enabled) {
    return {
      ok: true as const,
      cfg,
      clientIp,
      sid: "auth-disabled",
      viaBearer: false,
      authCtx: null as AuthContext | null,
    };
  }
  const authCtx = ctx.auth.authenticateRequest(request, peerIp);
  if (authCtx.rateLimited) {
    set.status = 429;
    set.headers["Retry-After"] = "60";
    return { ok: false as const, response: { ok: false as const, error: "rate_limited" } };
  }
  if (!authCtx.authenticated) {
    set.status = 401;
    return { ok: false as const, response: { ok: false as const, error: "unauthorized" } };
  }
  if (isBearerBlockedInTunnel(authCtx, cfg, ctx.securityTierOverride)) {
    set.status = 403;
    return { ok: false as const, response: { ok: false as const, error: "bearer_blocked_in_tunnel" } };
  }
  const sid = authCtx.viaBearer ? "bearer" : (authCtx.session?.sid ?? "");
  if (!sid) {
    set.status = 401;
    return { ok: false as const, response: { ok: false as const, error: "unauthorized" } };
  }
  return {
    ok: true as const,
    cfg,
    clientIp,
    sid,
    viaBearer: authCtx.viaBearer,
    authCtx,
  };
}

async function handleCreateRemoteSession(
  ctx: RemoteRouteContext,
  controller: RemoteController,
  body: {
    hostId: string;
    takeover?: boolean;
    touchpadOnly?: boolean;
    lockOnDisconnect?: boolean;
    viewport?: unknown;
  },
  request: Request,
  server: Parameters<RemoteRouteContext["resolvePeerIp"]>[1],
  set: RouteSetLike
) {
  const authRes = authenticateRemoteRoute(ctx, request, server, set);
  if (!authRes.ok) return authRes.response;

  const { cfg, clientIp, sid, viaBearer, authCtx } = authRes;
  const host = cfg.hosts.find((h) => h.id === body.hostId);
  const deviceLabel =
    authCtx?.session?.deviceLabel ?? summarizeDeviceLabel(request.headers.get("user-agent"));

  if (!host) {
    set.status = 404;
    return { ok: false as const, error: "host_not_found" };
  }

  if (ctx.auth.enabled && authCtx) {
    const preflight = controller.preflightSession(host, cfg, Boolean(body.touchpadOnly));
    if (!preflight.ok) {
      set.status = preflight.status;
      return { ok: false as const, error: preflight.error };
    }
    const stepUpErr = requireRemoteStepUp(ctx, authCtx, set, {
      reason: "remote_session",
      targetLabel: host.label ?? body.hostId,
    });
    if (stepUpErr) return stepUpErr;
  }

  const result = await controller.createSession({
    host,
    config: cfg,
    sid,
    viaBearer,
    clientIp,
    deviceLabel,
    takeover: Boolean(body.takeover),
    touchpadOnly: Boolean(body.touchpadOnly),
    lockOnDisconnect: Boolean(body.lockOnDisconnect),
    viewport: sanitizeViewportInput(body.viewport),
  });

  if (!result.ok) {
    set.status = result.status;
    if (result.retryAfterSec) set.headers["Retry-After"] = String(result.retryAfterSec);
    ctx.auth.audit.record({
      kind: "remote_session_create",
      ok: false,
      clientIp,
      sidPrefix: sid.slice(0, 8),
      detail: `host=${host.id} error=${result.error}`,
    });
    return {
      ok: false as const,
      error: result.error,
      ...(result.activeSessionId ? { activeSessionId: result.activeSessionId } : {}),
      ...(result.retryAfterSec ? { retryAfterSec: result.retryAfterSec } : {}),
    };
  }

  ctx.auth.audit.record({
    kind: result.takenOverSessionId ? "remote_session_takeover" : "remote_session_create",
    ok: true,
    clientIp,
    sidPrefix: sid.slice(0, 8),
    detail: `host=${host.id} provider=${result.provider} rsid=${result.sessionId.slice(0, 8)}`,
  });
  ctx.logger.info(
    "remote",
    "remote.session_created",
    `Remote session created for ${host.label} (${result.provider})`,
    {
      meta: {
        hostId: host.id,
        provider: result.provider,
        rsid: result.sessionId.slice(0, 8),
        takeover: Boolean(result.takenOverSessionId),
      },
    }
  );
  return result;
}

async function handleResumeRemoteSession(
  ctx: RemoteRouteContext,
  controller: RemoteController,
  sessionId: string,
  request: Request,
  server: Parameters<RemoteRouteContext["resolvePeerIp"]>[1],
  set: RouteSetLike
) {
  const authRes = authenticateRemoteRoute(ctx, request, server, set);
  if (!authRes.ok) return authRes.response;

  const { clientIp, sid, viaBearer } = authRes;
  const res = await controller.resumeSession({
    remoteSessionId: sessionId,
    sid,
    clientIp,
    viaBearer,
  });
  ctx.auth.audit.record({
    kind: "remote_session_resume",
    ok: res.ok,
    clientIp,
    sidPrefix: sid.slice(0, 8),
    detail: `rsid=${sessionId.slice(0, 8)} ${res.ok ? "ok=true" : `error=${res.error}`}`,
  });
  if (!res.ok) {
    set.status = res.status;
    if (res.retryAfterSec) set.headers["Retry-After"] = String(res.retryAfterSec);
    return { ok: false as const, error: res.error };
  }
  return res;
}

async function handleDeleteRemoteSession(
  ctx: RemoteRouteContext,
  controller: RemoteController,
  sessionId: string,
  lockHost: boolean,
  request: Request,
  server: Parameters<RemoteRouteContext["resolvePeerIp"]>[1],
  set: RouteSetLike
) {
  const authRes = authenticateRemoteRoute(ctx, request, server, set);
  if (!authRes.ok) return authRes.response;

  const existing = controller.getSession(sessionId);
  if (!existing) {
    set.status = 404;
    return { ok: false as const, error: "remote_session_not_found" };
  }
  if (lockHost && ctx.auth.enabled && authRes.authCtx) {
    const stepUpErr = requireRemoteStepUp(ctx, authRes.authCtx, set, {
      reason: "power_lock",
      targetLabel: existing.hostLabel ?? existing.hostId,
    });
    if (stepUpErr) return stepUpErr;
  }
  const durationSec = Math.max(0, Math.round((Date.now() - existing.createdAtMs) / 1000));
  const hostId = existing.hostId;
  await controller.killSession(sessionId, "user_disconnect");
  if (lockHost) {
    await ctx.powerManager
      ?.powerHost?.(hostId, "lock", { reason: "remote_disconnect_lock" })
      .catch(() => undefined);
  }
  ctx.auth.audit.record({
    kind: "remote_session_end",
    ok: true,
    clientIp: authRes.clientIp,
    sidPrefix: ctx.auth.enabled ? authRes.sid.slice(0, 8) : undefined,
    detail: `rsid=${sessionId.slice(0, 8)} durationSec=${durationSec} reason=user_disconnect`,
  });
  return { ok: true as const, sessionId };
}

async function handleKillAllRemoteSessions(
  ctx: RemoteRouteContext,
  controller: RemoteController,
  request: Request,
  server: Parameters<RemoteRouteContext["resolvePeerIp"]>[1],
  set: RouteSetLike
) {
  const authRes = authenticateRemoteRoute(ctx, request, server, set);
  if (!authRes.ok) return authRes.response;

  const res = await controller.killAll("user_kill_all");
  ctx.auth.audit.record({
    kind: "remote_sessions_killed",
    ok: true,
    clientIp: authRes.clientIp,
    sidPrefix: ctx.auth.enabled ? authRes.sid.slice(0, 8) : undefined,
    detail: `killed=${res.killed} ticketsCleared=${res.ticketsCleared}`,
  });
  ctx.logger.warn(
    "remote",
    "remote.kill_all",
    `Killed ${res.killed} active remote session(s) and cleared ${res.ticketsCleared} pending ticket(s)`,
    { meta: res }
  );
  return { ok: true as const, ...res };
}

const CREATE_SESSION_BODY_SCHEMA = t.Object({
  hostId: t.String({ minLength: 1, maxLength: 48 }),
  takeover: t.Optional(t.Boolean()),
  touchpadOnly: t.Optional(t.Boolean()),
  lockOnDisconnect: t.Optional(t.Boolean()),
  viewport: t.Optional(
    t.Object({
      width: t.Number({ minimum: 240, maximum: 7680 }),
      height: t.Number({ minimum: 240, maximum: 4320 }),
      dpr: t.Optional(t.Number({ minimum: 0.5, maximum: 4 })),
      refreshHz: t.Optional(t.Integer({ minimum: 15, maximum: 240 })),
      mode: t.Optional(t.Union([t.Literal("virtual-fit"), t.Literal("native")])),
    })
  ),
});

function buildRemoteSignalWsOptions(
  ctx: RemoteRouteContext,
  controller: RemoteController,
  upgradeMeta: WeakMap<Request, RemoteWsUpgradeMeta>,
  connStates: WeakMap<RemoteSignalSocketLike, RemoteWsConnState>
) {
  return {
    maxPayloadLength: MAX_SIGNAL_TEXT_BYTES,
    beforeHandle({
      request,
      set,
      server,
    }: {
      request: Request;
      set: { status?: number | string; headers: Record<string, string | number> };
      server: Parameters<RemoteRouteContext["resolvePeerIp"]>[1];
    }) {
      return guardRemoteWsUpgrade(ctx, controller, request, set, server, upgradeMeta);
    },
    open(ws: { raw: unknown; data?: unknown }) {
      const raw = ws.raw as unknown as RemoteSignalSocketLike;
      const req = (ws.data as { request?: Request } | undefined)?.request;
      const meta = req ? upgradeMeta.get(req) : undefined;
      if (req) upgradeMeta.delete(req);
      if (ctx.auth.enabled && !meta) {
        safeCloseSignalSocket(raw, WS_CLOSE_REMOTE_UNAUTHORIZED, "missing_upgrade_meta");
        return;
      }
      connStates.set(
        raw,
        initRemoteSignalConnection(
          ctx,
          raw,
          meta ?? { sid: "auth-disabled", clientIp: "", viaBearer: false }
        )
      );
    },
    async message(ws: { raw: unknown }, rawMsg: unknown) {
      const raw = ws.raw as unknown as RemoteSignalSocketLike;
      const state = connStates.get(raw);
      if (!state || state.closed) {
        safeCloseSignalSocket(raw, WS_CLOSE_REMOTE_UNAUTHORIZED, "untracked_socket");
        return;
      }
      try {
        await dispatchRemoteSignalMessage(ctx, controller, raw, state, rawMsg);
      } catch (err) {
        ctx.logger.warn(
          "remote",
          "remote.signal_error",
          `Signal message handler error: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
    async close(ws: { raw: unknown }) {
      const raw = ws.raw as unknown as RemoteSignalSocketLike;
      const state = connStates.get(raw);
      if (state) state.closed = true;
      clearConnAuthTimer(state);
      if (state?.authenticated && state.remoteSessionId) {
        await controller.handleSignalDisconnect(state.remoteSessionId, raw);
      }
      connStates.delete(raw);
    },
  };
}

/**
 * Mounts `/api/remote/*` REST endpoints and `WS /api/remote/signal` (cookie-authed + 3s first-frame ticket).
 */
export function createRemoteRoutes(ctx: RemoteRouteContext) {
  const controller = resolveOrCreateController(ctx);
  const upgradeMeta = new WeakMap<Request, RemoteWsUpgradeMeta>();
  const connStates = new WeakMap<RemoteSignalSocketLike, RemoteWsConnState>();

  return new Elysia({ prefix: "/api" })
    .get("/remote/sessions", ({ request, server, set }) => {
      const authRes = authenticateRemoteRoute(ctx, request, server, set);
      if (!authRes.ok) return authRes.response;
      return {
        ok: true as const,
        sessions: controller.listSessions(ctx.auth.enabled ? authRes.sid : undefined),
        maxSessions: controller.maxSessions,
        gatewayConfigured: controller.gatewayConfigured,
      };
    })
    .post(
      "/remote/sessions",
      ({ body, request, server, set }) =>
        handleCreateRemoteSession(ctx, controller, body, request, server, set),
      { body: CREATE_SESSION_BODY_SCHEMA }
    )
    .post("/remote/sessions/:id/resume", ({ params, request, server, set }) =>
      handleResumeRemoteSession(ctx, controller, params.id, request, server, set)
    )
    .delete("/remote/sessions/:id", ({ params, query, request, server, set }) =>
      handleDeleteRemoteSession(
        ctx,
        controller,
        params.id,
        query.lock === "1" || query.lock === "true",
        request,
        server,
        set
      )
    )
    .post("/remote/sessions/kill-all", ({ request, server, set }) =>
      handleKillAllRemoteSessions(ctx, controller, request, server, set)
    )
    .ws(
      "/remote/signal",
      buildRemoteSignalWsOptions(ctx, controller, upgradeMeta, connStates)
    );
}
