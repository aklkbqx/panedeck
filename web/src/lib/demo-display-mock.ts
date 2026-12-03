import type {
  ActiveMode,
  AudioStatus,
  ConnectedDisplay,
  DisplaySummary,
  KvmStatus,
  LogEntry,
  PublicMonitorConfig,
  VcpDiffEntry,
} from "./api";
import {
  createInitialDemoRegisters,
  GENERIC_PROFILE,
  HARD_BLOCKED_VCP,
  PHILIPS_PROFILE,
  SAFE_INSPECTOR_CODES,
  type DemoRegBank,
} from "./demo-fixtures";

export interface DemoDisplayBridge {
  getConfig: () => PublicMonitorConfig;
  setKvmRunning: (running: boolean) => void;
  getAudioActive: () => boolean;
  buildKvmStatus: (pbpOn: boolean) => KvmStatus;
  buildAudioStatus: () => AudioStatus;
  emitEvent: (type: string, payload: Record<string, unknown>) => void;
  appendLog: (
    level: LogEntry["level"],
    category: LogEntry["category"],
    action: string,
    ok: boolean,
    message: string
  ) => void;
  jsonResponse: (payload: unknown, status?: number) => Response;
}

interface DemoDisplayStore {
  bridge: DemoDisplayBridge;
  registers: Record<number, DemoRegBank>;
  softwareGamma: number;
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

function buildDisplaysList(store: DemoDisplayStore): ConnectedDisplay[] {
  const pbpOn = (store.registers[0]?.["0xA5"]?.current ?? 0) > 0;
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

function buildSummary(store: DemoDisplayStore): DisplaySummary {
  const pbpOn = (store.registers[0]?.["0xA5"]?.current ?? 0) > 0;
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

function handleVcpWrite(store: DemoDisplayStore, body: Record<string, unknown>): Response {
  const code = parseVcpNumber(body.code, 255);
  const value = parseVcpNumber(body.value, 65535);
  if (code === null || value === null) {
    return store.bridge.jsonResponse({ ok: false, error: "invalid_vcp_or_value" }, 400);
  }
  if (HARD_BLOCKED_VCP.has(code)) {
    store.bridge.appendLog("warn", "ddc", "vcp.blocked", false, `Blocked factory-reset VCP ${toHex(code)}`);
    return store.bridge.jsonResponse(
      { ok: false, error: "blocked_reset_vcp", message: `Blocked factory-reset VCP ${toHex(code)}` },
      400
    );
  }
  if (body.serviceIndex === 2) {
    if (code !== 0x10) {
      return store.bridge.jsonResponse({ ok: false, error: "ddc_unsupported_for_display" }, 400);
    }
    store.softwareGamma = Math.max(0, Math.min(100, value));
    store.bridge.emitEvent("vcp_confirmed", { code: "0x10", value: store.softwareGamma, via: "software-gamma" });
    store.bridge.emitEvent("state_changed", { reason: "vcp" });
    return store.bridge.jsonResponse({ ok: true, code: "0x10", written: store.softwareGamma, current: store.softwareGamma, durationMs: 4 });
  }
  const svc = typeof body.serviceIndex === "number" && body.serviceIndex === 1 ? 1 : 0;
  const hex = toHex(code);
  const max = store.registers[svc]?.[hex]?.max ?? 100;
  store.registers[svc]![hex] = { code, current: value, max, type: 0 };
  if (code === 0x10 && body.syncAllDisplays === true) {
    store.registers[svc === 0 ? 1 : 0]!["0x10"] = { code: 0x10, current: value, max: 100, type: 0 };
    store.softwareGamma = value;
  }
  store.bridge.emitEvent("vcp_confirmed", { code: hex, value });
  store.bridge.emitEvent("state_changed", { reason: "vcp" });
  return store.bridge.jsonResponse({ ok: true, code: hex, written: value, current: value, durationMs: 4 });
}

function handleResetPicture(store: DemoDisplayStore, body: Record<string, unknown>): Response {
  const defaults = { brightness: 70, contrast: 50, volume: 50, mute: 2, smartImage: 0, colorTemp: 5 };
  const isSoftOnly =
    body.serviceIndex === 2 ||
    (typeof body.displayId === "string" &&
      (body.displayId.includes("builtin") || body.displayId.includes("internal")));
  if (isSoftOnly) {
    store.softwareGamma = defaults.brightness;
    if (body.syncAllDisplays === true) {
      store.registers[0]!["0x10"] = { code: 0x10, current: defaults.brightness, max: 100, type: 0 };
      store.registers[1]!["0x10"] = { code: 0x10, current: defaults.brightness, max: 100, type: 0 };
    }
  } else {
    const svc = typeof body.serviceIndex === "number" && body.serviceIndex === 1 ? 1 : 0;
    store.registers[svc]!["0x10"] = { code: 0x10, current: defaults.brightness, max: 100, type: 0 };
    store.registers[svc]!["0x12"] = { code: 0x12, current: defaults.contrast, max: 100, type: 0 };
    store.registers[svc]!["0x62"] = { code: 0x62, current: defaults.volume, max: 100, type: 0 };
    store.registers[svc]!["0x8D"] = { code: 0x8d, current: defaults.mute, max: 2, type: 0 };
    store.registers[svc]!["0xDC"] = { code: 0xdc, current: defaults.smartImage, max: 255, type: 0 };
    store.registers[svc]!["0x14"] = { code: 0x14, current: defaults.colorTemp, max: 255, type: 0 };
    if (body.syncAllDisplays === true) {
      store.registers[svc === 0 ? 1 : 0]!["0x10"] = { code: 0x10, current: defaults.brightness, max: 100, type: 0 };
      store.softwareGamma = defaults.brightness;
    }
  }
  const transport = isSoftOnly ? "software-gamma" : "ddc";
  store.bridge.appendLog("info", "ddc", "picture.reset", true, `Reset picture & sound defaults (${transport}, Demo)`);
  store.bridge.emitEvent("state_changed", { reason: "picture_reset", transport });
  return store.bridge.jsonResponse({ ok: true, transport, values: defaults, durationMs: 8 });
}

function handleModeSwitch(store: DemoDisplayStore, modeId: string): Response {
  const cfg = store.bridge.getConfig();
  if (modeId === "split") {
    store.registers[0]!["0xA5"] = { code: 0xa5, current: 256, max: 65535, type: 0 };
    if (cfg.split.autoStartDeskflowOnSplit) store.bridge.setKvmRunning(true);
  } else if (modeId === "windows") {
    store.registers[0]!["0xA5"] = { code: 0xa5, current: 0, max: 65535, type: 0 };
    store.registers[0]!["0x60"] = { code: 0x60, current: cfg.modes.windows.inputVcp, max: 255, type: 0 };
    store.bridge.setKvmRunning(false);
  } else if (modeId === "mac") {
    store.registers[0]!["0xA5"] = { code: 0xa5, current: 0, max: 65535, type: 0 };
    store.registers[0]!["0x60"] = { code: 0x60, current: cfg.modes.mac.inputVcp, max: 255, type: 0 };
    store.bridge.setKvmRunning(false);
  } else {
    return store.bridge.jsonResponse({ ok: false, error: "unknown_mode" }, 404);
  }
  store.bridge.appendLog("info", "mode", "mode.switch", true, `Switched simulated workspace to ${modeId}`);
  store.bridge.emitEvent("state_changed", { reason: "mode_switch", mode: modeId });
  const pbpOn = (store.registers[0]?.["0xA5"]?.current ?? 0) > 0;
  return store.bridge.jsonResponse({
    ok: true,
    mode: modeId,
    pbpDetected: modeId === "split",
    hubAttachedToMac: modeId !== "windows",
    moved: true,
    deskflowRunning: cfg.split.autoStartDeskflowOnSplit && modeId === "split",
    audioActive: store.bridge.getAudioActive(),
    kvm: store.bridge.buildKvmStatus(pbpOn),
    audio: store.bridge.buildAudioStatus(),
    display: buildSummary(store),
    durationMs: 12,
  });
}

function handleInspectorOrMacro(
  store: DemoDisplayStore,
  method: string,
  path: string,
  body: Record<string, unknown>
): Response | null {
  if (method === "POST" && path === "/api/macro") {
    const actions = Array.isArray(body.actions) ? body.actions : [];
    for (const act of actions) {
      if (!act || typeof act !== "object") continue;
      const rec = act as { vcp?: unknown; value?: unknown };
      const c = parseVcpNumber(rec.vcp, 255);
      const v = parseVcpNumber(rec.value, 65535);
      if (c === null || v === null || HARD_BLOCKED_VCP.has(c)) {
        return store.bridge.jsonResponse({ ok: false, error: "blocked_reset_vcp" }, 400);
      }
      store.registers[0]![toHex(c)] = { code: c, current: v, max: 100, type: 0 };
    }
    store.bridge.emitEvent("state_changed", { reason: "macro" });
    return store.bridge.jsonResponse({ ok: true, durationMs: 8 });
  }
  if (method === "GET" && path === "/api/profiles") {
    return store.bridge.jsonResponse({
      ok: true,
      display: buildSummary(store),
      matched: { tier: 1, confidence: 100, matchReason: "EDID PHL + 0xC16F (Demo)", profile: PHILIPS_PROFILE },
      profiles: [PHILIPS_PROFILE, GENERIC_PROFILE],
      hardBlocklist: Array.from(HARD_BLOCKED_VCP).map(toHex),
      safeInspectorCodes: [...SAFE_INSPECTOR_CODES],
    });
  }
  if (method === "POST" && path === "/api/inspector/snapshot") {
    const values: Record<string, { current: number; max?: number }> = {};
    for (const hex of SAFE_INSPECTOR_CODES) {
      const reg = store.registers[0]?.[hex];
      if (reg) values[hex] = { current: reg.current, max: reg.max };
    }
    return store.bridge.jsonResponse({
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
    const name =
      typeof body.displayName === "string" && body.displayName.trim() ? body.displayName.trim() : "Demo Display";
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
    return store.bridge.jsonResponse({
      ok: true,
      diffs,
      yaml,
      hardBlocklist: Array.from(HARD_BLOCKED_VCP).map(toHex),
    });
  }
  return null;
}

function handleDisplayRequest(
  store: DemoDisplayStore,
  method: string,
  path: string,
  body: Record<string, unknown>
): Response | null {
  if (method === "GET" && path === "/api/displays") {
    return store.bridge.jsonResponse({ ok: true, displays: buildDisplaysList(store) });
  }
  if (method === "GET" && path === "/api/endpoints") {
    const endpoints = buildDisplaysList(store)
      .filter((d) => d.ddcSupported)
      .map((d) => ({
        serviceIndex: d.serviceIndex ?? d.index,
        name: d.name,
        edidPnp: d.edidPnp ?? "PHL",
        responsive: true,
        transport: d.transport,
      }));
    return store.bridge.jsonResponse({ ok: true, endpoints });
  }
  if (method === "POST" && path === "/api/scan") {
    store.bridge.appendLog("info", "ddc", "ddc.scan", true, "Simulated DDC bus scan complete");
    return store.bridge.jsonResponse({ ok: true, displays: buildDisplaysList(store) });
  }
  if (method === "GET" && path === "/api/capabilities") {
    return store.bridge.jsonResponse({
      ok: true,
      cached: true,
      capabilities:
        "(prot(monitor)type(LCD)model(PHL 499P9 DEMO)mccs_ver(2.2)vcp(10 12 14(05 06 08 0B) 60(0F 10 11 12) 62 8D(01 02) A5 DC F6))",
    });
  }
  if (method === "GET" && path.startsWith("/api/vcp/")) {
    const code = parseVcpNumber(decodeURIComponent(path.slice("/api/vcp/".length)), 255);
    if (code === null) return store.bridge.jsonResponse({ ok: false, error: "invalid_vcp_code" }, 400);
    const hex = toHex(code);
    const entry = store.registers[0]?.[hex] ?? { code, current: 0, max: 100, type: 0 };
    return store.bridge.jsonResponse({ ok: true, ...entry, code: hex });
  }
  if (method === "POST" && path === "/api/vcp") return handleVcpWrite(store, body);
  if (method === "GET" && path === "/api/display/gamma") {
    return store.bridge.jsonResponse({
      ok: true,
      brightness: store.softwareGamma,
      transport: "software-gamma",
      durationMs: 2,
    });
  }
  if (method === "POST" && path === "/api/display/gamma") {
    const b = typeof body.brightness === "number" ? body.brightness : store.softwareGamma;
    store.softwareGamma = Math.max(0, Math.min(100, Math.round(b)));
    store.bridge.emitEvent("vcp_confirmed", { code: "0x10", value: store.softwareGamma, via: "software-gamma" });
    return store.bridge.jsonResponse({ ok: true, brightness: store.softwareGamma, transport: "software-gamma" });
  }
  if (method === "POST" && path === "/api/display/mirror") {
    store.bridge.emitEvent("state_changed", { reason: "display_mirror" });
    return store.bridge.jsonResponse({ ok: true, mirroredCount: 0, panelCount: 2, durationMs: 8 });
  }
  if (method === "POST" && path === "/api/display/retrain") {
    store.bridge.emitEvent("state_changed", { reason: "display_retrain", recovered: true });
    return store.bridge.jsonResponse({ ok: true, recovered: true, dpmsBounced: false, durationMs: 24 });
  }
  if (method === "POST" && path === "/api/display/reset-picture") return handleResetPicture(store, body);
  if (method === "POST" && path.startsWith("/api/mode/")) {
    return handleModeSwitch(store, path.slice("/api/mode/".length));
  }
  if (method === "POST" && path === "/api/usb-route") {
    const cfg = store.bridge.getConfig();
    const target = body.target === "windows" ? "windows" : "mac";
    store.registers[0]!["0x60"] = {
      code: 0x60,
      current: target === "windows" ? cfg.modes.windows.inputVcp : cfg.modes.mac.inputVcp,
      max: 255,
      type: 0,
    };
    store.bridge.appendLog("info", "usb", "usb.route", true, `Simulated USB hub route -> ${target}`);
    store.bridge.emitEvent("state_changed", { reason: "usb_route" });
    return store.bridge.jsonResponse({ ok: true, target, moved: true, hubAttachedToMac: target === "mac" });
  }
  return handleInspectorOrMacro(store, method, path, body);
}

/** Creates stateful simulated DDC/CI registers, displays, profiles, and VCP diff handlers. */
export function createDemoDisplayMock(bridge: DemoDisplayBridge) {
  const store: DemoDisplayStore = {
    bridge,
    registers: createInitialDemoRegisters(),
    softwareGamma: 75,
  };
  return {
    getPbpOn: () => (store.registers[0]?.["0xA5"]?.current ?? 0) > 0,
    getActiveMode: (cfg: PublicMonitorConfig): ActiveMode => {
      const pbpOn = (store.registers[0]?.["0xA5"]?.current ?? 0) > 0;
      const input = store.registers[0]?.["0x60"]?.current ?? 15;
      return pbpOn ? "split" : input === cfg.modes.windows.inputVcp ? "windows" : "mac";
    },
    getInputVcp: () => store.registers[0]?.["0x60"]?.current ?? 15,
    getDdcValues: (svc: number) =>
      svc === 2
        ? { "0x10": { code: 16, current: store.softwareGamma, max: 100, type: 0 } }
        : { ...store.registers[svc] },
    buildDisplays: () => buildDisplaysList(store),
    buildDisplaySummary: () => buildSummary(store),
    handleRequest: (method: string, path: string, body: Record<string, unknown>) =>
      handleDisplayRequest(store, method, path, body),
  };
}
