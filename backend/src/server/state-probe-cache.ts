import type { AudioStatus } from "../audio";
import { normalizeAllowedPeerUrl, type MonitorConfig, type PeerRelayConfig } from "../config";
import {
  inspectConnectedDisplays,
  probeAuthenticatedRelayHealth,
  type ConnectedDisplay,
  type DisplaySummary,
  type PeerHealth,
  type UsbHubStatus,
} from "../ddc";
import type { KvmStatus } from "../kvm";
import type { AppContext } from "./context";

/** Tiered cache TTLs tuned to exceed the 2,500ms StateBroadcaster cadence while honoring invalidations. */
export const FAST_DDC_CACHE_TTL_MS = 15_000;
export const FAILED_DDC_CACHE_TTL_MS = 8_000;
export const PEER_HEALTH_CACHE_TTL_MS = 5_000;
export const PEER_OFFLINE_CACHE_TTL_MS = 15_000;
export const PEER_HEALTH_TIMEOUT_MS = 600;
export const PROBE_CACHE_TTL_MS = 3_000;
export const BRIDGE_CACHE_TTL_MS = 3_000;
export const DISPLAYS_CACHE_TTL_MS = 15_000;
export const SLOW_STATE_WARN_MS = 1_800;

export interface SnapshotProbeCache {
  epoch: number;
  lastDisplaysRef: AppContext["runtime"]["cachedDisplays"];
  lastFastDdcRef: AppContext["runtime"]["cachedFastDdc"];
  lastTransitionGen: number;
  usb: { key: string; value: UsbHubStatus; at: number } | null;
  display: { value: DisplaySummary; at: number } | null;
  peerHealth: { key: string; value: PeerHealth; at: number } | null;
  primaryHealth: { value: PeerHealth; at: number } | null;
  kvm: { key: string; value: KvmStatus; at: number } | null;
  audio: { key: string; value: AudioStatus; at: number } | null;
  inflightUsb: { key: string; promise: Promise<UsbHubStatus> } | null;
  inflightDisplay: Promise<DisplaySummary> | null;
  inflightPeerHealth: { key: string; promise: Promise<PeerHealth> } | null;
  inflightPrimaryHealth: Promise<PeerHealth> | null;
  inflightKvm: { key: string; promise: Promise<KvmStatus> } | null;
  inflightAudio: { key: string; promise: Promise<AudioStatus> } | null;
  inflightFastDdc: Map<string, Promise<Record<string, unknown>>>;
  inflightDisplays: Map<string, Promise<ConnectedDisplay[]>>;
  lastProbedDdcSupport: Map<string, { ddcSupported: boolean; transport: string }>;
  lastDisplayAsleep: boolean;
  lastDisplayEdidMissing: boolean;
  gamma: { key: string; value: number | null; at: number } | null;
  inflightGamma: { key: string; promise: Promise<number | null> } | null;
}

const probeCaches = new WeakMap<AppContext["runtime"], SnapshotProbeCache>();

export function getProbeCache(runtime: AppContext["runtime"]): SnapshotProbeCache {
  let cache = probeCaches.get(runtime);
  if (!cache) {
    cache = {
      epoch: 0,
      lastDisplaysRef: null, lastFastDdcRef: null, lastTransitionGen: runtime.transitionGen,
      usb: null, display: null, peerHealth: null, primaryHealth: null, kvm: null, audio: null,
      inflightUsb: null, inflightDisplay: null, inflightPeerHealth: null, inflightPrimaryHealth: null,
      inflightKvm: null, inflightAudio: null,
      inflightFastDdc: new Map(), inflightDisplays: new Map(), lastProbedDdcSupport: new Map(),
      lastDisplayAsleep: false,
      lastDisplayEdidMissing: false,
      gamma: null,
      inflightGamma: null,
    };
    probeCaches.set(runtime, cache);
  }
  return cache;
}

/** Explicitly invalidates short-lived USB, display, bridge, and peer-health snapshot caches. */
export function invalidateStateProbeCaches(runtime: AppContext["runtime"]): void {
  const cache = probeCaches.get(runtime);
  if (!cache) return;
  cache.epoch++;
  cache.usb = null;
  cache.display = null;
  cache.peerHealth = null;
  cache.primaryHealth = null;
  cache.kvm = null;
  cache.audio = null;
  cache.gamma = null;
  cache.lastDisplaysRef = null;
  cache.lastFastDdcRef = null;
  cache.lastTransitionGen = runtime.transitionGen;
}

/** Invalidates short-lived KVM/Audio bridge probe caches after bridge mutations. */
export function invalidateBridgeProbeCaches(runtime: AppContext["runtime"]): void {
  const cache = probeCaches.get(runtime);
  if (!cache) return;
  cache.epoch++;
  cache.kvm = null;
  cache.audio = null;
  cache.gamma = null;
}

export function syncExternalInvalidations(ctx: AppContext, cache: SnapshotProbeCache): void {
  const { runtime } = ctx;
  const ddcInvalidated =
    (cache.lastDisplaysRef !== null && runtime.cachedDisplays === null) ||
    (cache.lastFastDdcRef !== null && runtime.cachedFastDdc === null);
  if (ddcInvalidated || cache.lastTransitionGen !== runtime.transitionGen) {
    cache.epoch++;
    cache.usb = null;
    cache.display = null;
    cache.kvm = null;
    cache.audio = null;
    cache.gamma = null;
    if (ddcInvalidated) cache.peerHealth = null;
    cache.lastDisplaysRef = null;
    cache.lastFastDdcRef = null;
    cache.lastTransitionGen = runtime.transitionGen;
  }
}

async function probePeerHealthFast(relay: PeerRelayConfig, fetchImpl: typeof fetch): Promise<PeerHealth> {
  const origin = normalizeAllowedPeerUrl(relay.windowsUrl);
  if (!relay.enabled || !origin) return { configured: false, reachable: false };
  const health = await probeAuthenticatedRelayHealth({
    origin,
    token: relay.token,
    timeoutMs: PEER_HEALTH_TIMEOUT_MS,
    fetchImpl,
  });
  const { transportError: _ignore, ...clean } = health;
  return clean;
}

export async function readCachedUsb(ctx: AppContext, config: MonitorConfig, cache: SnapshotProbeCache, bypass: boolean) {
  const key = config.usbHubBinding.vidPid ?? "";
  if (!bypass && cache.usb?.key === key && Date.now() - cache.usb.at < PROBE_CACHE_TTL_MS) return cache.usb.value;
  if (!bypass && cache.inflightUsb?.key === key) return cache.inflightUsb.promise;
  const startEpoch = cache.epoch;
  const startGen = ctx.runtime.transitionGen;
  const promise = ctx.checkUsb();
  cache.inflightUsb = { key, promise };
  try {
    const value = await promise;
    if (cache.epoch === startEpoch && ctx.runtime.transitionGen === startGen) {
      cache.usb = { key, value, at: Date.now() };
    }
    return value;
  } finally {
    if (cache.inflightUsb?.promise === promise) cache.inflightUsb = null;
  }
}

export async function readCachedDisplay(ctx: AppContext, cache: SnapshotProbeCache, bypass: boolean) {
  if (!bypass && cache.display && Date.now() - cache.display.at < PROBE_CACHE_TTL_MS) return cache.display.value;
  if (!bypass && cache.inflightDisplay) return cache.inflightDisplay;
  const startEpoch = cache.epoch;
  const startGen = ctx.runtime.transitionGen;
  const promise = ctx.checkDisplay();
  cache.inflightDisplay = promise;
  try {
    const value = await promise;
    cache.lastDisplayAsleep = Boolean(value.asleep && value.physicalCount === 0);
    if (cache.epoch === startEpoch && ctx.runtime.transitionGen === startGen) {
      cache.display = { value, at: Date.now() };
    }
    return value;
  } finally {
    if (cache.inflightDisplay === promise) cache.inflightDisplay = null;
  }
}

export async function readCachedPeerHealth(ctx: AppContext, config: MonitorConfig, cache: SnapshotProbeCache, bypass: boolean) {
  const relay = config.peerRelay;
  const origin = normalizeAllowedPeerUrl(relay.windowsUrl);
  if (!relay.enabled || !origin) return { configured: false, reachable: false };
  const key = `${relay.enabled}|${origin}|${relay.token ?? ""}`;
  if (!bypass && cache.peerHealth?.key === key) {
    const ttl = cache.peerHealth.value.reachable ? PEER_HEALTH_CACHE_TTL_MS : PEER_OFFLINE_CACHE_TTL_MS;
    if (Date.now() - cache.peerHealth.at < ttl) {
      return cache.peerHealth.value;
    }
  }
  if (!bypass && cache.inflightPeerHealth?.key === key) return cache.inflightPeerHealth.promise;
  const startEpoch = cache.epoch;
  const startGen = ctx.runtime.transitionGen;
  const promise = probePeerHealthFast(relay, ctx.fetchImpl);
  cache.inflightPeerHealth = { key, promise };
  try {
    const value = await promise;
    if (value.reachable) {
      ctx.markPeerAlive();
    } else if (!ctx.runtime.activeSyncState.active && !ctx.isLocalDdcQuiet()) {
      ctx.markPeerUnreachable(config, value.error, PEER_OFFLINE_CACHE_TTL_MS);
    }
    if (cache.epoch === startEpoch && ctx.runtime.transitionGen === startGen) {
      cache.peerHealth = { key, value, at: Date.now() };
    }
    return value;
  } finally {
    if (cache.inflightPeerHealth?.promise === promise) cache.inflightPeerHealth = null;
  }
}

export async function readCachedPrimaryHealth(ctx: AppContext, cache: SnapshotProbeCache, bypass: boolean): Promise<PeerHealth> {
  if (ctx.runtimeMode !== "hub") return { configured: false, reachable: false };
  if (!bypass && cache.primaryHealth) {
    const ttl = cache.primaryHealth.value.reachable ? PEER_HEALTH_CACHE_TTL_MS : PEER_OFFLINE_CACHE_TTL_MS;
    if (Date.now() - cache.primaryHealth.at < ttl) {
      return cache.primaryHealth.value;
    }
  }
  if (!bypass && cache.inflightPrimaryHealth) return cache.inflightPrimaryHealth;
  const startEpoch = cache.epoch;
  const startGen = ctx.runtime.transitionGen;
  const promise = ctx.deps.primaryHealthInspector
    ? ctx.deps.primaryHealthInspector({ bypassBackoff: bypass })
    : ctx.checkPrimaryHealth();
  cache.inflightPrimaryHealth = promise;
  try {
    const value = await promise;
    if (cache.epoch === startEpoch && ctx.runtime.transitionGen === startGen) {
      cache.primaryHealth = { value, at: Date.now() };
    }
    return value;
  } finally {
    if (cache.inflightPrimaryHealth === promise) cache.inflightPrimaryHealth = null;
  }
}

export async function readCachedKvm(
  ctx: AppContext,
  config: MonitorConfig,
  cache: SnapshotProbeCache,
  bypass: boolean
): Promise<KvmStatus> {
  const key = [
    config.modules.kvmProvider,
    config.split.layout,
    config.split.windowsHost,
    String(config.split.deskflowPort),
    config.split.macScreenName,
    config.split.windowsScreenName,
    config.peerRelay.enabled ? "1" : "0",
    config.peerRelay.windowsUrl,
  ].join("|");
  if (!bypass && cache.kvm?.key === key && Date.now() - cache.kvm.at < BRIDGE_CACHE_TTL_MS) {
    return cache.kvm.value;
  }
  if (!bypass && cache.inflightKvm?.key === key) return cache.inflightKvm.promise;
  const startEpoch = cache.epoch;
  const startGen = ctx.runtime.transitionGen;
  const promise =
    config.modules.kvmProvider !== "deskflow"
      ? ctx.kvm.getStatus(config.split, config.modules.kvmProvider, config.peerRelay)
      : ctx.kvm.getStatus(config.split, undefined, config.peerRelay);
  cache.inflightKvm = { key, promise };
  try {
    const value = await promise;
    if (cache.epoch === startEpoch && ctx.runtime.transitionGen === startGen) {
      cache.kvm = { key, value, at: Date.now() };
    }
    return value;
  } finally {
    if (cache.inflightKvm?.promise === promise) cache.inflightKvm = null;
  }
}

export async function readCachedAudio(
  ctx: AppContext,
  config: MonitorConfig,
  cache: SnapshotProbeCache,
  bypass: boolean
): Promise<AudioStatus> {
  const key = [
    config.modules.audioProvider,
    config.audio.windowsHost,
    config.audio.outputDevice,
    config.audio.macLoopbackDevice ?? "",
    String(config.audio.serverPort),
    String(config.audio.macUdpPort),
    String(config.audio.autoManageWithMode),
    String(config.audio.audioOnWindowsMode),
    config.peerRelay.enabled ? "1" : "0",
    config.peerRelay.windowsUrl,
  ].join("|");
  if (!bypass && cache.audio?.key === key && Date.now() - cache.audio.at < BRIDGE_CACHE_TTL_MS) {
    return cache.audio.value;
  }
  if (!bypass && cache.inflightAudio?.key === key) return cache.inflightAudio.promise;
  const startEpoch = cache.epoch;
  const startGen = ctx.runtime.transitionGen;
  const promise = ctx.audio.getStatus(config.audio, config.peerRelay);
  cache.inflightAudio = { key, promise };
  try {
    const value = await promise;
    if (cache.epoch === startEpoch && ctx.runtime.transitionGen === startGen) {
      cache.audio = { key, value, at: Date.now() };
    }
    return value;
  } finally {
    if (cache.inflightAudio?.promise === promise) cache.inflightAudio = null;
  }
}

export async function readFastDdcStatus(
  ctx: AppContext,
  opts: { ddcArgs: string[]; stateKey: string; full: boolean; bypass: boolean; localSilentNow: boolean; localQuietNow: boolean }
): Promise<Record<string, unknown>> {
  if (opts.localQuietNow) return { ok: false, responsive: false, skippedLocal: true, quietWindow: true };
  if (!opts.bypass && opts.localSilentNow) return { ok: false, responsive: false, skippedLocal: true };
  const cache = getProbeCache(ctx.runtime);
  if (!opts.bypass && !opts.full && cache.lastDisplayAsleep) {
    return {
      ok: false,
      responsive: false,
      skippedLocal: true,
      primaryAsleep: true,
      error: "No responsive external DDC endpoint available",
    };
  }
  const cached = ctx.runtime.cachedFastDdc;
  if (!opts.bypass && cached?.key === opts.stateKey) {
    const ttl = cached.value.ok === false ? FAILED_DDC_CACHE_TTL_MS : FAST_DDC_CACHE_TTL_MS;
    if (Date.now() - cached.at < ttl) return { ...cached.value };
  }
  const inflightKey = opts.full ? `full:${opts.stateKey}` : opts.stateKey;
  if (!opts.bypass) {
    const existing = cache.inflightFastDdc.get(inflightKey);
    if (existing) return { ...(await existing) };
  }
  const startEpoch = cache.epoch;
  const startGen = ctx.runtime.transitionGen;
  const promise = ctx.ddc.run(opts.ddcArgs);
  if (!opts.bypass) cache.inflightFastDdc.set(inflightKey, promise);
  try {
    const res = await promise;
    if (!opts.full && cache.epoch === startEpoch && ctx.runtime.transitionGen === startGen) {
      ctx.runtime.cachedFastDdc = { key: opts.stateKey, value: { ...res }, at: Date.now() };
    }
    return { ...res };
  } finally {
    if (cache.inflightFastDdc.get(inflightKey) === promise) cache.inflightFastDdc.delete(inflightKey);
  }
}

function hydrateDisplayDdcSupport(
  list: ConnectedDisplay[],
  skipProbe: boolean,
  cache: SnapshotProbeCache
): ConnectedDisplay[] {
  if (!skipProbe) {
    for (const d of list) {
      const probed = (d as ConnectedDisplay & { ddcProbed?: boolean }).ddcProbed;
      if (!d.builtin && probed !== false && typeof d.ddcSupported === "boolean") {
        cache.lastProbedDdcSupport.set(d.id, { ddcSupported: d.ddcSupported, transport: d.transport });
      }
    }
    return list;
  }
  return list.map((d) => {
    if (d.builtin) return d;
    const probed = (d as ConnectedDisplay & { ddcProbed?: boolean }).ddcProbed;
    const unprobed =
      probed === false ||
      (d.ddcSupported as boolean | null) === null ||
      (!d.ddcSupported && (d.transport === "ddc-unprobed" || d.transport === "none"));
    if (!unprobed) return d;
    const remembered = cache.lastProbedDdcSupport.get(d.id);
    if (!remembered) return d;
    return { ...d, ddcSupported: remembered.ddcSupported, transport: remembered.transport };
  });
}

export async function readCachedGamma(
  ctx: AppContext,
  cache: SnapshotProbeCache,
  displayId: string | undefined,
  bypass: boolean
): Promise<number | null> {
  const key = displayId?.trim() || "default";
  if (!bypass && cache.gamma?.key === key && Date.now() - cache.gamma.at < PROBE_CACHE_TTL_MS) {
    return cache.gamma.value;
  }
  if (!bypass && cache.inflightGamma?.key === key) return cache.inflightGamma.promise;
  const startEpoch = cache.epoch;
  const startGen = ctx.runtime.transitionGen;
  const args = displayId?.trim() ? ["gamma-get", "--display", displayId.trim()] : ["gamma-get"];
  const promise = ctx.ddc
    .run(args)
    .then((res) => (res.ok !== false && typeof res.brightness === "number" ? res.brightness : null))
    .catch(() => null);
  cache.inflightGamma = { key, promise };
  try {
    const value = await promise;
    if (cache.epoch === startEpoch && ctx.runtime.transitionGen === startGen) {
      cache.gamma = { key, value, at: Date.now() };
    }
    return value;
  } finally {
    if (cache.inflightGamma?.promise === promise) cache.inflightGamma = null;
  }
}

export async function readConnectedDisplays(
  ctx: AppContext,
  opts: { full: boolean; bypass: boolean; skipProbe: boolean }
): Promise<ConnectedDisplay[]> {
  const dispKey = opts.skipProbe ? "noprobeddc" : "probe";
  const cached = ctx.runtime.cachedDisplays;
  if (
    !opts.bypass &&
    cached &&
    (cached.key === dispKey || (opts.skipProbe && cached.key === "probe")) &&
    Date.now() - cached.at < DISPLAYS_CACHE_TTL_MS
  ) {
    return cached.value;
  }
  const cache = getProbeCache(ctx.runtime);
  if (!opts.bypass) {
    const existing = cache.inflightDisplays.get(dispKey);
    if (existing) return existing;
  }
  const startEpoch = cache.epoch;
  const startGen = ctx.runtime.transitionGen;
  const promise = (async () => {
    const rawList = ctx.deps.displaysInspector
      ? await ctx.deps.displaysInspector({ skipDdcProbe: opts.skipProbe })
      : ctx.deps.displayInspector
        ? await ctx.checkDisplays({ skipDdcProbe: opts.skipProbe })
        : await inspectConnectedDisplays(ctx.ddc, { skipDdcProbe: opts.skipProbe });
    return hydrateDisplayDdcSupport(rawList, opts.skipProbe, cache);
  })();
  if (!opts.bypass) cache.inflightDisplays.set(dispKey, promise);
  try {
    const list = await promise;
    if (!opts.full && cache.epoch === startEpoch && ctx.runtime.transitionGen === startGen) {
      ctx.runtime.cachedDisplays = { key: dispKey, value: list, at: Date.now() };
    }
    return list;
  } finally {
    if (cache.inflightDisplays.get(dispKey) === promise) cache.inflightDisplays.delete(dispKey);
  }
}
