import dgram from "node:dgram";
import type { AudioController, AudioStatus, MacAudioDevices } from "./audio";
import {
  normalizeAllowedPeerUrl,
  type AudioShareConfig,
  type MonitorConfig,
  type PrimaryRelayConfig,
  type SplitModeConfig,
} from "./config";
import type { ConnectedDisplay, DdcRunner, DisplaySummary, PeerHealth, UsbHubStatus } from "./ddc";
import { probeHostOnline, type KvmController, type KvmManualOverride, type KvmStatus } from "./kvm";
import type { AppDeps } from "./server/context";

export interface PrimaryRelayResolver {
  (): PrimaryRelayConfig;
}

function buildMagicPacket(mac: string): Buffer | null {
  const hex = mac.trim().replace(/[:-]/g, "");
  if (!/^[0-9a-fA-F]{12}$/.test(hex)) return null;
  const macBytes = Buffer.from(hex, "hex");
  const packet = Buffer.alloc(6 + 16 * 6);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i++) {
    macBytes.copy(packet, 6 + i * 6);
  }
  return packet;
}

/** Sends L2/directed-subnet Wake-on-LAN UDP magic packet (port 9) without requiring native binary. */
export async function sendLanWolPacket(
  mac: string,
  broadcastTargets: string[] = []
): Promise<{ ok: boolean; error?: string; targets?: string[] }> {
  const packet = buildMagicPacket(mac);
  if (!packet) return { ok: false, error: "invalid_mac" };
  const targets = Array.from(
    new Set(
      [
        ...broadcastTargets.map((s) => s.trim()).filter(Boolean),
        ...(process.env.PANEDECK_WOL_BROADCAST?.split(",").map((s) => s.trim()).filter(Boolean) ?? []),
        "255.255.255.255",
      ]
    )
  );
  return new Promise((resolve) => {
    const sock = dgram.createSocket("udp4");
    let settled = false;
    const finish = (res: { ok: boolean; error?: string; targets?: string[] }) => {
      if (settled) return;
      settled = true;
      try {
        sock.close();
      } catch {
        // ignore
      }
      resolve(res);
    };
    sock.on("error", (err) => finish({ ok: false, error: err.message || "wol_socket_error" }));
    sock.bind(0, () => {
      try {
        sock.setBroadcast(true);
      } catch {
        // ignore if unsupported
      }
      let sent = 0;
      let pending = targets.length;
      for (const addr of targets) {
        sock.send(packet, 0, packet.length, 9, addr, (err) => {
          if (!err) sent++;
          pending--;
          if (pending === 0) {
            finish(sent > 0 ? { ok: true, targets } : { ok: false, error: "wol_send_failed" });
          }
        });
      }
    });
  });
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
  const origin = normalizeAllowedPeerUrl(relay.url);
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
  timeoutMs = 600
): Promise<PeerHealth> {
  const origin = normalizeAllowedPeerUrl(relay.url);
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

function offlineKvmStatus(split: SplitModeConfig, manualOverride: KvmManualOverride): KvmStatus {
  return {
    deskflowInstalled: false,
    plistInstalled: false,
    tlsCertPresent: false,
    serverRunning: false,
    portListening: false,
    windowsReachable: false,
    windowsClientConnected: false,
    windowsHost: split.windowsHost,
    deskflowPort: split.deskflowPort,
    layout: split.layout,
    autoWatchPbp: split.autoWatchPbp,
    autoManageDeskflow: split.autoManageDeskflow,
    autoStartDeskflowOnSplit: split.autoStartDeskflowOnSplit,
    manualOverride,
    watcherState: "idle",
    lastEvent: "primary_relay_offline",
    lastChangedAt: null,
  };
}

function offlineAudioStatus(cfg: AudioShareConfig, manualOverride: KvmManualOverride): AudioStatus {
  return {
    installed: false,
    aooServerRunning: false,
    macReceiverRunning: false,
    windowsReachable: false,
    windowsPeerConnected: false,
    active: false,
    state: "stopped",
    outputDevice: cfg.outputDevice,
    sampleRateHz: 48_000,
    codecLabel: "48 kHz PCM",
    serverPort: cfg.serverPort,
    macUdpPort: cfg.macUdpPort,
    manualOverride,
    autoManageWithMode: cfg.autoManageWithMode,
    audioOnWindowsMode: cfg.audioOnWindowsMode,
    restoreMonitorAudioOnOff: cfg.restoreMonitorAudioOnOff,
    lastEvent: "primary_relay_offline",
    lastChangedAt: null,
  };
}

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : undefined;
}

/**
 * Creates AppDeps backed by a remote Primary Hardware Node Agent (e.g. Mac mini on 192.168.8.20:3850)
 * so PaneDeck Control Plane can run 24/7 inside Docker on `private`.
 */
export function createRemotePrimaryDeps(opts: {
  getConfig: () => MonitorConfig;
  fetchImpl?: typeof fetch;
}): Pick<
  AppDeps,
  "ddc" | "kvm" | "audio" | "displayInspector" | "displaysInspector" | "usbInspector" | "holdDisplayWake" | "runtimeMode" | "primaryHealthInspector"
> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const getRelay = () => resolveEffectivePrimaryRelay(opts.getConfig());
  let kvmOverride: KvmManualOverride = null;
  let audioOverride: KvmManualOverride = null;

  const ddc: DdcRunner = {
    async run(args: string[]): Promise<Record<string, unknown>> {
      const cmd = args[0] ?? "";
      const relay = getRelay();
      const svc = parseFlag(args, "--service");
      const svcQuery = svc ? `service=${encodeURIComponent(svc)}` : "";

      if (cmd === "status") {
        const fast = args.includes("--fast");
        const q = [!fast ? "full=1" : "", svcQuery].filter(Boolean).join("&");
        const res = await callPrimaryAgent(relay, `/status${q ? `?${q}` : ""}`, { timeoutMs: 2600, fetchImpl });
        return res.data ?? { ok: false, error: res.error ?? "primary_relay_unreachable" };
      }
      if (cmd === "get" && args[1]) {
        const q = [`code=${encodeURIComponent(args[1])}`, svcQuery].filter(Boolean).join("&");
        const res = await callPrimaryAgent(relay, `/vcp?${q}`, { timeoutMs: 1800, fetchImpl });
        return res.data ?? { ok: false, error: res.error ?? "primary_relay_unreachable" };
      }
      if (cmd === "set" && args[1] && args[2] !== undefined) {
        const res = await callPrimaryAgent(relay, "/vcp", {
          method: "POST",
          body: { code: args[1], value: args[2], ...(svc ? { serviceIndex: Number(svc) } : {}) },
          timeoutMs: 2600,
          fetchImpl,
        });
        return res.data ?? { ok: false, error: res.error ?? "primary_relay_unreachable" };
      }
      if (cmd === "safe-snapshot") {
        const res = await callPrimaryAgent(relay, `/safe-snapshot${svcQuery ? `?${svcQuery}` : ""}`, { timeoutMs: 4000, fetchImpl });
        return res.data ?? { ok: false, error: res.error ?? "primary_relay_unreachable" };
      }
      if (cmd === "caps") {
        const res = await callPrimaryAgent(relay, `/caps${svcQuery ? `?${svcQuery}` : ""}`, { timeoutMs: 4000, fetchImpl });
        return res.data ?? { ok: false, error: res.error ?? "primary_relay_unreachable" };
      }
      if (cmd === "scan") {
        const res = await callPrimaryAgent(relay, "/scan", { method: "POST", timeoutMs: 4000, fetchImpl });
        return res.data ?? { ok: false, error: res.error ?? "primary_relay_unreachable" };
      }
      if (cmd === "wake") {
        const res = await callPrimaryAgent(relay, "/wake", { method: "POST", timeoutMs: 1500, fetchImpl });
        return res.data ?? { ok: false, error: res.error ?? "primary_relay_unreachable" };
      }
      if (cmd === "retrain-display") {
        const sleepFlag = parseFlag(args, "--sleep-ms");
        const sleepMs = sleepFlag ? Number.parseInt(sleepFlag, 10) : 2400;
        const res = await callPrimaryAgent(relay, "/retrain-display", {
          method: "POST",
          body: {
            sleepMs: Number.isFinite(sleepMs) ? sleepMs : 2400,
            quietMs: 6500,
          },
          timeoutMs: 9000,
          fetchImpl,
        });
        return res.data ?? { ok: false, error: res.error ?? "primary_relay_unreachable" };
      }
      if (cmd === "mirror") {
        const res = await callPrimaryAgent(relay, "/mirror", { method: "POST", timeoutMs: 2500, fetchImpl });
        return res.data ?? { ok: false, error: res.error ?? "primary_relay_unreachable" };
      }
      if (cmd === "gamma-set" && args[1] !== undefined) {
        const displayId = parseFlag(args, "--display");
        const res = await callPrimaryAgent(relay, "/gamma", {
          method: "POST",
          body: { brightness: Number(args[1]), ...(displayId ? { displayId } : {}) },
          timeoutMs: 1500,
          fetchImpl,
        });
        return res.data ?? { ok: false, error: res.error ?? "primary_relay_unreachable" };
      }
      if (cmd === "wol" && args[1]) {
        const viaAgent = await callPrimaryAgent(relay, "/wol", {
          method: "POST",
          body: { mac: args[1] },
          timeoutMs: 1500,
          fetchImpl,
        });
        if (viaAgent.ok) return viaAgent.data ?? { ok: true, via: "primary-relay" };
        const lan = await sendLanWolPacket(args[1]);
        return { ok: lan.ok, via: "hub-udp", ...(lan.error ? { error: lan.error } : {}) };
      }
      return { ok: false, error: `unsupported_remote_ddc_cmd:${cmd}` };
    },
  };

  const displayInspector = async (): Promise<DisplaySummary> => {
    const res = await callPrimaryAgent<DisplaySummary>(getRelay(), "/display", { timeoutMs: 1200, fetchImpl });
    return res.ok && res.data ? res.data : offlineDisplaySummary();
  };

  const displaysInspector = async (): Promise<ConnectedDisplay[]> => {
    const res = await callPrimaryAgent<{ displays?: ConnectedDisplay[] }>(getRelay(), "/displays?skipDdcProbe=1", {
      timeoutMs: 1500,
      fetchImpl,
    });
    return res.ok && Array.isArray(res.data?.displays) ? res.data.displays : [];
  };

  const usbInspector = async (): Promise<UsbHubStatus> => {
    const vidPid = opts.getConfig().usbHubBinding.vidPid?.trim();
    const q = vidPid ? `?vidPid=${encodeURIComponent(vidPid)}` : "";
    const res = await callPrimaryAgent<UsbHubStatus>(getRelay(), `/usb${q}`, { timeoutMs: 1200, fetchImpl });
    return res.ok && res.data ? res.data : offlineUsbStatus();
  };

  const kvm: KvmController = {
    async getStatus(split, provider) {
      const res = await callPrimaryAgent<KvmStatus>(getRelay(), "/kvm/status", {
        method: "POST",
        body: { split, provider },
        timeoutMs: 1200,
        fetchImpl,
      });
      return res.ok && res.data ? res.data : offlineKvmStatus(split, kvmOverride);
    },
    async writeConfigs(split, provider) {
      const res = await callPrimaryAgent<{ ok: boolean; settingsFile: string; layoutFile: string }>(
        getRelay(),
        "/kvm/write-configs",
        { method: "POST", body: { split, provider }, timeoutMs: 1800, fetchImpl }
      );
      return res.data ?? { ok: false, settingsFile: "", layoutFile: "" };
    },
    async start(split, startOpts) {
      if (startOpts?.manual) kvmOverride = "on";
      const res = await callPrimaryAgent<Awaited<ReturnType<KvmController["start"]>>>(getRelay(), "/kvm/start", {
        method: "POST",
        body: { split, opts: startOpts },
        timeoutMs: 5000,
        fetchImpl,
      });
      return res.data ?? { ok: false, running: false, error: res.error ?? "primary_relay_unreachable" };
    },
    async stop(split, stopOpts) {
      if (stopOpts?.manual) kvmOverride = "off";
      const res = await callPrimaryAgent<Awaited<ReturnType<KvmController["stop"]>>>(getRelay(), "/kvm/stop", {
        method: "POST",
        body: { split, opts: stopOpts },
        timeoutMs: 5000,
        fetchImpl,
      });
      return res.data ?? { ok: false, running: false, error: res.error ?? "primary_relay_unreachable" };
    },
    async restart(split, restartOpts) {
      const res = await callPrimaryAgent<Awaited<ReturnType<KvmController["restart"]>>>(getRelay(), "/kvm/restart", {
        method: "POST",
        body: { split, opts: restartOpts },
        timeoutMs: 5000,
        fetchImpl,
      });
      return res.data ?? { ok: false, running: false, error: res.error ?? "primary_relay_unreachable" };
    },
    async syncWindowsOnly() {
      return { ok: false, synced: false, via: "none", error: "delegated_to_agent" };
    },
    async probeWindows(split) {
      if (!split.windowsHost) return false;
      return probeHostOnline(split.windowsHost);
    },
    async wakeWindows(wakeOpts) {
      const mac = wakeOpts?.mac?.trim();
      if (!mac) return { ok: false, via: "none", error: "wol_mac_not_configured" };
      const viaAgent = await callPrimaryAgent(getRelay(), "/wol", {
        method: "POST",
        body: { mac },
        timeoutMs: 1200,
        fetchImpl,
      });
      if (viaAgent.ok) return { ok: true, via: "panedeck-hw" };
      const lan = await sendLanWolPacket(mac, wakeOpts?.broadcast ? [wakeOpts.broadcast] : []);
      return { ok: lan.ok, via: lan.ok ? "hub-udp" : "none", error: lan.error };
    },
    getManualOverride: () => kvmOverride,
    clearManualOverride: () => {
      kvmOverride = null;
    },
    noteWatcherState: () => undefined,
  };

  const audio: AudioController = {
    async getStatus(cfg) {
      const res = await callPrimaryAgent<AudioStatus>(getRelay(), "/audio/status", {
        method: "POST",
        body: { cfg },
        timeoutMs: 1200,
        fetchImpl,
      });
      return res.ok && res.data ? res.data : offlineAudioStatus(cfg, audioOverride);
    },
    async start(cfg, startOpts) {
      if (startOpts?.manual) audioOverride = "on";
      const res = await callPrimaryAgent<Awaited<ReturnType<AudioController["start"]>>>(getRelay(), "/audio/start", {
        method: "POST",
        body: { cfg, opts: startOpts },
        timeoutMs: 5000,
        fetchImpl,
      });
      return res.data ?? { ok: false, active: false, state: "stopped", error: res.error ?? "primary_relay_unreachable" };
    },
    async stop(cfg, stopOpts) {
      if (stopOpts?.manual) audioOverride = "off";
      const res = await callPrimaryAgent<Awaited<ReturnType<AudioController["stop"]>>>(getRelay(), "/audio/stop", {
        method: "POST",
        body: { cfg, opts: stopOpts },
        timeoutMs: 5000,
        fetchImpl,
      });
      return res.data ?? { ok: false, active: false, state: "stopped", error: res.error ?? "primary_relay_unreachable" };
    },
    async syncWindowsOnly() {
      return { ok: false, synced: false, via: "none", error: "delegated_to_agent" };
    },
    getManualOverride: () => audioOverride,
    clearManualOverride: () => {
      audioOverride = null;
    },
    async listNativeOutputs(): Promise<MacAudioDevices | null> {
      const res = await callPrimaryAgent<{ devices?: MacAudioDevices | null }>(getRelay(), "/audio/devices", {
        timeoutMs: 1500,
        fetchImpl,
      });
      return res.ok ? (res.data?.devices ?? null) : null;
    },
    async setNativeOutput(deviceName: string) {
      const res = await callPrimaryAgent<{ ok: boolean; previous?: string; selected?: string; error?: string }>(
        getRelay(),
        "/audio/output",
        { method: "POST", body: { deviceName }, timeoutMs: 2000, fetchImpl }
      );
      return res.data ?? { ok: false, error: res.error ?? "primary_relay_unreachable" };
    },
    async ensureMacOutput(cfg: AudioShareConfig) {
      const res = await callPrimaryAgent<{ ok: boolean; selected?: string; error?: string }>(
        getRelay(),
        "/audio/ensure-output",
        { method: "POST", body: { cfg }, timeoutMs: 2000, fetchImpl }
      );
      return res.data ?? { ok: false, error: res.error ?? "primary_relay_unreachable" };
    },
  };

  return {
    runtimeMode: "hub",
    ddc,
    kvm,
    audio,
    displayInspector,
    displaysInspector,
    usbInspector,
    holdDisplayWake: (seconds = 14) => {
      void callPrimaryAgent(getRelay(), "/hold-wake", {
        method: "POST",
        body: { seconds: Math.max(2, Math.min(30, Math.round(seconds))), quietMs: 5500 },
        timeoutMs: 1200,
        fetchImpl,
      }).catch(() => undefined);
      return () => undefined;
    },
    primaryHealthInspector: () => probePrimaryRelayHealth(getRelay(), fetchImpl),
  };
}
