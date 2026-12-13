import { cors } from "@elysiajs/cors";
import { Elysia } from "elysia";
import { existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { MAX_AUTH_BODY_BYTES } from "./auth";
import { APP_VERSION } from "./config";
import {
  LINK_PREVIEW_CRAWLERS,
  PUBLIC_API_PATHS,
  buildBaseSecurityHeaders,
  contentTypeFor,
  createAppContext,
  normalizeHostname,
  type ActiveMode,
  type AppContext,
  type AppDeps,
  type LogCategory,
  type LogEntry,
  type LogLevel,
  type LogStats,
  type ModeDiagnosticHint,
  type ModeInputDiagnostics,
  type ModeSyncState,
} from "./server/context";
import { createAuthRoutes } from "./server/routes/auth";
import { createBridgeRoutes } from "./server/routes/bridges";
import { createControlRoutes } from "./server/routes/control";
import { createHostRoutes } from "./server/routes/hosts";
import { createRemoteRoutes } from "./server/routes/remote";
import { createResetRoutes } from "./server/routes/reset";
import { createSystemRoutes } from "./server/routes/system";
import { createTelemetryRoutes } from "./server/routes/telemetry";
import { handleStateQuery } from "./server/routes/telemetry-state";
import { createWsRoutes } from "./server/routes/ws";
import { createStateBroadcaster } from "./server/state-broadcaster";

export type {
  ActiveMode,
  AppDeps,
  LogCategory,
  LogEntry,
  LogLevel,
  LogStats,
  ModeDiagnosticHint,
  ModeInputDiagnostics,
  ModeSyncState,
};

export const MAX_PASSKEY_BODY_BYTES = 16_384;
export const MAX_API_BODY_BYTES = 262_144;

class PayloadTooLargeError extends Error {
  readonly code = "PAYLOAD_TOO_LARGE";
  constructor() {
    super("payload_too_large");
  }
}

class InvalidJsonError extends Error {
  readonly code = "INVALID_JSON";
  constructor() {
    super("invalid_json");
  }
}

function hasErrorCode(err: unknown, code: string, ctor: abstract new () => Error): boolean {
  if (err instanceof ctor) return true;
  if (err && typeof err === "object") {
    const maybe = err as { code?: unknown; cause?: unknown };
    if (maybe.code === code) return true;
    if (maybe.cause instanceof ctor) return true;
    if (maybe.cause && typeof maybe.cause === "object") {
      return (maybe.cause as { code?: unknown }).code === code;
    }
  }
  return false;
}

function isPayloadTooLargeError(err: unknown): boolean {
  return hasErrorCode(err, "PAYLOAD_TOO_LARGE", PayloadTooLargeError);
}

function isInvalidJsonError(err: unknown): boolean {
  return hasErrorCode(err, "INVALID_JSON", InvalidJsonError);
}

export function bodyCapForPath(pathname: string): number {
  if (pathname.startsWith("/api/auth/")) {
    return pathname.includes("/passkey") ? MAX_PASSKEY_BODY_BYTES : MAX_AUTH_BODY_BYTES;
  }
  return MAX_API_BODY_BYTES;
}

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const clHeader = request.headers.get("content-length");
  if (clHeader !== null) {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new PayloadTooLargeError();
    }
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PayloadTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function parseBoundedApiBody(request: Request, contentType: string): Promise<unknown> {
  if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") {
    return undefined;
  }
  const pathname = new URL(request.url).pathname;
  if (!pathname.startsWith("/api/")) return undefined;

  const bytes = await readBoundedBytes(request, bodyCapForPath(pathname));
  if (bytes.byteLength === 0) return undefined;

  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "application/octet-stream") {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }
  const text = new TextDecoder().decode(bytes);
  if (mime === "application/json" || mime.endsWith("+json")) {
    try {
      return JSON.parse(text);
    } catch {
      throw new InvalidJsonError();
    }
  }
  if (mime === "application/x-www-form-urlencoded") {
    const params = new URLSearchParams(text);
    const out: Record<string, string | string[]> = {};
    for (const [k, v] of params.entries()) {
      const prev = out[k];
      if (prev === undefined) out[k] = v;
      else if (Array.isArray(prev)) prev.push(v);
      else out[k] = [prev, v];
    }
    return out;
  }
  return text;
}

function applySecurityHeaders(
  headers: Record<string, string | number | string[] | undefined>,
  secure: boolean
) {
  for (const [k, v] of Object.entries(buildBaseSecurityHeaders(secure))) {
    headers[k] = v;
  }
}

function guardApiRequest(
  ctx: AppContext,
  request: Request,
  reqUrl: URL,
  hostHeader: string | null,
  peerIp: string | null,
  set: { status?: number; headers: Record<string, string | number | string[] | undefined> }
) {
  const { auth, isAllowedOrigin } = ctx;
  const pathname = reqUrl.pathname;
  set.headers["Cache-Control"] = "no-store";

  const isMutating = !["GET", "HEAD", "OPTIONS"].includes(request.method);
  const isWsPath = pathname === "/api/ws" || pathname === "/api/remote/signal";

  if (isWsPath && (reqUrl.searchParams.has("token") || reqUrl.searchParams.has("ticket"))) {
    set.status = 410;
    return { ok: false, error: "query_token_removed" };
  }

  if (isMutating) {
    const cap = bodyCapForPath(pathname);
    const cl = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(cl) && cl > cap) {
      set.status = 413;
      return { ok: false, error: "payload_too_large" };
    }
  }

  if (isMutating || isWsPath) {
    const origin = request.headers.get("origin");
    if (origin && !isAllowedOrigin(origin, hostHeader)) {
      set.status = 403;
      return { ok: false, error: "origin_not_allowed" };
    }
    const fetchSite = request.headers.get("sec-fetch-site")?.toLowerCase();
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
      set.status = 403;
      return { ok: false, error: "cross_site_blocked" };
    }
  }

  if (
    isMutating &&
    pathname === "/api/auth/logout" &&
    auth.hasCsrfCookie(request, peerIp) &&
    !auth.verifyCsrf(request, peerIp)
  ) {
    set.status = 403;
    return { ok: false, error: "invalid_csrf_token" };
  }

  if (auth.enabled && request.method !== "OPTIONS" && !PUBLIC_API_PATHS.has(pathname)) {
    const authCtx = auth.authenticateRequest(request, peerIp);
    if (authCtx.rateLimited) {
      set.status = 429;
      set.headers["Retry-After"] = "60";
      return { ok: false, error: "rate_limited" };
    }
    if (!authCtx.authenticated) {
      set.status = 401;
      return { ok: false, error: "unauthorized" };
    }
    if (isMutating && !authCtx.viaBearer && !auth.verifyCsrf(request, peerIp)) {
      set.status = 403;
      return { ok: false, error: "invalid_csrf_token" };
    }
  }
  return undefined;
}

function handleRootTicketExchange(
  ctx: AppContext,
  request: Request,
  ticket: string,
  peerIp: string | null,
  set: { status?: number | string; headers: Record<string, string | number | string[] | undefined> }
) {
  const { auth } = ctx;
  const clientIp = auth.extractClientIp(request, peerIp);
  const rl = auth.checkRateLimit(clientIp);
  if (!rl.allowed) {
    set.status = 429;
    set.headers["Retry-After"] = String(rl.retryAfterSec);
    set.headers["Cache-Control"] = "no-store";
    return "Too Many Requests";
  }
  if (!auth.consumeLaunchTicket(ticket)) {
    auth.recordAuthFailure(clientIp);
    auth.audit.record({ kind: "ticket_exchange", ok: false, clientIp });
    set.status = 401;
    set.headers["Cache-Control"] = "no-store";
    return "Invalid or expired launch ticket";
  }
  auth.clearAuthFailures(clientIp);
  const secure = auth.isHttpsRequest(request, peerIp);
  const issued = auth.issueSession({
    authMethod: "ticket",
    clientIp,
    userAgent: request.headers.get("user-agent"),
    secure,
    grantInitialStepUp: true,
  });
  auth.audit.record({
    kind: "ticket_exchange",
    ok: true,
    clientIp,
    sidPrefix: issued.session.sid.slice(0, 8),
  });
  const headers = new Headers({
    ...buildBaseSecurityHeaders(secure),
    Location: "/",
    "Cache-Control": "no-store",
  });
  for (const c of issued.setCookies) headers.append("Set-Cookie", c);
  return new Response(null, { status: 302, headers });
}

async function handleStaticFallback(
  ctx: AppContext,
  request: Request,
  server: Parameters<AppContext["resolvePeerIp"]>[1],
  set: { status?: number | string; headers: Record<string, string | number | string[] | undefined> }
) {
  const { auth, distDir, resolvePeerIp } = ctx;
  const url = new URL(request.url);
  if (url.pathname.startsWith("/api/")) {
    set.status = 404;
    return { ok: false, error: "not_found" };
  }

  const peerIp = resolvePeerIp(request, server);
  if (url.pathname === "/") {
    if (url.searchParams.has("token")) {
      set.status = 410;
      set.headers["Cache-Control"] = "no-store";
      return {
        ok: false,
        error: "query_token_removed",
        message: "Use Passkey, one-time pairing (#pair=...), or a 60s launch ticket.",
      };
    }
    const ticket = url.searchParams.get("ticket");
    if (ticket) return handleRootTicketExchange(ctx, request, ticket, peerIp, set);
  }

  if (!existsSync(distDir)) {
    set.status = 503;
    return "Web UI not built yet. Run `bun run build:web` or use Vite dev server on :8190.";
  }

  const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
  const candidate = resolve(distDir, rel);
  if (!candidate.startsWith(distDir + sep) && candidate !== distDir) {
    set.status = 403;
    return "Forbidden";
  }

  const staticHeaders = buildBaseSecurityHeaders(auth.isHttpsRequest(request, peerIp));
  const file = Bun.file(candidate);
  if (await file.exists()) {
    const isAsset = rel.startsWith("assets/");
    return new Response(file, {
      headers: {
        ...staticHeaders,
        "Content-Type": contentTypeFor(candidate),
        "Cache-Control": isAsset ? "public, max-age=31536000, immutable" : "no-cache",
      },
    });
  }

  const indexFile = Bun.file(join(distDir, "index.html"));
  if (await indexFile.exists()) {
    return new Response(indexFile, {
      headers: {
        ...staticHeaders,
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
      },
    });
  }

  set.status = 404;
  return "Not Found";
}

export function createApp(deps: AppDeps = {}) {
  const ctx = createAppContext(deps);
  const stateBroadcaster = createStateBroadcaster({
    hub: ctx.realtimeHub,
    fetchState: (svc) => handleStateQuery(ctx, svc !== null ? { service: String(svc) } : {}),
    isBusy: () => ctx.runtime.activeSyncState.active,
  });
  ctx.setStateChangedHook(() => stateBroadcaster.schedulePush(200));
  const shutdownRealtime = async () => {
    stateBroadcaster.stop();
    ctx.realtimeHub.closeAll();
    ctx.powerManager.shutdown();
    ctx.auth.close();
    ctx.kvm.stopGameLock?.();
    await Promise.resolve(ctx.remoteController.close());
    ctx.ddc.close?.();
    ctx.platform?.close?.();
  };
  deps.onAppReady?.({
    emitStateChanged: (reason) => ctx.emitEvent("state_changed", { reason }),
    emitEvent: (eventType, payload) => ctx.emitEvent(eventType, payload),
    shutdownRealtime,
  });
  const { auth, isAllowedOrigin, isDraining, isHostAllowed, resolvePeerIp } = ctx;

  return new Elysia({ name: "panedeck", websocket: { maxPayloadLength: 131_072 } })
    .onStop(shutdownRealtime)
    .onError({ as: "global" }, ({ error, request, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      applySecurityHeaders(set.headers, auth.isHttpsRequest(request, peerIp));
      const reqPathname = new URL(request.url).pathname;
      if (reqPathname.startsWith("/api/")) {
        set.headers["Cache-Control"] = "no-store";
      }
      if (isPayloadTooLargeError(error)) {
        set.status = 413;
        return { ok: false, error: "payload_too_large" };
      }
      if (isInvalidJsonError(error)) {
        set.status = 400;
        return { ok: false, error: "invalid_json" };
      }
      return undefined;
    })
    .use(
      cors({
        origin: (request) => isAllowedOrigin(request.headers.get("origin"), request.headers.get("host") || new URL(request.url).host),
        credentials: true,
        methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allowedHeaders: ["Content-Type", "Authorization", "X-PaneDeck-Token", "X-PaneDeck-CSRF"],
        exposeHeaders: ["Retry-After"],
      })
    )
    .onRequest(({ request, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      applySecurityHeaders(set.headers, auth.isHttpsRequest(request, peerIp));

      if (LINK_PREVIEW_CRAWLERS.test(request.headers.get("user-agent") ?? "")) {
        set.status = 403;
        return "";
      }

      const reqUrl = new URL(request.url);
      const hostHeader = request.headers.get("host");
      const reqHostname = normalizeHostname(hostHeader) || reqUrl.hostname.toLowerCase();
      if (reqHostname && !isHostAllowed(reqHostname)) {
        set.status = 403;
        return { ok: false, error: "invalid_host" };
      }

      if (reqUrl.pathname.startsWith("/api/")) {
        return guardApiRequest(ctx, request, reqUrl, hostHeader || reqUrl.host, peerIp, set);
      }
      return undefined;
    })
    .onParse({ as: "global" }, ({ request }, contentType) => parseBoundedApiBody(request, contentType))
    .get("/robots.txt", ({ set }) => {
      set.headers["Content-Type"] = "text/plain; charset=utf-8";
      return "User-agent: *\nDisallow: /\n";
    })
    .get("/healthz", ({ set }) => {
      if (isDraining()) {
        set.status = 503;
        return { ok: false, status: "draining" };
      }
      return { ok: true, service: "panedeck", version: APP_VERSION, time: new Date().toISOString() };
    })
    .get("/readyz", ({ set }) => {
      if (isDraining()) {
        set.status = 503;
        return { ok: false, ready: false };
      }
      return { ok: true, ready: true };
    })
    .use(createAuthRoutes(ctx))
    .use(createSystemRoutes(ctx))
    .use(createWsRoutes(ctx, stateBroadcaster))
    .use(createResetRoutes(ctx))
    .use(createTelemetryRoutes(ctx))
    .use(createBridgeRoutes(ctx))
    .use(createHostRoutes(ctx))
    .use(createRemoteRoutes(ctx))
    .use(createControlRoutes(ctx))
    .get("/*", ({ request, set, server }) => handleStaticFallback(ctx, request, server, set));
}

export type App = ReturnType<typeof createApp>;
