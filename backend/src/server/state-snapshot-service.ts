import { normalizeAllowedPeerUrl, redactConfig, type MonitorConfig, type PeerRelayConfig } from "../config";
import {
  callPeerRelayAction,
  computePbpDetected,
  getNetworkUrls,
  inspectConnectedDisplays,
  type ConnectedDisplay,
  type DdcStatusResponse,
  type DisplaySummary,
  type PeerHealth,
  type PeerRelayActionResult,
  type UsbHubStatus,
  type VcpValueEntry,
} from "../ddc";
import { matchMonitorProfile } from "../profiles";
import { hostLabel, isPbpVcpActive, type ActiveMode, type AppContext } from "./context";

/** Tiered cache TTLs tuned to exceed the 2,500ms StateBroadcaster cadence while honoring invalidations. */
export const FAST_DDC_CACHE_TTL_MS = 2_800;
export const PEER_HEALTH_CACHE_TTL_MS = 5_000;
export const PEER_HEALTH_TIMEOUT_MS = 600;
export const PROBE_CACHE_TTL_MS = 2_000;
export const DISPLAYS_CACHE_TTL_MS = 15_000;
export const SLOW_STATE_WARN_MS = 800;

const BASE_PEER_VCP_CODES = ["0x60", "0x10", "0x12", "0x62", "0x14", "0xDC", "0x8D"];

interface SnapshotProbeCache {
  lastDisplaysRef: AppContext["runtime"]["cachedDisplays"];
  lastFastDdcRef: AppContext["runtime"]["cachedFastDdc"];
  lastTransitionGen: number;
  usb: { key: string; value: UsbHubStatus; at: number } | null;
  display: { value: DisplaySummary; at: number } | null;
  peerHealth: { key: string; value: PeerHealth; at: number } | null;
  primaryHealth: { value: PeerHealth; at: number } | null;
  inflightUsb: { key: string; promise: Promise<UsbHubStatus> } | null;
  inflightDisplay: Promise<DisplaySummary> | null;
  inflightPeerHealth: { key: string; promise: Promise<PeerHealth> } | null;
  inflightPrimaryHealth: Promise<PeerHealth> | null;
}

const probeCaches = new WeakMap<AppContext["runtime"], SnapshotProbeCache>();

function getProbeCache(runtime: AppContext["runtime"]): SnapshotProbeCache {
  let cache = probeCaches.get(runtime);
  if (!cache) {
    cache = {
      lastDisplaysRef: null, lastFastDdcRef: null, lastTransitionGen: runtime.transitionGen,
      usb: null, display: null, peerHealth: null, primaryHealth: null,
      inflightUsb: null, inflightDisplay: null, inflightPeerHealth: null, inflightPrimaryHealth: null,
    };
    probeCaches.set(runtime, cache);
  }
  return cache;
}

/** Explicitly invalidates short-lived USB, display, and peer-health snapshot caches. */
export function invalidateStateProbeCaches(runtime: AppContext["runtime"]): void {
  const cache = probeCaches.get(runtime);
  if (!cache) return;
  cache.usb = null;
  cache.display = null;
  cache.peerHealth = null;
  cache.primaryHealth = null;
  cache.lastDisplaysRef = null;
  cache.lastFastDdcRef = null;
  cache.lastTransitionGen = runtime.transitionGen;
}

function syncExternalInvalidations(ctx: AppContext, cache: SnapshotProbeCache): void {
  const { runtime } = ctx;
  const ddcInvalidated =
    (cache.lastDisplaysRef !== null && runtime.cachedDisplays === null) ||
    (cache.lastFastDdcRef !== null && runtime.cachedFastDdc === null);
  if (ddcInvalidated || cache.lastTransitionGen !== runtime.transitionGen) {
    cache.usb = null;
    cache.display = null;
    if (ddcInvalidated) cache.peerHealth = null;
    cache.lastDisplaysRef = null;
    cache.lastFastDdcRef = null;
    cache.lastTransitionGen = runtime.transitionGen;
  }
}

async function probePeerHealthFast(relay: PeerRelayConfig, fetchImpl: typeof fetch): Promise<PeerHealth> {
  const origin = normalizeAllowedPeerUrl(relay.windowsUrl);
  if (!relay.enabled || !origin) return { configured: false, reachable: false };

  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), PEER_HEALTH_TIMEOUT_MS);
  });
  const actionPromise: Promise<PeerRelayActionResult> = callPeerRelayAction(relay, "/health", {
    method: "GET", timeoutMs: PEER_HEALTH_TIMEOUT_MS, fetchImpl,
  }).catch((): PeerRelayActionResult => ({
    ok: false, status: 0, durationMs: Date.now() - startedAt, error: "peer_unreachable",
  }));

  let res: Awaited<typeof actionPromise> | null;
  try {
    res = await Promise.race([actionPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!res) {
    void actionPromise.catch(() => undefined);
    return { configured: true, reachable: false, url: origin, latencyMs: Date.now() - startedAt, error: "peer_health_timeout" };
  }
  if (!res.ok) {
    return { configured: true, reachable: false, url: origin, latencyMs: res.durationMs, error: res.error ?? "unreachable" };
  }
  const caps = Array.isArray(res.data?.capabilities)
    ? res.data.capabilities.filter((c): c is string => typeof c === "string")
    : undefined;
  return {
    configured: true, reachable: true, url: origin,
    version: typeof res.data?.version === "string" ? res.data.version : undefined,
    capabilities: caps, latencyMs: res.durationMs,
  };
}

async function readCachedUsb(ctx: AppContext, config: MonitorConfig, cache: SnapshotProbeCache, bypass: boolean) {
  const key = config.usbHubBinding.vidPid ?? "";
  if (!bypass && cache.usb?.key === key && Date.now() - cache.usb.at < PROBE_CACHE_TTL_MS) return cache.usb.value;
  if (!bypass && cache.inflightUsb?.key === key) return cache.inflightUsb.promise;
  const promise = ctx.checkUsb();
  cache.inflightUsb = { key, promise };
  try {
    const value = await promise;
    cache.usb = { key, value, at: Date.now() };
    return value;
  } finally {
    if (cache.inflightUsb?.promise === promise) cache.inflightUsb = null;
  }
}

async function readCachedDisplay(ctx: AppContext, cache: SnapshotProbeCache, bypass: boolean) {
  if (!bypass && cache.display && Date.now() - cache.display.at < PROBE_CACHE_TTL_MS) return cache.display.value;
  if (!bypass && cache.inflightDisplay) return cache.inflightDisplay;
  const promise = ctx.checkDisplay();
  cache.inflightDisplay = promise;
  try {
    const value = await promise;
    cache.display = { value, at: Date.now() };
    return value;
  } finally {
    if (cache.inflightDisplay === promise) cache.inflightDisplay = null;
  }
}

async function readCachedPeerHealth(ctx: AppContext, config: MonitorConfig, cache: SnapshotProbeCache, bypass: boolean) {
  const relay = config.peerRelay;
  const origin = normalizeAllowedPeerUrl(relay.windowsUrl);
  if (!relay.enabled || !origin) return { configured: false, reachable: false };
  const key = `${relay.enabled}|${origin}|${relay.token ?? ""}`;
  if (!bypass && cache.peerHealth?.key === key && Date.now() - cache.peerHealth.at < PEER_HEALTH_CACHE_TTL_MS) {
    return cache.peerHealth.value;
  }
  if (!bypass && cache.inflightPeerHealth?.key === key) return cache.inflightPeerHealth.promise;
  const promise = probePeerHealthFast(relay, ctx.fetchImpl);
  cache.inflightPeerHealth = { key, promise };
  try {
    const value = await promise;
    cache.peerHealth = { key, value, at: Date.now() };
    return value;
  } finally {
    if (cache.inflightPeerHealth?.promise === promise) cache.inflightPeerHealth = null;
  }
}

async function readCachedPrimaryHealth(ctx: AppContext, cache: SnapshotProbeCache, bypass: boolean): Promise<PeerHealth> {
  if (ctx.runtimeMode !== "hub") return { configured: false, reachable: false };
  if (!bypass && cache.primaryHealth && Date.now() - cache.primaryHealth.at < PEER_HEALTH_CACHE_TTL_MS) {
    return cache.primaryHealth.value;
  }
  if (!bypass && cache.inflightPrimaryHealth) return cache.inflightPrimaryHealth;
  const promise = ctx.checkPrimaryHealth();
  cache.inflightPrimaryHealth = promise;
  try {
    const value = await promise;
    cache.primaryHealth = { value, at: Date.now() };
    return value;
  } finally {
    if (cache.inflightPrimaryHealth === promise) cache.inflightPrimaryHealth = null;
  }
}

async function readFastDdcStatus(
  ctx: AppContext,
  opts: { ddcArgs: string[]; stateKey: string; full: boolean; bypass: boolean; localSilentNow: boolean; localQuietNow: boolean }
): Promise<Record<string, unknown>> {
  if (opts.localQuietNow) {
    return { ok: false, responsive: false, skippedLocal: true, quietWindow: true };
  }
  if (!opts.bypass && opts.localSilentNow) return { ok: false, responsive: false, skippedLocal: true };
  if (
    !opts.bypass &&
    ctx.runtime.cachedFastDdc?.key === opts.stateKey &&
    Date.now() - ctx.runtime.cachedFastDdc.at < FAST_DDC_CACHE_TTL_MS
  ) {
    return ctx.runtime.cachedFastDdc.value;
  }
  const res = await ctx.ddc.run(opts.ddcArgs);
  if (!opts.full && res.ok !== false) ctx.runtime.cachedFastDdc = { key: opts.stateKey, value: res, at: Date.now() };
  return res;
}

async function readConnectedDisplays(
  ctx: AppContext,
  opts: { full: boolean; bypass: boolean; skipProbe: boolean }
): Promise<ConnectedDisplay[]> {
  const dispKey = opts.skipProbe ? "noprobeddc" : "probe";
  if (
    !opts.bypass &&
    ctx.runtime.cachedDisplays?.key === dispKey &&
    Date.now() - ctx.runtime.cachedDisplays.at < DISPLAYS_CACHE_TTL_MS
  ) {
    return ctx.runtime.cachedDisplays.value;
  }
  const list = ctx.deps.displaysInspector
    ? await ctx.deps.displaysInspector()
    : ctx.deps.displayInspector
      ? await ctx.checkDisplays()
      : await inspectConnectedDisplays(ctx.ddc, { skipDdcProbe: opts.skipProbe });
  if (!opts.full) ctx.runtime.cachedDisplays = { key: dispKey, value: list, at: Date.now() };
  return list;
}

function applySelectedDisplay(
  display: DisplaySummary,
  selectedDisp: ConnectedDisplay | null,
  requestedSvc: number | null,
  hasDisplayInspector: boolean
): DisplaySummary {
  const edidMissing = Boolean(display.edidMissing || selectedDisp?.edidMissing);
  if (edidMissing) {
    return {
      ...display,
      edidMissing: true,
      physicalCount: 0,
    };
  }
  if (!selectedDisp || (requestedSvc === null && hasDisplayInspector)) return display;
  const selW = selectedDisp.pixelWidth ?? display.pixelWidth;
  const selH = selectedDisp.pixelHeight ?? display.pixelHeight;
  return {
    ...display,
    name: selectedDisp.name,
    resolution: selectedDisp.pixelWidth && selectedDisp.pixelHeight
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
    config: MonitorConfig; ddcArgs: string[]; status: DdcStatusResponse; skippedLocal: boolean; localQuietNow: boolean;
    peerHealth: PeerHealth; requestedSvc: number | null; full: boolean; forceFreshDdc: boolean;
    stateKey: string; pbpKey: string | undefined; speculativePeerValues: Record<string, VcpValueEntry> | null;
  }
): Promise<{ status: DdcStatusResponse; extraDdcMs: number }> {
  let { status } = opts;
  let attemptedLocal = !opts.skippedLocal;
  let extraDdcMs = 0;

  if (!opts.localQuietNow && (!opts.peerHealth.reachable || !ctx.isLocalDdcSilentFast(opts.config))) {
    if (!opts.peerHealth.reachable) ctx.markLocalDdcAlive();
    if (opts.skippedLocal) {
      attemptedLocal = true;
      const t0 = Date.now();
      status = (await ctx.ddc.run(opts.ddcArgs)) as unknown as DdcStatusResponse;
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
      Object.assign(status, peerCached);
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
      if (!opts.full) {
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
    if (!attemptedLocal && !opts.localQuietNow) {
      ctx.markLocalDdcAlive();
      const t0 = Date.now();
      status = (await ctx.ddc.run(opts.ddcArgs)) as unknown as DdcStatusResponse;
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

function annotateRelayDisplaySupport(
  displays: ConnectedDisplay[],
  selectedDisp: ConnectedDisplay | null,
  requestedSvc: number | null,
  status: DdcStatusResponse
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

function selectTargetDisplay(displays: ConnectedDisplay[], requestedSvc: number | null): ConnectedDisplay | null {
  return (
    (requestedSvc !== null
      ? displays.find((d) => d.serviceIndex === requestedSvc || d.index === requestedSvc)
      : displays.find((d) => d.isMain && !d.builtin) ?? displays.find((d) => !d.builtin) ?? displays[0]) ?? null
  );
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

  const timed = async <T,>(fn: () => Promise<T>) => {
    const t0 = Date.now();
    return { value: await fn(), ms: Date.now() - t0 };
  };

  const [ddcR, usbR, dispR, dispsR, peerR, primaryR, kvmR, audioR, specPeerR] = await Promise.all([
    timed(() =>
      readFastDdcStatus(ctx, {
        ddcArgs,
        stateKey: opts.stateKey,
        full: opts.full,
        bypass,
        localSilentNow,
        localQuietNow,
      })
    ),
    timed(() => readCachedUsb(ctx, config, cache, bypass)),
    timed(() => readCachedDisplay(ctx, cache, bypass)),
    timed(() => readConnectedDisplays(ctx, { full: opts.full, bypass, skipProbe: localSilentNow || localQuietNow })),
    timed(() => readCachedPeerHealth(ctx, config, cache, bypass)),
    timed(() => readCachedPrimaryHealth(ctx, cache, bypass)),
    timed(() => config.modules.kvmProvider !== "deskflow"
      ? ctx.kvm.getStatus(config.split, config.modules.kvmProvider)
      : ctx.kvm.getStatus(config.split)),
    timed(() => ctx.audio.getStatus(config.audio)),
    shouldSpeculatePeer
      ? timed(() => ctx.readPeerVcpBatch(config, peerCodesFor(pbpKey), 1800))
      : Promise.resolve({ value: null as Record<string, VcpValueEntry> | null, ms: 0 }),
  ]);

  const skippedLocal = Boolean((ddcR.value as Record<string, unknown>).skippedLocal);
  delete (ddcR.value as Record<string, unknown>).skippedLocal;
  delete (ddcR.value as Record<string, unknown>).quietWindow;
  const selectedDisp = selectTargetDisplay(dispsR.value, requestedSvc);
  let display = applySelectedDisplay(dispR.value, selectedDisp, requestedSvc, Boolean(ctx.deps.displayInspector));
  ctx.syncDisplaySignature(display);

  const resolved = await resolveDdcWithPeerFallback(ctx, {
    config, ddcArgs, status: ddcR.value as unknown as DdcStatusResponse, skippedLocal, localQuietNow: localQuietNow || ctx.isLocalDdcQuiet(),
    peerHealth: peerR.value, requestedSvc, full: opts.full, forceFreshDdc: opts.forceFreshDdc,
    stateKey: opts.stateKey, pbpKey, speculativePeerValues: specPeerR.value,
  });
  const status = resolved.status;
  ddcR.ms += resolved.extraDdcMs + (status.via === "windows-relay" ? specPeerR.ms : 0);
  cache.lastDisplaysRef = ctx.runtime.cachedDisplays;
  cache.lastFastDdcRef = ctx.runtime.cachedFastDdc;
  cache.lastTransitionGen = ctx.runtime.transitionGen;

  const displays = annotateRelayDisplaySupport(dispsR.value, selectedDisp, requestedSvc, status);
  const matchedProfile = matchMonitorProfile({
    displayName: display.name || config.monitorName, edidPnp: display.edidPnp,
    edidProductCode: display.edidProductCode, capabilitiesRaw: ctx.runtime.cachedCaps?.capabilities,
    ddcResponsive: status.responsive !== false && status.ok,
  });
  if (!display.pbpDetected && computePbpDetected(display, matchedProfile.profile)) {
    display = { ...display, pbpDetected: true };
  }

  const activeMode = resolveActiveMode(ctx, config, status, display, usbR.value, pbpKey);
  const resolvedServiceIndex =
    requestedSvc !== null ? requestedSvc : selectedDisp?.serviceIndex ?? (typeof status.serviceIndex === "number" ? status.serviceIndex : null);
  const totalMs = Date.now() - startedAt;
  ctx.logger.observeStateFetch(totalMs);
  const timings = { totalMs, ddcMs: ddcR.ms, displayMs: dispR.ms, usbMs: usbR.ms, kvmMs: kvmR.ms, audioMs: audioR.ms, peerMs: peerR.ms };
  if (totalMs > SLOW_STATE_WARN_MS) {
    ctx.logger.warn("system", "state.slow", `Slow /api/state poll (${totalMs}ms)`, { ok: true, durationMs: totalMs, meta: timings });
  }

  return {
    ok: true as const, timestamp: new Date().toISOString(), host: hostLabel(),
    runtimeMode: ctx.runtimeMode,
    urls: { publicHost: config.publicHost, ...getNetworkUrls(ctx.port) },
    activeMode, syncState: ctx.runtime.activeSyncState, matchedProfile, peerHealth: peerR.value,
    ...(ctx.runtimeMode === "hub" ? { primaryHealth: primaryR.value } : {}),
    display, displays, selectedServiceIndex: resolvedServiceIndex, usbHub: usbR.value,
    kvm: { ...kvmR.value, provider: kvmR.value.provider ?? config.modules.kvmProvider },
    audio: { ...audioR.value, provider: audioR.value.provider ?? config.modules.audioProvider },
    ddc: status, timings, config: redactConfig(config),
  };
}
