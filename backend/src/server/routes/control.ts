import { Elysia, t } from "elysia";
import {
  DANGEROUS_VCP_CODES,
  parseIntStrict,
  redactConfig,
  toHexByte,
  type MonitorConfig,
} from "../../config";
import { sanitizeHosts } from "../../config-sanitize";
import { validateConfigPatch } from "../../config-validate-patch";
import { statusServiceIdxFrom, type AppContext } from "../context";
import { monitorKeyFor, cancelPhase2, withPhase1Lock } from "../mode/concurrency";
import { clearStaleActiveSyncForMonitor } from "../mode/phase2-sync";
import { applySyncedSplitLayout } from "../mode/split-layout";
import { executeModeSwitch } from "../mode-orchestrator";
import { invalidateStateProbeCaches, readConnectedDisplays } from "../state-probe-cache";
import { handlePostUsbRoute } from "./control-usb-route";

type RouteSet = { status?: number | string };
type RouteServer = Parameters<AppContext["resolvePeerIp"]>[1];

async function handleGetCapabilities(ctx: AppContext, query: Record<string, string | undefined>) {
  const force = query.refresh === "1";
  const svc = typeof query.service === "string" && /^\d+$/.test(query.service) ? query.service : "";
  if (!svc && !force && ctx.runtime.cachedCaps && Date.now() - ctx.runtime.cachedCaps.fetchedAt < 300_000) {
    return { ok: true, capabilities: ctx.runtime.cachedCaps.capabilities, cached: true };
  }
  const res = await ctx.ddc.run(svc ? ["caps", "--service", svc] : ["caps"]);
  if (!svc && res.ok && typeof res.capabilities === "string") {
    ctx.runtime.cachedCaps = { capabilities: res.capabilities, fetchedAt: Date.now() };
  }
  return res;
}

async function handleGetVcp(
  ctx: AppContext,
  rawCode: string,
  query: Record<string, string | undefined>,
  set: RouteSet
) {
  const code = parseIntStrict(rawCode, 0, 255);
  if (code === null) {
    set.status = 400;
    return { ok: false, error: "invalid_vcp_code" };
  }
  const hex = toHexByte(code);
  const svc = typeof query.service === "string" && /^\d+$/.test(query.service) ? query.service : "";
  if (svc && svc !== "0") {
    const local = await ctx.ddc.run(["get", hex, "--service", svc]);
    if (local.ok !== false && typeof local.current === "number") return local;
    set.status = 502;
    return local;
  }
  const r = await ctx.readBestVcp(ctx.store.read(), hex, { timeoutMs: 1200 });
  if (r.ok) {
    return r.via === "local" && r.raw
      ? r.raw
      : { ok: true, code: hex, current: r.current, max: r.max, via: r.via };
  }
  set.status = 502;
  return r.raw ?? { ok: false, error: r.error ?? "ddc_read_failed" };
}

async function syncBrightnessToOtherDisplays(
  ctx: AppContext,
  value: number,
  serviceIndex: number | undefined,
  writtenRaw: Record<string, unknown> | undefined
): Promise<number> {
  let count = 0;
  const allDisplays = await readConnectedDisplays(ctx, { full: false, bypass: false, skipProbe: true });
  const targetSvcIdx = typeof serviceIndex === "number" ? serviceIndex : (statusServiceIdxFrom(writtenRaw) ?? 0);
  const primaryExternalId =
    serviceIndex === undefined
      ? (allDisplays.find((d) => !d.builtin && d.serviceIndex === targetSvcIdx)?.id ??
        allDisplays.find((d) => !d.builtin && d.isMain)?.id ??
        allDisplays.find((d) => !d.builtin)?.id ??
        null)
      : null;
  for (const disp of allDisplays) {
    if (disp.asleep || disp.mirrored) continue;
    if (disp.serviceIndex === targetSvcIdx) continue;
    if (primaryExternalId && disp.id === primaryExternalId) continue;
    let r: Record<string, unknown>;
    if (disp.serviceIndex !== null && disp.ddcSupported !== false) {
      r = await ctx.ddc.run(["set", "0x10", String(value), "--service", String(disp.serviceIndex)]);
      if (r.ok === false && disp.ddcSupported === null) {
        r = await ctx.ddc.run(["gamma-set", String(value), "--display", disp.id]);
      }
    } else {
      r = await ctx.ddc.run(["gamma-set", String(value), "--display", disp.id]);
    }
    if (r.ok !== false) count++;
  }
  return count;
}

async function handlePostVcp(
  ctx: AppContext,
  body: { code: string | number; value: string | number; serviceIndex?: number; syncAllDisplays?: boolean },
  set: RouteSet
) {
  const code = parseIntStrict(body.code, 0, 255);
  const value = parseIntStrict(body.value, 0, 65535);
  if (code === null || value === null) {
    set.status = 400;
    return { ok: false, error: "invalid_vcp_or_value" };
  }
  if (DANGEROUS_VCP_CODES.has(code)) {
    ctx.logger.warn("ddc", "vcp.blocked", `Blocked factory-reset VCP ${toHexByte(code)}`, {
      meta: { code: toHexByte(code), value },
    });
    set.status = 400;
    return {
      ok: false,
      error: "blocked_reset_vcp",
      message: `Factory-reset VCP ${toHexByte(code)} is unconditionally blocked.`,
    };
  }
  const monitorKey = monitorKeyFor(body.serviceIndex);
  return withPhase1Lock(ctx.runtime, monitorKey, async () => {
    const startedAt = Date.now();
    if (code === 0x60) {
      cancelPhase2(ctx.runtime, monitorKey);
      clearStaleActiveSyncForMonitor(ctx, monitorKey, ctx.runtime.transitionGen);
    }
    ctx.invalidateDdcCache();
    invalidateStateProbeCaches(ctx.runtime);
    const written = await ctx.writeBestVcp(ctx.store.read(), toHexByte(code), value, {
      serviceIndex: body.serviceIndex,
      respectQuietWindow: true,
    });
    const res: Record<string, unknown> = written.ok
      ? written.via === "local" && written.raw
        ? { ...written.raw, ...(written.peerError ? { peerError: written.peerError } : {}) }
        : {
            ok: true,
            code: toHexByte(code),
            written: value,
            via: written.via,
            ...(written.peerError ? { peerError: written.peerError } : {}),
          }
      : {
          ...(written.raw ?? {}),
          ok: false,
          error:
            written.error ??
            (typeof written.raw?.error === "string" ? written.raw.error : "ddc_failed"),
          ...(written.peerError ? { peerError: written.peerError } : {}),
        };

    let syncedCount = res.ok ? 1 : 0;
    if (code === 0x10 && body.syncAllDisplays === true) {
      syncedCount += await syncBrightnessToOtherDisplays(ctx, value, body.serviceIndex, written.raw);
    }

    if (res.ok && (body.serviceIndex === undefined || body.serviceIndex === 0)) {
      const cur = ctx.store.read();
      const swapCode = cur.split.pbpSwapVcp ? parseIntStrict(cur.split.pbpSwapVcp, 0, 255) : null;
      if (
        swapCode !== null &&
        code === swapCode &&
        (cur.split.pbpSwapValue === null || cur.split.pbpSwapValue === value) &&
        (await ctx.checkDisplay()).pbpDetected
      ) {
        const nextLayout = cur.split.layout === "mac-left" ? "mac-right" : "mac-left";
        const next = applySyncedSplitLayout(ctx, nextLayout);
        await ctx.kvm.writeConfigs(next.split, next.modules.kvmProvider);
        const kvmStatus =
          next.modules.kvmProvider !== "deskflow"
            ? await ctx.kvm.getStatus(next.split, next.modules.kvmProvider, next.peerRelay)
            : await ctx.kvm.getStatus(next.split, undefined, next.peerRelay);
        if (kvmStatus.serverRunning) {
          const providerOpt =
            next.modules.kvmProvider !== "deskflow" ? { provider: next.modules.kvmProvider } : {};
          void ctx.kvm.restart(next.split, {
            windowsSshAlias: next.audio.windowsSshAlias,
            peerRelay: next.peerRelay,
            ...providerOpt,
          }).catch(() => {});
        }
        ctx.emitEvent("state_changed", { reason: "vcp_pbp_swap", layout: nextLayout });
      }
    }

    ctx.invalidateDdcCache();
    invalidateStateProbeCaches(ctx.runtime);
    const durationMs = Date.now() - startedAt;
    const isSlider = code === 0x10 || code === 0x12 || code === 0x62;
    if (!res.ok || !isSlider) {
      ctx.logger.record({
        level: res.ok ? "info" : "error",
        category: "ddc",
        action: "vcp.set",
        ok: Boolean(res.ok),
        durationMs,
        message: res.ok
          ? `Set VCP ${toHexByte(code)} = ${value}`
          : `Failed VCP ${toHexByte(code)} = ${value}: ${String(res.error ?? "ddc_failed")}`,
        meta: {
          code: toHexByte(code),
          value,
          error: res.error,
          ...(written.peerError ? { peerError: written.peerError } : {}),
        },
      });
    }
    const resolvedSvcIdx =
      typeof body.serviceIndex === "number" ? body.serviceIndex : statusServiceIdxFrom(written.raw);
    if (!res.ok && syncedCount === 0) set.status = 502;
    else {
      ctx.emitEvent("vcp_confirmed", {
        code: toHexByte(code),
        value,
        ...(resolvedSvcIdx !== null ? { serviceIndex: resolvedSvcIdx } : {}),
      });
    }
    return {
      ...res,
      ok: Boolean(res.ok || syncedCount > 0),
      ...(body.syncAllDisplays ? { syncedCount } : {}),
      durationMs,
    };
  });
}

async function handlePostMacro(
  ctx: AppContext,
  body: { actions: Array<{ vcp: string | number; value: number | string; delayMs?: number }>; serviceIndex?: number },
  set: RouteSet
) {
  // Pre-validate every action before issuing any DDC write so invalid/blocked entries fail atomically.
  const validated: Array<{ code: number; hex: string; value: number; delayMs: number }> = [];
  for (const act of body.actions) {
    const code = parseIntStrict(act.vcp, 0, 255);
    const value = parseIntStrict(act.value, 0, 65535);
    if (code === null || value === null) {
      set.status = 400;
      return { ok: false, error: "invalid_action_entry" };
    }
    if (DANGEROUS_VCP_CODES.has(code)) {
      set.status = 400;
      return { ok: false, error: "blocked_reset_vcp" };
    }
    validated.push({
      code,
      hex: toHexByte(code),
      value,
      delayMs: act.delayMs && act.delayMs > 0 ? Math.min(act.delayMs, 2000) : 0,
    });
  }

  return withPhase1Lock(ctx.runtime, monitorKeyFor(body.serviceIndex), async () => {
    const startedAt = Date.now();
    ctx.invalidateDdcCache();
    invalidateStateProbeCaches(ctx.runtime);
    const config = ctx.store.read();
    const results: Array<Record<string, unknown>> = [];
    for (const act of validated) {
      const wr = await ctx.writeBestVcp(config, act.hex, act.value, { serviceIndex: body.serviceIndex });
      results.push(
        wr.ok
          ? wr.via === "local" && wr.raw
            ? { ...wr.raw, ...(wr.peerError ? { peerError: wr.peerError } : {}) }
            : { ok: true, code: act.hex, written: act.value, via: wr.via, ...(wr.peerError ? { peerError: wr.peerError } : {}) }
          : {
              ...(wr.raw ?? {}),
              ok: false,
              error: wr.error ?? (typeof wr.raw?.error === "string" ? wr.raw.error : "ddc_failed"),
              ...(wr.peerError ? { peerError: wr.peerError } : {}),
            }
      );
      if (act.delayMs > 0) await ctx.waitMs(act.delayMs);
    }
    const ok = results.every((r) => r.ok !== false);
    ctx.invalidateDdcCache();
    invalidateStateProbeCaches(ctx.runtime);
    const durationMs = Date.now() - startedAt;
    ctx.logger.record({
      level: ok ? "info" : "error",
      category: "ddc",
      action: "macro.run",
      ok,
      durationMs,
      message: ok
        ? `Applied preset macro (${validated.length} steps)`
        : `Preset macro failed (${validated.length} steps)`,
      meta: { steps: validated.length },
    });
    if (!ok) set.status = 502;
    else ctx.emitEvent("state_changed", { reason: "macro" });
    return { ok, results, durationMs };
  });
}

function classifyConfigChanges(prev: MonitorConfig, patch: Partial<MonitorConfig>) {
  const hostsChanged =
    patch.hosts !== undefined &&
    JSON.stringify(sanitizeHosts(patch.hosts, prev.hosts)) !==
      JSON.stringify(sanitizeHosts(prev.hosts, prev.hosts));
  const modulesRemoteChanged =
    patch.modules !== undefined &&
    ((patch.modules.wol !== undefined && patch.modules.wol !== prev.modules.wol) ||
      (patch.modules.remote !== undefined && patch.modules.remote !== prev.modules.remote) ||
      (patch.modules.remoteProvider !== undefined &&
        patch.modules.remoteProvider !== prev.modules.remoteProvider));
  const sshOrToolsChanged =
    (patch.audio !== undefined &&
      ((patch.audio.windowsSshAlias !== undefined && patch.audio.windowsSshAlias !== prev.audio.windowsSshAlias) ||
        (patch.audio.windowsToolsDir !== undefined && patch.audio.windowsToolsDir !== prev.audio.windowsToolsDir) ||
        (patch.audio.windowsHost !== undefined && patch.audio.windowsHost !== prev.audio.windowsHost))) ||
    (patch.split !== undefined &&
      ((patch.split.windowsToolsDir !== undefined && patch.split.windowsToolsDir !== prev.split.windowsToolsDir) ||
        (patch.split.windowsHost !== undefined && patch.split.windowsHost !== prev.split.windowsHost)));
  const securitySensitiveChanged =
    hostsChanged ||
    modulesRemoteChanged ||
    sshOrToolsChanged ||
    (patch.publicHost !== undefined && patch.publicHost !== prev.publicHost) ||
    (patch.securityTier !== undefined && patch.securityTier !== prev.securityTier) ||
    (patch.authAccess !== undefined &&
      ((patch.authAccess.autoUnlockLocalhost !== undefined &&
        patch.authAccess.autoUnlockLocalhost !== prev.authAccess.autoUnlockLocalhost) ||
        (patch.authAccess.autoUnlockLan !== undefined &&
          patch.authAccess.autoUnlockLan !== prev.authAccess.autoUnlockLan))) ||
    (patch.peerRelay !== undefined &&
      ((patch.peerRelay.enabled ?? prev.peerRelay.enabled) !== prev.peerRelay.enabled ||
        (patch.peerRelay.windowsUrl ?? prev.peerRelay.windowsUrl) !== prev.peerRelay.windowsUrl ||
        patch.peerRelay.token !== undefined)) ||
    (patch.primaryRelay !== undefined &&
      ((patch.primaryRelay.enabled ?? prev.primaryRelay?.enabled ?? false) !== (prev.primaryRelay?.enabled ?? false) ||
        (patch.primaryRelay.url ?? prev.primaryRelay?.url ?? "") !== (prev.primaryRelay?.url ?? "") ||
        patch.primaryRelay.token !== undefined));
  return { hostsChanged, modulesRemoteChanged, securitySensitiveChanged };
}

async function handlePutConfig(
  ctx: AppContext,
  request: Request,
  body: unknown,
  set: RouteSet,
  server: RouteServer
) {
  const prev = ctx.store.read();
  const patch = body as Partial<MonitorConfig>;
  const { hostsChanged, modulesRemoteChanged, securitySensitiveChanged } = classifyConfigChanges(prev, patch);
  const peerIp = ctx.resolvePeerIp(request, server);
  let authCtxForAudit: ReturnType<typeof ctx.auth.authenticateRequest> | null = null;
  if (securitySensitiveChanged) {
    authCtxForAudit = ctx.auth.authenticateRequest(request, peerIp);
    const stepErr = ctx.requireStepUp(authCtxForAudit, set, {
      reason: hostsChanged || modulesRemoteChanged ? "host_config" : "config_security",
    });
    if (stepErr) return stepErr;
  }

  const invalidFields = validateConfigPatch(patch);
  if (invalidFields.length > 0) {
    set.status = 400;
    return { ok: false, error: "invalid_config_fields", fields: invalidFields };
  }

  const next = ctx.store.patch(patch);
  invalidateStateProbeCaches(ctx.runtime);
  if (hostsChanged || modulesRemoteChanged) {
    ctx.auth.audit.record({
      kind: "config_hosts_update",
      ok: true,
      clientIp: ctx.auth.extractClientIp(request, peerIp),
      sidPrefix: authCtxForAudit?.session?.sid.slice(0, 8),
      detail: `hosts=${next.hosts.length},remote=${next.modules.remote ? next.modules.remoteProvider : "off"}`,
    });
  }
  if (
    prev.peerRelay.enabled !== next.peerRelay.enabled ||
    prev.peerRelay.windowsUrl !== next.peerRelay.windowsUrl ||
    (prev.primaryRelay?.enabled ?? false) !== (next.primaryRelay?.enabled ?? false) ||
    (prev.primaryRelay?.url ?? "") !== (next.primaryRelay?.url ?? "")
  ) {
    ctx.markLocalDdcAlive();
    ctx.invalidateDdcCache();
  }

  const splitChanged =
    prev.split.layout !== next.split.layout ||
    prev.split.swapCmdCtrlOnWindows !== next.split.swapCmdCtrlOnWindows ||
    prev.split.deskflowPort !== next.split.deskflowPort ||
    prev.split.macScreenName !== next.split.macScreenName ||
    prev.split.windowsScreenName !== next.split.windowsScreenName;

  if (splitChanged) {
    const kvmProviderOpt = next.modules.kvmProvider !== "deskflow" ? { provider: next.modules.kvmProvider } : {};
    await ctx.kvm.writeConfigs(next.split, next.modules.kvmProvider);
    const status =
      next.modules.kvmProvider !== "deskflow"
        ? await ctx.kvm.getStatus(next.split, next.modules.kvmProvider, next.peerRelay)
        : await ctx.kvm.getStatus(next.split, undefined, next.peerRelay);
    if (status.serverRunning) {
      await ctx.kvm.restart(next.split, {
        windowsSshAlias: next.audio.windowsSshAlias,
        peerRelay: next.peerRelay,
        ...kvmProviderOpt,
      });
    }
  }

  ctx.logger.info("system", "config.update", "Updated PaneDeck configuration", {
    meta: {
      splitChanged,
      autoStartDeskflowOnSplit: next.split.autoStartDeskflowOnSplit,
      peerRelayEnabled: next.peerRelay.enabled,
    },
  });
  ctx.emitEvent("state_changed", { reason: "config_update" });
  return { ok: true as const, config: redactConfig(next) };
}

export function createControlRoutes(ctx: AppContext) {
  return new Elysia({ prefix: "/api" })
    .get("/capabilities", ({ query }) => handleGetCapabilities(ctx, query))
    .get("/vcp/:code", ({ params, query, set }) => handleGetVcp(ctx, params.code, query, set))
    .post("/vcp", ({ body, set }) => handlePostVcp(ctx, body, set), {
      body: t.Object({
        code: t.Union([t.String(), t.Number()]),
        value: t.Union([t.String(), t.Number()]),
        serviceIndex: t.Optional(t.Integer({ minimum: 0, maximum: 7 })),
        syncAllDisplays: t.Optional(t.Boolean()),
      }),
    })
    .post(
      "/mode/:modeId",
      ({ params, query, body, set }) => {
        const querySvc =
          typeof query.service === "string" && /^[0-7]$/.test(query.service)
            ? Number.parseInt(query.service, 10)
            : undefined;
        return executeModeSwitch(
          ctx,
          params.modeId,
          {
            inputVcp: body?.inputVcp,
            syncQuery: typeof query.sync === "string" ? query.sync : undefined,
            syncBody: body?.sync,
            serviceIndex: body?.serviceIndex ?? querySvc,
            repairSources: body?.repairSources === true || query.repair === "1",
          },
          set
        );
      },
      {
        body: t.Optional(
          t.Object({
            inputVcp: t.Optional(t.Union([t.Number(), t.String()])),
            sync: t.Optional(t.Boolean()),
            serviceIndex: t.Optional(t.Integer({ minimum: 0, maximum: 7 })),
            repairSources: t.Optional(t.Boolean()),
          })
        ),
      }
    )
    .post("/usb-route", ({ body, set }) => handlePostUsbRoute(ctx, body, set), {
      body: t.Object({
        target: t.Union([t.Literal("mac"), t.Literal("windows")]),
        returnToInput: t.Optional(t.Union([t.Number(), t.String()])),
      }),
    })
    .post("/macro", ({ body, set }) => handlePostMacro(ctx, body, set), {
      body: t.Object({
        actions: t.Array(
          t.Object({
            vcp: t.Union([t.String(), t.Number()]),
            value: t.Union([t.Number(), t.String()]),
            delayMs: t.Optional(t.Number({ minimum: 0, maximum: 2000 })),
          }),
          { minItems: 1, maxItems: 12 }
        ),
        serviceIndex: t.Optional(t.Integer({ minimum: 0, maximum: 7 })),
      }),
    })
    .post("/scan", async ({ set }) => {
      const res = await ctx.ddc.run(["scan"]);
      if (!res.ok) set.status = 502;
      return res;
    })
    .get("/config", () => ({ ok: true as const, config: redactConfig(ctx.store.read()) }))
    .put("/config", ({ request, body, set, server }) => handlePutConfig(ctx, request, body, set, server), {
      body: t.Record(t.String(), t.Any()),
    });
}
