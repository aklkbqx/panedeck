import { cors } from "@elysiajs/cors";
import { Elysia } from "elysia";
import { existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { MAX_AUTH_BODY_BYTES } from "./auth";
import { APP_VERSION } from "./config";
import {
  CSP_POLICY,
  LINK_PREVIEW_CRAWLERS,
  PUBLIC_API_PATHS,
  contentTypeFor,
  createAppContext,
  normalizeHostname,
  type ActiveMode,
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

export function createApp(deps: AppDeps = {}) {
  const ctx = createAppContext(deps);
  const stateBroadcaster = createStateBroadcaster({
    hub: ctx.realtimeHub,
    fetchState: (svc) => handleStateQuery(ctx, svc !== null ? { service: String(svc) } : {}),
    isBusy: () => ctx.runtime.activeSyncState.active,
  });
  ctx.setStateChangedHook(() => stateBroadcaster.schedulePush(200));
  const shutdownRealtime = () => {
    stateBroadcaster.stop();
    ctx.realtimeHub.closeAll();
  };
  deps.onAppReady?.({
    emitStateChanged: (reason) => ctx.emitEvent("state_changed", { reason }),
    shutdownRealtime,
  });
  const {
    auth,
    distDir,
    isAllowedOrigin,
    isDraining,
    isHostAllowed,
    resolvePeerIp,
  } = ctx;

  const app = new Elysia({ name: "panedeck" })
    .onStop(shutdownRealtime)
    .use(
      cors({
        origin: (request) => isAllowedOrigin(request.headers.get("origin"), request.headers.get("host")),
        credentials: true,
        methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allowedHeaders: [
          "Content-Type",
          "Authorization",
          "X-PaneDeck-Token",
          "X-PaneDeck-CSRF",
        ],
      })
    )
    .onBeforeHandle({ as: "global" }, ({ request, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      const secure = auth.isHttpsRequest(request, peerIp);

      set.headers["X-Robots-Tag"] = "noindex, nofollow, noarchive, nosnippet";
      set.headers["X-Content-Type-Options"] = "nosniff";
      set.headers["X-Frame-Options"] = "DENY";
      set.headers["Referrer-Policy"] = "no-referrer";
      set.headers["Cross-Origin-Opener-Policy"] = "same-origin";
      set.headers["Cross-Origin-Resource-Policy"] = "same-origin";
      set.headers["Permissions-Policy"] =
        "camera=(), microphone=(), geolocation=(), payment=(), usb=()";
      set.headers["Content-Security-Policy"] = CSP_POLICY;
      if (secure) {
        set.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains";
      }

      const ua = request.headers.get("user-agent") ?? "";
      if (LINK_PREVIEW_CRAWLERS.test(ua)) {
        set.status = 403;
        return "";
      }

      // Anti-DNS-Rebinding: reject unknown Host headers
      const reqUrl = new URL(request.url);
      const hostHeader = request.headers.get("host");
      const reqHostname = normalizeHostname(hostHeader) || reqUrl.hostname.toLowerCase();
      if (reqHostname && !isHostAllowed(reqHostname)) {
        set.status = 403;
        return { ok: false, error: "invalid_host" };
      }

      const pathname = reqUrl.pathname;
      if (pathname.startsWith("/api/")) {
        set.headers["Cache-Control"] = "no-store";

        const isMutating = !["GET", "HEAD", "OPTIONS"].includes(request.method);
        const isWsPath = pathname === "/api/ws";

        if (isWsPath && reqUrl.searchParams.has("token")) {
          set.status = 410;
          return { ok: false, error: "query_token_removed" };
        }

        if (isMutating && pathname.startsWith("/api/auth/")) {
          const cap = pathname.includes("/passkey") ? 16_384 : MAX_AUTH_BODY_BYTES;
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
      }
    })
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
    .use(createControlRoutes(ctx))
    .get("/*", async ({ request, set, server }) => {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/api/")) {
        set.status = 404;
        return { ok: false, error: "not_found" };
      }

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
        if (ticket) {
          const peerIp = resolvePeerIp(request, server);
          const clientIp = auth.extractClientIp(request, peerIp);
          if (!auth.consumeLaunchTicket(ticket)) {
            auth.audit.record({ kind: "ticket_exchange", ok: false, clientIp });
            set.status = 401;
            set.headers["Cache-Control"] = "no-store";
            return "Invalid or expired launch ticket";
          }
          const issued = auth.issueSession({
            authMethod: "ticket",
            clientIp,
            userAgent: request.headers.get("user-agent"),
            secure: auth.isHttpsRequest(request, peerIp),
            grantInitialStepUp: true,
          });
          auth.audit.record({
            kind: "ticket_exchange",
            ok: true,
            clientIp,
            sidPrefix: issued.session.sid.slice(0, 8),
          });
          const headers = new Headers({
            Location: "/",
            "Cache-Control": "no-store",
            "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
          });
          for (const c of issued.setCookies) headers.append("Set-Cookie", c);
          return new Response(null, { status: 302, headers });
        }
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

      const staticHeaders = {
        "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
        "Content-Security-Policy": CSP_POLICY,
      };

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
    });

  return app;
}

export type App = ReturnType<typeof createApp>;
