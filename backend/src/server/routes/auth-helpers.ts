import type { AppContext } from "../context";

export type RouteServer = Parameters<AppContext["resolvePeerIp"]>[1];

export interface RouteSetLike {
  status?: number | string;
  headers: Record<string, string | number | string[] | undefined>;
}

export interface RequestMeta {
  peerIp: string | null;
  clientIp: string;
  secure: boolean;
  userAgent: string | null;
}

export function extractRequestMeta(
  ctx: AppContext,
  request: Request,
  server: RouteServer
): RequestMeta {
  const peerIp = ctx.resolvePeerIp(request, server);
  return {
    peerIp,
    clientIp: ctx.auth.extractClientIp(request, peerIp),
    secure: ctx.auth.isHttpsRequest(request, peerIp),
    userAgent: request.headers.get("user-agent"),
  };
}

export function extractCsrfCookie(request: Request, csrfCookieName: string): string {
  const cookieHdr = request.headers.get("cookie") ?? "";
  for (const part of cookieHdr.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === csrfCookieName) {
      const raw = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return "";
}

export function rateLimitResponse(set: RouteSetLike, retryAfterSec: number) {
  const retry = Math.max(retryAfterSec, 1);
  set.status = 429;
  set.headers["Retry-After"] = String(retry);
  return { ok: false as const, error: "rate_limited" as const, retryAfterSec: retry };
}

export function checkIpRateLimit(ctx: AppContext, clientIp: string, set: RouteSetLike) {
  const rl = ctx.auth.checkRateLimit(clientIp);
  if (!rl.allowed) return rateLimitResponse(set, rl.retryAfterSec);
  return null;
}

export function checkPinAndIpRateLimit(ctx: AppContext, clientIp: string, set: RouteSetLike) {
  const pinRl = ctx.auth.checkPinRateLimit(clientIp);
  const ipRl = ctx.auth.checkRateLimit(clientIp);
  if (!pinRl.allowed || !ipRl.allowed) {
    return rateLimitResponse(set, Math.max(pinRl.retryAfterSec, ipRl.retryAfterSec, 1));
  }
  return null;
}

export function verifyPinOrError(
  ctx: AppContext,
  clientIp: string,
  pin: string,
  set: RouteSetLike,
  auditKind: "pin_login" | "stepup_pin",
  sidPrefix?: string
) {
  const preErr = checkPinAndIpRateLimit(ctx, clientIp, set);
  if (preErr) return preErr;

  if (!ctx.auth.verifyPin(pin)) {
    ctx.auth.recordPinFailure(clientIp);
    ctx.auth.recordAuthFailure(clientIp);
    ctx.auth.audit.record({ kind: auditKind, ok: false, clientIp, sidPrefix });
    const postErr = checkPinAndIpRateLimit(ctx, clientIp, set);
    if (postErr) return postErr;
    set.status = 401;
    return { ok: false as const, error: "invalid_pin" as const };
  }

  ctx.auth.clearPinFailures(clientIp);
  ctx.auth.clearAuthFailures(clientIp);
  return null;
}
