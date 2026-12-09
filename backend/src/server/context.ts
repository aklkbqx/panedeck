import { join } from "node:path";
import { reviveWindowsPeerViaSsh } from "../agent-power";
import { createAudioController, type AudioController } from "../audio";
import { createAuthManager, getDefaultAuthDirs, registerSessionEvictionHook, type AuthManager } from "../auth";
import { createConfigStore, type MonitorConfig } from "../config";
import {
  computePbpDetected,
  createNativeDdcRunner,
  discoverLanPeers,
  inspectConnectedDisplays,
  inspectDisplaySummary,
  type ConnectedDisplay,
  type DdcRunner,
  type DiscoveredPeer,
  type DisplaySummary,
  type PeerHealth,
  type UsbHubStatus,
} from "../ddc";
import { matchMonitorProfile, resolveEffectiveDisplayName } from "../profiles";
import { createHostPowerManager, type HostPowerManager } from "../hosts/power-manager";
import { createKvmController, type KvmController } from "../kvm";
import {
  SystemLogger,
  type LogCategory,
  type LogEntry,
  type LogLevel,
  type LogStats,
} from "../logger";
import { createPlatformAdapter, type PlatformAdapter } from "../platform";
import { createRemoteController, type RemoteController } from "../remote";
import { createRealtimeHub, MAX_SSE_CLIENTS } from "./realtime-hub";
import {
  CSP_POLICY,
  LINK_PREVIEW_CRAWLERS,
  PUBLIC_API_PATHS,
  WEB_DIST_DIR,
  buildBaseSecurityHeaders,
  buildCspPolicy,
  contentTypeFor,
  createSecurityPolicyHelpers,
  hostLabel,
  isPbpVcpActive,
  normalizeHostname,
  statusServiceIdxFrom,
} from "./security-policy";
import { createMonitorPowerSaveController, createVcpRoutingHelpers } from "./vcp-routing";

export type { LogCategory, LogEntry, LogLevel, LogStats };
export {
  CSP_POLICY,
  LINK_PREVIEW_CRAWLERS,
  MAX_SSE_CLIENTS,
  PUBLIC_API_PATHS,
  WEB_DIST_DIR,
  buildBaseSecurityHeaders,
  buildCspPolicy,
  contentTypeFor,
  hostLabel,
  isPbpVcpActive,
  normalizeHostname,
  statusServiceIdxFrom,
};

export type ModeDiagnosticHint =
  | "set_osd_kvm_auto"
  | "check_usb_b_cable"
  | "configure_usb_vcp"
  | "deskflow_cursor_edge"
  | "deskflow_client_offline"
  | "enable_peer_relay";

export interface ModeInputDiagnostics {
  videoSwitched: boolean;
  usbMoved: boolean;
  hubAttachedToMac: boolean;
  attachedPeripherals: string[];
  usbVcpConfigured: boolean;
  usbVcpSent: boolean;
  usbLockedReason?: "osd_kvm_locked_on_mac";
  deskflowFallbackActive: boolean;
  deskflowClientConnected: boolean;
  deskflowError?: string;
  windowsReachable: boolean;
  peerRelayEnabled: boolean;
  hints: ModeDiagnosticHint[];
}

export interface ModeSyncState {
  active: boolean;
  syncId: number;
  mode: "mac" | "split" | "windows" | null;
  phase: string | null;
  startedAt: number | null;
  targets: {
    usb: boolean;
    kvm: boolean;
    audio: boolean;
  };
}

export interface AppDeps {
  ddc?: DdcRunner;
  kvm?: KvmController;
  audio?: AudioController;
  platformAdapter?: PlatformAdapter;
  auth?: AuthManager;
  logger?: SystemLogger;
  logPath?: string;
  authDisabled?: boolean;
  authToken?: string;
  trustedProxies?: string[];
  getPeerIp?: (request: Request) => string | null;
  port?: number;
  configPath?: string;
  fetchImpl?: typeof fetch;
  usbInspector?: () => Promise<UsbHubStatus>;
  displayInspector?: () => Promise<DisplaySummary>;
  displaysInspector?: (probeOpts?: { skipDdcProbe?: boolean }) => Promise<ConnectedDisplay[]>;
  peerDiscoverer?: (timeoutMs?: number) => Promise<DiscoveredPeer[]>;
  holdDisplayWake?: (seconds?: number) => () => void;
  sleepMs?: (ms: number) => Promise<void>;
  isDraining?: () => boolean;
  onModeTransitionStart?: (mode: "mac" | "split" | "windows") => void;
  onModeTransition?: (mode: "mac" | "split" | "windows") => void;
  onModeTransitionEnd?: (mode: "mac" | "split" | "windows", ok: boolean) => void;
  onAppReady?: (hooks: {
    emitStateChanged: (reason: string) => void;
    emitEvent?: (eventType: string, payload: Record<string, unknown>) => void;
    shutdownRealtime: () => Promise<void>;
  }) => void;
  webDistDir?: string;
  runtimeMode?: "local" | "hub";
  primaryHealthInspector?: (opts?: { bypassBackoff?: boolean }) => Promise<PeerHealth>;
  revivePeerRelay?: (cfg: MonitorConfig) => Promise<{ ok: boolean; via: string; error?: string }>;
  powerManager?: HostPowerManager;
  remoteController?: RemoteController;
}

export type ActiveMode = "mac" | "split" | "windows" | null;

function resolveDisplaysInspector(
  deps: AppDeps,
  ddc: DdcRunner,
  checkDisplay: () => Promise<DisplaySummary>
): (probeOpts?: { skipDdcProbe?: boolean }) => Promise<ConnectedDisplay[]> {
  if (deps.displaysInspector) return deps.displaysInspector;
  if (!deps.displayInspector) return (probeOpts) => inspectConnectedDisplays(ddc, probeOpts);
  return async (): Promise<ConnectedDisplay[]> => {
    const d = await checkDisplay();
    return [
      {
        id: "mock-0",
        index: 0,
        serviceIndex: 0,
        name: d.name,
        edidPnp: d.edidPnp,
        modelHex: d.edidProductCode,
        pixelWidth: d.pixelWidth,
        pixelHeight: d.pixelHeight,
        refreshHz: d.refreshHz,
        aspectRatio: d.aspectRatio ?? "16:9",
        builtin: false,
        isMain: true,
        asleep: d.asleep,
        mirrored: d.mirrored,
        ddcSupported: true,
        transport: "mock",
      },
    ];
  };
}

export function createAppContext(deps: AppDeps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const ddc = deps.ddc ?? createNativeDdcRunner();
  const platform = deps.platformAdapter ?? createPlatformAdapter(process.platform, { ddc });
  const kvm = deps.kvm ?? createKvmController({ ddc, fetchImpl, platformAdapter: platform });
  const audio = deps.audio ?? createAudioController({ fetchImpl, platformAdapter: platform });
  const port = deps.port ?? Number(process.env.PORT ?? 3190);
  const store = createConfigStore(deps.configPath);
  const runtimeMode = deps.runtimeMode ?? "local";
  const logger =
    deps.logger ??
    new SystemLogger({
      filePath: deps.logPath !== undefined ? deps.logPath : deps.configPath ? "" : undefined,
    });
  const checkUsb = deps.usbInspector ?? (() => platform.inspectUsbHub(store.read().usbHubBinding));
  const rawCheckDisplay = deps.displayInspector ?? (() => inspectDisplaySummary(ddc));
  const checkDisplay = async (): Promise<DisplaySummary> => {
    const d = await rawCheckDisplay();
    if (d.pbpDetected || d.asleep || !d.pixelWidth || !d.pixelHeight) return d;
    const cfg = store.read();
    const matched = matchMonitorProfile({
      displayName: resolveEffectiveDisplayName(d.name, cfg.monitorName),
      edidPnp: d.edidPnp,
      edidProductCode: d.edidProductCode,
      configuredProfileId: cfg.profileId,
      ddcResponsive: true,
    });
    return computePbpDetected(d, matched.profile) ? { ...d, pbpDetected: true } : d;
  };
  const checkDisplays = resolveDisplaysInspector(deps, ddc, checkDisplay);
  const discoverPeers = deps.peerDiscoverer ?? discoverLanPeers;
  const rawHoldWake =
    deps.holdDisplayWake ?? (deps.ddc ? () => () => {} : (secs?: number) => platform.holdDisplayWake(secs));
  const activeWakeReleases = new Set<() => void>();
  const holdWake = (seconds?: number): (() => void) => {
    const rawRelease = rawHoldWake(seconds);
    let released = false;
    const ttlMs = (Math.max(2, Math.min(30, Math.round(seconds ?? 14))) + 2) * 1000;
    const wrappedRelease = () => {
      if (released) return;
      released = true;
      clearTimeout(expiryTimer);
      activeWakeReleases.delete(wrappedRelease);
      try {
        rawRelease();
      } catch {
        // ignore wake release errors on shutdown
      }
    };
    const expiryTimer = setTimeout(() => {
      activeWakeReleases.delete(wrappedRelease);
    }, ttlMs);
    expiryTimer.unref?.();
    activeWakeReleases.add(wrappedRelease);
    return wrappedRelease;
  };
  const waitMs = deps.sleepMs ?? ((ms: number) => Bun.sleep(ms));
  const isDraining = deps.isDraining ?? (() => false);
  const distDir = deps.webDistDir ?? WEB_DIST_DIR;

  const envToken = (
    deps.authToken ??
    process.env.PANEDECK_WEB_TOKEN ??
    process.env.DISPLAY_CONTROL_TOKEN ??
    ""
  ).trim();
  const envTrustedProxies = process.env.PANEDECK_TRUSTED_PROXIES?.split(",").map((s) => s.trim()).filter(Boolean);
  const auth =
    deps.auth ??
    createAuthManager({
      enabled: deps.authDisabled ? false : true,
      tokenOverride: envToken || undefined,
      publicOrigin: store.read().publicHost,
      getPublicOrigin: () => store.read().publicHost,
      trustedProxies: deps.trustedProxies ?? (envTrustedProxies?.length ? envTrustedProxies : undefined),
    });

  const sseEncoder = new TextEncoder();
  const realtimeHub = createRealtimeHub();
  const sseClients = realtimeHub.sseClients;
  let onStateChangedHook: (() => void) | null = null;
  const setStateChangedHook = (fn: (() => void) | null) => {
    onStateChangedHook = fn;
  };
  const emitEvent = (eventType: string, payload: Record<string, unknown>) => {
    realtimeHub.emit(eventType, payload);
    if (
      eventType === "state_changed" ||
      eventType === "kvm_changed" ||
      eventType === "audio_changed" ||
      eventType === "host_status_changed"
    ) {
      onStateChangedHook?.();
    }
  };

  const runtime = {
    inflightState: new Map<string, Promise<Record<string, unknown>>>(),
    lastConfirmedMode: null as ActiveMode,
    transitionGen: 0,
    pbpSubRepairNeeded: false,
    activeSyncState: {
      active: false, syncId: 0, mode: null, phase: null, startedAt: null,
      targets: { usb: false, kvm: false, audio: false },
    } as ModeSyncState,
    localDdcSilentUntil: 0,
    localDdcQuietUntil: 0,
    peerUnreachableUntil: 0,
    lastAwakeMonitorSignature: "",
    cachedCaps: null as { capabilities: string; fetchedAt: number } | null,
    cachedFastDdc: null as { key: string; value: Record<string, unknown>; at: number } | null,
    cachedDisplays: null as { key: string; value: ConnectedDisplay[]; at: number } | null,
  };

  const vcpRouting = createVcpRoutingHelpers({ ddc, fetchImpl, runtime, waitMs });
  const dimStatePath = deps.configPath ? "" : join(getDefaultAuthDirs().stateDir, "monitor-dim-state.json");
  const monitorPowerSave = createMonitorPowerSaveController({
    getConfig: () => store.read(),
    readBestVcp: vcpRouting.readBestVcp,
    writeBestVcp: vcpRouting.writeBestVcp,
    invalidateDdcCache: vcpRouting.invalidateDdcCache,
    logger,
    stateFilePath: dimStatePath,
  });
  if (dimStatePath) {
    void monitorPowerSave.recoverPendingRestores();
  }

  const powerManager =
    deps.powerManager ??
    createHostPowerManager({
      getConfig: () => store.read(),
      emitEvent,
      logger,
      ddc,
      fetchImpl,
      sleepMs: waitMs,
      discoverPeers,
      runtimeMode,
    });

  const baseRemoteController: RemoteController =
    deps.remoteController ??
    createRemoteController({
      fetchImpl,
      onSessionsChanged: (reason) => {
        emitEvent("remote_sessions_changed", { reason, sessions: baseRemoteController.listSessions() });
      },
      onLockHost: async (hostId) => {
        await powerManager.powerHost(hostId, "lock", { reason: "remote_idle_lock" });
      },
      onMonitorPowerSave: monitorPowerSave.handleMonitorPowerSave,
      onRecoverPendingMonitorRestores: () => monitorPowerSave.recoverPendingRestores(),
      onAudit: (entry) => auth.audit.record(entry),
    });

  const remoteController: RemoteController = {
    ...baseRemoteController,
    get gatewayConfigured() {
      return baseRemoteController.gatewayConfigured;
    },
    close: async () => {
      for (const rel of Array.from(activeWakeReleases)) rel();
      activeWakeReleases.clear();
      await Promise.resolve(baseRemoteController.close());
      await monitorPowerSave.restoreAll();
    },
  };

  registerSessionEvictionHook(auth, (sid, reason) => {
    const closeReason =
      reason === "max_sessions"
        ? "session_evicted"
        : reason === "expired"
          ? "session_expired"
          : "session_replaced";
    realtimeHub.closeBySid(sid, closeReason);
    void remoteController.killBySid(sid, reason);
  });

  const emitProgress = (action: string, phase: string, startedAt: number) => {
    emitEvent("action_progress", { action, phase, elapsedMs: Date.now() - startedAt });
  };

  logger.subscribe((entry) => {
    if (
      entry.level === "warn" || entry.level === "error" || entry.category === "mode" ||
      entry.category === "kvm" || entry.category === "audio" || entry.category === "usb" ||
      entry.category === "relay" || entry.category === "power" || entry.category === "remote" ||
      entry.category === "pbp-watcher"
    ) {
      emitEvent("log_entry", { entry });
    }
  });

  const emitSyncStatus = (next: ModeSyncState, extra?: Record<string, unknown>) => {
    runtime.activeSyncState = next;
    emitEvent("sync_status", { syncState: next, ...extra });
  };

  const resolvePeerIp = (
    request: Request,
    server?: { requestIP?: (r: Request) => { address: string } | null } | null
  ): string | null => {
    if (deps.getPeerIp) return deps.getPeerIp(request);
    try {
      return server?.requestIP?.(request)?.address ?? null;
    } catch {
      return null;
    }
  };

  const applySetCookies = (
    headers: Record<string, string | number | string[] | undefined>,
    cookies: string[]
  ) => {
    if (cookies.length === 1) headers["set-cookie"] = cookies[0]!;
    else if (cookies.length > 1) headers["set-cookie"] = cookies;
  };

  const securityPolicy = createSecurityPolicyHelpers({ auth, store, port, runtimeMode });

  const peerReviveCooldown = new Map<string, number>();
  const defaultLocalRevivePeerRelay =
    runtimeMode === "local" && !deps.fetchImpl && !deps.ddc
      ? async (cfg: MonitorConfig): Promise<{ ok: boolean; via: string; error?: string }> => {
          const res = await reviveWindowsPeerViaSsh({
            windowsSshAlias: cfg.audio.windowsSshAlias,
            cooldowns: peerReviveCooldown,
          });
          return { ok: res.ok, via: res.via, ...(res.error ? { error: res.error } : {}) };
        }
      : undefined;

  return {
    deps,
    runtimeMode,
    checkPrimaryHealth:
      deps.primaryHealthInspector ?? (async (): Promise<PeerHealth> => ({ configured: false, reachable: false })),
    revivePeerRelay: deps.revivePeerRelay ?? defaultLocalRevivePeerRelay,
    fetchImpl,
    platform,
    ddc,
    kvm,
    audio,
    powerManager,
    remoteController,
    restoreDimmedMonitors: monitorPowerSave.restoreAll,
    port,
    store,
    logger,
    auth,
    checkUsb,
    checkDisplay,
    checkDisplays,
    discoverPeers,
    holdWake,
    waitMs,
    isDraining,
    distDir,
    sseEncoder,
    sseClients,
    realtimeHub,
    setStateChangedHook,
    emitEvent,
    emitProgress,
    emitSyncStatus,
    runtime,
    resolvePeerIp,
    applySetCookies,
    ...vcpRouting,
    ...securityPolicy,
  };
}

export type AppContext = ReturnType<typeof createAppContext>;
