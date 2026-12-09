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
import type { KnownRelayHealth } from "../hosts/status-probe";
import { matchMonitorProfile, resolveEffectiveDisplayName, type MonitorProfile } from "../profiles";
import { hostLabel, isPbpVcpActive, type ActiveMode, type AppContext } from "./context";
import { applySyncedSplitLayout, inferPhysicalSplitLayout } from "./mode/split-layout";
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
  readCachedGamma,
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

function deriveProvisionalProfile(
  display: { name?: string; edidPnp?: string; edidProductCode?: string },
  config: MonitorConfig,
  capabilitiesRaw?: string
): MonitorProfile {
  return matchMonitorProfile({
    displayName: resolveEffectiveDisplayName(display.name ?? "", config.monitorName),
    edidPnp: display.edidPnp,
    edidProductCode: display.edidProductCode,
    configuredProfileId: config.profileId,
    capabilitiesRaw,
    ddcResponsive: true,
  }).profile;
}

function syncQuietMetaFromDisplay(ctx: AppContext, disp: unknown): void {
  if (!disp || typeof disp !== "object") return;
  const rec = disp as Record<string, unknown>;
  const remMs =
    typeof rec.ddcQuietRemainingMs === "number" && rec.ddcQuietRemainingMs > 0
      ? rec.ddcQuietRemainingMs
      : typeof rec.ddcQuietUntilMs === "number"
        ? rec.ddcQuietUntilMs - Date.now()
        : 0;
  if (remMs > 0) ctx.armLocalDdcQuietWindow(remMs);
}

function applySelectedDisplay(
  display: DisplaySummary,
  selectedDisp: ConnectedDisplay | null,
  requestedSvc: number | null,
  hasDisplayInspector: boolean,
  config: MonitorConfig,
  capabilitiesRaw?: string
): DisplaySummary {
  const edidMissing = Boolean(display.edidMissing || selectedDisp?.edidMissing);
  if (edidMissing) return { ...display, edidMissing: true, physicalCount: 0 };
  if (!selectedDisp || (requestedSvc === null && hasDisplayInspector)) return display;
  const selW = selectedDisp.pixelWidth ?? display.pixelWidth;
  const selH = selectedDisp.pixelHeight ?? display.pixelHeight;
  const edidPnp = selectedDisp.edidPnp ?? display.edidPnp;
  const edidProductCode = selectedDisp.modelHex ?? display.edidProductCode;
  const profile = deriveProvisionalProfile(
    { name: selectedDisp.name, edidPnp, edidProductCode },
    config,
    capabilitiesRaw
  );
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
    pbpDetected: computePbpDetected({ asleep: selectedDisp.asleep, pixelWidth: selW, pixelHeight: selH }, profile),
    edidPnp,
    edidProductCode,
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

  let localHadQuietErr =
    opts.localQuietNow ||
    ctx.syncAgentQuietIfPresent(status as unknown as Record<string, unknown>);

  if (!localHadQuietErr && !opts.primaryAsleepSkipped && (!opts.peerHealth.reachable || !ctx.isLocalDdcSilentFast(opts.config))) {
    if (!opts.peerHealth.reachable) ctx.markLocalDdcAlive();
    if (opts.skippedLocal) {
      attemptedLocal = true;
      const t0 = Date.now();
      status = { ...((await ctx.ddc.run(opts.ddcArgs)) as unknown as DdcStatusResponse) };
      extraDdcMs += Date.now() - t0;
      localHadQuietErr =
        ctx.syncAgentQuietIfPresent(status as unknown as Record<string, unknown>) || localHadQuietErr;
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
      if (attemptedLocal && !localHadQuietErr && !ctx.isLocalDdcQuiet()) {
        ctx.markLocalDdcSilent(status.error);
      }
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
    if (!attemptedLocal && !localHadQuietErr && !ctx.isLocalDdcQuiet() && !opts.primaryAsleepSkipped) {
      ctx.markLocalDdcAlive();
      const t0 = Date.now();
      status = { ...((await ctx.ddc.run(opts.ddcArgs)) as unknown as DdcStatusResponse) };
      extraDdcMs += Date.now() - t0;
      const fallbackQuietErr = ctx.syncAgentQuietIfPresent(status as unknown as Record<string, unknown>);
      if (status.ok) {
        status.via = "local";
        delete status.error;
      }
      if (!fallbackQuietErr && !opts.full && opts.cache.epoch === startEpoch && ctx.runtime.transitionGen === startGen) {
        ctx.runtime.cachedFastDdc = {
          key: opts.stateKey,
          value: { ...(status as unknown as Record<string, unknown>) },
          at: Date.now(),
        };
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
      if (status.via !== "windows-relay" && !display.asleep && display.physicalCount > 0 && usbHub.hubAttachedToMac) {
        ctx.runtime.lastConfirmedMode = "mac";
        return "mac";
      }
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
  selectedDisp: ConnectedDisplay | null,
  config: MonitorConfig,
  capabilitiesRaw?: string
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
  const profile = deriveProvisionalProfile(
    { name: primary.name, edidPnp: primary.edidPnp, edidProductCode: primary.modelHex },
    config,
    capabilitiesRaw
  );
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
    pbpDetected: computePbpDetected(
      {
        asleep: primary.asleep,
        pixelWidth: primary.pixelWidth,
        pixelHeight: primary.pixelHeight,
      },
      profile
    ),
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

function toKnownRelayHealth(health: PeerHealth): KnownRelayHealth {
  return {
    reachable: health.reachable,
    latencyMs: health.latencyMs,
    capabilities: health.capabilities,
    ...(health.inputEnabled !== undefined ? { inputEnabled: health.inputEnabled } : {}),
    ...(health.videoEnabled !== undefined ? { videoEnabled: health.videoEnabled } : {}),
    ...(health.openRemotePorts !== undefined ? { openRemotePorts: health.openRemotePorts } : {}),
    ...(health.remoteReady !== undefined ? { remoteReady: health.remoteReady } : {}),
    ...(health.lockScreenActive !== undefined ? { lockScreenActive: health.lockScreenActive } : {}),
    ...(health.activeDisplay !== undefined ? { activeDisplay: health.activeDisplay } : {}),
    ...(health.powerCapabilities !== undefined ? { powerCapabilities: health.powerCapabilities } : {}),
    ...(health.authVerified !== undefined ? { authVerified: health.authVerified } : {}),
  };
}

function buildKnownRelaysMap(peerHealth: PeerHealth, primaryHealth: PeerHealth) {
  const known = new Map<string, KnownRelayHealth>();
  if (peerHealth.configured && peerHealth.url) {
    known.set(peerHealth.url, toKnownRelayHealth(peerHealth));
  }
  if (primaryHealth.configured && primaryHealth.url) {
    known.set(primaryHealth.url, toKnownRelayHealth(primaryHealth));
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
    requestedSvc: number | null;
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
  const usbP = timed(() => readCachedUsb(ctx, opts.config, opts.cache, opts.bypass));
  const dispP = ctx.deps.displayInspector
    ? timed(() => readCachedDisplay(ctx, opts.cache, opts.bypass))
    : Promise.resolve({ value: null as DisplaySummary | null, ms: 0 });
  const displaysP = timed(() =>
    readConnectedDisplays(ctx, {
      full: opts.full,
      bypass: opts.bypass,
      skipProbe: !opts.full || opts.localSilentNow || opts.localQuietNow,
    })
  );
  const kvmP = timed(() => readCachedKvm(ctx, opts.config, opts.cache, opts.bypass));
  const audioP = timed(() => readCachedAudio(ctx, opts.config, opts.cache, opts.bypass));
  const specPeerP = opts.shouldSpeculatePeer
    ? timed(() => ctx.readPeerVcpBatch(opts.config, peerCodesFor(opts.pbpKey), 1800))
    : Promise.resolve({ value: null as Record<string, VcpValueEntry> | null, ms: 0 });

  const needPreDdcDisplayGate =
    !opts.localSilentNow &&
    !opts.localQuietNow &&
    (!ctx.runtime.cachedDisplays || opts.bypass || opts.cache.lastDisplayEdidMissing);

  const ddcP = needPreDdcDisplayGate
    ? (async () => {
        const [dispRes, dispsRes] = await Promise.all([dispP, displaysP]);
        const preSelected = selectTargetDisplay(dispsRes.value, opts.requestedSvc);
        const preDerived = deriveDisplaySummaryFromConnected(
          dispsRes.value,
          preSelected,
          opts.config,
          ctx.runtime.cachedCaps?.capabilities
        );
        const preDispLooksOffline =
          !dispRes.value ||
          dispRes.value.name === "Primary Host Offline" ||
          ((dispRes.value.asleep || dispRes.value.physicalCount === 0) &&
            Boolean(preDerived && !preDerived.asleep && preDerived.physicalCount > 0));
        const preBase =
          dispRes.value && !preDispLooksOffline
            ? dispRes.value
            : preDerived ?? dispRes.value;
        if (preBase) {
          syncQuietMetaFromDisplay(ctx, preBase);
          const preDisplay = applySelectedDisplay(
            preBase,
            preSelected,
            opts.requestedSvc,
            Boolean(ctx.deps.displayInspector),
            opts.config,
            ctx.runtime.cachedCaps?.capabilities
          );
          ctx.syncDisplaySignature(preDisplay);
          opts.cache.lastDisplayAsleep = Boolean(preDisplay.asleep && preDisplay.physicalCount === 0);
          opts.cache.lastDisplayEdidMissing = Boolean(preDisplay.edidMissing);
        }
        return timed(() =>
          readFastDdcStatus(ctx, {
            ...opts,
            localQuietNow: opts.localQuietNow || ctx.isLocalDdcQuiet(),
          })
        );
      })()
    : timed(() => readFastDdcStatus(ctx, opts));

  const coreProbes = Promise.all([
    ddcP,
    usbP,
    dispP,
    displaysP,
    peerP,
    primaryP,
    kvmP,
    audioP,
    specPeerP,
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
  let config = ctx.store.read();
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
    config, cache, ddcArgs, stateKey: opts.stateKey, requestedSvc, full: opts.full, bypass,
    localSilentNow, localQuietNow, shouldSpeculatePeer, pbpKey,
  });
  const [ddcR, usbR, dispR, dispsR, peerR, primaryR, kvmR, audioR, specPeerR] = await coreProbes;

  const skippedLocal = Boolean((ddcR.value as Record<string, unknown>).skippedLocal);
  const primaryAsleepSkipped = Boolean((ddcR.value as Record<string, unknown>).primaryAsleep);
  ctx.syncAgentQuietIfPresent(ddcR.value);
  delete (ddcR.value as Record<string, unknown>).skippedLocal;
  delete (ddcR.value as Record<string, unknown>).quietWindow;
  delete (ddcR.value as Record<string, unknown>).primaryAsleep;
  const selectedDisp = selectTargetDisplay(dispsR.value, requestedSvc);
  const derived = deriveDisplaySummaryFromConnected(
    dispsR.value,
    selectedDisp,
    config,
    ctx.runtime.cachedCaps?.capabilities
  );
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
  syncQuietMetaFromDisplay(ctx, baseDisplay);
  let display = applySelectedDisplay(
    baseDisplay,
    selectedDisp,
    requestedSvc,
    Boolean(ctx.deps.displayInspector),
    config,
    ctx.runtime.cachedCaps?.capabilities
  );
  ctx.syncDisplaySignature(display);
  const primaryAsleepNow = Boolean(display.asleep && display.physicalCount === 0);
  cache.lastDisplayAsleep = primaryAsleepNow;
  cache.lastDisplayEdidMissing = Boolean(display.edidMissing);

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

  let finalStatus: DdcStatusResponse & { gammaBrightness?: number } = status;
  if (!status.ok && !display.asleep && (selectedDisp ? selectedDisp.ddcSupported === false : matchedProfile.tier === 4)) {
    const t0 = Date.now();
    const gamma = await readCachedGamma(ctx, cache, selectedDisp?.id, bypass);
    ddcR.ms += Date.now() - t0;
    if (typeof gamma === "number") {
      finalStatus = {
        ...status,
        transport: "software-gamma",
        gammaBrightness: gamma,
        values: {
          ...status.values,
          "0x10": { code: 0x10, current: gamma, max: 100, type: 0 },
        },
      };
    }
  }

  const hostsStatusR = await hostsStatusP;
  const activeMode = resolveActiveMode(ctx, config, finalStatus, display, usbR.value, pbpKey);
  if (
    activeMode === "split" &&
    !ctx.runtime.activeSyncState &&
    finalStatus.ok &&
    (requestedSvc === null || requestedSvc === 0)
  ) {
    const inferredLayout = inferPhysicalSplitLayout({
      config,
      mainInput: finalStatus.values?.["0x60"]?.current ?? null,
      via: finalStatus.via,
      hubAttachedToMac: usbR.value.hubAttachedToMac,
    });
    if (inferredLayout && inferredLayout !== config.split.layout) {
      config = applySyncedSplitLayout(ctx, inferredLayout);
      await ctx.kvm.writeConfigs(config.split, config.modules.kvmProvider);
      if (kvmR.value.serverRunning) {
        const providerOpt =
          config.modules.kvmProvider !== "deskflow" ? { provider: config.modules.kvmProvider } : {};
        void ctx.kvm.restart(config.split, {
          windowsSshAlias: config.audio.windowsSshAlias,
          peerRelay: config.peerRelay,
          ...providerOpt,
        }).catch(() => {});
      }
      ctx.logger.info("kvm", "kvm.layout_reconciled", `Reconciled Split PBP layout to ${inferredLayout} from live telemetry`, {
        meta: { layout: inferredLayout, via: finalStatus.via, hubAttachedToMac: usbR.value.hubAttachedToMac },
      });
    }
  }
  const resolvedServiceIndex =
    requestedSvc !== null ? requestedSvc : selectedDisp?.serviceIndex ?? (typeof finalStatus.serviceIndex === "number" ? finalStatus.serviceIndex : null);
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
    ddc: finalStatus, timings, config: redactConfig(config),
  };
}
