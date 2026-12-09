import type {
  AudioStatus,
  DiscoveredPeer,
  KvmStatus,
  LogEntry,
  MonitorStatePayload,
  PublicMonitorConfig,
} from "./api";
import { createDemoDisplayMock } from "./demo-display-mock";
import {
  createInitialDemoConfig,
  GENERIC_PROFILE,
  PHILIPS_PROFILE,
} from "./demo-fixtures";
import { createDemoHostsMock } from "./demo-hosts-mock";

type DemoEventListener = (type: string, payload: Record<string, unknown>) => void;

const listeners = new Set<DemoEventListener>();

let kvmRunning = false;
let audioActive = false;
let currentOutput = "Studio Monitors";
let demoGameLocked = false;
let demoGameManualOverride: "on" | "off" | null = null;
let demoGameActiveScreen: string | null = null;
let demoGameLockedScreen: string | null = null;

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

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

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

function buildKvmStatus(pbpOn: boolean): KvmStatus {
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
    gameLock: {
      enabled: demoConfig.split.autoGameLock !== false,
      locked: demoGameLocked,
      reason: demoGameLocked ? (demoGameManualOverride === "on" ? "manual" : "cursor_clipped") : null,
      processName: demoGameLocked && demoGameManualOverride !== "on" ? "DemoGame" : null,
      manualOverride: demoGameManualOverride,
      activeScreen: demoGameActiveScreen ?? demoConfig.split.windowsScreenName,
      lockedScreen: demoGameLocked
        ? (demoGameLockedScreen ?? demoGameActiveScreen ?? demoConfig.split.windowsScreenName)
        : null,
    },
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

const demoDisplay = createDemoDisplayMock({
  getConfig: () => demoConfig,
  setKvmRunning: (running) => {
    kvmRunning = running;
  },
  getAudioActive: () => audioActive,
  buildKvmStatus,
  buildAudioStatus,
  emitEvent: emitDemoEvent,
  appendLog,
  jsonResponse,
});

const demoHosts = createDemoHostsMock({
  getConfig: () => demoConfig,
  emitEvent: emitDemoEvent,
  appendLog,
  jsonResponse,
});

function buildUsbHub(pbpOn: boolean, input: number) {
  return {
    hubAttachedToMac: pbpOn || input !== 17,
    webcamDetected: true,
    monitorLanDetected: true,
    peripherals: ["Demo HID Keyboard", "USB 3.2 Monitor Dock"],
    matchedVidPid: demoConfig.usbHubBinding.vidPid,
  };
}

function buildPeerHealth() {
  return {
    configured: demoConfig.peerRelay.enabled,
    reachable: demoConfig.peerRelay.enabled,
    url: demoConfig.peerRelay.windowsUrl || undefined,
    version: "3.5.0-demo",
  };
}

function buildStatePayload(serviceIdx: number | null): MonitorStatePayload {
  const svc = serviceIdx === 1 || serviceIdx === 2 ? serviceIdx : 0;
  const pbpOn = demoDisplay.getPbpOn();
  const input = demoDisplay.getInputVcp();
  return {
    ok: true,
    timestamp: new Date().toISOString(),
    host: "browser-demo.local",
    urls: {
      publicHost: "https://panedeck.aklkbqx.com",
      lan: [],
      zerotier: [],
    },
    activeMode: demoDisplay.getActiveMode(demoConfig),
    matchedProfile: {
      tier: 1,
      confidence: 100,
      matchReason: "EDID PHL + Product 0xC16F (Demo)",
      profile: svc === 1 ? GENERIC_PROFILE : PHILIPS_PROFILE,
    },
    peerHealth: buildPeerHealth(),
    display: demoDisplay.buildDisplaySummary(),
    displays: demoDisplay.buildDisplays(),
    selectedServiceIndex: svc,
    usbHub: buildUsbHub(pbpOn, input),
    kvm: buildKvmStatus(pbpOn),
    audio: buildAudioStatus(),
    ddc: {
      ok: true,
      serviceIndex: svc,
      responsive: svc !== 2,
      transport: svc === 2 ? "software-gamma" : "browser-demo",
      via: "local",
      values: demoDisplay.getDdcValues(svc),
    },
    timings: { totalMs: 4, ddcMs: 2, displayMs: 1, usbMs: 1, kvmMs: 0, audioMs: 0, peerMs: 0 },
    hostsStatus: demoHosts.getHostsStatus(),
    config: demoConfig,
  };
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

function handleAuthAndCoreRoutes(method: string, path: string, parsed: URL): Response | null {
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
  if (method === "POST" && path === "/api/auth/token/rotate") {
    appendLog("warn", "system", "auth.token.rotate", true, "Simulated web token rotation");
    return jsonResponse({ ok: true, rotated: true, revokedTokenSessions: 0 });
  }
  return null;
}

function handleBridgeAndAudioRoutes(
  method: string,
  path: string,
  body: Record<string, unknown>
): Response | null {
  const pbpOn = demoDisplay.getPbpOn();
  if (method === "POST" && path === "/api/kvm/start") {
    kvmRunning = true;
    const kvm = buildKvmStatus(pbpOn);
    emitDemoEvent("kvm_changed", { action: "start", kvm });
    return jsonResponse({ ok: true, running: true, windowsSynced: true, kvm });
  }
  if (method === "POST" && path === "/api/kvm/stop") {
    kvmRunning = false;
    const kvm = buildKvmStatus(pbpOn);
    emitDemoEvent("kvm_changed", { action: "stop", kvm });
    return jsonResponse({ ok: true, running: false, windowsSynced: true, kvm });
  }
  if (method === "POST" && path === "/api/kvm/swap-layout") {
    const layoutOnly = body.layoutOnly === true;
    const nextLayout = demoConfig.split.layout === "mac-left" ? "mac-right" : "mac-left";
    demoConfig = { ...demoConfig, split: { ...demoConfig.split, layout: nextLayout } };
    emitDemoEvent("state_changed", { reason: "kvm_swap" });
    return jsonResponse({
      ok: true,
      layout: nextLayout,
      pbpSwapped: !layoutOnly,
      ...(layoutOnly ? { layoutOnly: true } : {}),
      kvm: buildKvmStatus(pbpOn),
      config: demoConfig,
    });
  }
  if (method === "POST" && path === "/api/kvm/cursor-lock") {
    const mode = typeof body.mode === "string" ? body.mode : body.target ? "keep" : undefined;
    const target = body.target;
    const prevScreen = demoGameActiveScreen ?? demoConfig.split.windowsScreenName;
    const nextScreen =
      target === "mac"
        ? demoConfig.split.macScreenName
        : target === "windows"
          ? demoConfig.split.windowsScreenName
          : prevScreen;
    demoGameActiveScreen = nextScreen;
    if (mode === "keep") {
      demoGameLocked = demoGameManualOverride === "on";
      demoGameLockedScreen = demoGameLocked ? nextScreen : null;
    } else if (mode === "auto") {
      demoGameManualOverride = null;
      demoGameLocked = false;
      demoGameLockedScreen = null;
    } else if (mode === "on" || mode === "off" || mode === "toggle") {
      const next = mode === "toggle" ? !demoGameLocked : mode === "on";
      demoGameManualOverride = next ? "on" : "off";
      demoGameLocked = next;
      demoGameLockedScreen = next ? nextScreen : null;
    }
    const kvm = buildKvmStatus(pbpOn);
    emitDemoEvent("kvm_changed", { action: "cursor_lock", mode, target: target ?? "current", kvm });
    return jsonResponse({ ok: true, gameLock: kvm.gameLock, kvm });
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
    return jsonResponse({ ok: true, kvm: buildKvmStatus(pbpOn), audio: buildAudioStatus() });
  }
  if (method === "POST" && path === "/api/windows/wake") {
    if (!demoHosts.isHostOnline("peer")) demoHosts.scheduleWakeSequence("peer");
    appendLog("info", "kvm", "wol.wake", true, "Simulated Wake-on-LAN magic packet");
    return jsonResponse({ ok: true, via: "demo-wol" });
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
  return null;
}

function handleSystemAndConfigRoutes(
  method: string,
  path: string,
  body: Record<string, unknown>
): Response | null {
  if (method === "GET" && path === "/api/logs") {
    return jsonResponse({ ok: true, entries: logs, stats: { totalBuffered: logs.length, errorCount: 0, warnCount: 0 } });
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
  if (method === "POST" && path === "/api/usb/learn") {
    const syncPrimaryHostUsb = (vidPid: string) =>
      demoConfig.hosts.map((h) =>
        h.id === "primary" || h.role === "primary"
          ? { ...h, ...(vidPid ? { usbHubVidPid: vidPid } : { usbHubVidPid: undefined }) }
          : h
      );
    if (body.clear === true) {
      demoConfig = {
        ...demoConfig,
        usbHubBinding: { vidPid: "" },
        hosts: syncPrimaryHostUsb(""),
      };
      emitDemoEvent("state_changed", { reason: "usb_learn_cleared" });
      return jsonResponse({
        ok: true,
        usbHubBinding: demoConfig.usbHubBinding,
        usbHub: buildUsbHub(demoDisplay.getPbpOn(), demoDisplay.getInputVcp()),
        config: demoConfig,
      });
    }
    const vidPid = typeof body.vidPid === "string" ? body.vidPid.trim().toLowerCase() : "";
    if (!/^[0-9a-f]{4}:[0-9a-f]{4}$/.test(vidPid)) return jsonResponse({ ok: false, error: "invalid_vid_pid" }, 400);
    const label =
      typeof body.label === "string" && body.label.trim()
        ? body.label.trim().slice(0, 64)
        : demoConfig.usbHubBinding.label;
    demoConfig = {
      ...demoConfig,
      usbHubBinding: { vidPid, ...(label ? { label } : {}) },
      hosts: syncPrimaryHostUsb(vidPid),
    };
    emitDemoEvent("state_changed", { reason: "usb_learn", vidPid });
    return jsonResponse({
      ok: true,
      usbHubBinding: demoConfig.usbHubBinding,
      usbHub: buildUsbHub(demoDisplay.getPbpOn(), demoDisplay.getInputVcp()),
      config: demoConfig,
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
  if (method === "GET" && path === "/api/usb-hub") {
    return jsonResponse({ ok: true, usbHub: buildUsbHub(demoDisplay.getPbpOn(), demoDisplay.getInputVcp()) });
  }
  if (method === "GET" && path === "/api/peer/health") {
    return jsonResponse({ ok: true, peerHealth: buildPeerHealth() });
  }
  if (method === "GET" && path === "/api/peers/discover") {
    const peers: DiscoveredPeer[] = [
      {
        name: "panedeck-peer-demo",
        host: "192.0.2.25",
        port: 3850,
        url: "http://192.0.2.25:3850",
        os: "windows",
        mac: "AA:BB:CC:DD:EE:02",
        broadcastIp: "192.168.1.255",
      },
    ];
    return jsonResponse({ ok: true, peers });
  }
  if (method === "POST" && path === "/api/peers/pair") {
    const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
    if (!rawUrl) return jsonResponse({ ok: false, error: "invalid_peer_url" }, 400);
    const enabled = typeof body.enabled === "boolean" ? body.enabled : true;
    demoConfig = {
      ...demoConfig,
      peerRelay: {
        ...demoConfig.peerRelay,
        enabled,
        windowsUrl: rawUrl,
        hasToken:
          demoConfig.peerRelay.hasToken ||
          Boolean(typeof body.token === "string" && body.token.trim()),
      },
    };
    appendLog("info", "relay", "peer.pair", true, `Paired demo peer relay ${rawUrl}`);
    emitDemoEvent("state_changed", { reason: "peer_paired", url: rawUrl });
    return jsonResponse({ ok: true, peerHealth: buildPeerHealth(), config: demoConfig });
  }
  if (method === "GET" && path === "/api/config") return jsonResponse({ ok: true, config: demoConfig });
  if (method === "PUT" && path === "/api/config") {
    demoConfig = { ...demoConfig, ...(body as Partial<PublicMonitorConfig>) };
    demoHosts.getHostsStatus();
    emitDemoEvent("state_changed", { reason: "config_update" });
    return jsonResponse({ ok: true, config: demoConfig });
  }
  if (method === "POST" && path === "/api/config/reset") {
    const scope = body.scope === "all" ? "all" : "display";
    demoConfig = {
      ...demoConfig,
      usbHubBinding: { vidPid: "" },
      modes: {
        mac: { ...demoConfig.modes.mac, inputVcp: 16, usbBounceInputVcp: 16, usbVcp: "", usbValue: null, brightness: null, contrast: null, smartImage: null, colorTemp: null },
        windows: { ...demoConfig.modes.windows, inputVcp: 17, usbBounceInputVcp: null, usbVcp: "", usbValue: null, brightness: null, contrast: null, smartImage: null, colorTemp: null },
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
  return null;
}

export function isBrowserDemoMode(): boolean {
  const envDemo =
    typeof import.meta !== "undefined" &&
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_DEMO_MODE === "1";
  if (envDemo) return true;
  if (typeof window === "undefined") return false;
  if (window.location.pathname.startsWith("/demo")) return true;
  try {
    return new URLSearchParams(window.location.search).get("demo") === "1";
  } catch {
    // Restricted or opaque frame origins disallow reading location.search; treat as non-demo live transport.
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

export async function demoFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const parsed = new URL(rawUrl, "http://127.0.0.1:3190");
  const path = parsed.pathname;
  const method = (init.method ?? "GET").toUpperCase();
  const body = parseBody(init);

  return (
    handleAuthAndCoreRoutes(method, path, parsed) ??
    demoDisplay.handleRequest(method, path, body) ??
    handleBridgeAndAudioRoutes(method, path, body) ??
    demoHosts.handleHostRequest(method, path, body) ??
    demoHosts.handleRemoteRequest(method, path, body) ??
    handleSystemAndConfigRoutes(method, path, body) ??
    jsonResponse({ ok: true })
  );
}
