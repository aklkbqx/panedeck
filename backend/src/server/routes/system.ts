import { Elysia, t } from "elysia";
import {
  APP_VERSION,
  redactConfig,
  type ModulesConfig,
  type MonitorConfig,
  type SecurityTier,
} from "../../config";
import type { DdcStatusResponse } from "../../ddc";
import type { LogCategory, LogLevel } from "../../logger";
import {
  HARD_BLOCKLIST_HEX,
  SAFE_INSPECTOR_VCP_CODES,
  computeVcpDiff,
  exportCommunityProfileYaml,
  loadCommunityProfiles,
  matchMonitorProfile,
  parseMccsCapabilities,
  resolveEffectiveDisplayName,
} from "../../profiles";
import { MAX_SSE_CLIENTS, buildBaseSecurityHeaders, type AppContext } from "../context";
import { getProbeCache, readCachedDisplay, readFastDdcStatus } from "../state-probe-cache";

const VALID_LOG_LEVELS = new Set<LogLevel>(["debug", "info", "warn", "error"]);
const VALID_LOG_CATS = new Set<LogCategory>([
  "mode",
  "ddc",
  "usb",
  "kvm",
  "audio",
  "pbp-watcher",
  "relay",
  "power",
  "remote",
  "http",
  "system",
]);

function handleLogsQuery(ctx: AppContext, query: Record<string, string | undefined>) {
  const levelRaw = typeof query.level === "string" ? query.level.trim().toLowerCase() : "";
  const catRaw = typeof query.category === "string" ? query.category.trim().toLowerCase() : "";
  const searchRaw = typeof query.q === "string" ? query.q.trim().slice(0, 120) : "";
  const limitRaw = typeof query.limit === "string" ? Number.parseInt(query.limit, 10) : 100;
  return {
    ok: true as const,
    entries: ctx.logger.recent({
      level: VALID_LOG_LEVELS.has(levelRaw as LogLevel) ? (levelRaw as LogLevel) : undefined,
      category: VALID_LOG_CATS.has(catRaw as LogCategory) ? (catRaw as LogCategory) : undefined,
      search: searchRaw.length > 0 ? searchRaw : undefined,
      limit: Number.isFinite(limitRaw) ? Math.max(1, Math.min(limitRaw, 300)) : 100,
    }),
    stats: ctx.logger.stats(),
  };
}

function handleSseEvents(
  ctx: AppContext,
  request: Request,
  server: Parameters<AppContext["resolvePeerIp"]>[1],
  set: { status?: number | string }
) {
  const { auth, realtimeHub, resolvePeerIp, sseEncoder } = ctx;
  if (realtimeHub.sseClients.size >= MAX_SSE_CLIENTS) {
    set.status = 429;
    return { ok: false, error: "too_many_sse_clients" };
  }
  const peerIp = resolvePeerIp(request, server);
  const secure = auth.isHttpsRequest(request, peerIp);
  const authCtx = auth.enabled
    ? auth.authenticateRequest(request, peerIp)
    : null;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const cleanup = () => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    if (controllerRef) {
      const ref = controllerRef;
      controllerRef = null;
      realtimeHub.removeSseClient(ref);
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      if (
        !realtimeHub.addSseClient(controller, {
          sid: authCtx?.session?.sid,
          viaBearer: authCtx?.viaBearer,
          onClose: cleanup,
        })
      ) {
        cleanup();
        controller.close();
        return;
      }
      controller.enqueue(
        sseEncoder.encode(
          `event: connected\ndata: ${JSON.stringify({ service: "panedeck", version: APP_VERSION, timestamp: new Date().toISOString() })}\n\n`
        )
      );
      heartbeat = setInterval(() => {
        try {
          controller.enqueue(sseEncoder.encode(": keepalive\n\n"));
        } catch {
          cleanup();
        }
      }, 25_000);
      request.signal.addEventListener("abort", () => {
        cleanup();
        try {
          controller.close();
        } catch {
          // already closed
        }
      });
    },
    cancel: cleanup,
  }, { highWaterMark: 64 });
  return new Response(stream, {
    headers: {
      ...buildBaseSecurityHeaders(secure),
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store, must-revalidate",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

async function handleInspectorSnapshot(ctx: AppContext, svc: string, set: { status?: number | string }) {
  const startedAt = Date.now();
  const snapArgs = svc ? ["safe-snapshot", "--service", svc] : ["safe-snapshot"];
  const hwSnap = await ctx.ddc.run(snapArgs);
  if (hwSnap.ok && hwSnap.values && typeof hwSnap.values === "object") {
    return {
      ok: true as const,
      readOnly: true as const,
      elapsedMs: Date.now() - startedAt,
      hardBlocklist: HARD_BLOCKLIST_HEX,
      values: hwSnap.values as Record<string, { current: number; max?: number }>,
    };
  }
  const errStr = typeof hwSnap.error === "string" ? hwSnap.error : "";
  const shouldFallback = hwSnap.ok !== false || errStr === "invalid_arguments" || errStr === "unknown_command";
  if (!shouldFallback) {
    set.status = 502;
    return {
      ok: false as const,
      error: errStr || "ddc_unavailable",
      readOnly: true as const,
      elapsedMs: Date.now() - startedAt,
      hardBlocklist: HARD_BLOCKLIST_HEX,
    };
  }
  const values: Record<string, { current: number; max?: number }> = {};
  for (const hex of SAFE_INSPECTOR_VCP_CODES) {
    const res = await ctx.ddc.run(svc ? ["get", hex, "--service", svc] : ["get", hex]);
    if (res.ok && typeof res.current === "number") {
      values[hex] = { current: res.current, max: typeof res.max === "number" ? res.max : undefined };
    }
  }
  return {
    ok: true as const,
    readOnly: true as const,
    elapsedMs: Date.now() - startedAt,
    hardBlocklist: HARD_BLOCKLIST_HEX,
    values,
  };
}

function handleSetupComplete(
  ctx: AppContext,
  request: Request,
  server: Parameters<AppContext["resolvePeerIp"]>[1],
  body: {
    securityTier?: SecurityTier;
    profileId?: string;
    monitorName?: string;
    applyProfile?: boolean;
    modules?: Partial<ModulesConfig>;
  },
  set: { status?: number | string }
) {
  const { auth, emitEvent, requireStepUp, resolvePeerIp, store } = ctx;
  const cur = store.read();
  if (cur.setupCompleted) {
    const authCtx = auth.authenticateRequest(request, resolvePeerIp(request, server));
    const stepErr = requireStepUp(authCtx, set);
    if (stepErr) return stepErr;
  }
  const next = store.update((latest) => {
    const patch: Partial<MonitorConfig> = {
      setupCompleted: true,
      securityTier: body.securityTier ?? latest.securityTier,
      profileId: body.profileId ?? latest.profileId,
      monitorName: body.monitorName?.trim() || latest.monitorName,
      ...(body.modules ? { modules: { ...latest.modules, ...body.modules } } : {}),
    };
    if (body.applyProfile && body.profileId) {
      const found = loadCommunityProfiles().find((p) => p.id === body.profileId);
      if (found) {
        patch.monitorName = found.displayName;
        if (found.pbpVcp && found.verified === true) {
          patch.split = {
            ...latest.split,
            pbpOnVcp: found.pbpVcp,
            pbpOnValue: found.pbpOnValue,
            pbpOffVcp: found.pbpVcp,
            pbpOffValue: found.pbpOffValue,
            pbpSwapVcp: found.pbpSwapVcp,
            pbpSwapValue: found.pbpSwapValue,
          };
        }
        if (found.inputs.length > 0) {
          patch.inputs = found.inputs.map((inp) => ({
            id: inp.id,
            vcpValue: inp.value,
            hex: inp.hex,
            portLabel: inp.label,
            deviceName: inp.label,
          }));
        }
        if (typeof found.usbBounceInputVcp === "number") {
          patch.modes = {
            ...latest.modes,
            mac: { ...latest.modes.mac, usbBounceInputVcp: found.usbBounceInputVcp },
          };
        }
      }
    }
    return patch;
  });
  emitEvent("state_changed", { reason: "setup_complete", profileId: next.profileId });
  return { ok: true as const, config: redactConfig(next) };
}

export function createSystemRoutes(ctx: AppContext) {
  const { auth, ddc, logger, requireStepUp, resolvePeerIp, runtime, store } = ctx;

  return new Elysia({ prefix: "/api" })
    .get("/logs", ({ query }) => handleLogsQuery(ctx, query))
    .get("/logs/export", ({ request, server }) => {
      const secure = auth.isHttpsRequest(request, resolvePeerIp(request, server));
      return new Response(logger.exportNdjson(), {
        headers: {
          ...buildBaseSecurityHeaders(secure),
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Content-Disposition": 'attachment; filename="panedeck-logs.jsonl"',
          "Cache-Control": "no-store",
        },
      });
    })
    .delete("/logs", ({ request, set, server }) => {
      const peerIp = resolvePeerIp(request, server);
      const authCtx = auth.authenticateRequest(request, peerIp);
      const stepErr = requireStepUp(authCtx, set);
      if (stepErr) return stepErr;
      logger.clear();
      auth.audit.record({ kind: "logs_cleared", ok: true, clientIp: auth.extractClientIp(request, peerIp), sidPrefix: authCtx.session?.sid.slice(0, 8) });
      return { ok: true as const, stats: logger.stats() };
    })
    .get("/health", () => ({ ok: true, service: "panedeck", version: APP_VERSION, time: new Date().toISOString() }))
    .get("/events", ({ request, set, server }) => handleSseEvents(ctx, request, server, set))
    .get("/profiles", async () => {
      const cache = getProbeCache(runtime);
      const config = store.read();
      const [display, statusRaw] = await Promise.all([
        readCachedDisplay(ctx, cache, false),
        readFastDdcStatus(ctx, {
          ddcArgs: ["status", "--fast"],
          stateKey: "fast:",
          full: false,
          bypass: false,
          localSilentNow: ctx.isLocalDdcSilentFast(config),
          localQuietNow: ctx.isLocalDdcQuiet(),
        }),
      ]);
      const status = statusRaw as unknown as DdcStatusResponse;
      const profiles = loadCommunityProfiles();
      const matched = matchMonitorProfile({
        displayName: resolveEffectiveDisplayName(display.name, config.monitorName),
        edidPnp: display.edidPnp,
        edidProductCode: display.edidProductCode,
        configuredProfileId: config.profileId,
        capabilitiesRaw: runtime.cachedCaps?.capabilities,
        ddcResponsive: status.responsive !== false && status.ok,
        profiles,
      });
      return {
        ok: true as const,
        display,
        matched,
        profiles,
        hardBlocklist: HARD_BLOCKLIST_HEX,
        safeInspectorCodes: SAFE_INSPECTOR_VCP_CODES,
        parsedCapabilities: runtime.cachedCaps?.capabilities ? parseMccsCapabilities(runtime.cachedCaps.capabilities) : null,
      };
    })
    .post("/inspector/snapshot", ({ query, set }) =>
      handleInspectorSnapshot(ctx, typeof query.service === "string" && /^\d+$/.test(query.service) ? query.service : "", set)
    )
    .post(
      "/inspector/diff",
      ({ body }) => {
        const diffs = computeVcpDiff(body.before ?? {}, body.after ?? {});
        const cfg = store.read();
        return {
          ok: true as const,
          diffs,
          yaml: exportCommunityProfileYaml({
            displayName: body.displayName?.trim() || cfg.monitorName,
            vendor: body.vendor?.trim() || "Custom",
            edidPnp: body.edidPnp?.trim() || "ANY",
            aspectRatio: body.aspectRatio?.trim() || "16:9",
            nativeWidth: body.nativeWidth,
            nativeHeight: body.nativeHeight,
            diffs,
          }),
          hardBlocklist: HARD_BLOCKLIST_HEX,
        };
      },
      {
        body: t.Object({
          before: t.Record(t.String(), t.Object({ current: t.Number(), max: t.Optional(t.Number()) })),
          after: t.Record(t.String(), t.Object({ current: t.Number(), max: t.Optional(t.Number()) })),
          displayName: t.Optional(t.String()),
          vendor: t.Optional(t.String()),
          edidPnp: t.Optional(t.String()),
          aspectRatio: t.Optional(t.String()),
          nativeWidth: t.Optional(t.Number()),
          nativeHeight: t.Optional(t.Number()),
        }),
      }
    )
    .post(
      "/setup/complete",
      ({ request, body, set, server }) =>
        handleSetupComplete(ctx, request, server, body as Parameters<typeof handleSetupComplete>[3], set),
      {
        body: t.Object({
          securityTier: t.Optional(t.Union([t.Literal("localhost"), t.Literal("lan"), t.Literal("tunnel")])),
          profileId: t.Optional(t.String()),
          monitorName: t.Optional(t.String()),
          applyProfile: t.Optional(t.Boolean()),
          modules: t.Optional(
            t.Object({
              pbp: t.Optional(t.Boolean()),
              kvm: t.Optional(t.Boolean()),
              kvmProvider: t.Optional(t.String()),
              audio: t.Optional(t.Boolean()),
              audioProvider: t.Optional(t.String()),
              peerRelay: t.Optional(t.Boolean()),
            })
          ),
        }),
      }
    );
}
