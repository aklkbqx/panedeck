import type { AppDeps } from "./app";
import type { AudioController, AudioStatus } from "./audio";
import { DANGEROUS_VCP_CODES, parseIntStrict, toHexByte, type MonitorConfig } from "./config";
import type { ConnectedDisplay, DdcRunner, DisplaySummary, DiscoveredPeer, VcpValueEntry } from "./ddc";
import { createHostPowerManager, type HostPowerManager } from "./hosts/power-manager";
import type { CursorLockMode, CursorTargetScreen, KvmController, KvmGameLockStatus, KvmStatus, PbpWatcherState } from "./kvm";
import type { SystemLogger } from "./logger";

/**
 * Self-contained 2-monitor + Built-in Laptop interactive simulation workspace
 * backing `panedeck --demo` / `PANEDECK_DEMO=1` so evaluators can explore the
 * entire UI and API safely with zero physical external displays attached.
 */
export function createDemoDeps(): Omit<AppDeps, "configPath" | "authDisabled" | "port" | "logger"> {
  const simRegisters: Record<number, Record<string, VcpValueEntry>> = {
    0: {
      "0x10": { code: 0x10, current: 70, max: 100, type: 0 },
      "0x12": { code: 0x12, current: 50, max: 100, type: 0 },
      "0x14": { code: 0x14, current: 5, max: 11, type: 0 },
      "0x60": { code: 0x60, current: 15, max: 255, type: 0 },
      "0x62": { code: 0x62, current: 45, max: 100, type: 0 },
      "0x8D": { code: 0x8D, current: 2, max: 2, type: 0 },
      "0xA5": { code: 0xA5, current: 0, max: 65535, type: 0 },
      "0xDC": { code: 0xDC, current: 0, max: 16, type: 0 },
      "0xF6": { code: 0xF6, current: 0, max: 1, type: 0 },
    },
    1: {
      "0x10": { code: 0x10, current: 55, max: 100, type: 0 },
      "0x12": { code: 0x12, current: 50, max: 100, type: 0 },
      "0x14": { code: 0x14, current: 5, max: 11, type: 0 },
      "0x60": { code: 0x60, current: 15, max: 255, type: 0 },
      "0x62": { code: 0x62, current: 35, max: 100, type: 0 },
      "0x8D": { code: 0x8D, current: 2, max: 2, type: 0 },
      "0xE9": { code: 0xE9, current: 0, max: 255, type: 0 },
    },
  };
  let softwareGamma = 75;
  let kvmRunning = false;
  let audioActive = false;
  let watcherState: PbpWatcherState = "idle";
  let currentOutput = "Studio Monitors";
  let demoGameLocked = false;
  let demoManualLock: "on" | "off" | null = null;
  let demoActiveScreen = "peer-host";
  let demoLockedScreen: string | null = null;
  const buildDemoGameLock = (enabled = true): KvmGameLockStatus => ({
    enabled,
    locked: demoGameLocked,
    reason: demoGameLocked ? (demoManualLock === "on" ? "manual" : "cursor_clipped") : null,
    processName: demoGameLocked && demoManualLock !== "on" ? "DemoGame" : null,
    manualOverride: demoManualLock,
    activeScreen: demoActiveScreen,
    lockedScreen: demoGameLocked ? (demoLockedScreen ?? demoActiveScreen) : null,
  });

  const parseServiceFlag = (args: string[]): number => {
    const idx = args.indexOf("--service");
    if (idx >= 0 && args[idx + 1]) {
      const n = Number.parseInt(args[idx + 1]!, 10);
      if (n === 0 || n === 1 || n === 2) return n;
    }
    return 0;
  };

  const getDisplays = (): ConnectedDisplay[] => {
    const pbpOn = (simRegisters[0]?.["0xA5"]?.current ?? 0) > 0;
    return [
      {
        id: "sim-phl-0",
        fingerprint: "PHL:C16F:0",
        index: 0,
        serviceIndex: 0,
        name: "PHL 499P9",
        connector: "DisplayPort",
        vendorHex: "0x410C",
        modelHex: "0xC16F",
        edidPnp: "PHL",
        pixelWidth: pbpOn ? 2560 : 5120,
        pixelHeight: 1440,
        refreshHz: 70,
        aspectRatio: pbpOn ? "16:9" : "32:9",
        builtin: false,
        isMain: true,
        asleep: false,
        mirrored: false,
        ddcSupported: true,
        transport: "sim",
      },
      {
        id: "sim-del-1",
        fingerprint: "DEL:426A:1",
        index: 1,
        serviceIndex: 1,
        name: "DELL U2723QE",
        connector: "USB-C",
        vendorHex: "0x10AC",
        modelHex: "0x426A",
        edidPnp: "DEL",
        pixelWidth: 3840,
        pixelHeight: 2160,
        refreshHz: 60,
        aspectRatio: "16:9",
        builtin: false,
        isMain: false,
        asleep: false,
        mirrored: false,
        ddcSupported: true,
        transport: "sim",
      },
      {
        id: "sim-builtin-2",
        fingerprint: "APP:A000:2",
        index: 2,
        serviceIndex: 2,
        name: "Built-in Retina Display",
        vendorHex: "0x0610",
        edidPnp: "APP",
        pixelWidth: 3024,
        pixelHeight: 1964,
        refreshHz: 120,
        aspectRatio: "16:10",
        builtin: true,
        isMain: false,
        asleep: false,
        mirrored: false,
        ddcSupported: false,
        transport: "software-gamma",
      },
    ];
  };

  const ddc: DdcRunner = {
    async run(args: string[]) {
      const cmd = args[0] ?? "status";
      const svc = parseServiceFlag(args);
      const bank = simRegisters[svc === 1 ? 1 : 0]!;

      if (cmd === "status") {
        return {
          ok: true,
          responsive: svc !== 2,
          serviceIndex: svc,
          transport: svc === 2 ? "software-gamma" : "sim",
          values: svc === 2 ? { "0x10": { code: 16, current: softwareGamma, max: 100, type: 0 } } : { ...bank },
        };
      }
      if (cmd === "displays") {
        return { ok: true, displays: getDisplays() };
      }
      if (cmd === "display") {
        const d = getDisplays()[svc] ?? getDisplays()[0]!;
        return { ok: true, ...d };
      }
      if (cmd === "get") {
        const code = parseIntStrict(args[1], 0, 255);
        if (code === null) return { ok: false, error: "invalid_vcp_code" };
        const hex = toHexByte(code);
        const entry = bank[hex] ?? { code, current: 0, max: 100, type: 0 };
        return { ok: true, ...entry, code: hex };
      }
      if (cmd === "set") {
        const code = parseIntStrict(args[1], 0, 255);
        const val = parseIntStrict(args[2], 0, 65535);
        if (code === null || val === null) return { ok: false, error: "invalid_vcp_args" };
        if (DANGEROUS_VCP_CODES.has(code)) {
          return { ok: false, error: "blocked_factory_reset_vcp" };
        }
        const hex = toHexByte(code);
        const max = bank[hex]?.max ?? (code === 0xA5 || code === 0x60 ? 65535 : 100);
        bank[hex] = { code, current: val, max, type: 0 };
        return { ok: true, code: hex, written: val, current: val, serviceIndex: svc };
      }
      if (cmd === "gamma-set") {
        softwareGamma = Math.max(0, Math.min(100, Number(args[1] ?? softwareGamma) || 0));
        return { ok: true, brightness: softwareGamma, transport: "software-gamma" };
      }
      if (cmd === "gamma-get") {
        return { ok: true, brightness: softwareGamma, transport: "software-gamma" };
      }
      if (cmd === "safe-snapshot") {
        return { ok: true, values: { ...bank } };
      }
      if (cmd === "capabilities" || cmd === "caps") {
        return {
          ok: true,
          capabilities: "(prot(monitor)type(LCD)model(PHL 499P9 SIM)mccs_ver(2.2)vcp(10 12 14(05 06 08 0B) 60(0F 10 11 12) 62 8D(01 02) A5 DC F6))",
        };
      }
      if (cmd === "mirror") {
        return { ok: true, mirroredCount: 0 };
      }
      if (cmd === "wake") {
        return { ok: true };
      }
      if (cmd === "wol") {
        return { ok: true, via: "demo-sim-wol", mac: args[1] ?? "", broadcast: args[2] ?? "255.255.255.255" };
      }
      if (cmd === "input") {
        return { ok: true, via: "demo-sim-input", action: args[1] ?? "" };
      }
      return { ok: true };
    },
  };

  const displayInspector = async (): Promise<DisplaySummary> => {
    const pbpOn = (simRegisters[0]?.["0xA5"]?.current ?? 0) > 0;
    return {
      name: "PHL 499P9 (Demo Sim)",
      resolution: pbpOn ? "2560 × 1440" : "5120 × 1440",
      refreshHz: 70,
      asleep: false,
      pixelWidth: pbpOn ? 2560 : 5120,
      pixelHeight: 1440,
      physicalCount: 1,
      mirrored: false,
      ghostExtendedRisk: false,
      pbpDetected: pbpOn,
      edidPnp: "PHL",
      edidProductCode: "0xC16F",
      aspectRatio: pbpOn ? "16:9" : "32:9",
    };
  };

  const displaysInspector = async (): Promise<ConnectedDisplay[]> => getDisplays();

  const usbInspector = async () => {
    const input = simRegisters[0]?.["0x60"]?.current ?? 15;
    const pbpOn = (simRegisters[0]?.["0xA5"]?.current ?? 0) > 0;
    const hubOnPrimary = pbpOn || input !== 17;
    return {
      hubAttachedToMac: hubOnPrimary,
      webcamDetected: hubOnPrimary,
      monitorLanDetected: hubOnPrimary,
      peripherals: hubOnPrimary ? ["Monitor USB3 Hub (Demo)", "USB Mechanical Keyboard"] : [],
      matchedVidPid: hubOnPrimary ? "2109:2817" : undefined,
    };
  };

  const kvm: KvmController = {
    async getStatus(split): Promise<KvmStatus> {
      return {
        deskflowInstalled: true,
        plistInstalled: true,
        tlsCertPresent: true,
        serverRunning: kvmRunning,
        portListening: kvmRunning,
        windowsReachable: true,
        windowsClientConnected: kvmRunning,
        windowsHost: split.windowsHost || "demo-peer.local",
        deskflowPort: split.deskflowPort,
        layout: split.layout,
        autoWatchPbp: split.autoWatchPbp,
        autoManageDeskflow: split.autoManageDeskflow,
        autoStartDeskflowOnSplit: split.autoStartDeskflowOnSplit,
        manualOverride: null,
        watcherState,
        lastEvent: "Demo simulation active",
        lastChangedAt: null,
        gameLock: buildDemoGameLock(split.autoGameLock !== false),
      };
    },
    async writeConfigs() {
      return { ok: true, settingsFile: "/tmp/demo-deskflow.conf", layoutFile: "/tmp/demo-layout.conf" };
    },
    async start() {
      kvmRunning = true;
      return { ok: true, running: true, windowsSynced: true, windowsClientConnected: true };
    },
    async stop() {
      kvmRunning = false;
      return { ok: true, running: false, windowsSynced: true };
    },
    async restart() {
      kvmRunning = true;
      return { ok: true, running: true, windowsSynced: true, windowsClientConnected: true };
    },
    async syncWindowsOnly() {
      return { ok: true, synced: true };
    },
    async probeWindows() {
      return true;
    },
    async wakeWindows() {
      return { ok: true, via: "demo-sim" };
    },
    getManualOverride: () => null,
    clearManualOverride: () => {},
    noteWatcherState: (st) => {
      watcherState = st;
    },
    async setCursorLock(mode: CursorLockMode, split, _peerRelay, target?: CursorTargetScreen) {
      if (target === "mac") demoActiveScreen = split?.macScreenName ?? "primary-host";
      else if (target === "windows") demoActiveScreen = split?.windowsScreenName ?? "peer-host";
      if (mode === "keep") {
        demoGameLocked = demoManualLock === "on";
        demoLockedScreen = demoGameLocked ? demoActiveScreen : null;
      } else if (mode === "auto") {
        demoManualLock = null;
        demoGameLocked = false;
        demoLockedScreen = null;
      } else {
        const next = mode === "toggle" ? !demoGameLocked : mode === "on";
        demoManualLock = next ? "on" : "off";
        demoGameLocked = next;
        demoLockedScreen = next ? demoActiveScreen : null;
      }
      return { ok: true, gameLock: buildDemoGameLock(split ? split.autoGameLock !== false : true) };
    },
  };

  const audio: AudioController = {
    async getStatus(cfg): Promise<AudioStatus> {
      return {
        installed: true,
        aooServerRunning: audioActive,
        macReceiverRunning: audioActive,
        windowsReachable: true,
        windowsPeerConnected: audioActive,
        active: audioActive,
        state: audioActive ? "streaming" : "stopped",
        direction: audioActive ? "win-to-mac" : null,
        outputDevice: currentOutput,
        macDefaultOutput: currentOutput,
        availableOutputs: ["Studio Monitors", "Monitor Headphones", "USB DAC"],
        sampleRateHz: 48000,
        codecLabel: "PCM 32-bit float (Demo)",
        serverPort: cfg.serverPort,
        macUdpPort: cfg.macUdpPort,
        manualOverride: null,
        autoManageWithMode: cfg.autoManageWithMode,
        audioOnWindowsMode: cfg.audioOnWindowsMode,
        restoreMonitorAudioOnOff: cfg.restoreMonitorAudioOnOff,
        lastEvent: "Demo simulation",
        lastChangedAt: null,
      };
    },
    async start() {
      audioActive = true;
      return { ok: true, active: true, state: "streaming", direction: "win-to-mac", windowsSynced: true };
    },
    async stop() {
      audioActive = false;
      return { ok: true, active: false, state: "stopped", windowsSynced: true };
    },
    async syncWindowsOnly() {
      return { ok: true, synced: true };
    },
    async listNativeOutputs() {
      return {
        defaultOutput: currentOutput,
        outputs: ["Studio Monitors", "Monitor Headphones", "USB DAC"],
        inputs: ["Demo Headset Mic"],
      };
    },
    async setNativeOutput(deviceName: string) {
      const previous = currentOutput;
      currentOutput = deviceName;
      return { ok: true, previous, selected: deviceName };
    },
    getManualOverride: () => null,
    clearManualOverride: () => {},
  };

  return {
    ddc,
    displayInspector,
    displaysInspector,
    usbInspector,
    kvm,
    audio,
    peerDiscoverer: async () => [
      {
        name: "Demo-Windows-Peer",
        host: "192.168.50.30",
        port: 3850,
        url: "http://192.168.50.30:3850",
        os: "windows",
        mac: "02:42:AC:11:00:30",
        broadcastIp: "192.168.50.255",
      },
    ],
    holdDisplayWake: () => () => {},
    sleepMs: async () => {},
  };
}

/**
 * Safe in-memory HostPowerManager for `--demo` mode: never opens UDP sockets,
 * probes real LAN IPs, or spawns `/usr/sbin/arp`.
 */
export function createDemoPowerManager(opts: {
  getConfig: () => MonitorConfig;
  emitEvent: (eventType: string, payload: Record<string, unknown>) => void;
  logger: SystemLogger;
  ddc: DdcRunner;
  discoverPeers: (timeoutMs?: number) => Promise<DiscoveredPeer[]>;
}): HostPowerManager {
  let peerAwake = false;
  const demoFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const pathname = new URL(rawUrl).pathname;
    if (pathname === "/wol") {
      peerAwake = true;
      return Response.json({ ok: true, via: "demo-sim" });
    }
    if (pathname === "/power") {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { action?: string }) : {};
      if (body.action === "sleep" || body.action === "shutdown" || body.action === "reboot") peerAwake = false;
      return Response.json({ ok: true, action: body.action ?? "lock" });
    }
    if (pathname === "/remote/health" || pathname === "/health") {
      if (!peerAwake) return Response.json({ ok: false, error: "host_sleeping" }, { status: 503 });
      return Response.json({
        ok: true,
        capabilities: ["vcp", "wol", "power", "input"],
        powerCapabilities: ["wol", "lock", "sleep", "reboot", "shutdown"],
        remoteReady: true,
        lockScreenActive: false,
        activeDisplay: { width: 2560, height: 1440, aspectRatio: "16:9" },
      });
    }
    return Response.json({ ok: false, error: "not_found" }, { status: 404 });
  }) as typeof fetch;

  return createHostPowerManager({
    getConfig: opts.getConfig,
    emitEvent: opts.emitEvent,
    logger: opts.logger,
    ddc: opts.ddc,
    fetchImpl: demoFetch,
    sleepMs: async (ms) => {
      await Bun.sleep(Math.min(ms, 40));
    },
    probeTcp: async (host) => (host === "127.0.0.1" || peerAwake ? "open" : "timeout"),
    sendUdpWol: async (_mac, targets) => {
      peerAwake = true;
      return { ok: true, targets };
    },
    execArp: async () => ({ code: 0, stdout: "? (192.168.50.30) at 02:42:ac:11:00:30 on en0", stderr: "" }),
    discoverPeers: opts.discoverPeers,
    runtimeMode: "local",
  });
}
