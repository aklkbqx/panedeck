import {
  isLoopbackIp,
  isPrivateLanIp,
  normalizeIp,
  parseStrictCookie,
  resolveRequestHostname,
} from "./auth-net";
import {
  DEV_CSRF_COOKIE_NAME,
  DEV_MANUAL_LOCK_COOKIE_NAME,
  DEV_SESSION_COOKIE_NAME,
  GLOBAL_PAIR_RATE_KEY,
  GLOBAL_PIN_RATE_KEY,
  HTTPS_CSRF_COOKIE_NAME,
  HTTPS_MANUAL_LOCK_COOKIE_NAME,
  HTTPS_SESSION_COOKIE_NAME,
  LEGACY_SESSION_COOKIE_NAME,
  MAX_RATE_KEYS,
  OVERFLOW_RATE_KEY,
  type AuthManager,
} from "./auth-types";

function resolveMapRateKey(
  map: Map<string, number[]>,
  key: string,
  now: number,
  windowMs: number
): string {
  if (key === GLOBAL_PAIR_RATE_KEY || key === GLOBAL_PIN_RATE_KEY) return key;
  if (map.has(key) || map.size < MAX_RATE_KEYS) return key;
  const cutoff = now - windowMs;
  for (const [k, list] of map.entries()) {
    if (list.length === 0 || list[list.length - 1]! <= cutoff) {
      map.delete(k);
    }
  }
  return map.size < MAX_RATE_KEYS ? key : OVERFLOW_RATE_KEY;
}

export function checkMapWindowLimit(
  map: Map<string, number[]>,
  rawKey: string,
  limit: number,
  windowMs: number
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const cutoff = now - windowMs;
  const key = resolveMapRateKey(map, rawKey, now, windowMs);
  const list = (map.get(key) ?? []).filter((ts) => ts > cutoff);
  if (list.length === 0) {
    map.delete(key);
    return { allowed: true, retryAfterSec: 0 };
  }
  map.set(key, list);
  if (list.length >= limit) {
    const retryMs = Math.max(1000, list[0]! + windowMs - now);
    return { allowed: false, retryAfterSec: Math.ceil(retryMs / 1000) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export function consumeMapWindowLimit(
  map: Map<string, number[]>,
  rawKey: string,
  limit: number,
  windowMs: number
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const cutoff = now - windowMs;
  const key = resolveMapRateKey(map, rawKey, now, windowMs);
  const kept = (map.get(key) ?? []).filter((ts) => ts > cutoff);
  if (kept.length >= limit) {
    map.set(key, kept);
    const retryMs = Math.max(1000, kept[0]! + windowMs - now);
    return { allowed: false, retryAfterSec: Math.ceil(retryMs / 1000) };
  }
  kept.push(now);
  map.set(key, kept);
  return { allowed: true, retryAfterSec: 0 };
}

export function recordMapFailureForKey(
  map: Map<string, number[]>,
  rawKey: string,
  windowMs: number
): void {
  const now = Date.now();
  const cutoff = now - windowMs;
  const key = resolveMapRateKey(map, rawKey, now, windowMs);
  const kept = (map.get(key) ?? []).filter((ts) => ts > cutoff);
  kept.push(now);
  map.set(key, kept);
}

export const sessionCookieName = (secure: boolean) =>
  secure ? HTTPS_SESSION_COOKIE_NAME : DEV_SESSION_COOKIE_NAME;

export const csrfCookieName = (secure: boolean) =>
  secure ? HTTPS_CSRF_COOKIE_NAME : DEV_CSRF_COOKIE_NAME;

export const manualLockCookieName = (secure: boolean) =>
  secure ? HTTPS_MANUAL_LOCK_COOKIE_NAME : DEV_MANUAL_LOCK_COOKIE_NAME;

export function buildCookieClearList(secure: boolean): string[] {
  const names = [
    { name: HTTPS_SESSION_COOKIE_NAME, httpOnly: true, requireSecure: true },
    { name: HTTPS_CSRF_COOKIE_NAME, httpOnly: false, requireSecure: true },
    { name: DEV_SESSION_COOKIE_NAME, httpOnly: true, requireSecure: false },
    { name: DEV_CSRF_COOKIE_NAME, httpOnly: false, requireSecure: false },
    { name: LEGACY_SESSION_COOKIE_NAME, httpOnly: true, requireSecure: false },
  ];
  const out: string[] = [];
  for (const item of names) {
    if (item.requireSecure && !secure) continue;
    const parts = [`${item.name}=`, "Path=/", "SameSite=Strict", "Max-Age=0"];
    if (item.httpOnly) parts.push("HttpOnly");
    if (secure || item.requireSecure) parts.push("Secure");
    out.push(parts.join("; "));
  }
  return out;
}

export function buildManualLockCookie(secure: boolean): string {
  const parts = [`${manualLockCookieName(secure)}=1`, "HttpOnly", "Path=/", "SameSite=Strict", "Max-Age=86400"];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearManualLockCookies(secure: boolean): string[] {
  const out = [`${DEV_MANUAL_LOCK_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`];
  if (secure) {
    out.push(`${HTTPS_MANUAL_LOCK_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Secure`);
  }
  return out;
}

function isPrivateOrMdnsHostname(rawHost: string): boolean {
  const clean = rawHost.trim().replace(/^\[|\]$/g, "").toLowerCase().split(":")[0] ?? "";
  if (!clean) return false;
  return (
    isLoopbackIp(clean) ||
    isPrivateLanIp(clean) ||
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(clean)
  );
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    acc = (acc * 256) + n;
  }
  return acc >>> 0;
}

function matchesTrustedProxyRule(normalizedPeer: string, rule: string): boolean {
  if (rule === normalizedPeer) return true;
  if (rule === "private" || rule === "lan") return isPrivateLanIp(normalizedPeer);
  if (rule === "docker") {
    const ipNum = parseIpv4ToUint32(normalizedPeer);
    if (ipNum === null) return false;
    const base = (172 << 24) | (16 << 16);
    const mask = (~0 << 20) >>> 0;
    return ((ipNum & mask) >>> 0) === (base >>> 0);
  }
  const slash = rule.indexOf("/");
  if (slash > 0) {
    const baseNum = parseIpv4ToUint32(rule.slice(0, slash));
    const prefix = Number.parseInt(rule.slice(slash + 1), 10);
    const ipNum = parseIpv4ToUint32(normalizedPeer);
    if (baseNum !== null && ipNum !== null && Number.isInteger(prefix) && prefix >= 0 && prefix <= 32) {
      const mask = prefix === 0 ? 0 : ((~0 << (32 - prefix)) >>> 0);
      return ((ipNum & mask) >>> 0) === ((baseNum & mask) >>> 0);
    }
  }
  return false;
}

export function createAuthRequestScope(opts: {
  enabled: boolean;
  trustedProxySet: Set<string>;
  getPublicOrigin: () => string;
}) {
  const { enabled, trustedProxySet, getPublicOrigin } = opts;

  const isTrustedProxy = (peerIp: string | null | undefined): boolean => {
    const n = normalizeIp(peerIp);
    if (!n) return false;
    if (trustedProxySet.has(n)) return true;
    for (const rule of trustedProxySet) {
      if (matchesTrustedProxyRule(n, rule)) return true;
    }
    return false;
  };

  const extractClientIp = (request: Request, peerIp?: string | null): string => {
    const normalizedPeer = normalizeIp(peerIp);
    if (isTrustedProxy(normalizedPeer)) {
      const xff = request.headers.get("x-forwarded-for")?.trim();
      if (xff) {
        const parts = xff
          .split(",")
          .map((p) => normalizeIp(p))
          .filter(Boolean);
        if (parts.length > 0) return parts[parts.length - 1]!;
      }
      const xReal = normalizeIp(request.headers.get("x-real-ip"));
      if (xReal) return xReal;
    }
    return normalizedPeer || "unknown";
  };

  const isHttpsRequest = (request: Request, peerIp?: string | null): boolean => {
    if (request.url.startsWith("https://") || request.url.startsWith("wss://")) return true;
    if (isTrustedProxy(peerIp)) {
      const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
      if (proto === "https" || proto === "wss") return true;
    }
    return false;
  };

  const hasManualLockCookie = (request: Request, peerIp?: string | null): boolean => {
    const secure = isHttpsRequest(request, peerIp);
    return parseStrictCookie(request.headers.get("cookie"), manualLockCookieName(secure)) === "1";
  };

  const hasNonPrivatePublicOrigin = (): boolean => {
    const configuredPublicOrigin = getPublicOrigin().trim().replace(/\/+$/, "");
    if (!configuredPublicOrigin) return false;
    try {
      return !isPrivateOrMdnsHostname(new URL(configuredPublicOrigin).hostname);
    } catch {
      // Malformed configured publicOrigin; fall back to request-level private-LAN checks
      return false;
    }
  };

  const resolveAutoUnlockScope: AuthManager["resolveAutoUnlockScope"] = (request, peerIp, policy) => {
    if (!enabled || policy.securityTier === "tunnel") return null;
    if (!policy.autoUnlockLocalhost && !policy.autoUnlockLan) return null;

    const reqHostname = resolveRequestHostname(request);
    const xff = request.headers.get("x-forwarded-for");
    const xfHost = request.headers.get("x-forwarded-host");
    const viaHdr = request.headers.get("via");
    const hasAnyProxyHeader = Boolean(
      xff ||
        request.headers.get("x-real-ip") ||
        request.headers.get("cf-connecting-ip") ||
        request.headers.get("cf-ray") ||
        request.headers.get("forwarded") ||
        xfHost ||
        request.headers.get("x-forwarded-proto") ||
        viaHdr
    );
    const hasTunnelHeader = Boolean(
      request.headers.get("cf-connecting-ip") || request.headers.get("cf-ray") || viaHdr
    );

    if (
      policy.autoUnlockLocalhost &&
      Boolean(peerIp) &&
      isLoopbackIp(peerIp ?? "") &&
      !hasAnyProxyHeader &&
      isLoopbackIp(reqHostname)
    ) {
      return "localhost";
    }

    if (policy.autoUnlockLan && !hasTunnelHeader) {
      if (policy.runtimeMode === "hub" || process.env.PANEDECK_RUNTIME_MODE === "hub") return null;
      if (xfHost && !isPrivateOrMdnsHostname(xfHost.split(",")[0] ?? "")) return null;
      if (isHttpsRequest(request, peerIp) && hasNonPrivatePublicOrigin()) return null;
      if (xff) {
        const hops = xff.split(",").map((h) => normalizeIp(h)).filter(Boolean);
        if (hops.length === 0 || hops.some((hop) => !isPrivateLanIp(hop))) return null;
      }
      const isLocalHostHeader =
        isPrivateLanIp(reqHostname) ||
        /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(reqHostname);
      if (!isLocalHostHeader) return null;
      if (!isTrustedProxy(peerIp)) {
        return Boolean(peerIp) && isPrivateLanIp(peerIp ?? "") && !hasAnyProxyHeader ? "lan" : null;
      }
      if (isPrivateLanIp(extractClientIp(request, peerIp))) return "lan";
    }

    return null;
  };

  return { isTrustedProxy, extractClientIp, isHttpsRequest, hasManualLockCookie, resolveAutoUnlockScope };
}
