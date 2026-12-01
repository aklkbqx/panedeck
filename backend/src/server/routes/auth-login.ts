import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { Elysia, t } from "elysia";
import { isLoopbackIp, isPrivateLanIp } from "../../auth";
import { APP_VERSION } from "../../config";
import type { AppContext } from "../context";
import {
  checkIpRateLimit,
  extractCsrfCookie,
  extractRequestMeta,
  rateLimitResponse,
  verifyPinOrError,
  type RouteServer,
  type RouteSetLike,
} from "./auth-helpers";

function resolveStatusContext(ctx: AppContext, request: Request, server: RouteServer) {
  const { auth, store } = ctx;
  const meta = extractRequestMeta(ctx, request, server);
  const cfg = store.read();
  const autoUnlockScope = auth.resolveAutoUnlockScope(request, meta.peerIp, {
    securityTier: cfg.securityTier,
    ...cfg.authAccess,
  });
  const isLocalOrLanViewer =
    Boolean(autoUnlockScope) ||
    (Boolean(meta.peerIp) &&
      (isLoopbackIp(meta.clientIp) || isPrivateLanIp(meta.clientIp)) &&
      !request.headers.get("cf-connecting-ip") &&
      !request.headers.get("cf-ray"));
  return {
    ...meta,
    autoUnlockScope,
    pinUpdatedAt: auth.getPinUpdatedAt(),
    baseFields: {
      ok: true as const,
      service: "panedeck",
      version: APP_VERSION,
      securityTier: cfg.securityTier,
      authRequired: auth.enabled,
      passkeysEnrolled: auth.hasPasskeys(),
      passkeyCount: auth.listPasskeys().length,
      tokenLoginAllowed: auth.isWebTokenLoginAllowed(),
      pinEnabled: auth.hasPin(),
      publicHttpsUrl:
        isLocalOrLanViewer && cfg.publicHost.startsWith("https://") ? cfg.publicHost : undefined,
      pairingEnabled: true,
      autoUnlockScope,
    },
  };
}

function handleAuthStatus(
  ctx: AppContext,
  request: Request,
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth, applySetCookies } = ctx;
  const s = resolveStatusContext(ctx, request, server);
  const rl = auth.checkRateLimit(s.clientIp);
  const authCtx = auth.authenticateRequest(request, s.peerIp);
  const manualLocked = auth.hasManualLockCookie(request, s.peerIp);

  if (!authCtx.authenticated && auth.enabled && s.autoUnlockScope && !manualLocked) {
    const issued = auth.issueSession({
      authMethod: s.autoUnlockScope === "localhost" ? "local" : "lan",
      clientIp: s.clientIp,
      userAgent: s.userAgent,
      secure: s.secure,
      grantInitialStepUp: s.autoUnlockScope === "localhost",
    });
    applySetCookies(set.headers, issued.setCookies);
    auth.audit.record({
      kind: "auto_unlock",
      ok: true,
      clientIp: s.clientIp,
      sidPrefix: issued.session.sid.slice(0, 8),
      deviceLabel: issued.session.deviceLabel,
      detail: s.autoUnlockScope,
    });
    const stepped = auth.isSessionSteppedUp(issued.session);
    return {
      ...s.baseFields,
      authenticated: true,
      pinUpdatedAt: s.pinUpdatedAt,
      autoUnlockEligible: true,
      stepUpActive: stepped,
      reauthUntil: stepped ? issued.session.reauthUntil : undefined,
      currentSid: issued.session.sid,
      authMethod: issued.session.authMethod,
      csrfToken: issued.csrfToken,
      rateLimited: false,
      retryAfterSec: 0,
    };
  }

  if (!authCtx.authenticated) {
    return {
      ...s.baseFields,
      authenticated: false,
      autoUnlockEligible: Boolean(s.autoUnlockScope),
      rateLimited: !rl.allowed,
      retryAfterSec: rl.retryAfterSec,
    };
  }

  const stepped = auth.isSessionSteppedUp(authCtx.session);
  return {
    ...s.baseFields,
    authenticated: true,
    pinUpdatedAt: s.pinUpdatedAt,
    autoUnlockEligible: Boolean(s.autoUnlockScope),
    stepUpActive: stepped,
    reauthUntil: stepped ? authCtx.session?.reauthUntil : undefined,
    currentSid: authCtx.session?.sid,
    authMethod: authCtx.session?.authMethod ?? (authCtx.viaBearer ? "token" : undefined),
    csrfToken: extractCsrfCookie(request, auth.csrfCookieName(s.secure)),
    rateLimited: false,
    retryAfterSec: 0,
  };
}

function handleLocalUnlock(
  ctx: AppContext,
  request: Request,
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth, store, applySetCookies } = ctx;
  const { peerIp, clientIp, secure, userAgent } = extractRequestMeta(ctx, request, server);
  const cfg = store.read();
  const scope = auth.resolveAutoUnlockScope(request, peerIp, {
    securityTier: cfg.securityTier,
    ...cfg.authAccess,
  });
  if (!scope) {
    auth.audit.record({ kind: "local_unlock", ok: false, clientIp, detail: "not_allowed" });
    set.status = 403;
    return { ok: false as const, error: "local_unlock_not_allowed" };
  }
  const issued = auth.issueSession({
    authMethod: scope === "localhost" ? "local" : "lan",
    clientIp,
    userAgent,
    secure,
    grantInitialStepUp: scope === "localhost",
  });
  applySetCookies(set.headers, issued.setCookies);
  auth.audit.record({
    kind: "local_unlock",
    ok: true,
    clientIp,
    sidPrefix: issued.session.sid.slice(0, 8),
    deviceLabel: issued.session.deviceLabel,
    detail: scope,
  });
  const stepped = auth.isSessionSteppedUp(issued.session);
  return {
    ok: true as const,
    authenticated: true,
    authMethod: issued.session.authMethod,
    csrfToken: issued.csrfToken,
    stepUpActive: stepped,
    reauthUntil: stepped ? issued.session.reauthUntil : undefined,
  };
}

function handlePinLogin(
  ctx: AppContext,
  request: Request,
  body: { pin: string; deviceLabel?: string },
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth, applySetCookies } = ctx;
  const { clientIp, secure, userAgent } = extractRequestMeta(ctx, request, server);
  if (!auth.hasPin()) {
    set.status = 403;
    return { ok: false as const, error: "pin_not_configured" };
  }
  const pinErr = verifyPinOrError(ctx, clientIp, body.pin, set, "pin_login");
  if (pinErr) return pinErr;

  const issued = auth.issueSession({
    authMethod: "pin",
    clientIp,
    userAgent,
    secure,
    deviceLabel: body.deviceLabel,
    grantInitialStepUp: true,
  });
  applySetCookies(set.headers, issued.setCookies);
  auth.audit.record({
    kind: "pin_login",
    ok: true,
    clientIp,
    sidPrefix: issued.session.sid.slice(0, 8),
    deviceLabel: issued.session.deviceLabel,
  });
  return {
    ok: true as const,
    authenticated: true,
    csrfToken: issued.csrfToken,
    stepUpActive: true,
    reauthUntil: issued.session.reauthUntil,
    promptPasskeyEnroll: !auth.hasPasskeys(),
  };
}

function handleTokenLogin(
  ctx: AppContext,
  request: Request,
  body: { token: string },
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth, applySetCookies } = ctx;
  const { clientIp, secure, userAgent } = extractRequestMeta(ctx, request, server);
  if (!auth.isWebTokenLoginAllowed()) {
    auth.audit.record({
      kind: "token_login_blocked",
      ok: false,
      clientIp,
      detail: "passkey_only_policy",
    });
    set.status = 403;
    return { ok: false as const, error: "token_login_disabled_use_passkey" };
  }
  const rlErr = checkIpRateLimit(ctx, clientIp, set);
  if (rlErr) return rlErr;

  const candidate = (body.token ?? "").trim();
  if (!candidate || !auth.verifyMasterToken(candidate)) {
    auth.recordAuthFailure(clientIp);
    auth.audit.record({ kind: "token_login", ok: false, clientIp });
    const nextRlErr = checkIpRateLimit(ctx, clientIp, set);
    if (nextRlErr) return nextRlErr;
    set.status = 401;
    return { ok: false as const, error: "invalid_token" };
  }
  auth.clearAuthFailures(clientIp);
  const issued = auth.issueSession({
    authMethod: "token",
    clientIp,
    userAgent,
    secure,
    grantInitialStepUp: true,
  });
  applySetCookies(set.headers, issued.setCookies);
  auth.audit.record({
    kind: "token_login",
    ok: true,
    clientIp,
    sidPrefix: issued.session.sid.slice(0, 8),
    deviceLabel: issued.session.deviceLabel,
  });
  return {
    ok: true as const,
    authenticated: true,
    csrfToken: issued.csrfToken,
    stepUpActive: true,
    reauthUntil: issued.session.reauthUntil,
  };
}

function handlePairIssue(ctx: AppContext, request: Request, set: RouteSetLike, server: RouteServer) {
  const { auth, requireStepUp } = ctx;
  const { peerIp, clientIp } = extractRequestMeta(ctx, request, server);
  const authCtx = auth.authenticateRequest(request, peerIp);
  const stepErr = requireStepUp(authCtx, set);
  if (stepErr) return stepErr;
  const pair = auth.createPairingCode();
  auth.audit.record({
    kind: "pair_issue",
    ok: true,
    clientIp,
    sidPrefix: authCtx.session?.sid.slice(0, 8),
  });
  return {
    ok: true as const,
    code: pair.code,
    formatted: pair.formatted,
    expiresAt: pair.expiresAt,
    ttlSeconds: pair.ttlSeconds,
  };
}

function handlePairExchange(
  ctx: AppContext,
  request: Request,
  body: { code: string; deviceLabel?: string },
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth, applySetCookies } = ctx;
  const { clientIp, secure, userAgent } = extractRequestMeta(ctx, request, server);
  const rl = auth.checkRateLimit(clientIp);
  const gl = auth.checkGlobalPairLimit();
  if (!rl.allowed || !gl.allowed) {
    return rateLimitResponse(set, Math.max(rl.retryAfterSec, gl.retryAfterSec, 1));
  }
  if (!auth.consumePairingCode(body.code)) {
    auth.recordAuthFailure(clientIp);
    auth.recordGlobalPairFailure();
    auth.audit.record({ kind: "pair_exchange", ok: false, clientIp });
    set.status = 401;
    return { ok: false as const, error: "invalid_or_expired_pair_code" };
  }
  auth.clearAuthFailures(clientIp);
  const issued = auth.issueSession({
    authMethod: "pair",
    clientIp,
    userAgent,
    secure,
    deviceLabel: body.deviceLabel,
    grantInitialStepUp: true,
  });
  applySetCookies(set.headers, issued.setCookies);
  auth.audit.record({
    kind: "pair_exchange",
    ok: true,
    clientIp,
    sidPrefix: issued.session.sid.slice(0, 8),
    deviceLabel: issued.session.deviceLabel,
  });
  return {
    ok: true as const,
    authenticated: true,
    csrfToken: issued.csrfToken,
    stepUpActive: true,
    reauthUntil: issued.session.reauthUntil,
    promptPasskeyEnroll: !auth.hasPasskeys(),
  };
}

function handleTicketIssue(
  ctx: AppContext,
  request: Request,
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth, requireStepUp } = ctx;
  const { peerIp, clientIp } = extractRequestMeta(ctx, request, server);
  const authCtx = auth.authenticateRequest(request, peerIp);
  const stepErr = requireStepUp(authCtx, set);
  if (stepErr) return stepErr;
  const tk = auth.createLaunchTicket();
  auth.audit.record({
    kind: "ticket_issue",
    ok: true,
    clientIp,
    sidPrefix: authCtx.session?.sid.slice(0, 8),
  });
  return { ok: true as const, ...tk };
}

function handleTicketExchange(
  ctx: AppContext,
  request: Request,
  body: { ticket: string },
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth, applySetCookies } = ctx;
  const { clientIp, secure, userAgent } = extractRequestMeta(ctx, request, server);
  const rlErr = checkIpRateLimit(ctx, clientIp, set);
  if (rlErr) return rlErr;

  if (!auth.consumeLaunchTicket(body.ticket)) {
    auth.recordAuthFailure(clientIp);
    auth.audit.record({ kind: "ticket_exchange", ok: false, clientIp });
    set.status = 401;
    return { ok: false as const, error: "invalid_or_expired_ticket" };
  }
  auth.clearAuthFailures(clientIp);
  const issued = auth.issueSession({
    authMethod: "ticket",
    clientIp,
    userAgent,
    secure,
    grantInitialStepUp: true,
  });
  applySetCookies(set.headers, issued.setCookies);
  auth.audit.record({
    kind: "ticket_exchange",
    ok: true,
    clientIp,
    sidPrefix: issued.session.sid.slice(0, 8),
  });
  return { ok: true as const, authenticated: true, csrfToken: issued.csrfToken };
}

async function handlePasskeyLoginOptions(
  ctx: AppContext,
  request: Request,
  set: RouteSetLike,
  server: RouteServer
) {
  const { peerIp, clientIp } = extractRequestMeta(ctx, request, server);
  const rlErr = checkIpRateLimit(ctx, clientIp, set);
  if (rlErr) return rlErr;
  const res = await ctx.auth.beginPasskeyAuthentication(request, peerIp, "login");
  if (!res.ok) {
    set.status = 400;
    return res;
  }
  return { ok: true as const, challengeId: res.challengeId, options: res.options };
}

async function handlePasskeyLoginVerify(
  ctx: AppContext,
  request: Request,
  body: { challengeId: string; response: Record<string, unknown> },
  set: RouteSetLike,
  server: RouteServer
) {
  const { auth, applySetCookies } = ctx;
  const { clientIp, secure, userAgent } = extractRequestMeta(ctx, request, server);
  const rlErr = checkIpRateLimit(ctx, clientIp, set);
  if (rlErr) return rlErr;

  const res = await auth.finishPasskeyAuthentication({
    challengeId: body.challengeId,
    response: body.response as unknown as AuthenticationResponseJSON,
    purpose: "login",
    clientIp,
    userAgent,
  });
  if (!res.ok) {
    auth.recordAuthFailure(clientIp);
    set.status = 401;
    return res;
  }
  auth.clearAuthFailures(clientIp);
  const issued = auth.issueSession({
    authMethod: "passkey",
    passkeyId: res.passkeyId,
    clientIp,
    userAgent,
    secure,
    grantInitialStepUp: true,
  });
  applySetCookies(set.headers, issued.setCookies);
  return {
    ok: true as const,
    authenticated: true,
    csrfToken: issued.csrfToken,
    stepUpActive: true,
    reauthUntil: issued.session.reauthUntil,
  };
}

const PIN_LOGIN_BODY = t.Object(
  { pin: t.String({ minLength: 1, maxLength: 32 }), deviceLabel: t.Optional(t.String({ maxLength: 64 })) },
  { additionalProperties: false }
);
const TOKEN_LOGIN_BODY = t.Object(
  { token: t.String({ minLength: 1, maxLength: 512 }) },
  { additionalProperties: false }
);
const PAIR_EXCHANGE_BODY = t.Object(
  { code: t.String({ minLength: 1, maxLength: 64 }), deviceLabel: t.Optional(t.String({ maxLength: 64 })) },
  { additionalProperties: false }
);
const TICKET_EXCHANGE_BODY = t.Object(
  { ticket: t.String({ minLength: 16, maxLength: 128 }) },
  { additionalProperties: false }
);
const PASSKEY_VERIFY_BODY = t.Object(
  { challengeId: t.String({ minLength: 8, maxLength: 128 }), response: t.Record(t.String(), t.Any()) },
  { additionalProperties: false }
);

export function createAuthLoginRoutes(ctx: AppContext) {
  return new Elysia({ prefix: "/api" })
    .get("/auth/status", ({ request, set, server }) => handleAuthStatus(ctx, request, set, server))
    .post("/auth/local-unlock", ({ request, set, server }) => handleLocalUnlock(ctx, request, set, server))
    .post("/auth/pin/login", ({ request, body, set, server }) => handlePinLogin(ctx, request, body, set, server), {
      body: PIN_LOGIN_BODY,
    })
    .post("/auth/login", ({ request, body, set, server }) => handleTokenLogin(ctx, request, body, set, server), {
      body: TOKEN_LOGIN_BODY,
    })
    .post("/auth/pair", ({ request, set, server }) => handlePairIssue(ctx, request, set, server))
    .post(
      "/auth/pair/exchange",
      ({ request, body, set, server }) => handlePairExchange(ctx, request, body, set, server),
      { body: PAIR_EXCHANGE_BODY }
    )
    .post("/auth/ticket", ({ request, set, server }) => handleTicketIssue(ctx, request, set, server))
    .post(
      "/auth/ticket/exchange",
      ({ request, body, set, server }) => handleTicketExchange(ctx, request, body, set, server),
      { body: TICKET_EXCHANGE_BODY }
    )
    .post("/auth/passkey/login/options", ({ request, set, server }) =>
      handlePasskeyLoginOptions(ctx, request, set, server)
    )
    .post(
      "/auth/passkey/login/verify",
      ({ request, body, set, server }) => handlePasskeyLoginVerify(ctx, request, body, set, server),
      { body: PASSKEY_VERIFY_BODY }
    );
}
