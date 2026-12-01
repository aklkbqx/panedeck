import type {
  ActiveMode,
  AudioStatus,
  ConnectedDisplay,
  DiscoveredPeer,
  DisplaySummary,
  KvmStatus,
  LogEntry,
  MonitorStatePayload,
  PublicMonitorConfig,
  VcpDiffEntry,
} from "./api";
import {
  createInitialDemoConfig,
  createInitialDemoRegisters,
  GENERIC_PROFILE,
  HARD_BLOCKED_VCP,
  PHILIPS_PROFILE,
  SAFE_INSPECTOR_CODES,
  type DemoRegBank,
} from "./demo-fixtures";

type DemoEventListener = (type: string, payload: Record<string, unknown>) => void;

const listeners = new Set<DemoEventListener>();

let registers: Record<number, DemoRegBank> = createInitialDemoRegisters();

let softwareGamma = 75;
let kvmRunning = false;
let audioActive = false;
let currentOutput = "Studio Monitors";

let demoConfig: PublicMonitorConfig = createInitialDemoConfig(currentOutput);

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

  if (method === "POST" && path === "/api/display/retrain") {
    emitDemoEvent("state_changed", { reason: "display_retrain", recovered: true });
    return jsonResponse({ ok: true, recovered: true, dpmsBounced: false, durationMs: 24 });
  }

  if (method === "POST" && path === "/api/display/reset-picture") {
    const defaults = { brightness: 70, contrast: 50, volume: 50, mute: 2, smartImage: 0, colorTemp: 5 };
    const isSoftOnly =
      body.serviceIndex === 2 ||
      (typeof body.displayId === "string" && body.displayId.includes("internal"));
    if (isSoftOnly) {
      softwareGamma = defaults.brightness;
      if (body.syncAllDisplays === true) {
        registers[0]!["0x10"] = { code: 0x10, current: defaults.brightness, max: 100, type: 0 };
        registers[1]!["0x10"] = { code: 0x10, current: defaults.brightness, max: 100, type: 0 };
      }
    } else {
      const svc = typeof body.serviceIndex === "number" && body.serviceIndex === 1 ? 1 : 0;
      registers[svc]!["0x10"] = { code: 0x10, current: defaults.brightness, max: 100, type: 0 };
      registers[svc]!["0x12"] = { code: 0x12, current: defaults.contrast, max: 100, type: 0 };
      registers[svc]!["0x62"] = { code: 0x62, current: defaults.volume, max: 100, type: 0 };
      registers[svc]!["0x8D"] = { code: 0x8d, current: defaults.mute, max: 2, type: 0 };
      registers[svc]!["0xDC"] = { code: 0xdc, current: defaults.smartImage, max: 255, type: 0 };
      registers[svc]!["0x14"] = { code: 0x14, current: defaults.colorTemp, max: 255, type: 0 };
      if (body.syncAllDisplays === true) {
        registers[svc === 0 ? 1 : 0]!["0x10"] = { code: 0x10, current: defaults.brightness, max: 100, type: 0 };
        softwareGamma = defaults.brightness;
      }
    }
    const transport = isSoftOnly ? "software-gamma" : "ddc";
    appendLog("info", "ddc", "picture.reset", true, `Reset picture & sound defaults (${transport}, Demo)`);
    emitDemoEvent("state_changed", { reason: "picture_reset", transport });
    return jsonResponse({ ok: true, transport, values: defaults, durationMs: 8 });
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

  if (method === "POST" && path === "/api/config/reset") {
    const scope = body.scope === "all" ? "all" : "display";
    demoConfig = {
      ...demoConfig,
      usbHubBinding: { vidPid: "" },
      modes: {
        mac: {
          ...demoConfig.modes.mac,
          inputVcp: 16,
          usbBounceInputVcp: 16,
          usbVcp: "",
          usbValue: null,
          brightness: null,
          contrast: null,
          smartImage: null,
          colorTemp: null,
        },
        windows: {
          ...demoConfig.modes.windows,
          inputVcp: 17,
          usbBounceInputVcp: null,
          usbVcp: "",
          usbValue: null,
          brightness: null,
          contrast: null,
          smartImage: null,
          colorTemp: null,
        },
      },
      split: { ...demoConfig.split, layout: "mac-left" },
    };
    appendLog("info", "system", "config.reset", true, `Reset ${scope} settings to ${demoConfig.profileId} defaults`);
    emitDemoEvent("state_changed", { reason: "config_reset", scope, profileId: demoConfig.profileId });
    return jsonResponse({ ok: true, scope, profileId: demoConfig.profileId, config: demoConfig });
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
