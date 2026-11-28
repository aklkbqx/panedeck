import type {
  ActiveMode,
  AudioStatus,
  ConnectedDisplay,
  DiscoveredPeer,
  DisplaySummary,
  KvmStatus,
  LogEntry,
  MonitorProfile,
  MonitorStatePayload,
  PublicMonitorConfig,
  VcpDiffEntry,
} from "./api";

const HARD_BLOCKED_VCP = new Set([0x04, 0x05, 0x06, 0x08, 0x0a, 0xb0]);

const SAFE_INSPECTOR_CODES = [
  "0x10",
  "0x12",
  "0x14",
  "0x60",
  "0x62",
  "0x8D",
  "0xA5",
  "0xD6",
  "0xDC",
  "0xE0",
  "0xE1",
  "0xE2",
  "0xE3",
  "0xE4",
  "0xE5",
  "0xE6",
  "0xE7",
  "0xE8",
  "0xE9",
  "0xEB",
  "0xF0",
  "0xF1",
  "0xF4",
  "0xF5",
  "0xF6",
] as const;

const PHILIPS_PROFILE: MonitorProfile = {
  schemaVersion: 1,
  license: "CC0-1.0",
  id: "philips-499p9h",
  verified: true,
  displayName: 'Philips Brilliance 499P9H (49" 32:9)',
  vendor: "Philips",
  edidPnp: "PHL",
  edidProductCodes: ["0xC16F", "0xC170"],
  modelMatchers: ["499P9", "PHL 499P9"],
  aspectRatio: "32:9",
  nativeWidth: 5120,
  nativeHeight: 1440,
  transports: ["ddc-native", "software-gamma"],
  luminanceVcp: "0x10",
  contrastVcp: "0x12",
  speakerVcp: "0x62",
  muteVcp: "0x8D",
  pbpVcp: "0xA5",
  pbpOnValue: 512,
  pbpOffValue: 0,
  pbpReadbackActiveMin: 1,
  pbpHalfWidth: 2560,
  pbpSwapVcp: "0xF6",
  pbpSwapValue: 1,
  usbBounceInputVcp: 0x10,
  cmdDelayMs: 65,
  wakeDelayMs: 1400,
  inputs: [
    { id: "dp", label: "DisplayPort", vcp: "0x60", value: 15, hex: "0x0F" },
    { id: "usbc", label: "USB-C", vcp: "0x60", value: 16, hex: "0x10" },
    { id: "hdmi1", label: "HDMI 1", vcp: "0x60", value: 17, hex: "0x11" },
    { id: "hdmi2", label: "HDMI 2", vcp: "0x60", value: 18, hex: "0x12" },
  ],
  notes: "In-browser simulated monitor running via DemoTransport (zero real hardware writes).",
};

const GENERIC_PROFILE: MonitorProfile = {
  ...PHILIPS_PROFILE,
  id: "generic-mccs",
  displayName: "Universal VESA MCCS v2.2a Baseline",
  vendor: "Generic",
  edidPnp: "ANY",
  edidProductCodes: [],
  modelMatchers: [],
  aspectRatio: "16:9",
  nativeWidth: 3840,
  nativeHeight: 2160,
  pbpVcp: "",
  pbpOnValue: null,
  pbpOffValue: null,
  pbpHalfWidth: null,
  pbpSwapVcp: "",
  pbpSwapValue: null,
  usbBounceInputVcp: null,
  notes: "Universal VESA MCCS v2.2a baseline profile.",
};

interface DemoRegBank {
  [hex: string]: { code: number; current: number; max: number; type: number };
}

type DemoEventListener = (type: string, payload: Record<string, unknown>) => void;

const listeners = new Set<DemoEventListener>();

let registers: Record<number, DemoRegBank> = {
  0: {
    "0x10": { code: 0x10, current: 70, max: 100, type: 0 },
    "0x12": { code: 0x12, current: 50, max: 100, type: 0 },
    "0x14": { code: 0x14, current: 5, max: 11, type: 0 },
    "0x60": { code: 0x60, current: 15, max: 255, type: 0 },
    "0x62": { code: 0x62, current: 45, max: 100, type: 0 },
    "0x8D": { code: 0x8d, current: 2, max: 2, type: 0 },
    "0xA5": { code: 0xa5, current: 0, max: 65535, type: 0 },
    "0xDC": { code: 0xdc, current: 0, max: 16, type: 0 },
    "0xF6": { code: 0xf6, current: 0, max: 1, type: 0 },
  },
  1: {
    "0x10": { code: 0x10, current: 55, max: 100, type: 0 },
    "0x12": { code: 0x12, current: 50, max: 100, type: 0 },
    "0x14": { code: 0x14, current: 5, max: 11, type: 0 },
    "0x60": { code: 0x60, current: 15, max: 255, type: 0 },
    "0x62": { code: 0x62, current: 35, max: 100, type: 0 },
    "0x8D": { code: 0x8d, current: 2, max: 2, type: 0 },
  },
};

let softwareGamma = 75;
let kvmRunning = false;
let audioActive = false;
let currentOutput = "Studio Monitors";

let demoConfig: PublicMonitorConfig = {
  schemaVersion: 2,
  monitorName: "PHL 499P9 (Browser Demo)",
  publicHost: "https://panedeck.aklkbqx.com",
  securityTier: "localhost",
  profileId: "philips-499p9h",
  setupCompleted: true,
  authAccess: { autoUnlockLocalhost: true, autoUnlockLan: false },
  modules: {
    pbp: true,
    kvm: true,
    kvmProvider: "deskflow",
    audio: true,
    audioProvider: "native-os",
    peerRelay: false,
  },
  usbHubBinding: { vidPid: "0424:2734", label: "Monitor USB 3.2 Hub (Sim)" },
  displays: [
    {
      id: "sim-phl-0",
      name: "PHL 499P9",
      profileId: "philips-499p9h",
      preferSoftwareDimming: false,
      serviceIndex: 0,
    },
    {
      id: "sim-del-1",
      name: "DELL U2723QE",
      profileId: "generic-mccs",
      preferSoftwareDimming: false,
      serviceIndex: 1,
    },
  ],
  hosts: [
    { id: "primary", label: "Primary Host", os: "macos", role: "primary", inputVcp: 15 },
    { id: "peer", label: "Peer Workstation", os: "windows", role: "peer", inputVcp: 17 },
  ],
  scenes: [
    {
      id: "mac",
      label: "Primary Full",
      subtitle: "DisplayPort 32:9",
      kind: "single-host",
      primaryHostId: "primary",
      pbpEnabled: false,
    },
    {
      id: "split",
      label: "Split PBP",
      subtitle: "50:50 Dual Host + KVM",
      kind: "split-pbp",
      primaryHostId: "primary",
      secondaryHostId: "peer",
      pbpEnabled: true,
    },
    {
      id: "windows",
      label: "Peer Full",
      subtitle: "HDMI 1 Workstation",
      kind: "single-host",
      primaryHostId: "peer",
      pbpEnabled: false,
    },
  ],
  modes: {
    mac: {
      id: "mac",
      label: "Primary Full",
      subtitle: "DisplayPort · Fullscreen",
      inputVcp: 15,
      usbBounceInputVcp: 16,
      usbVcp: "",
      usbValue: null,
      brightness: null,
      contrast: null,
      smartImage: null,
      colorTemp: null,
    },
    windows: {
      id: "windows",
      label: "Peer Full",
      subtitle: "HDMI 1 · Fullscreen",
      inputVcp: 17,
      usbBounceInputVcp: 16,
      usbVcp: "",
      usbValue: null,
      brightness: null,
      contrast: null,
      smartImage: null,
      colorTemp: null,
    },
  },
  split: {
    label: "Split PBP",
    subtitle: "Primary Left · Peer Right + LAN KVM",
    layout: "mac-left",
    pbpOnVcp: "0xA5",
    pbpOnValue: 512,
    pbpOffVcp: "0xA5",
    pbpOffValue: 0,
    pbpSwapVcp: "0xF6",
    pbpSwapValue: 1,
    autoWatchPbp: true,
    autoManageDeskflow: true,
    autoStartDeskflowOnSplit: false,
    swapCmdCtrlOnWindows: true,
    macScreenName: "primary-host",
    windowsScreenName: "peer-host",
    deskflowPort: 24800,
    windowsHost: "192.0.2.25",
    launchAgentLabel: "org.deskflow.server",
  },
  audio: {
    autoManageWithMode: true,
    audioOnWindowsMode: true,
    restoreMonitorAudioOnOff: true,
    windowsSshAlias: "peer",
    windowsHost: "192.0.2.25",
    serverPort: 10999,
    macUdpPort: 10997,
    windowsUdpPort: 10996,
    outputDevice: currentOutput,
    serverLabel: "dev.panedeck.aooserver",
    receiverLabel: "dev.panedeck.audio-receiver",
    windowsTaskName: "PaneDeck-Audio-Sender",
  },
  peerRelay: {
    enabled: false,
    windowsUrl: "",
    hasToken: false,
  },
  inputs: [
    { id: "dp", vcpValue: 15, hex: "0x0F", portLabel: "DisplayPort", deviceName: "Primary Host" },
    { id: "usbc", vcpValue: 16, hex: "0x10", portLabel: "USB-C", deviceName: "USB-C / Hub" },
    { id: "hdmi1", vcpValue: 17, hex: "0x11", portLabel: "HDMI 1", deviceName: "Peer Host" },
    { id: "hdmi2", vcpValue: 18, hex: "0x12", portLabel: "HDMI 2", deviceName: "HDMI 2" },
  ],
  usbControls: [],
  presets: [
    {
      id: "work-day",
      name: "Daylight Work",
      badge: "70% · 50%",
      actions: [
        { vcp: "0x10", value: 70 },
        { vcp: "0x12", value: 50 },
      ],
    },
    {
      id: "work-night",
      name: "Late Night",
      badge: "25% · 45%",
      actions: [
        { vcp: "0x10", value: 25 },
        { vcp: "0x12", value: 45 },
      ],
    },
  ],
};

let logs: LogEntry[] = [
  {
    id: "demo-1",
    ts: new Date().toISOString(),
    level: "info",
    category: "system",
    action: "demo.boot",
    ok: true,
    durationMs: 4,
    message: "Initialized in-browser DemoTransport (no physical DDC writes)",
  },
];

function emitDemoEvent(type: string, payload: Record<string, unknown>) {
  for (const fn of listeners) {
    try {
      fn(type, payload);
    } catch {
      // ignore listener errors
    }
  }
}

function appendLog(
  level: LogEntry["level"],
  category: LogEntry["category"],
  action: string,
  ok: boolean,
  message: string,
  durationMs = 6
) {
  const entry: LogEntry = {
    id: `demo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ts: new Date().toISOString(),
    level,
    category,
    action,
    ok,
    durationMs,
    message,
  };
  logs = [entry, ...logs].slice(0, 120);
  emitDemoEvent("log_entry", { entry });
}

function parseVcpNumber(raw: unknown, max: number): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= max) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^(0x[0-9a-fA-F]+|\d+)$/.test(trimmed)) return null;
    const n = Number.parseInt(trimmed, trimmed.toLowerCase().startsWith("0x") ? 16 : 10);
    if (Number.isInteger(n) && n >= 0 && n <= max) return n;
  }
  return null;
}

function toHex(code: number): string {
  return "0x" + code.toString(16).toUpperCase().padStart(2, "0");
}

function buildDisplays(): ConnectedDisplay[] {
  const pbpOn = (registers[0]?.["0xA5"]?.current ?? 0) > 0;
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
      transport: "browser-demo",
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
      transport: "browser-demo",
    },
    {
      id: "sim-builtin-2",
      fingerprint: "APP:A000:2",
      index: 2,
      serviceIndex: 2,
      name: "Built-in Display",
      connector: "Internal",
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
}

function buildDisplaySummary(): DisplaySummary {
  const pbpOn = (registers[0]?.["0xA5"]?.current ?? 0) > 0;
  return {
    name: "PHL 499P9 (Browser Demo)",
    resolution: pbpOn ? "2560 × 1440" : "5120 × 1440",
    refreshHz: 70,
    asleep: false,
    pixelWidth: pbpOn ? 2560 : 5120,
    pixelHeight: 1440,
    physicalCount: 2,
    mirrored: false,
    ghostExtendedRisk: false,
    pbpDetected: pbpOn,
    edidPnp: "PHL",
    edidProductCode: "0xC16F",
    aspectRatio: pbpOn ? "16:9" : "32:9",
  };
}

function buildKvmStatus(): KvmStatus {
  const pbpOn = (registers[0]?.["0xA5"]?.current ?? 0) > 0;
  return {
    deskflowInstalled: true,
    plistInstalled: true,
    tlsCertPresent: true,
    serverRunning: kvmRunning,
    portListening: kvmRunning,
    windowsReachable: true,
    windowsClientConnected: kvmRunning,
    windowsHost: demoConfig.split.windowsHost || "192.0.2.25",
    deskflowPort: demoConfig.split.deskflowPort,
    layout: demoConfig.split.layout,
    autoWatchPbp: demoConfig.split.autoWatchPbp,
    autoManageDeskflow: demoConfig.split.autoManageDeskflow,
    autoStartDeskflowOnSplit: demoConfig.split.autoStartDeskflowOnSplit,
    provider: demoConfig.modules.kvmProvider,
    manualOverride: null,
    watcherState: pbpOn ? "pbp-active" : "watching",
    lastEvent: "demo",
    lastChangedAt: new Date().toISOString(),
  };
}

function buildAudioStatus(): AudioStatus {
  return {
    installed: true,
    aooServerRunning: audioActive,
    macReceiverRunning: audioActive,
    windowsReachable: true,
    windowsPeerConnected: audioActive,
    active: audioActive,
    state: audioActive ? "streaming" : "stopped",
    direction: "win-to-mac",
    outputDevice: currentOutput,
    provider: demoConfig.modules.audioProvider,
    sampleRateHz: 48000,
    codecLabel: "Native / AOO 48 kHz",
    serverPort: 10999,
    macUdpPort: 10997,
    manualOverride: null,
    autoManageWithMode: true,
    audioOnWindowsMode: true,
    restoreMonitorAudioOnOff: true,
    lastEvent: "demo",
    lastChangedAt: new Date().toISOString(),
  };
}

function buildStatePayload(serviceIdx: number | null): MonitorStatePayload {
  const svc = serviceIdx === 1 || serviceIdx === 2 ? serviceIdx : 0;
  const pbpOn = (registers[0]?.["0xA5"]?.current ?? 0) > 0;
  const input = registers[0]?.["0x60"]?.current ?? 15;
  const activeMode: ActiveMode = pbpOn
    ? "split"
    : input === demoConfig.modes.windows.inputVcp
      ? "windows"
      : "mac";
  const values =
    svc === 2
      ? { "0x10": { code: 16, current: softwareGamma, max: 100, type: 0 } }
      : { ...registers[svc] };

  return {
    ok: true,
    timestamp: new Date().toISOString(),
    host: "browser-demo.local",
    urls: {
      publicHost: "https://panedeck.aklkbqx.com",
      lan: [],
      zerotier: [],
    },
    activeMode,
    matchedProfile: {
      tier: 1,
      confidence: 100,
      matchReason: "EDID PHL + Product 0xC16F (Demo)",
      profile: svc === 1 ? GENERIC_PROFILE : PHILIPS_PROFILE,
    },
    peerHealth: {
      configured: demoConfig.peerRelay.enabled,
      reachable: demoConfig.peerRelay.enabled,
      url: demoConfig.peerRelay.windowsUrl || undefined,
      version: "3.5.0-demo",
    },
    display: buildDisplaySummary(),
    displays: buildDisplays(),
    selectedServiceIndex: svc,
    usbHub: {
      hubAttachedToMac: pbpOn || input !== 17,
      webcamDetected: true,
      monitorLanDetected: true,
      peripherals: ["Demo HID Keyboard", "USB 3.2 Monitor Dock"],
      matchedVidPid: demoConfig.usbHubBinding.vidPid,
    },
    kvm: buildKvmStatus(),
    audio: buildAudioStatus(),
    ddc: {
      ok: true,
      serviceIndex: svc,
      responsive: svc !== 2,
      transport: svc === 2 ? "software-gamma" : "browser-demo",
      via: "local",
      values,
    },
    timings: {
      totalMs: 4,
      ddcMs: 2,
      displayMs: 1,
      usbMs: 1,
      kvmMs: 0,
      audioMs: 0,
      peerMs: 0,
    },
    config: demoConfig,
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function parseBody(init?: RequestInit): Record<string, unknown> {
  if (!init?.body || typeof init.body !== "string") return {};
  try {
    const parsed = JSON.parse(init.body);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function isBrowserDemoMode(): boolean {
  const envDemo =
    typeof import.meta !== "undefined" &&
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_DEMO_MODE ===
      "1";
  if (envDemo) return true;
  if (typeof window === "undefined") return false;
  if (window.location.pathname.startsWith("/demo")) return true;
  try {
    return new URLSearchParams(window.location.search).get("demo") === "1";
  } catch {
    return false;
  }
}

export function subscribeDemoEvents(onEvent: DemoEventListener): () => void {
  listeners.add(onEvent);
  queueMicrotask(() => {
    onEvent("connected", { service: "panedeck-demo", timestamp: new Date().toISOString() });
  });
  return () => {
    listeners.delete(onEvent);
  };
}

export async function demoFetch(
  input: RequestInfo | URL,
  init: RequestInit = {}
): Promise<Response> {
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const parsed = new URL(rawUrl, "http://127.0.0.1:3190");
  const path = parsed.pathname;
  const method = (init.method ?? "GET").toUpperCase();
  const body = parseBody(init);

  if (method === "GET" && path === "/api/auth/status") {
    return jsonResponse({
      ok: true,
      service: "panedeck-demo",
      version: "3.5.0",
      securityTier: "localhost",
      authRequired: false,
      authenticated: true,
      passkeysEnrolled: false,
      passkeyCount: 0,
      tokenLoginAllowed: false,
      pinEnabled: false,
      autoUnlockEligible: true,
      autoUnlockScope: "localhost",
      pairingEnabled: false,
      stepUpActive: true,
      rateLimited: false,
      retryAfterSec: 0,
    });
  }

  if (method === "GET" && path === "/api/state") {
    const svcRaw = parsed.searchParams.get("service");
    const svc = svcRaw !== null && /^\d+$/.test(svcRaw) ? Number.parseInt(svcRaw, 10) : null;
    return jsonResponse(buildStatePayload(svc));
  }

  if (method === "GET" && path === "/api/displays") {
    return jsonResponse({ ok: true, displays: buildDisplays() });
  }

  if (method === "GET" && path === "/api/capabilities") {
    return jsonResponse({
      ok: true,
      cached: true,
      capabilities:
        "(prot(monitor)type(LCD)model(PHL 499P9 DEMO)mccs_ver(2.2)vcp(10 12 14(05 06 08 0B) 60(0F 10 11 12) 62 8D(01 02) A5 DC F6))",
    });
  }

  if (method === "GET" && path.startsWith("/api/vcp/")) {
    const code = parseVcpNumber(decodeURIComponent(path.slice("/api/vcp/".length)), 255);
    if (code === null) return jsonResponse({ ok: false, error: "invalid_vcp_code" }, 400);
    const hex = toHex(code);
    const entry = registers[0]?.[hex] ?? { code, current: 0, max: 100, type: 0 };
    return jsonResponse({ ok: true, ...entry, code: hex });
  }

  if (method === "POST" && path === "/api/vcp") {
    const code = parseVcpNumber(body.code, 255);
    const value = parseVcpNumber(body.value, 65535);
    if (code === null || value === null) {
      return jsonResponse({ ok: false, error: "invalid_vcp_or_value" }, 400);
    }
    if (HARD_BLOCKED_VCP.has(code)) {
      appendLog("warn", "ddc", "vcp.blocked", false, `Blocked factory-reset VCP ${toHex(code)}`);
      return jsonResponse(
        { ok: false, error: "blocked_reset_vcp", message: `Blocked factory-reset VCP ${toHex(code)}` },
        400
      );
    }
    const svc = typeof body.serviceIndex === "number" && body.serviceIndex === 1 ? 1 : 0;
    const hex = toHex(code);
    const max = registers[svc]?.[hex]?.max ?? 100;
    registers[svc]![hex] = { code, current: value, max, type: 0 };
    if (code === 0x10 && body.syncAllDisplays === true) {
      registers[svc === 0 ? 1 : 0]!["0x10"] = { code: 0x10, current: value, max: 100, type: 0 };
      softwareGamma = value;
    }
    emitDemoEvent("vcp_confirmed", { code: hex, value });
    emitDemoEvent("state_changed", { reason: "vcp" });
    return jsonResponse({ ok: true, code: hex, written: value, current: value, durationMs: 4 });
  }

  if (method === "POST" && path === "/api/display/gamma") {
    const b = typeof body.brightness === "number" ? body.brightness : softwareGamma;
    softwareGamma = Math.max(0, Math.min(100, Math.round(b)));
    emitDemoEvent("vcp_confirmed", { code: "0x10", value: softwareGamma, via: "software-gamma" });
    return jsonResponse({ ok: true, brightness: softwareGamma, transport: "software-gamma" });
  }

  if (method === "POST" && path === "/api/display/mirror") {
    emitDemoEvent("state_changed", { reason: "display_mirror" });
    return jsonResponse({ ok: true, mirroredCount: 0, panelCount: 2, durationMs: 8 });
  }

  if (method === "POST" && path.startsWith("/api/mode/")) {
    const modeId = path.slice("/api/mode/".length);
    if (modeId === "split") {
      registers[0]!["0xA5"] = { code: 0xa5, current: 256, max: 65535, type: 0 };
      if (demoConfig.split.autoStartDeskflowOnSplit) kvmRunning = true;
    } else if (modeId === "windows") {
      registers[0]!["0xA5"] = { code: 0xa5, current: 0, max: 65535, type: 0 };
      registers[0]!["0x60"] = { code: 0x60, current: demoConfig.modes.windows.inputVcp, max: 255, type: 0 };
      kvmRunning = false;
    } else if (modeId === "mac") {
      registers[0]!["0xA5"] = { code: 0xa5, current: 0, max: 65535, type: 0 };
      registers[0]!["0x60"] = { code: 0x60, current: demoConfig.modes.mac.inputVcp, max: 255, type: 0 };
      kvmRunning = false;
    } else {
      return jsonResponse({ ok: false, error: "unknown_mode" }, 404);
    }
    appendLog("info", "mode", "mode.switch", true, `Switched simulated workspace to ${modeId}`);
    emitDemoEvent("state_changed", { reason: "mode_switch", mode: modeId });
    return jsonResponse({
      ok: true,
      mode: modeId,
      pbpDetected: modeId === "split",
      hubAttachedToMac: modeId !== "windows",
      moved: true,
      deskflowRunning: kvmRunning,
      audioActive,
      kvm: buildKvmStatus(),
      audio: buildAudioStatus(),
      display: buildDisplaySummary(),
      durationMs: 12,
    });
  }

  if (method === "POST" && path === "/api/usb-route") {
    const target = body.target === "windows" ? "windows" : "mac";
    registers[0]!["0x60"] = {
      code: 0x60,
      current: target === "windows" ? demoConfig.modes.windows.inputVcp : demoConfig.modes.mac.inputVcp,
      max: 255,
      type: 0,
    };
    appendLog("info", "usb", "usb.route", true, `Simulated USB hub route -> ${target}`);
    emitDemoEvent("state_changed", { reason: "usb_route" });
    return jsonResponse({ ok: true, target, moved: true, hubAttachedToMac: target === "mac" });
  }

  if (method === "POST" && path === "/api/kvm/start") {
    kvmRunning = true;
    const kvm = buildKvmStatus();
    emitDemoEvent("kvm_changed", { action: "start", kvm });
    return jsonResponse({ ok: true, running: true, windowsSynced: true, kvm });
  }

  if (method === "POST" && path === "/api/kvm/stop") {
    kvmRunning = false;
    const kvm = buildKvmStatus();
    emitDemoEvent("kvm_changed", { action: "stop", kvm });
    return jsonResponse({ ok: true, running: false, windowsSynced: true, kvm });
  }

  if (method === "POST" && path === "/api/kvm/swap-layout") {
    const nextLayout = demoConfig.split.layout === "mac-left" ? "mac-right" : "mac-left";
    demoConfig = {
      ...demoConfig,
      split: { ...demoConfig.split, layout: nextLayout },
    };
    emitDemoEvent("state_changed", { reason: "kvm_swap" });
    return jsonResponse({ ok: true, layout: nextLayout, pbpSwapped: true, kvm: buildKvmStatus() });
  }

  if (method === "POST" && path === "/api/audio/start") {
    audioActive = true;
    const audio = buildAudioStatus();
    emitDemoEvent("audio_changed", { action: "start", audio });
    return jsonResponse({ ok: true, active: true, state: "streaming", direction: "win-to-mac", audio });
  }

  if (method === "POST" && path === "/api/audio/stop") {
    audioActive = false;
    const audio = buildAudioStatus();
    emitDemoEvent("audio_changed", { action: "stop", audio });
    return jsonResponse({ ok: true, active: false, state: "stopped", audio });
  }

  if (method === "POST" && path === "/api/workflow/stop-all") {
    kvmRunning = false;
    audioActive = false;
    return jsonResponse({ ok: true, kvm: buildKvmStatus(), audio: buildAudioStatus() });
  }

  if (method === "POST" && path === "/api/windows/wake") {
    appendLog("info", "kvm", "wol.wake", true, "Simulated Wake-on-LAN magic packet");
    return jsonResponse({ ok: true, via: "demo-wol" });
  }

  if (method === "POST" && path === "/api/macro") {
    const actions = Array.isArray(body.actions) ? body.actions : [];
    for (const act of actions) {
      if (!act || typeof act !== "object") continue;
      const rec = act as { vcp?: unknown; value?: unknown };
      const c = parseVcpNumber(rec.vcp, 255);
      const v = parseVcpNumber(rec.value, 65535);
      if (c === null || v === null || HARD_BLOCKED_VCP.has(c)) {
        return jsonResponse({ ok: false, error: "blocked_reset_vcp" }, 400);
      }
      registers[0]![toHex(c)] = { code: c, current: v, max: 100, type: 0 };
    }
    emitDemoEvent("state_changed", { reason: "macro" });
    return jsonResponse({ ok: true, durationMs: 8 });
  }

  if (method === "GET" && path === "/api/profiles") {
    return jsonResponse({
      ok: true,
      display: buildDisplaySummary(),
      matched: {
        tier: 1,
        confidence: 100,
        matchReason: "EDID PHL + 0xC16F (Demo)",
        profile: PHILIPS_PROFILE,
      },
      profiles: [PHILIPS_PROFILE, GENERIC_PROFILE],
      hardBlocklist: Array.from(HARD_BLOCKED_VCP).map(toHex),
      safeInspectorCodes: [...SAFE_INSPECTOR_CODES],
    });
  }

  if (method === "POST" && path === "/api/inspector/snapshot") {
    const values: Record<string, { current: number; max?: number }> = {};
    for (const hex of SAFE_INSPECTOR_CODES) {
      const reg = registers[0]?.[hex];
      if (reg) values[hex] = { current: reg.current, max: reg.max };
    }
    return jsonResponse({
      ok: true,
      readOnly: true,
      elapsedMs: 12,
      hardBlocklist: Array.from(HARD_BLOCKED_VCP).map(toHex),
      values,
    });
  }

  if (method === "POST" && path === "/api/inspector/diff") {
    const before = (body.before ?? {}) as Record<string, { current: number }>;
    const after = (body.after ?? {}) as Record<string, { current: number }>;
    const diffs: VcpDiffEntry[] = [];
    for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const bVal = before[k]?.current ?? null;
      const aVal = after[k]?.current ?? null;
      if (bVal !== aVal) diffs.push({ code: k, before: bVal, after: aVal });
    }
    const name = typeof body.displayName === "string" && body.displayName.trim() ? body.displayName.trim() : "Demo Display";
    const yaml = [
      "schemaVersion: 1",
      "license: CC0-1.0",
      `id: ${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      "verified: false",
      `displayName: ${name}`,
      "aspectRatio: 16:9",
      "luminanceVcp: 0x10",
      "contrastVcp: 0x12",
      `notes: Captured ${diffs.length} VCP change(s) in browser demo.`,
    ].join("\n");
    return jsonResponse({
      ok: true,
      diffs,
      yaml,
      hardBlocklist: Array.from(HARD_BLOCKED_VCP).map(toHex),
    });
  }

  if (method === "GET" && path === "/api/logs") {
    return jsonResponse({
      ok: true,
      entries: logs,
      stats: { totalBuffered: logs.length, errorCount: 0, warnCount: 0 },
    });
  }

  if (method === "DELETE" && path === "/api/logs") {
    logs = [];
    return jsonResponse({ ok: true, stats: { totalBuffered: 0, errorCount: 0, warnCount: 0 } });
  }

  if (method === "GET" && path === "/api/platform") {
    return jsonResponse({
      ok: true,
      platform: "darwin",
      displayName: "macOS (Browser Demo)",
      modules: demoConfig.modules,
      usbHubBinding: demoConfig.usbHubBinding,
      kvmProviders: { deskflow: true, inputLeap: false },
      audio: { defaultOutput: currentOutput, outputs: [currentOutput, "External Headphones", "Display Audio"], inputs: [] },
    });
  }

  if (method === "GET" && path === "/api/usb/devices") {
    return jsonResponse({
      ok: true,
      binding: demoConfig.usbHubBinding,
      devices: [
        { vidPid: "0424:2734", name: "Monitor USB 3.2 Hub (Simulated)" },
        { vidPid: "046D:C548", name: "Receiver Dongle (Simulated)" },
      ],
    });
  }

  if (method === "GET" && path === "/api/audio/devices") {
    return jsonResponse({
      ok: true,
      platform: "darwin",
      defaultOutput: currentOutput,
      outputs: ["Studio Monitors", "External Headphones", "Display Audio"],
      inputs: [],
    });
  }

  if (method === "POST" && path === "/api/audio/output") {
    if (typeof body.device === "string" && body.device.trim()) {
      currentOutput = body.device.trim();
      if (body.persist) {
        demoConfig = { ...demoConfig, audio: { ...demoConfig.audio, outputDevice: currentOutput } };
      }
      emitDemoEvent("state_changed", { reason: "audio_output" });
    }
    return jsonResponse({ ok: true, selected: currentOutput });
  }

  if (method === "GET" && path === "/api/peers/discover") {
    const peers: DiscoveredPeer[] = [
      {
        name: "panedeck-peer-demo",
        host: "192.0.2.25",
        port: 3850,
        url: "http://192.0.2.25:3850",
        os: "windows",
      },
    ];
    return jsonResponse({ ok: true, peers });
  }

  if (method === "GET" && path === "/api/config") {
    return jsonResponse({ ok: true, config: demoConfig });
  }

  if (method === "PUT" && path === "/api/config") {
    demoConfig = { ...demoConfig, ...(body as Partial<PublicMonitorConfig>) };
    emitDemoEvent("state_changed", { reason: "config_update" });
    return jsonResponse({ ok: true, config: demoConfig });
  }

  if (method === "POST" && path === "/api/setup/complete") {
    demoConfig = { ...demoConfig, setupCompleted: true };
    return jsonResponse({ ok: true, config: demoConfig });
  }

  if (method === "GET" && path === "/api/auth/sessions") {
    return jsonResponse({
      ok: true,
      sessions: [
        {
          sid: "demo-session",
          current: true,
          deviceLabel: "Browser Demo",
          authMethod: "local",
          createdAt: new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
          lastIp: "127.0.0.1",
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          idleExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          stepUpActive: true,
        },
      ],
    });
  }

  if (method === "GET" && path === "/api/auth/passkeys") {
    return jsonResponse({ ok: true, passkeys: [], tokenLoginAllowed: false, pinEnabled: false });
  }

  if (method === "GET" && path === "/api/auth/audit") {
    return jsonResponse({ ok: true, events: [] });
  }

  return jsonResponse({ ok: true });
}
