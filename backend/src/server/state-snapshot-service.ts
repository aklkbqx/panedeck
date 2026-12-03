import { redactConfig, type MonitorConfig } from "../config";
import {
  computePbpDetected,
  getNetworkUrls,
  type ConnectedDisplay,
  type DdcStatusResponse,
  type DisplaySummary,
  type PeerHealth,
  type UsbHubStatus,
  type VcpValueEntry,
} from "../ddc";
import { matchMonitorProfile, resolveEffectiveDisplayName } from "../profiles";
import { hostLabel, isPbpVcpActive, type ActiveMode, type AppContext } from "./context";
import {
  BRIDGE_CACHE_TTL_MS,
  DISPLAYS_CACHE_TTL_MS,
  FAILED_DDC_CACHE_TTL_MS,
  FAST_DDC_CACHE_TTL_MS,
  PEER_HEALTH_CACHE_TTL_MS,
  PEER_HEALTH_TIMEOUT_MS,
  PROBE_CACHE_TTL_MS,
  SLOW_STATE_WARN_MS,
  getProbeCache,
  invalidateBridgeProbeCaches,
  invalidateStateProbeCaches,
  readCachedAudio,
  readCachedDisplay,
  readCachedKvm,
  readCachedPeerHealth,
  readCachedPrimaryHealth,
  readCachedUsb,
  readConnectedDisplays,
  readFastDdcStatus,
  syncExternalInvalidations,
  type SnapshotProbeCache,
} from "./state-probe-cache";

export {
  BRIDGE_CACHE_TTL_MS,
  DISPLAYS_CACHE_TTL_MS,
  FAILED_DDC_CACHE_TTL_MS,
  FAST_DDC_CACHE_TTL_MS,
  PEER_HEALTH_CACHE_TTL_MS,
  PEER_HEALTH_TIMEOUT_MS,
  PROBE_CACHE_TTL_MS,
  SLOW_STATE_WARN_MS,
  invalidateBridgeProbeCaches,
  invalidateStateProbeCaches,
};

const BASE_PEER_VCP_CODES = ["0x60", "0x10", "0x12", "0x62", "0x14", "0xDC", "0x8D"];

function applySelectedDisplay(
  display: DisplaySummary,
  selectedDisp: ConnectedDisplay | null,
  requestedSvc: number | null,
  hasDisplayInspector: boolean
): DisplaySummary {
  const edidMissing = Boolean(display.edidMissing || selectedDisp?.edidMissing);
  if (edidMissing) return { ...display, edidMissing: true, physicalCount: 0 };
  if (!selectedDisp || (requestedSvc === null && hasDisplayInspector)) return display;
  const selW = selectedDisp.pixelWidth ?? display.pixelWidth;
  const selH = selectedDisp.pixelHeight ?? display.pixelHeight;
  return {
    ...display,
    name: selectedDisp.name,
    resolution:
      selectedDisp.pixelWidth && selectedDisp.pixelHeight
        ? `${selectedDisp.pixelWidth} × ${selectedDisp.pixelHeight}`
        : display.resolution,
    refreshHz: selectedDisp.refreshHz ?? display.refreshHz,
    asleep: selectedDisp.asleep,
    edidMissing: false,
    pixelWidth: selW,
    pixelHeight: selH,
    mirrored: selectedDisp.mirrored,
    pbpDetected: computePbpDetected({ asleep: selectedDisp.asleep, pixelWidth: selW, pixelHeight: selH }),
    edidPnp: selectedDisp.edidPnp ?? display.edidPnp,
    edidProductCode: selectedDisp.modelHex ?? display.edidProductCode,
    aspectRatio: selectedDisp.aspectRatio || display.aspectRatio,
  };
}

function peerCodesFor(pbpKey: string | undefined): string[] {
  return pbpKey && !BASE_PEER_VCP_CODES.includes(pbpKey)
    ? [...BASE_PEER_VCP_CODES, pbpKey]
    : [...BASE_PEER_VCP_CODES];
}

async function resolveDdcWithPeerFallback(
  ctx: AppContext,
  opts: {
    config: MonitorConfig; cache: SnapshotProbeCache; ddcArgs: string[]; status: DdcStatusResponse; skippedLocal: boolean; primaryAsleepSkipped: boolean; localQuietNow: boolean;
    peerHealth: PeerHealth; requestedSvc: number | null; full: boolean; forceFreshDdc: boolean;
    stateKey: string; pbpKey: string | undefined; speculativePeerValues: Record<string, VcpValueEntry> | null;
  }
): Promise<{ status: DdcStatusResponse; extraDdcMs: number }> {
  let status: DdcStatusResponse = { ...opts.status };
  let attemptedLocal = !opts.skippedLocal;
  let extraDdcMs = 0;
  const startEpoch = opts.cache.epoch;
  const startGen = ctx.runtime.transitionGen;

  if (!opts.localQuietNow && !opts.primaryAsleepSkipped && (!opts.peerHealth.reachable || !ctx.isLocalDdcSilentFast(opts.config))) {
    if (!opts.peerHealth.reachable) ctx.markLocalDdcAlive();
    if (opts.skippedLocal) {
      attemptedLocal = true;
      const t0 = Date.now();
      status = { ...((await ctx.ddc.run(opts.ddcArgs)) as unknown as DdcStatusResponse) };
      extraDdcMs += Date.now() - t0;
    }
  }

  const localValues = status.values ?? {};
  const localKeys = Object.keys(localValues);
  const isPrimaryQuery = opts.requestedSvc === null || opts.requestedSvc === 0;
  const localDegraded = isPrimaryQuery && status.ok && attemptedLocal && !localValues["0x10"] && localKeys.length <= 1;

  if (status.ok && attemptedLocal && !localDegraded) {
    ctx.markLocalDdcAlive();
    status.via = "local";
    delete status.error;
  }

  if ((!status.ok || localDegraded) && isPrimaryQuery && ctx.isPeerRelayConfigured(opts.config) && opts.peerHealth.reachable) {
    const peerCached =
      !opts.full && !opts.forceFreshDdc &&
      ctx.runtime.cachedFastDdc?.key === `peer:${opts.stateKey}` &&
      Date.now() - ctx.runtime.cachedFastDdc.at < FAST_DDC_CACHE_TTL_MS
        ? ctx.runtime.cachedFastDdc.value
        : null;
    if (peerCached) {
      status = { ...status, ...(peerCached as unknown as Partial<DdcStatusResponse>) };
      delete status.error;
      return { status, extraDdcMs };
    }
    let values = opts.speculativePeerValues;
    if (!values) {
      const t0 = Date.now();
      values = await ctx.readPeerVcpBatch(opts.config, peerCodesFor(opts.pbpKey), 1800);
      extraDdcMs += Date.now() - t0;
    }
    const peerRichEnough =
      Boolean(values?.["0x60"]) &&
      (!localDegraded || Boolean(values?.["0x10"]) || Object.keys(values ?? {}).length > localKeys.length);
    if (peerRichEnough && values) {
      if (attemptedLocal) ctx.markLocalDdcSilent();
      status.ok = true;
      status.responsive = true;
      status.via = "windows-relay";
      status.values = values;
      delete status.error;
      if (!opts.full && opts.cache.epoch === startEpoch && ctx.runtime.transitionGen === startGen) {
        ctx.runtime.cachedFastDdc = {
          key: `peer:${opts.stateKey}`,
          value: { ok: true, responsive: true, via: "windows-relay", values },
          at: Date.now(),
        };
      }
      return { status, extraDdcMs };
    }
    if (localDegraded) {
      status.via = "local";
      delete status.error;
      return { status, extraDdcMs };
    }
    if (!attemptedLocal && !opts.localQuietNow && !opts.primaryAsleepSkipped) {
      ctx.markLocalDdcAlive();
      const t0 = Date.now();
      status = { ...((await ctx.ddc.run(opts.ddcArgs)) as unknown as DdcStatusResponse) };
      extraDdcMs += Date.now() - t0;
      if (status.ok) {
        status.via = "local";
        delete status.error;
      }
    }
  } else if (localDegraded) {
    status.via = "local";
    delete status.error;
  }
  return { status, extraDdcMs };
}

function resolveActiveMode(
  ctx: AppContext,
  config: MonitorConfig,
  status: DdcStatusResponse,
  display: DisplaySummary,
  usbHub: UsbHubStatus,
  pbpKey: string | undefined
): ActiveMode {
  const currentInput = status.values?.["0x60"]?.current ?? null;
  const pbpVal = pbpKey ? status.values?.[pbpKey]?.current : undefined;
  const pbpExplicitlyOff =
    typeof pbpVal === "number" && config.split.pbpOffValue !== null && pbpVal === config.split.pbpOffValue;

  if (isPbpVcpActive(config.split, status.values) || (!display.asleep && !pbpExplicitlyOff && display.pbpDetected)) {
    ctx.runtime.lastConfirmedMode = "split";
    return "split";
  }
  if (currentInput !== null) {
    if (
      currentInput === config.modes.mac.inputVcp ||
      (typeof config.modes.mac.usbBounceInputVcp === "number" && currentInput === config.modes.mac.usbBounceInputVcp)
    ) {
      ctx.runtime.lastConfirmedMode = "mac";
      return "mac";
    }
    if (currentInput === config.modes.windows.inputVcp) {
      ctx.runtime.lastConfirmedMode = "windows";
      return "windows";
    }
    return null;
  }
  if (!status.ok && !display.asleep && display.physicalCount > 0 && usbHub.hubAttachedToMac) {
    ctx.runtime.lastConfirmedMode = "mac";
    return "mac";
  }
  if (!status.ok && (display.asleep || display.physicalCount === 0) && (ctx.runtime.lastConfirmedMode === "windows" || !usbHub.hubAttachedToMac)) {
    return "windows";
  }
  return null;
}

export function annotateRelayDisplaySupport(
  displays: ConnectedDisplay[],
  selectedDisp: ConnectedDisplay | null,
  requestedSvc: number | null,
  status: Pick<DdcStatusResponse, "ok" | "via">
): ConnectedDisplay[] {
  const isPrimaryQuery = requestedSvc === null || requestedSvc === 0;
  if (!status.ok || status.via !== "windows-relay" || !isPrimaryQuery) return displays;
  const primaryExtId =
    (requestedSvc === 0 ? displays.find((d) => !d.builtin && (d.serviceIndex === 0 || d.index === 0))?.id : null) ??
    selectedDisp?.id ??
    displays.find((d) => !d.builtin && d.isMain)?.id ??
    displays.find((d) => !d.builtin)?.id ??
    null;
  if (!primaryExtId) return displays;
  return displays.map((d) =>
    d.id === primaryExtId && !d.builtin && !d.ddcSupported ? { ...d, ddcSupported: true, transport: "windows-relay" } : d
  );
}

function deriveDisplaySummaryFromConnected(
  displays: ConnectedDisplay[],
  selectedDisp: ConnectedDisplay | null
): DisplaySummary | null {
  if (displays.length === 0) return null;
  const external = displays.filter((d) => !d.builtin);
  const pool = external.length > 0 ? external : displays;
  const primary = selectedDisp ?? pool.find((d) => d.isMain) ?? pool[0];
  if (!primary) return null;
  if (primary.edidMissing) {
    return {
      name: primary.name || "External Display",
      resolution:
        primary.pixelWidth && primary.pixelHeight
          ? `${primary.pixelWidth} × ${primary.pixelHeight}`
          : "No EDID",
      refreshHz: primary.refreshHz,
      asleep: Boolean(primary.asleep),
      pixelWidth: primary.pixelWidth,
      pixelHeight: primary.pixelHeight,
      physicalCount: 0,
      edidMissing: true,
      mirrored: false,
      ghostExtendedRisk: false,
      pbpDetected: false,
      edidPnp: primary.edidPnp,
      edidProductCode: primary.modelHex,
      aspectRatio: primary.aspectRatio || "16:9",
    };
  }
  const sameModelPanels = pool.filter((d) => {
    if (d.edidMissing) return false;
    if (d.vendorHex && primary.vendorHex && d.modelHex && primary.modelHex) {
      return d.vendorHex === primary.vendorHex && d.modelHex === primary.modelHex;
    }
    return d.name === primary.name;
  });
  const physicalCount = sameModelPanels.length || (primary.asleep ? 0 : 1);
  const mirrored = sameModelPanels.some((d) => d.mirrored) || primary.mirrored;
  const ghostExtendedRisk = !primary.asleep && sameModelPanels.length >= 2 && !mirrored;
  return {
    name: primary.name,
    resolution:
      primary.pixelWidth && primary.pixelHeight
        ? `${primary.pixelWidth} × ${primary.pixelHeight}`
        : "External",
    refreshHz: primary.refreshHz,
    asleep: primary.asleep,
    pixelWidth: primary.pixelWidth,
    pixelHeight: primary.pixelHeight,
    physicalCount,
    edidMissing: false,
    mirrored,
    ghostExtendedRisk,
    pbpDetected: computePbpDetected({
      asleep: primary.asleep,
      pixelWidth: primary.pixelWidth,
      pixelHeight: primary.pixelHeight,
    }),
    edidPnp: primary.edidPnp,
    edidProductCode: primary.modelHex,
    aspectRatio: primary.aspectRatio || "16:9",
  };
}

function selectTargetDisplay(displays: ConnectedDisplay[], requestedSvc: number | null): ConnectedDisplay | null {
  return (
    (requestedSvc !== null
      ? displays.find((d) => d.serviceIndex === requestedSvc || d.index === requestedSvc)
      : displays.find((d) => d.isMain && !d.builtin) ?? displays.find((d) => !d.builtin) ?? displays[0]) ?? null
  );
}

function buildKnownRelaysMap(peerHealth: PeerHealth, primaryHealth: PeerHealth) {
  const known = new Map<string, { reachable: boolean; latencyMs?: number; capabilities?: string[] }>();
  if (peerHealth.configured && peerHealth.url) {
    known.set(peerHealth.url, { reachable: peerHealth.reachable, latencyMs: peerHealth.latencyMs, capabilities: peerHealth.capabilities });
  }
  if (primaryHealth.configured && primaryHealth.url) {
    known.set(primaryHealth.url, { reachable: primaryHealth.reachable, latencyMs: primaryHealth.latencyMs, capabilities: primaryHealth.capabilities });
  }
  return known;
}

async function timed<T>(fn: () => Promise<T>) {
  const t0 = Date.now();
  return { value: await fn(), ms: Date.now() - t0 };
}

function startParallelSnapshotProbes(
  ctx: AppContext,
  opts: {
    config: MonitorConfig; cache: SnapshotProbeCache; ddcArgs: string[]; stateKey: string;
    full: boolean; bypass: boolean; localSilentNow: boolean; localQuietNow: boolean;
    shouldSpeculatePeer: boolean; pbpKey: string | undefined;
  }
) {
  const peerP = timed(() => readCachedPeerHealth(ctx, opts.config, opts.cache, opts.bypass));
  const primaryP = timed(() => readCachedPrimaryHealth(ctx, opts.cache, opts.bypass));
  const hostsStatusP = Promise.all([peerP, primaryP]).then(([peerRes, primaryRes]) =>
    timed(() =>
      ctx.powerManager.getAllHostStatuses({
        bypassCache: opts.bypass,
        knownRelays: buildKnownRelaysMap(peerRes.value, primaryRes.value),
      })
    )
  );
  const coreProbes = Promise.all([
    timed(() => readFastDdcStatus(ctx, opts)),
    timed(() => readCachedUsb(ctx, opts.config, opts.cache, opts.bypass)),
    ctx.deps.displayInspector
      ? timed(() => readCachedDisplay(ctx, opts.cache, opts.bypass))
      : Promise.resolve({ value: null as DisplaySummary | null, ms: 0 }),
    timed(() =>
      readConnectedDisplays(ctx, {
        full: opts.full,
        bypass: opts.bypass,
        skipProbe: !opts.full || opts.localSilentNow || opts.localQuietNow,
      })
    ),
    peerP,
    primaryP,
    timed(() => readCachedKvm(ctx, opts.config, opts.cache, opts.bypass)),
    timed(() => readCachedAudio(ctx, opts.config, opts.cache, opts.bypass)),
    opts.shouldSpeculatePeer
      ? timed(() => ctx.readPeerVcpBatch(opts.config, peerCodesFor(opts.pbpKey), 1800))
      : Promise.resolve({ value: null as Record<string, VcpValueEntry> | null, ms: 0 }),
  ]);
  return { coreProbes, hostsStatusP };
}

export interface StateSnapshotRequest {
  full: boolean;
  forceFreshDdc: boolean;
  svc: string;
  stateKey: string;
}

/** Builds a full telemetry state snapshot using tiered TTL caches and parallel hardware probes. */
export async function buildStateSnapshot(ctx: AppContext, opts: StateSnapshotRequest) {
  const startedAt = Date.now();
  const bypass = opts.full || opts.forceFreshDdc;
  const cache = getProbeCache(ctx.runtime);
  syncExternalInvalidations(ctx, cache);

  const ddcArgs = opts.full ? ["status"] : ["status", "--fast"];
  if (opts.svc) ddcArgs.push("--service", opts.svc);
  const config = ctx.store.read();
  const requestedSvc = opts.svc ? Number.parseInt(opts.svc, 10) : null;
  const isPrimaryQuery = requestedSvc === null || requestedSvc === 0;
  const pbpKey = config.split.pbpOnVcp?.trim().toUpperCase().replace(/^0X/, "0x");
  const localQuietNow = ctx.isLocalDdcQuiet();
  const localSilentNow = ctx.isLocalDdcSilentFast(config);
  const peerCachedWarm =
    !bypass && ctx.runtime.cachedFastDdc?.key === `peer:${opts.stateKey}` &&
    Date.now() - ctx.runtime.cachedFastDdc.at < FAST_DDC_CACHE_TTL_MS;
  const shouldSpeculatePeer =
    (localSilentNow || localQuietNow) && isPrimaryQuery && ctx.isPeerRelayConfigured(config) && !peerCachedWarm;

  const { coreProbes, hostsStatusP } = startParallelSnapshotProbes(ctx, {
    config, cache, ddcArgs, stateKey: opts.stateKey, full: opts.full, bypass,
    localSilentNow, localQuietNow, shouldSpeculatePeer, pbpKey,
  });
  const [ddcR, usbR, dispR, dispsR, peerR, primaryR, kvmR, audioR, specPeerR] = await coreProbes;

  const skippedLocal = Boolean((ddcR.value as Record<string, unknown>).skippedLocal);
  const primaryAsleepSkipped = Boolean((ddcR.value as Record<string, unknown>).primaryAsleep);
  delete (ddcR.value as Record<string, unknown>).skippedLocal;
  delete (ddcR.value as Record<string, unknown>).quietWindow;
  delete (ddcR.value as Record<string, unknown>).primaryAsleep;
  const selectedDisp = selectTargetDisplay(dispsR.value, requestedSvc);
  const derived = deriveDisplaySummaryFromConnected(dispsR.value, selectedDisp);
  const dispLooksOffline =
    !dispR.value ||
    dispR.value.name === "Primary Host Offline" ||
    ((dispR.value.asleep || dispR.value.physicalCount === 0) &&
      Boolean(derived && !derived.asleep && derived.physicalCount > 0));
  let baseDisplay: DisplaySummary;
  let displayMs = dispR.ms;
  if (dispR.value && !dispLooksOffline) {
    baseDisplay = dispR.value;
  } else if (derived) {
    baseDisplay = derived;
  } else if (dispR.value) {
    baseDisplay = dispR.value;
  } else {
    const fallbackDisp = await timed(() => readCachedDisplay(ctx, cache, bypass));
    baseDisplay = fallbackDisp.value;
    displayMs = fallbackDisp.ms;
  }
  let display = applySelectedDisplay(baseDisplay, selectedDisp, requestedSvc, Boolean(ctx.deps.displayInspector));
  ctx.syncDisplaySignature(display);
  const primaryAsleepNow = Boolean(display.asleep && display.physicalCount === 0);
  cache.lastDisplayAsleep = primaryAsleepNow;

  const resolved = await resolveDdcWithPeerFallback(ctx, {
    config, cache, ddcArgs, status: ddcR.value as unknown as DdcStatusResponse, skippedLocal,
    primaryAsleepSkipped: primaryAsleepSkipped && primaryAsleepNow,
    localQuietNow: localQuietNow || ctx.isLocalDdcQuiet(), peerHealth: peerR.value,
    requestedSvc, full: opts.full, forceFreshDdc: opts.forceFreshDdc,
    stateKey: opts.stateKey, pbpKey, speculativePeerValues: specPeerR.value,
  });
  const status = resolved.status;
  ddcR.ms += resolved.extraDdcMs + (status.via === "windows-relay" ? specPeerR.ms : 0);
  cache.lastDisplaysRef = ctx.runtime.cachedDisplays;
  cache.lastFastDdcRef = ctx.runtime.cachedFastDdc;
  cache.lastTransitionGen = ctx.runtime.transitionGen;

  const displays = annotateRelayDisplaySupport(dispsR.value, selectedDisp, requestedSvc, status);
  const matchedProfile = matchMonitorProfile({
    displayName: resolveEffectiveDisplayName(display.name, config.monitorName),
    edidPnp: display.edidPnp,
    edidProductCode: display.edidProductCode,
    configuredProfileId: config.profileId,
    capabilitiesRaw: ctx.runtime.cachedCaps?.capabilities,
    ddcResponsive: status.responsive !== false && status.ok,
  });
  if (!display.pbpDetected && computePbpDetected(display, matchedProfile.profile)) {
    display = { ...display, pbpDetected: true };
  }

  const hostsStatusR = await hostsStatusP;
  const activeMode = resolveActiveMode(ctx, config, status, display, usbR.value, pbpKey);
  const resolvedServiceIndex =
    requestedSvc !== null ? requestedSvc : selectedDisp?.serviceIndex ?? (typeof status.serviceIndex === "number" ? status.serviceIndex : null);
  const totalMs = Date.now() - startedAt;
  ctx.logger.observeStateFetch(totalMs);
  const timings = { totalMs, ddcMs: ddcR.ms, displayMs, usbMs: usbR.ms, kvmMs: kvmR.ms, audioMs: audioR.ms, peerMs: peerR.ms, hostsMs: hostsStatusR.ms };
  if (totalMs > SLOW_STATE_WARN_MS) {
    ctx.logger.warn("system", "state.slow", `Slow /api/state poll (${totalMs}ms)`, { ok: true, durationMs: totalMs, meta: timings });
  }

  return {
    ok: true as const, timestamp: new Date().toISOString(), host: hostLabel(),
    runtimeMode: ctx.runtimeMode,
    urls: { publicHost: config.publicHost, ...getNetworkUrls(ctx.port) },
    activeMode, syncState: ctx.runtime.activeSyncState, matchedProfile, peerHealth: peerR.value,
    ...(ctx.runtimeMode === "hub" ? { primaryHealth: primaryR.value } : {}),
    hostsStatus: hostsStatusR.value,
    display, displays, selectedServiceIndex: resolvedServiceIndex, usbHub: usbR.value,
    kvm: { ...kvmR.value, provider: kvmR.value.provider ?? config.modules.kvmProvider },
    audio: { ...audioR.value, provider: audioR.value.provider ?? config.modules.audioProvider },
    ddc: status, timings, config: redactConfig(config),
  };
}
