import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { Elysia, t } from "elysia";
import type { AppContext } from "../context";
import {
  checkIpRateLimit,
  extractRequestMeta,
  verifyPinOrError,
  type RouteServer,
  type RouteSetLike,
} from "./auth-helpers";

function handleSetPin(
  ctx: AppContext,
  request: Request,
  body: { pin: string },
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth, requireStepUp } = ctx;
  const { peerIp, clientIp } = extractRequestMeta(ctx, request, server);
  const authCtx = auth.authenticateRequest(request, peerIp);
  const stepErr = requireStepUp(authCtx, set);
  if (stepErr) return stepErr;
  const res = auth.setPin(body.pin, clientIp, authCtx.session?.sid.slice(0, 8));
  if (!res.ok) {
    set.status = 400;
    return res;
  }
  return { ok: true as const, pinEnabled: true, pinUpdatedAt: res.updatedAt };
}

function handleDeletePin(ctx: AppContext, request: Request, set: RouteSetLike, server: RouteServer) {
  const { auth, requireStepUp } = ctx;
  const { peerIp, clientIp } = extractRequestMeta(ctx, request, server);
  const authCtx = auth.authenticateRequest(request, peerIp);
  const stepErr = requireStepUp(authCtx, set);
  if (stepErr) return stepErr;
  auth.clearPin(clientIp, authCtx.session?.sid.slice(0, 8));
  return { ok: true as const, pinEnabled: false };
}

async function handlePasskeyRegisterOptions(
  ctx: AppContext,
  request: Request,
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth, requireStepUp } = ctx;
  const { peerIp } = extractRequestMeta(ctx, request, server);
  const authCtx = auth.authenticateRequest(request, peerIp);
  const stepErr = requireStepUp(authCtx, set);
  if (stepErr) return stepErr;
  const res = await auth.beginPasskeyRegistration(request, peerIp, authCtx.session?.sid);
  return { ok: true as const, challengeId: res.challengeId, options: res.options };
}

async function handlePasskeyRegisterVerify(
  ctx: AppContext,
  request: Request,
  body: { challengeId: string; label?: string; response: Record<string, unknown> },
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth, requireStepUp } = ctx;
  const { peerIp, clientIp } = extractRequestMeta(ctx, request, server);
  const authCtx = auth.authenticateRequest(request, peerIp);
  const stepErr = requireStepUp(authCtx, set);
  if (stepErr) return stepErr;
  const res = await auth.finishPasskeyRegistration({
    challengeId: body.challengeId,
    response: body.response as unknown as RegistrationResponseJSON,
    label: body.label ?? "Passkey",
    clientIp,
    sid: authCtx.session?.sid,
  });
  if (!res.ok) {
    set.status = 400;
    return res;
  }
  return {
    ok: true as const,
    passkey: res.passkey,
    tokenLoginAllowed: auth.isWebTokenLoginAllowed(),
  };
}

function handleDeletePasskey(
  ctx: AppContext,
  request: Request,
  id: string,
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth, requireStepUp } = ctx;
  const { peerIp, clientIp } = extractRequestMeta(ctx, request, server);
  const authCtx = auth.authenticateRequest(request, peerIp);
  const stepErr = requireStepUp(authCtx, set);
  if (stepErr) return stepErr;
  const deleted = auth.deletePasskey(id, clientIp, authCtx.session?.sid.slice(0, 8));
  if (!deleted) {
    set.status = 404;
    return { ok: false as const, error: "passkey_not_found" };
  }
  return {
    ok: true as const,
    passkeys: auth.listPasskeys(),
    tokenLoginAllowed: auth.isWebTokenLoginAllowed(),
  };
}

async function handleStepUpPasskeyOptions(
  ctx: AppContext,
  request: Request,
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth } = ctx;
  const { peerIp, clientIp } = extractRequestMeta(ctx, request, server);
  const authCtx = auth.authenticateRequest(request, peerIp);
  if (!authCtx.session) {
    set.status = 400;
    return { ok: false as const, error: "session_required" };
  }
  const rlErr = checkIpRateLimit(ctx, clientIp, set);
  if (rlErr) return rlErr;
  const res = await auth.beginPasskeyAuthentication(request, peerIp, "stepup", authCtx.session.sid);
  if (!res.ok) {
    set.status = 400;
    return res;
  }
  return { ok: true as const, challengeId: res.challengeId, options: res.options };
}

async function handleStepUpPasskeyVerify(
  ctx: AppContext,
  request: Request,
  body: { challengeId: string; response: Record<string, unknown> },
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth } = ctx;
  const { peerIp, clientIp, userAgent } = extractRequestMeta(ctx, request, server);
  const authCtx = auth.authenticateRequest(request, peerIp);
  if (!authCtx.session) {
    set.status = 400;
    return { ok: false as const, error: "session_required" };
  }
  const rlErr = checkIpRateLimit(ctx, clientIp, set);
  if (rlErr) return rlErr;
  const res = await auth.finishPasskeyAuthentication({
    challengeId: body.challengeId,
    response: body.response as unknown as AuthenticationResponseJSON,
    purpose: "stepup",
    clientIp,
    userAgent,
    sid: authCtx.session.sid,
  });
  if (!res.ok) {
    auth.recordAuthFailure(clientIp);
    set.status = 401;
    return res;
  }
  auth.clearAuthFailures(clientIp);
  return { ok: true as const, stepUpActive: true, reauthUntil: res.reauthUntil };
}

function handleStepUpToken(
  ctx: AppContext,
  request: Request,
  body: { token: string },
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth } = ctx;
  const { peerIp, clientIp } = extractRequestMeta(ctx, request, server);
  const authCtx = auth.authenticateRequest(request, peerIp);
  if (!authCtx.session) {
    set.status = 400;
    return { ok: false as const, error: "session_required" };
  }
  const rlErr = checkIpRateLimit(ctx, clientIp, set);
  if (rlErr) return rlErr;
  if (!auth.verifyMasterToken(body.token)) {
    auth.recordAuthFailure(clientIp);
    auth.audit.record({
      kind: "stepup_token",
      ok: false,
      clientIp,
      sidPrefix: authCtx.session.sid.slice(0, 8),
    });
    const nextRlErr = checkIpRateLimit(ctx, clientIp, set);
    if (nextRlErr) return nextRlErr;
    set.status = 401;
    return { ok: false as const, error: "invalid_token" };
  }
  auth.clearAuthFailures(clientIp);
  const until = auth.grantSessionStepUp(authCtx.session.sid);
  auth.audit.record({
    kind: "stepup_token",
    ok: true,
    clientIp,
    sidPrefix: authCtx.session.sid.slice(0, 8),
  });
  return { ok: true as const, stepUpActive: true, reauthUntil: until ?? undefined };
}

function handleStepUpPin(
  ctx: AppContext,
  request: Request,
  body: { pin: string },
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth } = ctx;
  const { peerIp, clientIp } = extractRequestMeta(ctx, request, server);
  const authCtx = auth.authenticateRequest(request, peerIp);
  if (!authCtx.session) {
    set.status = 400;
    return { ok: false as const, error: "session_required" };
  }
  if (!auth.hasPin()) {
    set.status = 400;
    return { ok: false as const, error: "pin_not_configured" };
  }
  const sidPrefix = authCtx.session.sid.slice(0, 8);
  const pinErr = verifyPinOrError(ctx, clientIp, body.pin, set, "stepup_pin", sidPrefix);
  if (pinErr) return pinErr;
  const until = auth.grantSessionStepUp(authCtx.session.sid);
  auth.audit.record({ kind: "stepup_pin", ok: true, clientIp, sidPrefix });
  return { ok: true as const, stepUpActive: true, reauthUntil: until ?? undefined };
}

function handleRevokeSession(
  ctx: AppContext,
  request: Request,
  sid: string,
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth, realtimeHub, requireStepUp, applySetCookies, buildLogoutCookies } = ctx;
  const { peerIp, clientIp } = extractRequestMeta(ctx, request, server);
  const authCtx = auth.authenticateRequest(request, peerIp);
  const isSelf = Boolean(authCtx.session && authCtx.session.sid === sid);
  if (!isSelf) {
    const stepErr = requireStepUp(authCtx, set);
    if (stepErr) return stepErr;
  }
  const ok = auth.revokeSession(sid);
  if (!ok) {
    set.status = 404;
    return { ok: false as const, error: "session_not_found" };
  }
  realtimeHub.closeBySid(sid, "session_revoked");
  void ctx.remoteController.killBySid(sid, "session_revoked");
  auth.audit.record({ kind: "session_revoke", ok: true, clientIp, sidPrefix: sid.slice(0, 8) });
  if (isSelf) {
    applySetCookies(set.headers, buildLogoutCookies(request, peerIp));
  }
  return { ok: true as const, sessions: auth.listSessions(authCtx.session?.sid) };
}

function handleLogout(ctx: AppContext, request: Request, set: RouteSetLike, server: RouteServer) {
  const { auth, realtimeHub, applySetCookies, buildLogoutCookies } = ctx;
  const { peerIp, clientIp } = extractRequestMeta(ctx, request, server);
  const authCtx = auth.authenticateRequest(request, peerIp);
  if (authCtx.session) {
    auth.revokeSession(authCtx.session.sid);
    realtimeHub.closeBySid(authCtx.session.sid, "session_revoked");
    void ctx.remoteController.killBySid(authCtx.session.sid, "logout");
    auth.audit.record({
      kind: "logout",
      ok: true,
      clientIp,
      sidPrefix: authCtx.session.sid.slice(0, 8),
    });
  }
  applySetCookies(set.headers, buildLogoutCookies(request, peerIp));
  return { ok: true as const, authenticated: false };
}

function handleLogoutOthers(
  ctx: AppContext,
  request: Request,
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth, realtimeHub, requireStepUp } = ctx;
  const { peerIp, clientIp } = extractRequestMeta(ctx, request, server);
  const authCtx = auth.authenticateRequest(request, peerIp);
  if (!authCtx.session) {
    set.status = 400;
    return { ok: false as const, error: "session_required" };
  }
  const stepErr = requireStepUp(authCtx, set);
  if (stepErr) return stepErr;
  const revoked = auth.revokeOtherSessions(authCtx.session.sid);
  realtimeHub.closeExceptSid(authCtx.session.sid, "session_revoked");
  void ctx.remoteController.killExceptSid(authCtx.session.sid, "logout_others");
  auth.audit.record({
    kind: "logout_others",
    ok: true,
    clientIp,
    sidPrefix: authCtx.session.sid.slice(0, 8),
    detail: `revoked=${revoked}`,
  });
  return { ok: true as const, revoked, sessions: auth.listSessions(authCtx.session.sid) };
}

function handleLogoutAll(
  ctx: AppContext,
  request: Request,
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth, realtimeHub, requireStepUp, applySetCookies, buildLogoutCookies } = ctx;
  const { peerIp, clientIp } = extractRequestMeta(ctx, request, server);
  const authCtx = auth.authenticateRequest(request, peerIp);
  const stepErr = requireStepUp(authCtx, set);
  if (stepErr) return stepErr;
  const revoked = auth.revokeAllSessions();
  realtimeHub.closeAllSessions("session_revoked");
  void ctx.remoteController.killAll("logout_all");
  auth.audit.record({
    kind: "logout_all",
    ok: true,
    clientIp,
    sidPrefix: authCtx.session?.sid.slice(0, 8),
    detail: `revoked=${revoked}`,
  });
  applySetCookies(set.headers, buildLogoutCookies(request, peerIp));
  return { ok: true as const, authenticated: false, revoked };
}

function handleTokenRotate(
  ctx: AppContext,
  request: Request,
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth, realtimeHub, requireStepUp } = ctx;
  const { peerIp, clientIp } = extractRequestMeta(ctx, request, server);
  const authCtx = auth.authenticateRequest(request, peerIp);
  const stepErr = requireStepUp(authCtx, set);
  if (stepErr) return stepErr;
  auth.rotateToken(clientIp, authCtx.session?.sid.slice(0, 8));
  const revokedTokenSids = auth.revokeSessionsByMethod("token", authCtx.session?.sid);
  for (const sid of revokedTokenSids) {
    realtimeHub.closeBySid(sid, "token_rotated");
    void ctx.remoteController.killBySid(sid, "token_rotated");
  }
  realtimeHub.closeBearerClients("token_rotated");
  void ctx.remoteController.killBearerSessions("token_rotated");
  return {
    ok: true as const,
    rotated: true,
    revokedTokenSessions: revokedTokenSids.length,
    ...(auth.isTokenEnvOverridden() ? { envOverrideWarning: true } : {}),
  };
}

const SET_PIN_BODY = t.Object({ pin: t.String({ minLength: 6, maxLength: 8 }) }, { additionalProperties: false });
const PASSKEY_REG_BODY = t.Object(
  {
    challengeId: t.String({ minLength: 8, maxLength: 128 }),
    label: t.Optional(t.String({ maxLength: 64 })),
    response: t.Record(t.String(), t.Any()),
  },
  { additionalProperties: false }
);
const STEP_UP_PASSKEY_BODY = t.Object(
  { challengeId: t.String({ minLength: 8, maxLength: 128 }), response: t.Record(t.String(), t.Any()) },
  { additionalProperties: false }
);
const STEP_UP_TOKEN_BODY = t.Object(
  { token: t.String({ minLength: 1, maxLength: 512 }) },
  { additionalProperties: false }
);
const STEP_UP_PIN_BODY = t.Object(
  { pin: t.String({ minLength: 1, maxLength: 32 }) },
  { additionalProperties: false }
);

export function createAuthManageRoutes(ctx: AppContext) {
  const { auth } = ctx;

  return new Elysia({ prefix: "/api" })
    .get("/auth/passkeys", () => ({
      ok: true as const,
      passkeys: auth.listPasskeys(),
      tokenLoginAllowed: auth.isWebTokenLoginAllowed(),
      pinEnabled: auth.hasPin(),
      pinUpdatedAt: auth.getPinUpdatedAt(),
    }))
    .put("/auth/pin", ({ request, body, set, server }) => handleSetPin(ctx, request, body, set, server), {
      body: SET_PIN_BODY,
    })
    .delete("/auth/pin", ({ request, set, server }) => handleDeletePin(ctx, request, set, server))
    .post("/auth/passkeys/register/options", ({ request, set, server }) =>
      handlePasskeyRegisterOptions(ctx, request, set, server)
    )
    .post(
      "/auth/passkeys/register/verify",
      ({ request, body, set, server }) => handlePasskeyRegisterVerify(ctx, request, body, set, server),
      { body: PASSKEY_REG_BODY }
    )
    .delete("/auth/passkeys/:id", ({ request, params, set, server }) =>
      handleDeletePasskey(ctx, request, params.id, set, server)
    )
    .post("/auth/step-up/passkey/options", ({ request, set, server }) =>
      handleStepUpPasskeyOptions(ctx, request, set, server)
    )
    .post(
      "/auth/step-up/passkey/verify",
      ({ request, body, set, server }) => handleStepUpPasskeyVerify(ctx, request, body, set, server),
      { body: STEP_UP_PASSKEY_BODY }
    )
    .post("/auth/step-up/token", ({ request, body, set, server }) => handleStepUpToken(ctx, request, body, set, server), {
      body: STEP_UP_TOKEN_BODY,
    })
    .post("/auth/step-up/pin", ({ request, body, set, server }) => handleStepUpPin(ctx, request, body, set, server), {
      body: STEP_UP_PIN_BODY,
    })
    .get("/auth/sessions", ({ request, server }) => {
      const { peerIp } = extractRequestMeta(ctx, request, server);
      const authCtx = auth.authenticateRequest(request, peerIp);
      return { ok: true as const, sessions: auth.listSessions(authCtx.session?.sid) };
    })
    .delete("/auth/sessions/:sid", ({ request, params, set, server }) =>
      handleRevokeSession(ctx, request, params.sid, set, server)
    )
    .post("/auth/logout", ({ request, set, server }) => handleLogout(ctx, request, set, server))
    .post("/auth/logout-others", ({ request, set, server }) => handleLogoutOthers(ctx, request, set, server))
    .post("/auth/logout-all", ({ request, set, server }) => handleLogoutAll(ctx, request, set, server))
    .post("/auth/token/rotate", ({ request, set, server }) => handleTokenRotate(ctx, request, set, server))
    .get("/auth/audit", () => ({ ok: true as const, events: auth.audit.recent(40) }));
}
