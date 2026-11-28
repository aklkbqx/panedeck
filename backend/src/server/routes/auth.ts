import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { Elysia, t } from "elysia";
import { isLoopbackIp, isPrivateLanIp } from "../../auth";
import { APP_VERSION } from "../../config";
import type { AppContext } from "../context";

export function createAuthRoutes(ctx: AppContext) {
  const { auth, store, resolvePeerIp, applySetCookies, requireStepUp, buildLogoutCookies } = ctx;

  return new Elysia({ prefix: "/api" })
    .get("/auth/status", ({ request, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      const clientIp = auth.extractClientIp(request, peerIp);
      const rl = auth.checkRateLimit(clientIp);
      let authCtx = auth.authenticateRequest(request, peerIp);
      const cfg = store.read();
      const autoUnlockScope = auth.resolveAutoUnlockScope(request, peerIp, {
        securityTier: cfg.securityTier,
        ...cfg.authAccess,
      });
      const manualLocked = auth.hasManualLockCookie(request, peerIp);
      const secure = auth.isHttpsRequest(request, peerIp);
      const isLocalOrLanViewer =
        Boolean(autoUnlockScope) ||
        (Boolean(peerIp) &&
          (isLoopbackIp(clientIp) || isPrivateLanIp(clientIp)) &&
          !request.headers.get("cf-connecting-ip") &&
          !request.headers.get("cf-ray"));
      const publicHttpsUrl =
        isLocalOrLanViewer && cfg.publicHost.startsWith("https://")
          ? cfg.publicHost
          : undefined;
      const pinEnabled = auth.hasPin();
      const pinUpdatedAt = auth.getPinUpdatedAt();

      if (!authCtx.authenticated && auth.enabled && autoUnlockScope && !manualLocked) {
        const issued = auth.issueSession({
          authMethod: autoUnlockScope === "localhost" ? "local" : "lan",
          clientIp,
          userAgent: request.headers.get("user-agent"),
          secure,
          grantInitialStepUp: autoUnlockScope === "localhost",
        });
        applySetCookies(set.headers, issued.setCookies);
        auth.audit.record({
          kind: "auto_unlock",
          ok: true,
          clientIp,
          sidPrefix: issued.session.sid.slice(0, 8),
          deviceLabel: issued.session.deviceLabel,
          detail: autoUnlockScope,
        });
        authCtx = {
          authenticated: true,
          viaBearer: false,
          rateLimited: false,
          session: issued.session,
        };
        return {
          ok: true as const,
          service: "panedeck",
          version: APP_VERSION,
          securityTier: cfg.securityTier,
          authRequired: auth.enabled,
          authenticated: true,
          passkeysEnrolled: auth.hasPasskeys(),
          passkeyCount: auth.listPasskeys().length,
          tokenLoginAllowed: auth.isWebTokenLoginAllowed(),
          pinEnabled,
          pinUpdatedAt,
          autoUnlockEligible: true,
          autoUnlockScope,
          publicHttpsUrl,
          pairingEnabled: true,
          stepUpActive: auth.isSessionSteppedUp(issued.session),
          reauthUntil: auth.isSessionSteppedUp(issued.session)
            ? issued.session.reauthUntil
            : undefined,
          currentSid: issued.session.sid,
          authMethod: issued.session.authMethod,
          csrfToken: issued.csrfToken,
          rateLimited: false,
          retryAfterSec: 0,
        };
      }

      if (!authCtx.authenticated) {
        return {
          ok: true as const,
          service: "panedeck",
          version: APP_VERSION,
          securityTier: cfg.securityTier,
          authRequired: auth.enabled,
          authenticated: false,
          passkeysEnrolled: auth.hasPasskeys(),
          passkeyCount: auth.listPasskeys().length,
          tokenLoginAllowed: auth.isWebTokenLoginAllowed(),
          pinEnabled,
          autoUnlockEligible: Boolean(autoUnlockScope),
          autoUnlockScope,
          publicHttpsUrl,
          pairingEnabled: true,
          rateLimited: !rl.allowed,
          retryAfterSec: rl.retryAfterSec,
        };
      }

      const csrfName = auth.csrfCookieName(secure);
      const cookieHdr = request.headers.get("cookie") ?? "";
      let csrfToken = "";
      for (const part of cookieHdr.split(";")) {
        const eq = part.indexOf("=");
        if (eq > 0 && part.slice(0, eq).trim() === csrfName) {
          try {
            csrfToken = decodeURIComponent(part.slice(eq + 1).trim());
          } catch {
            csrfToken = part.slice(eq + 1).trim();
          }
          break;
        }
      }
      return {
        ok: true as const,
        service: "panedeck",
        version: APP_VERSION,
        securityTier: cfg.securityTier,
        authRequired: auth.enabled,
        authenticated: true,
        passkeysEnrolled: auth.hasPasskeys(),
        passkeyCount: auth.listPasskeys().length,
        tokenLoginAllowed: auth.isWebTokenLoginAllowed(),
        pinEnabled,
        pinUpdatedAt,
        autoUnlockEligible: Boolean(autoUnlockScope),
        autoUnlockScope,
        publicHttpsUrl,
        pairingEnabled: true,
        stepUpActive: auth.isSessionSteppedUp(authCtx.session),
        reauthUntil: auth.isSessionSteppedUp(authCtx.session)
          ? authCtx.session?.reauthUntil
          : undefined,
        currentSid: authCtx.session?.sid,
        authMethod: authCtx.session?.authMethod ?? (authCtx.viaBearer ? "token" : undefined),
        csrfToken,
        rateLimited: false,
        retryAfterSec: 0,
      };
    })
    .post("/auth/local-unlock", ({ request, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      const clientIp = auth.extractClientIp(request, peerIp);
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
        userAgent: request.headers.get("user-agent"),
        secure: auth.isHttpsRequest(request, peerIp),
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
      return {
        ok: true as const,
        authenticated: true,
        authMethod: issued.session.authMethod,
        csrfToken: issued.csrfToken,
        stepUpActive: auth.isSessionSteppedUp(issued.session),
        reauthUntil: auth.isSessionSteppedUp(issued.session)
          ? issued.session.reauthUntil
          : undefined,
      };
    })
    .post(
      "/auth/pin/login",
      ({ request, body, set, server }) => {
        const peerIp = resolvePeerIp(request, server);
        const clientIp = auth.extractClientIp(request, peerIp);
        if (!auth.hasPin()) {
          set.status = 403;
          return { ok: false as const, error: "pin_not_configured" };
        }
        const pinRl = auth.checkPinRateLimit(clientIp);
        const ipRl = auth.checkRateLimit(clientIp);
        if (!pinRl.allowed || !ipRl.allowed) {
          const retry = Math.max(pinRl.retryAfterSec, ipRl.retryAfterSec, 1);
          set.status = 429;
          set.headers["Retry-After"] = String(retry);
          return { ok: false as const, error: "rate_limited", retryAfterSec: retry };
        }
        if (!auth.verifyPin(body.pin)) {
          auth.recordPinFailure(clientIp);
          auth.recordAuthFailure(clientIp);
          auth.audit.record({ kind: "pin_login", ok: false, clientIp });
          const nextPinRl = auth.checkPinRateLimit(clientIp);
          const nextIpRl = auth.checkRateLimit(clientIp);
          if (!nextPinRl.allowed || !nextIpRl.allowed) {
            const retry = Math.max(nextPinRl.retryAfterSec, nextIpRl.retryAfterSec, 1);
            set.status = 429;
            set.headers["Retry-After"] = String(retry);
            return { ok: false as const, error: "rate_limited", retryAfterSec: retry };
          }
          set.status = 401;
          return { ok: false as const, error: "invalid_pin" };
        }
        auth.clearPinFailures(clientIp);
        auth.clearAuthFailures(clientIp);
        const issued = auth.issueSession({
          authMethod: "pin",
          clientIp,
          userAgent: request.headers.get("user-agent"),
          secure: auth.isHttpsRequest(request, peerIp),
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
      },
      {
        body: t.Object(
          {
            pin: t.String({ minLength: 1, maxLength: 32 }),
            deviceLabel: t.Optional(t.String({ maxLength: 64 })),
          },
          { additionalProperties: false }
        ),
      }
    )
    .post(
      "/auth/login",
      ({ request, body, set, server }) => {
        const peerIp = resolvePeerIp(request, server);
        const clientIp = auth.extractClientIp(request, peerIp);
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
        const rl = auth.checkRateLimit(clientIp);
        if (!rl.allowed) {
          set.status = 429;
          set.headers["Retry-After"] = String(rl.retryAfterSec);
          return { ok: false as const, error: "rate_limited", retryAfterSec: rl.retryAfterSec };
        }
        const candidate = (body.token ?? "").trim();
        if (!candidate || !auth.verifyMasterToken(candidate)) {
          auth.recordAuthFailure(clientIp);
          auth.audit.record({ kind: "token_login", ok: false, clientIp });
          const nextRl = auth.checkRateLimit(clientIp);
          if (!nextRl.allowed) {
            set.status = 429;
            set.headers["Retry-After"] = String(nextRl.retryAfterSec);
            return {
              ok: false as const,
              error: "rate_limited",
              retryAfterSec: nextRl.retryAfterSec,
            };
          }
          set.status = 401;
          return { ok: false as const, error: "invalid_token" };
        }
        auth.clearAuthFailures(clientIp);
        const issued = auth.issueSession({
          authMethod: "token",
          clientIp,
          userAgent: request.headers.get("user-agent"),
          secure: auth.isHttpsRequest(request, peerIp),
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
      },
      {
        body: t.Object(
          {
            token: t.String({ minLength: 1, maxLength: 512 }),
          },
          { additionalProperties: false }
        ),
      }
    )
    .post("/auth/pair", ({ request, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      const clientIp = auth.extractClientIp(request, peerIp);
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
    })
    .post(
      "/auth/pair/exchange",
      ({ request, body, set, server }) => {
        const peerIp = resolvePeerIp(request, server);
        const clientIp = auth.extractClientIp(request, peerIp);
        const rl = auth.checkRateLimit(clientIp);
        const gl = auth.checkGlobalPairLimit();
        if (!rl.allowed || !gl.allowed) {
          const retry = Math.max(rl.retryAfterSec, gl.retryAfterSec, 1);
          set.status = 429;
          set.headers["Retry-After"] = String(retry);
          return { ok: false as const, error: "rate_limited", retryAfterSec: retry };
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
          userAgent: request.headers.get("user-agent"),
          secure: auth.isHttpsRequest(request, peerIp),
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
      },
      {
        body: t.Object(
          {
            code: t.String({ minLength: 1, maxLength: 64 }),
            deviceLabel: t.Optional(t.String({ maxLength: 64 })),
          },
          { additionalProperties: false }
        ),
      }
    )
    .post("/auth/ticket", ({ request, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      const clientIp = auth.extractClientIp(request, peerIp);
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
    })
    .post(
      "/auth/ticket/exchange",
      ({ request, body, set, server }) => {
        const peerIp = resolvePeerIp(request, server);
        const clientIp = auth.extractClientIp(request, peerIp);
        const rl = auth.checkRateLimit(clientIp);
        if (!rl.allowed) {
          set.status = 429;
          set.headers["Retry-After"] = String(rl.retryAfterSec);
          return { ok: false as const, error: "rate_limited", retryAfterSec: rl.retryAfterSec };
        }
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
          userAgent: request.headers.get("user-agent"),
          secure: auth.isHttpsRequest(request, peerIp),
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
      },
      {
        body: t.Object({ ticket: t.String({ minLength: 16, maxLength: 128 }) }, { additionalProperties: false }),
      }
    )
    .post("/auth/passkey/login/options", async ({ request, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      const clientIp = auth.extractClientIp(request, peerIp);
      const rl = auth.checkRateLimit(clientIp);
      if (!rl.allowed) {
        set.status = 429;
        set.headers["Retry-After"] = String(rl.retryAfterSec);
        return { ok: false as const, error: "rate_limited", retryAfterSec: rl.retryAfterSec };
      }
      const res = await auth.beginPasskeyAuthentication(request, peerIp, "login");
      if (!res.ok) {
        set.status = 400;
        return res;
      }
      return { ok: true as const, challengeId: res.challengeId, options: res.options };
    })
    .post(
      "/auth/passkey/login/verify",
      async ({ request, body, set, server }) => {
        const peerIp = resolvePeerIp(request, server);
        const clientIp = auth.extractClientIp(request, peerIp);
        const rl = auth.checkRateLimit(clientIp);
        if (!rl.allowed) {
          set.status = 429;
          set.headers["Retry-After"] = String(rl.retryAfterSec);
          return { ok: false as const, error: "rate_limited", retryAfterSec: rl.retryAfterSec };
        }
        const res = await auth.finishPasskeyAuthentication({
          challengeId: body.challengeId,
          response: body.response as unknown as AuthenticationResponseJSON,
          purpose: "login",
          clientIp,
          userAgent: request.headers.get("user-agent"),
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
          userAgent: request.headers.get("user-agent"),
          secure: auth.isHttpsRequest(request, peerIp),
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
      },
      {
        body: t.Object(
          {
            challengeId: t.String({ minLength: 8, maxLength: 128 }),
            response: t.Record(t.String(), t.Any()),
          },
          { additionalProperties: false }
        ),
      }
    )
    .get("/auth/passkeys", () => ({
      ok: true as const,
      passkeys: auth.listPasskeys(),
      tokenLoginAllowed: auth.isWebTokenLoginAllowed(),
      pinEnabled: auth.hasPin(),
      pinUpdatedAt: auth.getPinUpdatedAt(),
    }))
    .put(
      "/auth/pin",
      ({ request, body, set, server }) => {
        const peerIp = resolvePeerIp(request, server);
        const clientIp = auth.extractClientIp(request, peerIp);
        const authCtx = auth.authenticateRequest(request, peerIp);
        const stepErr = requireStepUp(authCtx, set);
        if (stepErr) return stepErr;
        const res = auth.setPin(body.pin, clientIp, authCtx.session?.sid.slice(0, 8));
        if (!res.ok) {
          set.status = 400;
          return res;
        }
        return {
          ok: true as const,
          pinEnabled: true,
          pinUpdatedAt: res.updatedAt,
        };
      },
      {
        body: t.Object(
          { pin: t.String({ minLength: 6, maxLength: 8 }) },
          { additionalProperties: false }
        ),
      }
    )
    .delete("/auth/pin", ({ request, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      const clientIp = auth.extractClientIp(request, peerIp);
      const authCtx = auth.authenticateRequest(request, peerIp);
      const stepErr = requireStepUp(authCtx, set);
      if (stepErr) return stepErr;
      auth.clearPin(clientIp, authCtx.session?.sid.slice(0, 8));
      return { ok: true as const, pinEnabled: false };
    })
    .post("/auth/passkeys/register/options", async ({ request, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      const authCtx = auth.authenticateRequest(request, peerIp);
      const stepErr = requireStepUp(authCtx, set);
      if (stepErr) return stepErr;
      const res = await auth.beginPasskeyRegistration(request, peerIp, authCtx.session?.sid);
      return { ok: true as const, challengeId: res.challengeId, options: res.options };
    })
    .post(
      "/auth/passkeys/register/verify",
      async ({ request, body, set, server }) => {
        const peerIp = resolvePeerIp(request, server);
        const clientIp = auth.extractClientIp(request, peerIp);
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
      },
      {
        body: t.Object(
          {
            challengeId: t.String({ minLength: 8, maxLength: 128 }),
            label: t.Optional(t.String({ maxLength: 64 })),
            response: t.Record(t.String(), t.Any()),
          },
          { additionalProperties: false }
        ),
      }
    )
    .delete("/auth/passkeys/:id", ({ request, params, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      const clientIp = auth.extractClientIp(request, peerIp);
      const authCtx = auth.authenticateRequest(request, peerIp);
      const stepErr = requireStepUp(authCtx, set);
      if (stepErr) return stepErr;
      const deleted = auth.deletePasskey(params.id, clientIp, authCtx.session?.sid.slice(0, 8));
      if (!deleted) {
        set.status = 404;
        return { ok: false as const, error: "passkey_not_found" };
      }
      return {
        ok: true as const,
        passkeys: auth.listPasskeys(),
        tokenLoginAllowed: auth.isWebTokenLoginAllowed(),
      };
    })
    .post("/auth/step-up/passkey/options", async ({ request, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      const authCtx = auth.authenticateRequest(request, peerIp);
      if (!authCtx.session) {
        set.status = 400;
        return { ok: false as const, error: "session_required" };
      }
      const res = await auth.beginPasskeyAuthentication(request, peerIp, "stepup", authCtx.session.sid);
      if (!res.ok) {
        set.status = 400;
        return res;
      }
      return { ok: true as const, challengeId: res.challengeId, options: res.options };
    })
    .post(
      "/auth/step-up/passkey/verify",
      async ({ request, body, set, server }) => {
        const peerIp = resolvePeerIp(request, server);
        const clientIp = auth.extractClientIp(request, peerIp);
        const authCtx = auth.authenticateRequest(request, peerIp);
        if (!authCtx.session) {
          set.status = 400;
          return { ok: false as const, error: "session_required" };
        }
        const res = await auth.finishPasskeyAuthentication({
          challengeId: body.challengeId,
          response: body.response as unknown as AuthenticationResponseJSON,
          purpose: "stepup",
          clientIp,
          userAgent: request.headers.get("user-agent"),
          sid: authCtx.session.sid,
        });
        if (!res.ok) {
          auth.recordAuthFailure(clientIp);
          set.status = 401;
          return res;
        }
        return { ok: true as const, stepUpActive: true, reauthUntil: res.reauthUntil };
      },
      {
        body: t.Object(
          {
            challengeId: t.String({ minLength: 8, maxLength: 128 }),
            response: t.Record(t.String(), t.Any()),
          },
          { additionalProperties: false }
        ),
      }
    )
    .post(
      "/auth/step-up/token",
      ({ request, body, set, server }) => {
        const peerIp = resolvePeerIp(request, server);
        const clientIp = auth.extractClientIp(request, peerIp);
        const authCtx = auth.authenticateRequest(request, peerIp);
        if (!authCtx.session) {
          set.status = 400;
          return { ok: false as const, error: "session_required" };
        }
        const rl = auth.checkRateLimit(clientIp);
        if (!rl.allowed) {
          set.status = 429;
          set.headers["Retry-After"] = String(rl.retryAfterSec);
          return { ok: false as const, error: "rate_limited", retryAfterSec: rl.retryAfterSec };
        }
        if (!auth.verifyMasterToken(body.token)) {
          auth.recordAuthFailure(clientIp);
          auth.audit.record({
            kind: "stepup_token",
            ok: false,
            clientIp,
            sidPrefix: authCtx.session.sid.slice(0, 8),
          });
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
      },
      {
        body: t.Object({ token: t.String({ minLength: 1, maxLength: 512 }) }, { additionalProperties: false }),
      }
    )
    .post(
      "/auth/step-up/pin",
      ({ request, body, set, server }) => {
        const peerIp = resolvePeerIp(request, server);
        const clientIp = auth.extractClientIp(request, peerIp);
        const authCtx = auth.authenticateRequest(request, peerIp);
        if (!authCtx.session) {
          set.status = 400;
          return { ok: false as const, error: "session_required" };
        }
        if (!auth.hasPin()) {
          set.status = 400;
          return { ok: false as const, error: "pin_not_configured" };
        }
        const pinRl = auth.checkPinRateLimit(clientIp);
        const ipRl = auth.checkRateLimit(clientIp);
        if (!pinRl.allowed || !ipRl.allowed) {
          const retry = Math.max(pinRl.retryAfterSec, ipRl.retryAfterSec, 1);
          set.status = 429;
          set.headers["Retry-After"] = String(retry);
          return { ok: false as const, error: "rate_limited", retryAfterSec: retry };
        }
        if (!auth.verifyPin(body.pin)) {
          auth.recordPinFailure(clientIp);
          auth.recordAuthFailure(clientIp);
          auth.audit.record({
            kind: "stepup_pin",
            ok: false,
            clientIp,
            sidPrefix: authCtx.session.sid.slice(0, 8),
          });
          const nextPinRl = auth.checkPinRateLimit(clientIp);
          const nextIpRl = auth.checkRateLimit(clientIp);
          if (!nextPinRl.allowed || !nextIpRl.allowed) {
            const retry = Math.max(nextPinRl.retryAfterSec, nextIpRl.retryAfterSec, 1);
            set.status = 429;
            set.headers["Retry-After"] = String(retry);
            return { ok: false as const, error: "rate_limited", retryAfterSec: retry };
          }
          set.status = 401;
          return { ok: false as const, error: "invalid_pin" };
        }
        auth.clearPinFailures(clientIp);
        auth.clearAuthFailures(clientIp);
        const until = auth.grantSessionStepUp(authCtx.session.sid);
        auth.audit.record({
          kind: "stepup_pin",
          ok: true,
          clientIp,
          sidPrefix: authCtx.session.sid.slice(0, 8),
        });
        return { ok: true as const, stepUpActive: true, reauthUntil: until ?? undefined };
      },
      {
        body: t.Object({ pin: t.String({ minLength: 1, maxLength: 32 }) }, { additionalProperties: false }),
      }
    )
    .get("/auth/sessions", ({ request, server }) => {
      const peerIp = resolvePeerIp(request, server);
      const authCtx = auth.authenticateRequest(request, peerIp);
      return {
        ok: true as const,
        sessions: auth.listSessions(authCtx.session?.sid),
      };
    })
    .delete("/auth/sessions/:sid", ({ request, params, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      const clientIp = auth.extractClientIp(request, peerIp);
      const authCtx = auth.authenticateRequest(request, peerIp);
      const ok = auth.revokeSession(params.sid);
      if (!ok) {
        set.status = 404;
        return { ok: false as const, error: "session_not_found" };
      }
      auth.audit.record({
        kind: "session_revoke",
        ok: true,
        clientIp,
        sidPrefix: params.sid.slice(0, 8),
      });
      if (authCtx.session?.sid === params.sid) {
        applySetCookies(set.headers, buildLogoutCookies(request, peerIp));
      }
      return { ok: true as const, sessions: auth.listSessions(authCtx.session?.sid) };
    })
    .post("/auth/logout", ({ request, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      const clientIp = auth.extractClientIp(request, peerIp);
      const authCtx = auth.authenticateRequest(request, peerIp);
      if (authCtx.session) {
        auth.revokeSession(authCtx.session.sid);
        auth.audit.record({
          kind: "logout",
          ok: true,
          clientIp,
          sidPrefix: authCtx.session.sid.slice(0, 8),
        });
      }
      applySetCookies(set.headers, buildLogoutCookies(request, peerIp));
      return { ok: true as const, authenticated: false };
    })
    .post("/auth/logout-others", ({ request, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      const clientIp = auth.extractClientIp(request, peerIp);
      const authCtx = auth.authenticateRequest(request, peerIp);
      if (!authCtx.session) {
        set.status = 400;
        return { ok: false as const, error: "session_required" };
      }
      const revoked = auth.revokeOtherSessions(authCtx.session.sid);
      auth.audit.record({
        kind: "logout_others",
        ok: true,
        clientIp,
        sidPrefix: authCtx.session.sid.slice(0, 8),
        detail: `revoked=${revoked}`,
      });
      return { ok: true as const, revoked, sessions: auth.listSessions(authCtx.session.sid) };
    })
    .post("/auth/logout-all", ({ request, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      const clientIp = auth.extractClientIp(request, peerIp);
      const authCtx = auth.authenticateRequest(request, peerIp);
      const stepErr = requireStepUp(authCtx, set);
      if (stepErr) return stepErr;
      const revoked = auth.revokeAllSessions();
      auth.audit.record({
        kind: "logout_all",
        ok: true,
        clientIp,
        sidPrefix: authCtx.session?.sid.slice(0, 8),
        detail: `revoked=${revoked}`,
      });
      applySetCookies(set.headers, buildLogoutCookies(request, peerIp));
      return { ok: true as const, authenticated: false, revoked };
    })
    .post("/auth/token/rotate", ({ request, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      const clientIp = auth.extractClientIp(request, peerIp);
      const authCtx = auth.authenticateRequest(request, peerIp);
      const stepErr = requireStepUp(authCtx, set);
      if (stepErr) return stepErr;
      auth.rotateToken(clientIp, authCtx.session?.sid.slice(0, 8));
      return { ok: true as const, rotated: true };
    })
    .get("/auth/audit", () => ({
      ok: true as const,
      events: auth.audit.recent(40),
    }));
}
