import type { AuthContext } from "../auth";
import type { MonitorConfig } from "../config";
import {
  MAX_SIGNAL_TEXT_BYTES,
  MAX_TOUCHPAD_BINARY_BYTES,
  type RemoteController,
  type RemoteQualityHint,
  type RemoteRouteContext,
  type RemoteViewportSpec,
} from "./types";

export interface RemoteWsUpgradeMeta {
  sid: string;
  clientIp: string;
  viaBearer: boolean;
}

export interface RemoteWsConnState {
  meta: RemoteWsUpgradeMeta;
  authenticated: boolean;
  authenticating: boolean;
  closed: boolean;
  remoteSessionId: string | null;
  authTimer: ReturnType<typeof setTimeout> | null;
}

const VALID_QUALITY_PROFILES = new Set(["auto", "crisp-text", "low-data-5g", "lan-120fps"]);
const VALID_MAX_FPS = new Set([30, 60, 90, 120]);

export function isBearerBlockedInTunnel(
  authCtx: AuthContext,
  cfg: MonitorConfig,
  tierOverride?: MonitorConfig["securityTier"]
): boolean {
  const tier = tierOverride ?? cfg.securityTier;
  return authCtx.viaBearer && tier === "tunnel" && process.env.PANEDECK_ALLOW_BEARER_REMOTE !== "1";
}

export function sanitizeViewportInput(raw: unknown): RemoteViewportSpec | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const v = raw as Record<string, unknown>;
  const width = typeof v.width === "number" ? Math.round(v.width) : 0;
  const height = typeof v.height === "number" ? Math.round(v.height) : 0;
  if (width < 240 || width > 7680 || height < 240 || height > 4320) return undefined;
  const dpr =
    typeof v.dpr === "number" && Number.isFinite(v.dpr) && v.dpr >= 0.5 && v.dpr <= 4
      ? Math.round(v.dpr * 100) / 100
      : undefined;
  const refreshHz =
    typeof v.refreshHz === "number" &&
    Number.isInteger(v.refreshHz) &&
    v.refreshHz >= 15 &&
    v.refreshHz <= 240
      ? v.refreshHz
      : undefined;
  const mode = v.mode === "virtual-fit" || v.mode === "native" ? v.mode : undefined;
  return {
    width,
    height,
    ...(dpr !== undefined ? { dpr } : {}),
    ...(refreshHz !== undefined ? { refreshHz } : {}),
    ...(mode ? { mode } : {}),
  };
}

export function sanitizeQualityHint(raw: Record<string, unknown>): RemoteQualityHint | null {
  const profile =
    typeof raw.profile === "string" && VALID_QUALITY_PROFILES.has(raw.profile)
      ? (raw.profile as RemoteQualityHint["profile"])
      : null;
  if (!profile) return null;
  const maxBitrateKbps =
    typeof raw.maxBitrateKbps === "number" &&
    Number.isInteger(raw.maxBitrateKbps) &&
    raw.maxBitrateKbps >= 500 &&
    raw.maxBitrateKbps <= 80_000
      ? raw.maxBitrateKbps
      : undefined;
  const maxFps =
    typeof raw.maxFps === "number" && VALID_MAX_FPS.has(raw.maxFps)
      ? (raw.maxFps as RemoteQualityHint["maxFps"])
      : undefined;
  return {
    profile,
    ...(maxBitrateKbps !== undefined ? { maxBitrateKbps } : {}),
    ...(maxFps !== undefined ? { maxFps } : {}),
  };
}

export function guardRemoteWsUpgrade(
  ctx: RemoteRouteContext,
  controller: RemoteController,
  request: Request,
  set: { status?: number | string; headers: Record<string, string | number> },
  server: Parameters<RemoteRouteContext["resolvePeerIp"]>[1],
  upgradeMeta: WeakMap<Request, RemoteWsUpgradeMeta>
) {
  // Elysia's Bun WS adapter runs route beforeHandle twice (lifecycle + handler); stay idempotent per Request.
  if (upgradeMeta.has(request)) return undefined;

  const reqUrl = new URL(request.url);
  if (reqUrl.searchParams.has("token") || reqUrl.searchParams.has("ticket")) {
    set.status = 410;
    return { ok: false as const, error: "query_token_removed" };
  }

  const fetchSite = request.headers.get("sec-fetch-site")?.toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    set.status = 403;
    return { ok: false as const, error: "cross_site_blocked" };
  }

  const cfg = ctx.store.read();
  const tier = ctx.securityTierOverride ?? cfg.securityTier;
  const origin = request.headers.get("origin");
  if (origin) {
    let allowed = ctx.isAllowedOrigin(origin, request.headers.get("host") || new URL(request.url).host);
    if (allowed && tier === "tunnel") {
      try {
        const u = new URL(origin);
        const h = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
        const isLoopback = h === "localhost" || h === "127.0.0.1" || h === "::1";
        if (u.protocol !== "https:" && !isLoopback) {
          allowed = false;
        }
      } catch {
        // Fail-closed: malformed Origin header denies tunnel WS upgrade.
        allowed = false;
      }
    }
    if (!allowed) {
      set.status = 403;
      return { ok: false as const, error: "origin_not_allowed" };
    }
  }

  const peerIp = ctx.resolvePeerIp(request, server);
  const clientIp = ctx.auth.extractClientIp(request, peerIp);
  const rl = controller.checkWsUpgradeRateLimit(clientIp);
  if (!rl.allowed) {
    set.status = 429;
    set.headers["Retry-After"] = String(rl.retryAfterSec);
    return { ok: false as const, error: "rate_limited" };
  }

  let sid = "auth-disabled";
  let viaBearer = false;
  if (ctx.auth.enabled) {
    const authCtx = ctx.auth.authenticateRequest(request, peerIp);
    if (authCtx.rateLimited) {
      set.status = 429;
      set.headers["Retry-After"] = "60";
      return { ok: false as const, error: "rate_limited" };
    }
    if (!authCtx.authenticated) {
      set.status = 401;
      return { ok: false as const, error: "unauthorized" };
    }
    if (isBearerBlockedInTunnel(authCtx, cfg, ctx.securityTierOverride)) {
      set.status = 403;
      return { ok: false as const, error: "bearer_blocked_in_tunnel" };
    }
    if (!authCtx.viaBearer && !origin) {
      set.status = 403;
      return { ok: false as const, error: "origin_required" };
    }
    sid = authCtx.viaBearer ? "bearer" : (authCtx.session?.sid ?? "");
    viaBearer = authCtx.viaBearer;
  }

  upgradeMeta.set(request, { sid, clientIp, viaBearer });
  return undefined;
}

export function parseInboundSignalMessage(
  raw: unknown
):
  | { kind: "binary"; bytes: Uint8Array }
  | { kind: "json"; payload: Record<string, unknown> }
  | { kind: "error"; error: string } {
  if (raw instanceof Uint8Array || raw instanceof ArrayBuffer || Buffer.isBuffer(raw)) {
    const bytes =
      raw instanceof Uint8Array
        ? raw
        : raw instanceof ArrayBuffer
          ? new Uint8Array(raw)
          : new Uint8Array(raw as Buffer);
    if (bytes.byteLength > MAX_TOUCHPAD_BINARY_BYTES) {
      return { kind: "error", error: "binary_frame_too_large" };
    }
    return { kind: "binary", bytes };
  }
  if (typeof raw === "string") {
    if (Buffer.byteLength(raw, "utf8") > MAX_SIGNAL_TEXT_BYTES) {
      return { kind: "error", error: "signal_frame_too_large" };
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { kind: "error", error: "invalid_signal_json" };
      }
      return { kind: "json", payload: parsed as Record<string, unknown> };
    } catch {
      return { kind: "error", error: "invalid_signal_json" };
    }
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if (Buffer.byteLength(JSON.stringify(raw), "utf8") > MAX_SIGNAL_TEXT_BYTES) {
      return { kind: "error", error: "signal_frame_too_large" };
    }
    return { kind: "json", payload: raw as Record<string, unknown> };
  }
  return { kind: "error", error: "unsupported_signal_frame" };
}
