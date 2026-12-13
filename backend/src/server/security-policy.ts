import { hostname as osHostname } from "node:os";
import { resolve } from "node:path";
import type { AuthContext, AuthManager } from "../auth";
import { BACKEND_ROOT, isPrivateLanHost, type MonitorConfig } from "../config";
import { getLocalInterfaceIps, type DdcStatusResponse } from "../ddc";

export const WEB_DIST_DIR = process.env.PANEDECK_WEB_DIST_DIR?.trim()
  ? resolve(process.env.PANEDECK_WEB_DIST_DIR.trim())
  : resolve(BACKEND_ROOT, "..", "web", "dist");

export const LINK_PREVIEW_CRAWLERS =
  /Linespider|line-poker|facebookexternalhit|Slackbot|Twitterbot|Discordbot|WhatsApp|TelegramBot|LinkedInBot|SkypeUriPreview|bingpreview/i;

export function buildCspPolicy(secure: boolean): string {
  const wsConnect = secure ? "wss:" : "ws: wss:";
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "worker-src 'self'",
    "media-src 'self' mediastream:",
    `connect-src 'self' ${wsConnect}`,
    "object-src 'none'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
}

export const CSP_POLICY = buildCspPolicy(false);

export function buildBaseSecurityHeaders(secure: boolean): Record<string, string> {
  return {
    "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy":
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), display-capture=(), fullscreen=(self), screen-wake-lock=(self)",
    "Content-Security-Policy": buildCspPolicy(secure),
    ...(secure ? { "Strict-Transport-Security": "max-age=31536000; includeSubDomains" } : {}),
  };
}

export const PUBLIC_API_PATHS = new Set([
  "/api/auth/status",
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/local-unlock",
  "/api/auth/pin/login",
  "/api/auth/pair/exchange",
  "/api/auth/ticket/exchange",
  "/api/auth/passkey/login/options",
  "/api/auth/passkey/login/verify",
]);

export function contentTypeFor(filePath: string): string {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (filePath.endsWith(".json")) return "application/json; charset=utf-8";
  if (filePath.endsWith(".svg")) return "image/svg+xml";
  if (filePath.endsWith(".woff2")) return "font/woff2";
  if (filePath.endsWith(".woff")) return "font/woff";
  if (filePath.endsWith(".png")) return "image/png";
  if (filePath.endsWith(".ico")) return "image/x-icon";
  return "application/octet-stream";
}

export function normalizeHostname(hostHeader: string | null): string {
  if (!hostHeader) return "";
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end > 0 ? trimmed.slice(1, end) : trimmed;
  }
  return trimmed.split(":")[0] ?? "";
}

export function statusServiceIdxFrom(raw?: Record<string, unknown>): number | undefined {
  return typeof raw?.serviceIndex === "number" ? raw.serviceIndex : undefined;
}

export function isPbpVcpActive(
  split: MonitorConfig["split"],
  values: DdcStatusResponse["values"]
): boolean {
  if (!split.pbpOnVcp || split.pbpOnValue === null) return false;
  const normKey = split.pbpOnVcp.trim().toUpperCase().replace(/^0X/, "0x");
  const cur = values?.[split.pbpOnVcp]?.current ?? values?.[normKey]?.current;
  if (typeof cur !== "number") return false;
  if (split.pbpOnVcp.trim().toUpperCase() === "0XA5") return cur > 0;
  return cur === split.pbpOnValue;
}

export function hostLabel(): string {
  return osHostname().replace(/\.local$/i, "") || "Primary Host";
}

export function createSecurityPolicyHelpers(opts: {
  auth: AuthManager;
  store: { read(): MonitorConfig };
  port: number;
  runtimeMode: "local" | "hub";
}) {
  const { auth, store, port, runtimeMode } = opts;

  const requireStepUp = (
    ctx: AuthContext,
    set: { status?: number | string },
    stepOpts?: { reason?: string; targetLabel?: string }
  ): {
    ok: false;
    error: "step_up_required";
    code: "STEP_UP_REQUIRED";
    reason?: string;
    targetLabel?: string;
  } | null => {
    if (!auth.enabled || ctx.viaBearer) return null;
    if (auth.isSessionSteppedUp(ctx.session)) return null;
    set.status = 403;
    return {
      ok: false,
      error: "step_up_required",
      code: "STEP_UP_REQUIRED",
      ...(stepOpts?.reason ? { reason: stepOpts.reason } : {}),
      ...(stepOpts?.targetLabel ? { targetLabel: stepOpts.targetLabel } : {}),
    };
  };

  let cachedIfaceIps: { ips: string[]; at: number } | null = null;
  const LOCAL_IFACE_TTL_MS = 5_000;
  const readLocalIpsCached = (): string[] => {
    const now = Date.now();
    if (cachedIfaceIps && now - cachedIfaceIps.at < LOCAL_IFACE_TTL_MS) {
      return cachedIfaceIps.ips;
    }
    const ips = getLocalInterfaceIps();
    cachedIfaceIps = { ips, at: now };
    return ips;
  };

  const getAllowedHosts = (): Set<string> => {
    const hosts = new Set<string>(["localhost", "127.0.0.1", "::1", "panedeck.local"]);
    for (const ip of readLocalIpsCached()) hosts.add(ip);
    try {
      const pub = new URL(store.read().publicHost);
      hosts.add(pub.hostname.toLowerCase());
    } catch {
      // ignore invalid custom publicHost
    }
    const extra = (process.env.PANEDECK_ALLOWED_HOSTS ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    for (const h of extra) hosts.add(h);
    return hosts;
  };

  const isHostAllowed = (reqHostname: string): boolean => {
    if (!reqHostname) return true;
    if (getAllowedHosts().has(reqHostname)) return true;
    if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(reqHostname)) return true;
    return false;
  };

  const isAllowedOrigin = (originHeader: string | null, requestHost?: string | null): boolean => {
    if (!originHeader) return false;
    try {
      const u = new URL(originHeader);
      if (u.protocol !== "https:" && u.protocol !== "http:") return false;
      const cfg = store.read();
      const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
      let pub: URL | null = null;
      try {
        pub = new URL(cfg.publicHost);
        if (u.origin === pub.origin) return true;
      } catch {
        // ignore invalid publicHost
      }
      if (cfg.securityTier === "tunnel") {
        if (
          u.protocol === "https:" &&
          Boolean(requestHost && u.host.toLowerCase() === requestHost.trim().toLowerCase() && isHostAllowed(host))
        ) {
          return true;
        }
        if (
          (host === "localhost" || host === "127.0.0.1" || host === "::1") &&
          Boolean(requestHost && u.host.toLowerCase() === requestHost.trim().toLowerCase()) &&
          (u.port === "" || u.port === String(port) || u.port === "8190")
        ) {
          return true;
        }
        return false;
      }
      const reqHostRaw = requestHost?.trim().toLowerCase() ?? "";
      let reqHostname = "";
      if (reqHostRaw) {
        try {
          reqHostname = new URL(`http://${reqHostRaw}`).hostname.replace(/^\[|\]$/g, "").toLowerCase();
        } catch {
          reqHostname = "";
        }
      }
      const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1";
      const sameHostOrViteDev = Boolean(
        reqHostRaw &&
          (u.host.toLowerCase() === reqHostRaw ||
            (reqHostname && host === reqHostname && u.port === "8190"))
      );
      if (cfg.securityTier === "localhost") {
        return isLoopback && sameHostOrViteDev;
      }
      return sameHostOrViteDev && (isHostAllowed(host) || isPrivateLanHost(host));
    } catch {
      // Malformed Origin header URL; fail-closed denying cross-origin request
      return false;
    }
  };

  const buildLogoutCookies = (request: Request, peerIp: string | null) => {
    const secure = auth.isHttpsRequest(request, peerIp);
    const cookies = auth.buildClearCookies(secure);
    const cfg = store.read();
    const scope = auth.resolveAutoUnlockScope(request, peerIp, {
      securityTier: cfg.securityTier,
      ...cfg.authAccess,
      runtimeMode,
    });
    if (scope) cookies.push(auth.buildManualLockCookie(secure));
    return cookies;
  };

  return { requireStepUp, getAllowedHosts, isHostAllowed, isAllowedOrigin, buildLogoutCookies };
}
