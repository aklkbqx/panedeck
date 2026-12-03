import type { AudioController, AudioStatus, MacAudioDevices } from "./audio";
import {
  sanitizeBroadcastIp,
  sanitizeMacAddress,
  type AudioShareConfig,
  type MonitorConfig,
  type PrimaryRelayConfig,
  type SplitModeConfig,
} from "./config";
import { normalizeAllowedHostRelayUrl } from "./config-sanitize-hosts";
import type { ConnectedDisplay, DdcRunner, DisplaySummary, PeerHealth, UsbHubStatus } from "./ddc";
import { sendStaggeredWolUdp } from "./hosts/network-probes";
import { probeHostOnline, type KvmController, type KvmManualOverride, type KvmStatus, type PbpWatcherState } from "./kvm";
import type { AudioDeviceInventory, PlatformAdapter, UsbDeviceInfo, UsbHubInspection } from "./platform/types";
import type { AppDeps } from "./server/context";

export interface PrimaryRelayResolver {
  (): PrimaryRelayConfig;
}

/** Sends L2/directed-subnet Wake-on-LAN UDP magic packet burst (port 7|9) strictly to private LAN/broadcast targets. */
export async function sendLanWolPacket(
  mac: string,
  broadcastTargets: string[] = [],
  opts?: { port?: 7 | 9; burst?: number }
): Promise<{ ok: boolean; error?: string; targets?: string[] }> {
  const safeMac = sanitizeMacAddress(mac);
  if (!safeMac) return { ok: false, error: "invalid_mac" };
  return sendStaggeredWolUdp(safeMac, broadcastTargets, opts?.port ?? 9, opts?.burst ?? 3);
}

export function resolveEffectivePrimaryRelay(config: MonitorConfig): PrimaryRelayConfig {
  const envUrl = process.env.PANEDECK_PRIMARY_RELAY_URL?.trim();
  const envToken = process.env.PANEDECK_PRIMARY_RELAY_TOKEN?.trim();
  const cfg = config.primaryRelay;
  if (cfg && (cfg.enabled || cfg.url)) {
    return {
      enabled: Boolean(cfg.enabled),
      url: cfg.url || envUrl || "",
      token: cfg.token || envToken || "",
    };
  }
  if (envUrl) {
    return { enabled: true, url: envUrl, token: envToken ?? "" };
  }
  return { enabled: false, url: "", token: "" };
}

async function callPrimaryAgent<T = Record<string, unknown>>(
  relay: PrimaryRelayConfig,
  path: string,
  opts: { method?: "GET" | "POST"; body?: unknown; timeoutMs?: number; fetchImpl?: typeof fetch } = {}
): Promise<{ ok: boolean; status: number; durationMs: number; data?: T; error?: string }> {
  const origin = normalizeAllowedHostRelayUrl(relay.url);
  if (!relay.enabled || !origin) {
    return { ok: false, status: 0, durationMs: 0, error: "primary_relay_not_configured" };
  }
  const startedAt = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 2000);
  const headers: Record<string, string> = {};
  if (relay.token?.trim()) headers["X-Relay-Token"] = relay.token.trim();
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${origin}${path}`, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      redirect: "error",
      signal: ctrl.signal,
    });
    const text = await res.text();
    let parsed: unknown = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { ok: false, error: text || "invalid_json" };
    }
    const obj = parsed as Record<string, unknown>;
    const ok = res.ok && obj.ok !== false;
    return {
      ok,
      status: res.status,
      durationMs: Date.now() - startedAt,
      data: parsed as T,
      error: ok ? undefined : String(obj.error ?? `http_${res.status}`),
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      durationMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : "primary_relay_unreachable",
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function probePrimaryRelayHealth(
  relay: PrimaryRelayConfig,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 1500
): Promise<PeerHealth> {
  const origin = normalizeAllowedHostRelayUrl(relay.url);
  if (!relay.enabled || !origin) return { configured: false, reachable: false };
  const res = await callPrimaryAgent<Record<string, unknown>>(relay, "/health", {
    method: "GET",
    timeoutMs,
    fetchImpl,
  });
  if (!res.ok) {
    return { configured: true, reachable: false, url: origin, latencyMs: res.durationMs, error: res.error };
  }
  const caps = Array.isArray(res.data?.capabilities)
    ? (res.data.capabilities as unknown[]).filter((c): c is string => typeof c === "string")
    : undefined;
  return {
    configured: true,
    reachable: true,
    url: origin,
    version: typeof res.data?.version === "string" ? res.data.version : undefined,
    capabilities: caps,
    latencyMs: res.durationMs,
  };
}

function offlineDisplaySummary(): DisplaySummary {
  return {
    name: "Primary Host Offline",
    resolution: "Standby",
    refreshHz: null,
    asleep: true,
    pixelWidth: null,
    pixelHeight: null,
    physicalCount: 0,
    mirrored: false,
    ghostExtendedRisk: false,
    pbpDetected: false,
  };
}

function offlineUsbStatus(): UsbHubStatus {
  return { hubAttachedToMac: false, webcamDetected: false, monitorLanDetected: false, peripherals: [] };
}

function offlineKvmStatus(
  split: SplitModeConfig,
  manualOverride: KvmManualOverride,
  watcherState: PbpWatcherState = "idle"
): KvmStatus {
  return {
    deskflowInstalled: false, plistInstalled: false, tlsCertPresent: false,
    serverRunning: false, portListening: false, windowsReachable: false, windowsClientConnected: false,
    windowsHost: split.windowsHost, deskflowPort: split.deskflowPort, layout: split.layout,
    autoWatchPbp: split.autoWatchPbp, autoManageDeskflow: split.autoManageDeskflow,
    autoStartDeskflowOnSplit: split.autoStartDeskflowOnSplit, manualOverride, watcherState,
    lastEvent: "primary_relay_offline", lastChangedAt: null,
  };
}

function offlineAudioStatus(cfg: AudioShareConfig, manualOverride: KvmManualOverride): AudioStatus {
  return {
    installed: false, aooServerRunning: false, macReceiverRunning: false,
    windowsReachable: false, windowsPeerConnected: false, active: false, state: "stopped",
    outputDevice: cfg.outputDevice, sampleRateHz: 48_000, codecLabel: "48 kHz PCM",
    serverPort: cfg.serverPort, macUdpPort: cfg.macUdpPort, manualOverride,
    autoManageWithMode: cfg.autoManageWithMode, audioOnWindowsMode: cfg.audioOnWindowsMode,
    restoreMonitorAudioOnOff: cfg.restoreMonitorAudioOnOff, lastEvent: "primary_relay_offline", lastChangedAt: null,
  };
}

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : undefined;
}

function createRemotePlatformAdapter(opts: {
  getRelay: () => PrimaryRelayConfig;
  getConfig: () => MonitorConfig;
  fetchImpl: typeof fetch;
  holdDisplayWake: (seconds?: number) => () => void;
}): PlatformAdapter {
  const { getRelay, getConfig, fetchImpl, holdDisplayWake } = opts;
  return {
    platform: "darwin",
    displayName: "Primary Node Agent",
    async inspectUsbDevices(): Promise<UsbDeviceInfo[]> {
      const res = await callPrimaryAgent<{ devices?: UsbDeviceInfo[] }>(getRelay(), "/usb/devices", {
        timeoutMs: 2800,
        fetchImpl,
      });
      return res.ok && Array.isArray(res.data?.devices) ? res.data.devices : [];
    },
    async inspectUsbHub(binding): Promise<UsbHubInspection> {
      const vidPid = (binding?.vidPid ?? getConfig().usbHubBinding.vidPid)?.trim();
      const q = vidPid ? `?vidPid=${encodeURIComponent(vidPid)}` : "";
      const res = await callPrimaryAgent<UsbHubInspection>(getRelay(), `/usb${q}`, {
        timeoutMs: 2800,
        fetchImpl,
      });
      return res.ok && res.data ? res.data : offlineUsbStatus();
    },
    holdDisplayWake,
    async inspectAudioDevices(): Promise<AudioDeviceInventory | null> {
      const res = await callPrimaryAgent<{ devices?: AudioDeviceInventory | null }>(getRelay(), "/audio/devices", {
        timeoutMs: 2000,
        fetchImpl,
      });
      return res.ok ? (res.data?.devices ?? null) : null;
    },
    async setDefaultAudioOutput(deviceName: string) {
      const res = await callPrimaryAgent<{ ok: boolean; previous?: string; selected?: string; error?: string }>(
        getRelay(),
        "/audio/output",
        { method: "POST", body: { deviceName }, timeoutMs: 2500, fetchImpl }
      );
      return res.data ?? { ok: false, error: res.error ?? "primary_relay_unreachable" };
    },
    detectKvmBinary: () => null,
    getKvmServiceStatus: async () => ({ installed: false, running: false, manager: "none" }),
    startKvmService: async () => ({ ok: false, error: "use_remote_kvm_controller" }),
    stopKvmService: async () => ({ ok: false, error: "use_remote_kvm_controller" }),
    async resolveRemotePlatform() {
      const res = await callPrimaryAgent<{
        platform?: string;
        kvmBinaries?: { deskflow?: boolean; inputLeap?: boolean };
      }>(getRelay(), "/platform", { timeoutMs: 2000, fetchImpl });
      if (!res.ok || !res.data || typeof res.data.platform !== "string") return null;
      return {
        platform: res.data.platform,
        kvmBinaries: {
          deskflow: Boolean(res.data.kvmBinaries?.deskflow),
          inputLeap: Boolean(res.data.kvmBinaries?.inputLeap),
        },
      };
    },
  };
}

/**
 * Creates AppDeps backed by a remote Primary Hardware Node Agent (e.g. Mac mini on 192.168.8.20:3850)
 * so PaneDeck Control Plane can run 24/7 inside Docker on `private`.
 */
export function createRemotePrimaryDeps(opts: {
  getConfig: () => MonitorConfig;
  fetchImpl?: typeof fetch;
}): Required<
  Pick<
    AppDeps,
    "displayInspector" | "usbInspector" | "holdDisplayWake" | "runtimeMode" | "primaryHealthInspector" | "platformAdapter" | "revivePeerRelay"
  >
> & {
  ddc: DdcRunner;
  kvm: KvmController;
  audio: AudioController;
  platformAdapter: PlatformAdapter;
  displaysInspector: (probeOpts?: { skipDdcProbe?: boolean }) => Promise<ConnectedDisplay[]>;
} {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const getRelay = () => resolveEffectivePrimaryRelay(opts.getConfig());
  let kvmOverride: KvmManualOverride = null;
  let audioOverride: KvmManualOverride = null;
  let watcherState: PbpWatcherState = "idle";

  const proxyDdc = async (
    relay: PrimaryRelayConfig,
    path: string,
    callOpts: { method?: "GET" | "POST"; body?: unknown; timeoutMs?: number }
  ): Promise<Record<string, unknown>> => {
    const res = await callPrimaryAgent(relay, path, { ...callOpts, fetchImpl });
    return res.data ?? { ok: false, error: res.error ?? "primary_relay_unreachable" };
  };

  const ddc: DdcRunner = {
    async run(args: string[]): Promise<Record<string, unknown>> {
      const cmd = args[0] ?? "";
      const relay = getRelay();
      const svc = parseFlag(args, "--service");
      const svcQuery = svc ? `service=${encodeURIComponent(svc)}` : "";

      if (cmd === "list") {
        const res = await callPrimaryAgent<{ displays?: ConnectedDisplay[] }>(relay, "/displays?skipDdcProbe=1", { timeoutMs: 2000, fetchImpl });
        if (!res.ok) return res.data ?? { ok: false, error: res.error ?? "primary_relay_unreachable" };
        const displays = Array.isArray(res.data?.displays) ? res.data.displays : [];
        const endpoints = displays.map((d, idx) => ({
          index: typeof d.serviceIndex === "number" ? d.serviceIndex : idx,
          name: d.name, id: d.id, builtin: d.builtin, ddcSupported: d.ddcSupported,
        }));
        return { ok: true, count: endpoints.length, endpoints };
      }
      if (cmd === "status") {
        const q = [!args.includes("--fast") ? "full=1" : "", svcQuery].filter(Boolean).join("&");
        return proxyDdc(relay, `/status${q ? `?${q}` : ""}`, { timeoutMs: 2600 });
      }
      if (cmd === "get" && args[1]) {
        const q = [`code=${encodeURIComponent(args[1])}`, svcQuery].filter(Boolean).join("&");
        return proxyDdc(relay, `/vcp?${q}`, { timeoutMs: 1800 });
      }
      if (cmd === "set" && args[1] && args[2] !== undefined) {
        const respectQuiet = args.includes("--respect-quiet");
        return proxyDdc(relay, "/vcp", {
          method: "POST",
          body: { code: args[1], value: args[2], ...(svc ? { serviceIndex: Number(svc) } : {}), ...(!respectQuiet ? { bypassQuiet: true } : {}) },
          timeoutMs: 2600,
        });
      }
      if (cmd === "safe-snapshot") return proxyDdc(relay, `/safe-snapshot${svcQuery ? `?${svcQuery}` : ""}`, { timeoutMs: 10_000 });
      if (cmd === "caps") return proxyDdc(relay, `/caps${svcQuery ? `?${svcQuery}` : ""}`, { timeoutMs: 10_000 });
      if (cmd === "scan") return proxyDdc(relay, "/scan", { method: "POST", timeoutMs: 35_000 });
      if (cmd === "wake") return proxyDdc(relay, "/wake", { method: "POST", timeoutMs: 1500 });
      if (cmd === "retrain-display") {
        const sleepFlag = parseFlag(args, "--sleep-ms");
        const sleepMs = sleepFlag ? Number.parseInt(sleepFlag, 10) : 2400;
        return proxyDdc(relay, "/retrain-display", { method: "POST", body: { sleepMs: Number.isFinite(sleepMs) ? sleepMs : 2400, quietMs: 6500 }, timeoutMs: 9000 });
      }
      if (cmd === "mirror") return proxyDdc(relay, "/mirror", { method: "POST", timeoutMs: 2500 });
      if (cmd === "gamma-get") {
        const displayId = parseFlag(args, "--display");
        return proxyDdc(relay, `/gamma${displayId ? `?display=${encodeURIComponent(displayId)}` : ""}`, { method: "GET", timeoutMs: 1500 });
      }
      if (cmd === "gamma-set" && args[1] !== undefined) {
        const displayId = parseFlag(args, "--display");
        return proxyDdc(relay, "/gamma", { method: "POST", body: { brightness: Number(args[1]), ...(displayId ? { displayId } : {}) }, timeoutMs: 1500 });
      }
      if (cmd === "wol" && args[1]) {
        const safeMac = sanitizeMacAddress(args[1]);
        if (!safeMac) return { ok: false, error: "invalid_mac" };
        const safeBcast = args[2] ? sanitizeBroadcastIp(args[2]) || undefined : undefined;
        const safePort: 7 | 9 = args[3] && Number.parseInt(args[3], 10) === 7 ? 7 : 9;
        const viaAgent = await callPrimaryAgent(relay, "/wol", {
          method: "POST", body: { mac: safeMac, ...(safeBcast ? { broadcast: safeBcast } : {}), port: safePort, burst: 3 }, timeoutMs: 1500, fetchImpl,
        });
        if (viaAgent.ok) return viaAgent.data ?? { ok: true, via: "primary-relay" };
        const lan = await sendLanWolPacket(safeMac, safeBcast ? [safeBcast] : [], { port: safePort, burst: 3 });
        return { ok: lan.ok, via: "hub-udp", ...(lan.error ? { error: lan.error } : {}) };
      }
      return { ok: false, error: `unsupported_remote_ddc_cmd:${cmd}` };
    },
  };

  const displayInspector = async (): Promise<DisplaySummary> => {
    const res = await callPrimaryAgent<DisplaySummary>(getRelay(), "/display", { timeoutMs: 3000, fetchImpl });
    return res.ok && res.data ? res.data : offlineDisplaySummary();
  };

  const displaysInspector = async (probeOpts?: { skipDdcProbe?: boolean }): Promise<ConnectedDisplay[]> => {
    const skip = probeOpts?.skipDdcProbe === false ? "0" : "1";
    const res = await callPrimaryAgent<{ displays?: ConnectedDisplay[] }>(getRelay(), `/displays?skipDdcProbe=${skip}`, { timeoutMs: skip === "0" ? 4000 : 2800, fetchImpl });
    return res.ok && Array.isArray(res.data?.displays) ? res.data.displays : [];
  };

  const usbInspector = async (): Promise<UsbHubStatus> => {
    const vidPid = opts.getConfig().usbHubBinding.vidPid?.trim();
    const res = await callPrimaryAgent<UsbHubStatus>(getRelay(), `/usb${vidPid ? `?vidPid=${encodeURIComponent(vidPid)}` : ""}`, { timeoutMs: 2800, fetchImpl });
    return res.ok && res.data ? res.data : offlineUsbStatus();
  };

  const kvm: KvmController = {
    async getStatus(split, provider) {
      const res = await callPrimaryAgent<KvmStatus>(getRelay(), "/kvm/status", { method: "POST", body: { split, provider }, timeoutMs: 2800, fetchImpl });
      return res.ok && res.data ? res.data : offlineKvmStatus(split, kvmOverride, watcherState);
    },
    async writeConfigs(split, provider) {
      const res = await callPrimaryAgent<{ ok: boolean; settingsFile: string; layoutFile: string }>(getRelay(), "/kvm/write-configs", { method: "POST", body: { split, provider }, timeoutMs: 1800, fetchImpl });
      return res.data ?? { ok: false, settingsFile: "", layoutFile: "" };
    },
    async start(split, startOpts) {
      const res = await callPrimaryAgent<Awaited<ReturnType<KvmController["start"]>>>(getRelay(), "/kvm/start", { method: "POST", body: { split, opts: startOpts }, timeoutMs: 18_000, fetchImpl });
      if (res.ok && startOpts?.manual !== undefined) kvmOverride = startOpts.manual ? "on" : null;
      return res.data ?? { ok: false, running: false, error: res.error ?? "primary_relay_unreachable" };
    },
    async stop(split, stopOpts) {
      const res = await callPrimaryAgent<Awaited<ReturnType<KvmController["stop"]>>>(getRelay(), "/kvm/stop", { method: "POST", body: { split, opts: stopOpts }, timeoutMs: 18_000, fetchImpl });
      if (res.ok && stopOpts?.manual !== undefined) kvmOverride = stopOpts.manual ? "off" : null;
      return res.data ?? { ok: false, running: false, error: res.error ?? "primary_relay_unreachable" };
    },
    async restart(split, restartOpts) {
      const res = await callPrimaryAgent<Awaited<ReturnType<KvmController["restart"]>>>(getRelay(), "/kvm/restart", { method: "POST", body: { split, opts: restartOpts }, timeoutMs: 18_000, fetchImpl });
      return res.data ?? { ok: false, running: false, error: res.error ?? "primary_relay_unreachable" };
    },
    async syncWindowsOnly(split, windowsSshAlias, peerRelay) {
      const res = await callPrimaryAgent<Awaited<ReturnType<KvmController["syncWindowsOnly"]>>>(getRelay(), "/kvm/sync-windows", {
        method: "POST",
        body: { split, ...(windowsSshAlias ? { windowsSshAlias } : {}), ...(peerRelay ? { peerRelay } : {}) },
        timeoutMs: 18_000, fetchImpl,
      });
      return res.data ?? { ok: false, synced: false, via: "none", error: res.error ?? "primary_relay_unreachable" };
    },
    async probeWindows(split) { return split.windowsHost ? probeHostOnline(split.windowsHost) : false; },
    async wakeWindows(wakeOpts) {
      const mac = sanitizeMacAddress(wakeOpts?.mac);
      if (!mac) return { ok: false, via: "none", error: "wol_mac_not_configured" };
      const broadcast = wakeOpts?.broadcast ? sanitizeBroadcastIp(wakeOpts.broadcast) || undefined : undefined;
      const viaAgent = await callPrimaryAgent(getRelay(), "/wol", { method: "POST", body: { mac, ...(broadcast ? { broadcast } : {}), port: 9, burst: 3 }, timeoutMs: 1500, fetchImpl });
      if (viaAgent.ok) return { ok: true, via: "panedeck-hw" };
      const lan = await sendLanWolPacket(mac, broadcast ? [broadcast] : [], { port: 9, burst: 3 });
      return { ok: lan.ok, via: lan.ok ? "hub-udp" : "none", error: lan.error };
    },
    getManualOverride: () => kvmOverride,
    clearManualOverride: () => {
      kvmOverride = null;
      void callPrimaryAgent(getRelay(), "/kvm/clear-override", { method: "POST", timeoutMs: 2000, fetchImpl }).catch(() => undefined);
    },
    noteWatcherState: (state, event) => {
      watcherState = state;
      void callPrimaryAgent(getRelay(), "/kvm/watcher-state", {
        method: "POST",
        body: { state, ...(event ? { event } : {}) },
        timeoutMs: 2000,
        fetchImpl,
      }).catch(() => undefined);
    },
  };

  const audio: AudioController = {
    async getStatus(cfg) {
      const res = await callPrimaryAgent<AudioStatus>(getRelay(), "/audio/status", { method: "POST", body: { cfg }, timeoutMs: 2800, fetchImpl });
      return res.ok && res.data ? res.data : offlineAudioStatus(cfg, audioOverride);
    },
    async start(cfg, startOpts) {
      const res = await callPrimaryAgent<Awaited<ReturnType<AudioController["start"]>>>(getRelay(), "/audio/start", { method: "POST", body: { cfg, opts: startOpts }, timeoutMs: 18_000, fetchImpl });
      if (res.ok && startOpts?.manual !== undefined) audioOverride = startOpts.manual ? "on" : null;
      return res.data ?? { ok: false, active: false, state: "stopped", error: res.error ?? "primary_relay_unreachable" };
    },
    async stop(cfg, stopOpts) {
      const res = await callPrimaryAgent<Awaited<ReturnType<AudioController["stop"]>>>(getRelay(), "/audio/stop", { method: "POST", body: { cfg, opts: stopOpts }, timeoutMs: 18_000, fetchImpl });
      if (res.ok && stopOpts?.manual !== undefined) audioOverride = stopOpts.manual ? "off" : null;
      return res.data ?? { ok: false, active: false, state: "stopped", error: res.error ?? "primary_relay_unreachable" };
    },
    async syncWindowsOnly(cfg, peerRelay) {
      const res = await callPrimaryAgent<Awaited<ReturnType<AudioController["syncWindowsOnly"]>>>(getRelay(), "/audio/sync-windows", {
        method: "POST", body: { cfg, ...(peerRelay ? { peerRelay } : {}) }, timeoutMs: 18_000, fetchImpl,
      });
      return res.data ?? { ok: false, synced: false, via: "none", error: res.error ?? "primary_relay_unreachable" };
    },
    getManualOverride: () => audioOverride,
    clearManualOverride: () => {
      audioOverride = null;
      void callPrimaryAgent(getRelay(), "/audio/clear-override", { method: "POST", timeoutMs: 2000, fetchImpl }).catch(() => undefined);
    },
    async listNativeOutputs(): Promise<MacAudioDevices | null> {
      const res = await callPrimaryAgent<{ devices?: MacAudioDevices | null }>(getRelay(), "/audio/devices", { timeoutMs: 1500, fetchImpl });
      return res.ok ? (res.data?.devices ?? null) : null;
    },
    async setNativeOutput(deviceName: string) {
      const res = await callPrimaryAgent<{ ok: boolean; previous?: string; selected?: string; error?: string }>(getRelay(), "/audio/output", { method: "POST", body: { deviceName }, timeoutMs: 2000, fetchImpl });
      return res.data ?? { ok: false, error: res.error ?? "primary_relay_unreachable" };
    },
    async ensureMacOutput(cfg: AudioShareConfig) {
      const res = await callPrimaryAgent<{ ok: boolean; selected?: string; error?: string }>(getRelay(), "/audio/ensure-output", { method: "POST", body: { cfg }, timeoutMs: 2000, fetchImpl });
      return res.data ?? { ok: false, error: res.error ?? "primary_relay_unreachable" };
    },
  };

  const holdDisplayWake = (seconds = 14) => {
    void callPrimaryAgent(getRelay(), "/hold-wake", {
      method: "POST",
      body: { seconds: Math.max(2, Math.min(30, Math.round(seconds))), quietMs: 5500 },
      timeoutMs: 1200,
      fetchImpl,
    }).catch(() => undefined);
    return () => undefined;
  };

  const platformAdapter = createRemotePlatformAdapter({
    getRelay,
    getConfig: opts.getConfig,
    fetchImpl,
    holdDisplayWake,
  });

  const revivePeerRelay = async (cfg: MonitorConfig): Promise<{ ok: boolean; via: string; error?: string }> => {
    const alias = (cfg.audio.windowsSshAlias ?? "windows").trim() || "windows";
    const res = await callPrimaryAgent<{ ok?: boolean; via?: string; error?: string }>(getRelay(), "/peer/revive", {
      method: "POST",
      body: { windowsSshAlias: alias },
      timeoutMs: 9000,
      fetchImpl,
    });
    if (res.ok && res.data?.ok !== false) {
      return { ok: true, via: typeof res.data?.via === "string" ? res.data.via : "ssh" };
    }
    return {
      ok: false,
      via: "none",
      error: res.data?.error ?? res.error ?? "primary_relay_unreachable",
    };
  };

  return {
    runtimeMode: "hub",
    ddc,
    kvm,
    audio,
    platformAdapter,
    displayInspector,
    displaysInspector,
    usbInspector,
    holdDisplayWake,
    primaryHealthInspector: () => probePrimaryRelayHealth(getRelay(), fetchImpl),
    revivePeerRelay,
  };
}
