import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import {
  buildMacReceiverSonoBusXml,
  buildMacSenderSonoBusXml,
  inspectAudioTcpPort,
  isAudioUdpBound,
  isMacAudioProcessRunning,
  matchesAudioDevice,
  resolveAudioRuntimePaths,
  runWindowsAudioControl,
  sanitizeAudioServiceLabel,
  type AudioDirection,
  type ExecFn,
  type MacAudioDevices,
} from "./audio-helpers";
import {
  getAudioPaths,
  normalizeAllowedPeerUrl,
  type AudioProvider,
  type AudioShareConfig,
  type PeerRelayConfig,
} from "./config";
import { callPeerRelayAction, HW_WORKER_BIN } from "./ddc";
import { invalidateNetstatSnapshotCache, probeHostOnline, resolvePeerHostFromConfig } from "./kvm-config";
import { createPlatformAdapter, type PlatformAdapter } from "./platform";
import { execPlatformQuiet } from "./platform/types";

export const SONOBUS_BIN = "/Applications/SonoBus.app/Contents/MacOS/SonoBus";

export type AudioState = "streaming" | "waiting-windows" | "stopped";
export type { AudioDirection, MacAudioDevices };
export type ManualOverride = "on" | "off" | null;

export interface AudioStatus {
  installed: boolean;
  aooServerRunning: boolean;
  macReceiverRunning: boolean;
  windowsReachable: boolean;
  windowsPeerConnected: boolean;
  active: boolean;
  state: AudioState;
  direction?: AudioDirection | null;
  outputDevice: string;
  macLoopbackDevice?: string;
  loopbackInstalled?: boolean;
  outputDeviceOnMac?: boolean;
  macDefaultOutput?: string;
  availableOutputs?: string[];
  provider?: AudioProvider;
  sampleRateHz: number;
  codecLabel: string;
  serverPort: number;
  macUdpPort: number;
  manualOverride: ManualOverride;
  autoManageWithMode: boolean;
  audioOnWindowsMode: boolean;
  restoreMonitorAudioOnOff: boolean;
  lastEvent: string | null;
  lastChangedAt: string | null;
}

export interface AudioActionResult {
  ok: boolean;
  active: boolean;
  state: AudioState;
  direction?: AudioDirection;
  windowsSynced?: boolean;
  windowsVia?: "windows-relay" | "ssh" | "none";
  relayError?: string;
  windowsRestoredMonitor?: boolean;
  error?: string;
}

export interface AudioController {
  getStatus(cfg: AudioShareConfig, peerRelay?: PeerRelayConfig): Promise<AudioStatus>;
  start(
    cfg: AudioShareConfig,
    opts?: {
      manual?: boolean;
      direction?: AudioDirection | "auto";
      peerRelay?: PeerRelayConfig;
    }
  ): Promise<AudioActionResult>;
  stop(
    cfg: AudioShareConfig,
    opts?: { manual?: boolean; restoreMonitorAudio?: boolean; peerRelay?: PeerRelayConfig }
  ): Promise<AudioActionResult>;
  syncWindowsOnly(
    cfg: AudioShareConfig,
    peerRelay?: PeerRelayConfig
  ): Promise<{
    ok: boolean;
    synced: boolean;
    via?: "windows-relay" | "ssh" | "none";
    relayError?: string;
    error?: string;
  }>;
  getManualOverride(): ManualOverride;
  clearManualOverride(): void;
  ensureMacOutput?: (cfg: AudioShareConfig) => Promise<{
    ok: boolean;
    selected?: string;
    error?: string;
  }>;
  listNativeOutputs?: () => Promise<MacAudioDevices | null>;
  setNativeOutput?: (deviceName: string) => Promise<{
    ok: boolean;
    previous?: string;
    selected?: string;
    error?: string;
  }>;
}

interface AudioRuntimeCtx {
  paths: ReturnType<typeof getAudioPaths>;
  sonoBusBin: string;
  exec: ExecFn;
  probeHost: (host: string, ports?: number[], timeoutMs?: number) => Promise<boolean>;
  pathExists: (path: string) => boolean;
  waitMs: (ms: number) => Promise<void>;
  fetchImpl: typeof fetch;
  inspectLocalSockets?: PlatformAdapter["inspectLocalSockets"];
  invalidateSocketCaches: () => void;
  inspectMacAudio: () => Promise<MacAudioDevices | null>;
  setMacOutput: (deviceName: string) => Promise<{ ok: boolean; previous?: string; selected?: string; error?: string }>;
  writeTextFile: (path: string, content: string) => void;
  readTextFile: (path: string) => string | null;
  uid: number;
  state: {
    manualOverride: ManualOverride;
    activeDirection: AudioDirection | null;
    savedMacOutput: string | null;
    lastEvent: string | null;
    lastChangedAt: string | null;
  };
}

function isAudioInstalled(rt: AudioRuntimeCtx, cfg: AudioShareConfig): boolean {
  const resolved = resolveAudioRuntimePaths(rt.paths, cfg, rt.pathExists);
  return (
    rt.pathExists(rt.sonoBusBin) &&
    rt.pathExists(rt.paths.aooServerBin) &&
    rt.pathExists(resolved.aooServerPlist) &&
    rt.pathExists(resolved.receiverPlist) &&
    rt.pathExists(resolved.secretFile)
  );
}

function readPersistedRole(rt: AudioRuntimeCtx): AudioDirection | null {
  if (rt.state.activeDirection) return rt.state.activeDirection;
  const raw = rt.readTextFile(rt.paths.roleFile)?.trim();
  if (raw === "sender") return "mac-to-win";
  if (raw === "receiver") return "win-to-mac";
  return null;
}

async function probeAudioWindows(
  rt: AudioRuntimeCtx,
  cfg: AudioShareConfig,
  peerRelay?: PeerRelayConfig
): Promise<boolean> {
  const host = resolvePeerHostFromConfig(cfg.windowsHost, peerRelay);
  if (host && (await rt.probeHost(host, [22, 445], 220))) return true;
  if (hasEnabledPeerRelay(peerRelay) && peerRelay) {
    const h = await callPeerRelayAction(peerRelay, "/health", {
      method: "GET",
      timeoutMs: 450,
      fetchImpl: rt.fetchImpl,
    });
    return h.ok;
  }
  return false;
}

function hasEnabledPeerRelay(peerRelay?: PeerRelayConfig): boolean {
  return Boolean(peerRelay?.enabled && normalizeAllowedPeerUrl(peerRelay.windowsUrl));
}

async function restoreMacOutputFromLoopback(
  rt: AudioRuntimeCtx,
  cfg: AudioShareConfig,
  macDevs?: MacAudioDevices | null
): Promise<void> {
  const loopbackName = cfg.macLoopbackDevice?.trim() || "BlackHole 2ch";
  const devs = macDevs ?? (await rt.inspectMacAudio());
  if (!devs || !matchesAudioDevice([devs.defaultOutput], loopbackName)) return;
  const isNotLoopback = (name: string) =>
    Boolean(name.trim()) && !matchesAudioDevice([name], loopbackName);
  const candidates = [
    cfg.outputDevice && cfg.outputDevice !== "System Default" && isNotLoopback(cfg.outputDevice)
      ? cfg.outputDevice
      : "",
    rt.state.savedMacOutput && isNotLoopback(rt.state.savedMacOutput)
      ? rt.state.savedMacOutput
      : "",
    ...devs.outputs.filter(isNotLoopback),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (matchesAudioDevice(devs.outputs, candidate)) {
      const r = await rt.setMacOutput(candidate);
      if (r.ok) return;
    }
  }
}

async function ensureLaunchAgentRunning(
  rt: AudioRuntimeCtx,
  label: string,
  plistPath: string,
  fallbackLabel = "dev.panedeck.aooserver"
): Promise<boolean> {
  const safeLabel = sanitizeAudioServiceLabel(label, fallbackLabel);
  const target = `gui/${rt.uid}/${safeLabel}`;
  const check = await rt.exec(["launchctl", "print", target], 2500);
  if (check.code !== 0) {
    const boot = await rt.exec(["launchctl", "bootstrap", `gui/${rt.uid}`, plistPath], 3000);
    if (boot.code !== 0 && !/already|exists/i.test(boot.stderr)) return false;
  }
  const kick = await rt.exec(["launchctl", "kickstart", "-k", target], 3000);
  return kick.code === 0;
}

async function getAudioStatus(
  rt: AudioRuntimeCtx,
  cfg: AudioShareConfig,
  opts?: { fresh?: boolean; peerRelay?: PeerRelayConfig }
): Promise<AudioStatus> {
  const useCache = !opts?.fresh;
  const effectiveHost = resolvePeerHostFromConfig(cfg.windowsHost, opts?.peerRelay);
  const socketSnap = rt.inspectLocalSockets
    ? await rt.inspectLocalSockets([cfg.serverPort, cfg.macUdpPort], { useCache })
    : null;
  const [tcp, macReceiverRunning, windowsReachable, macDevs] = await Promise.all([
    inspectAudioTcpPort(rt.exec, cfg.serverPort, effectiveHost, {
      useCache,
      inspectLocalSockets: rt.inspectLocalSockets,
      snapshot: socketSnap,
    }),
    isAudioUdpBound(rt.exec, cfg.macUdpPort, "sonobus", {
      useCache,
      inspectLocalSockets: rt.inspectLocalSockets,
      snapshot: socketSnap,
    }),
    probeAudioWindows(rt, cfg, opts?.peerRelay),
    rt.inspectMacAudio(),
  ]);
  const aooServerRunning = tcp.listening;
  const windowsPeerConnected = tcp.peerEstablished;
  const active = aooServerRunning || macReceiverRunning;
  const state: AudioState =
    aooServerRunning && macReceiverRunning && windowsPeerConnected
      ? "streaming"
      : active
        ? "waiting-windows"
        : "stopped";

  const loopbackName = cfg.macLoopbackDevice?.trim() || "BlackHole 2ch";
  const loopbackInstalled = macDevs
    ? matchesAudioDevice(macDevs.outputs, loopbackName) && matchesAudioDevice(macDevs.inputs, loopbackName)
    : undefined;
  const outputDeviceOnMac = macDevs
    ? cfg.outputDevice === "System Default"
      ? true
      : matchesAudioDevice(macDevs.outputs, cfg.outputDevice)
    : undefined;
  const resolvedDir: AudioDirection | null = active ? (readPersistedRole(rt) ?? "win-to-mac") : null;

  return {
    installed: isAudioInstalled(rt, cfg),
    aooServerRunning,
    macReceiverRunning,
    windowsReachable,
    windowsPeerConnected,
    active,
    state,
    direction: resolvedDir,
    outputDevice: cfg.outputDevice,
    macLoopbackDevice: loopbackName,
    loopbackInstalled,
    outputDeviceOnMac,
    macDefaultOutput: macDevs?.defaultOutput || undefined,
    ...(macDevs ? { availableOutputs: macDevs.outputs } : {}),
    sampleRateHz: 48000,
    codecLabel: "PCM 32-bit float",
    serverPort: cfg.serverPort,
    macUdpPort: cfg.macUdpPort,
    manualOverride: rt.state.manualOverride,
    autoManageWithMode: cfg.autoManageWithMode,
    audioOnWindowsMode: cfg.audioOnWindowsMode,
    restoreMonitorAudioOnOff: cfg.restoreMonitorAudioOnOff,
    lastEvent: rt.state.lastEvent,
    lastChangedAt: rt.state.lastChangedAt,
  };
}

function resolveDirection(
  cfg: AudioShareConfig,
  macDevs: MacAudioDevices | null,
  requested?: AudioDirection | "auto"
): AudioDirection {
  if (requested === "mac-to-win" || requested === "win-to-mac") return requested;
  const loopbackName = cfg.macLoopbackDevice?.trim() || "BlackHole 2ch";
  if (
    macDevs &&
    cfg.outputDevice &&
    cfg.outputDevice !== "System Default" &&
    !matchesAudioDevice([cfg.outputDevice], loopbackName) &&
    !matchesAudioDevice(macDevs.outputs, cfg.outputDevice)
  ) {
    return "mac-to-win";
  }
  return "win-to-mac";
}

async function prepareMacAudioRole(
  rt: AudioRuntimeCtx,
  cfg: AudioShareConfig,
  macDevs: MacAudioDevices | null,
  resolvedDirection: AudioDirection,
  senderSetupFile: string,
  legacySenderSetup: string,
  peerRelay?: PeerRelayConfig
): Promise<AudioActionResult | null> {
  const loopbackName = cfg.macLoopbackDevice?.trim() || "BlackHole 2ch";
  const userName = hostname().replace(/\.local$/i, "") || "primary-host";
  if (resolvedDirection !== "mac-to-win") {
    await restoreMacOutputFromLoopback(rt, cfg, macDevs);
    const receiverOutput =
      cfg.outputDevice &&
      cfg.outputDevice !== "System Default" &&
      !matchesAudioDevice([cfg.outputDevice], loopbackName)
        ? cfg.outputDevice
        : "";
    try {
      rt.writeTextFile(
        rt.paths.setupFile,
        buildMacReceiverSonoBusXml({
          outputDevice: receiverOutput,
          macUdpPort: cfg.macUdpPort,
          userName,
        })
      );
      rt.writeTextFile(rt.paths.roleFile, "receiver\n");
    } catch {
      // ignore read-only test sandboxes
    }
    return null;
  }

  const hasLoopback =
    macDevs !== null &&
    matchesAudioDevice(macDevs.outputs, loopbackName) &&
    matchesAudioDevice(macDevs.inputs, loopbackName);
  if (!hasLoopback) {
    if (hasEnabledPeerRelay(peerRelay) || (await probeAudioWindows(rt, cfg, peerRelay))) {
      await runWindowsAudioControl({
        exec: rt.exec,
        fetchImpl: rt.fetchImpl,
        cfg,
        action: "stop",
        peerRelay,
        probeSsh: () => probeAudioWindows(rt, cfg, peerRelay),
      });
    }
    rt.state.lastChangedAt = new Date().toISOString();
    rt.state.lastEvent = `Install ${loopbackName} on Primary Host to stream Mac -> Windows audio`;
    return {
      ok: false,
      active: false,
      state: "stopped",
      direction: "mac-to-win",
      windowsSynced: false,
      windowsVia: "none",
      error: "mac_loopback_missing",
    };
  }

  if (macDevs.defaultOutput && !matchesAudioDevice([macDevs.defaultOutput], loopbackName)) {
    rt.state.savedMacOutput = macDevs.defaultOutput;
  }
  await rt.setMacOutput(loopbackName);
  const senderXml = buildMacSenderSonoBusXml({
    loopbackDevice: loopbackName,
    macUdpPort: cfg.macUdpPort,
    userName,
  });
  try {
    rt.writeTextFile(senderSetupFile, senderXml);
    if (legacySenderSetup !== senderSetupFile && rt.pathExists(legacySenderSetup)) {
      rt.writeTextFile(legacySenderSetup, senderXml);
    }
    rt.writeTextFile(rt.paths.roleFile, "sender\n");
  } catch {
    // ignore read-only test sandboxes
  }
  return null;
}

async function startAudioBridge(
  rt: AudioRuntimeCtx,
  cfg: AudioShareConfig,
  startOpts?: { manual?: boolean; direction?: AudioDirection | "auto"; peerRelay?: PeerRelayConfig }
): Promise<AudioActionResult> {
  if (!isAudioInstalled(rt, cfg)) {
    return { ok: false, active: false, state: "stopped", error: "audio_bridge_not_installed" };
  }

  const effectiveHost = resolvePeerHostFromConfig(cfg.windowsHost, startOpts?.peerRelay);
  const resolvedPaths = resolveAudioRuntimePaths(rt.paths, cfg, rt.pathExists);
  const socketSnap = rt.inspectLocalSockets
    ? await rt.inspectLocalSockets([cfg.serverPort, cfg.macUdpPort], { useCache: false })
    : null;
  const [tcpInitial, macUp, macDevs] = await Promise.all([
    inspectAudioTcpPort(rt.exec, cfg.serverPort, effectiveHost, {
      inspectLocalSockets: rt.inspectLocalSockets,
      snapshot: socketSnap,
    }),
    isAudioUdpBound(rt.exec, cfg.macUdpPort, "sonobus", {
      verifyProc: true,
      inspectLocalSockets: rt.inspectLocalSockets,
      snapshot: socketSnap,
    }),
    rt.inspectMacAudio(),
  ]);
  const aooUp = tcpInitial.listening;
  const resolvedDirection = resolveDirection(cfg, macDevs, startOpts?.direction);
  const directionChanged = macUp && (readPersistedRole(rt) ?? "win-to-mac") !== resolvedDirection;

  if (startOpts?.manual !== true && !directionChanged && aooUp && macUp && tcpInitial.peerEstablished) {
    if (startOpts?.manual !== undefined) {
      rt.state.manualOverride = startOpts.manual ? "on" : null;
    }
    rt.state.activeDirection = resolvedDirection;
    return {
      ok: true,
      active: true,
      state: "streaming",
      direction: resolvedDirection,
      windowsSynced: true,
      windowsVia: "none",
    };
  }

  const prepErr = await prepareMacAudioRole(
    rt,
    cfg,
    macDevs,
    resolvedDirection,
    resolvedPaths.senderSetupFile,
    resolvedPaths.legacySenderSetup,
    startOpts?.peerRelay
  );
  if (prepErr) return prepErr;

  if (!aooUp) {
    await ensureLaunchAgentRunning(
      rt,
      cfg.serverLabel,
      resolvedPaths.aooServerPlist,
      "dev.panedeck.aooserver"
    );
    let aooReady = false;
    for (let i = 0; i < 12; i++) {
      if ((await inspectAudioTcpPort(rt.exec, cfg.serverPort, "", { inspectLocalSockets: rt.inspectLocalSockets })).listening) {
        aooReady = true;
        break;
      }
      await rt.waitMs(150);
    }
    if (aooReady) await rt.waitMs(250);
  }

  if (!macUp || directionChanged || resolvedDirection === "mac-to-win") {
    await ensureLaunchAgentRunning(
      rt,
      cfg.receiverLabel,
      resolvedPaths.receiverPlist,
      "dev.panedeck.audio-receiver"
    );
    for (let i = 0; i < 30; i++) {
      if (
        await isAudioUdpBound(rt.exec, cfg.macUdpPort, "sonobus", {
          verifyProc: true,
          inspectLocalSockets: rt.inspectLocalSockets,
        })
      ) {
        break;
      }
      await rt.waitMs(250);
    }
  }

  let windowsSynced = false;
  let windowsVia: "windows-relay" | "ssh" | "none" = "none";
  let relayError: string | undefined;
  if (hasEnabledPeerRelay(startOpts?.peerRelay) || (await probeAudioWindows(rt, cfg, startOpts?.peerRelay))) {
    const winRes = await runWindowsAudioControl({
      exec: rt.exec,
      fetchImpl: rt.fetchImpl,
      cfg,
      action: "start",
      peerRelay: startOpts?.peerRelay,
      forceRestart: Boolean(startOpts?.manual) || directionChanged || resolvedDirection === "mac-to-win",
      direction: resolvedDirection,
      probeSsh: () => probeAudioWindows(rt, cfg, startOpts?.peerRelay),
    });
    windowsSynced = winRes.ok;
    windowsVia = winRes.via;
    relayError = winRes.relayError;
    if (winRes.ok && effectiveHost) {
      for (let i = 0; i < 12; i++) {
        if (
          (
            await inspectAudioTcpPort(rt.exec, cfg.serverPort, effectiveHost, {
              inspectLocalSockets: rt.inspectLocalSockets,
            })
          ).peerEstablished
        ) {
          break;
        }
        await rt.waitMs(250);
      }
    }
  }

  rt.invalidateSocketCaches();
  rt.state.activeDirection = resolvedDirection;
  const st = await getAudioStatus(rt, cfg, { fresh: true, peerRelay: startOpts?.peerRelay });
  if (resolvedDirection === "mac-to-win" && !st.macReceiverRunning) {
    // Prevent leaving macOS muted on BlackHole loopback when SonoBus failed to start.
    await restoreMacOutputFromLoopback(rt, cfg);
    rt.state.activeDirection = null;
  }
  const startedOk = st.active && st.macReceiverRunning;
  if (startedOk && startOpts?.manual !== undefined) {
    rt.state.manualOverride = startOpts.manual ? "on" : null;
  }
  rt.state.lastChangedAt = new Date().toISOString();
  rt.state.lastEvent = !startedOk
    ? "Failed to start LAN audio bridge"
    : st.state === "streaming"
      ? resolvedDirection === "mac-to-win"
        ? `LAN Audio 48 kHz PCM streaming (Mac -> Windows ${cfg.outputDevice})`
        : `LAN Audio 48 kHz PCM streaming (Windows -> Mac ${cfg.outputDevice})`
      : "Audio bridge started (waiting for peer connection)";

  return {
    ok: startedOk,
    active: st.active,
    state: st.state,
    direction: resolvedDirection,
    windowsSynced,
    windowsVia,
    relayError,
    error: startedOk ? undefined : "audio_receiver_failed_to_start",
  };
}

async function stopAudioBridge(
  rt: AudioRuntimeCtx,
  cfg: AudioShareConfig,
  stopOpts?: { manual?: boolean; restoreMonitorAudio?: boolean; peerRelay?: PeerRelayConfig }
): Promise<AudioActionResult> {
  const restoreMonitor = stopOpts?.restoreMonitorAudio ?? cfg.restoreMonitorAudioOnOff;
  await restoreMacOutputFromLoopback(rt, cfg);

  if (stopOpts?.manual !== true) {
    const stopSnap = rt.inspectLocalSockets
      ? await rt.inspectLocalSockets([cfg.serverPort, cfg.macUdpPort], { useCache: false })
      : null;
    const [aooTcp, macUp, procUp] = await Promise.all([
      inspectAudioTcpPort(rt.exec, cfg.serverPort, "", {
        inspectLocalSockets: rt.inspectLocalSockets,
        snapshot: stopSnap,
      }),
      isAudioUdpBound(rt.exec, cfg.macUdpPort, "sonobus", {
        inspectLocalSockets: rt.inspectLocalSockets,
        snapshot: stopSnap,
      }),
      isMacAudioProcessRunning(rt.exec),
    ]);
    if (!aooTcp.listening && !macUp && !procUp) {
      rt.state.activeDirection = null;
      let windowsSynced = false;
      let windowsVia: "windows-relay" | "ssh" | "none" = "none";
      let relayError: string | undefined;
      let windowsRestoredMonitor = false;
      if (hasEnabledPeerRelay(stopOpts?.peerRelay) || (await probeAudioWindows(rt, cfg, stopOpts?.peerRelay))) {
        const winRes = await runWindowsAudioControl({
          exec: rt.exec,
          fetchImpl: rt.fetchImpl,
          cfg,
          action: "stop",
          keepCable: !restoreMonitor,
          peerRelay: stopOpts?.peerRelay,
          timeoutMs: 900,
          probeSsh: () => probeAudioWindows(rt, cfg, stopOpts?.peerRelay),
        });
        windowsSynced = winRes.ok;
        windowsVia = winRes.via;
        relayError = winRes.relayError;
        windowsRestoredMonitor = Boolean(winRes.ok && winRes.restoredMonitor && restoreMonitor);
      }
      rt.invalidateSocketCaches();
      if (stopOpts?.manual !== undefined) {
        rt.state.manualOverride = stopOpts.manual ? "off" : null;
      }
      return {
        ok: true,
        active: false,
        state: "stopped",
        windowsSynced,
        windowsVia,
        ...(relayError ? { relayError } : {}),
        windowsRestoredMonitor,
      };
    }
  }

  let windowsSynced = false;
  let windowsVia: "windows-relay" | "ssh" | "none" = "none";
  let relayError: string | undefined;
  let windowsRestoredMonitor = false;
  if (hasEnabledPeerRelay(stopOpts?.peerRelay) || (await probeAudioWindows(rt, cfg, stopOpts?.peerRelay))) {
    const winRes = await runWindowsAudioControl({
      exec: rt.exec,
      fetchImpl: rt.fetchImpl,
      cfg,
      action: "stop",
      keepCable: !restoreMonitor,
      peerRelay: stopOpts?.peerRelay,
      probeSsh: () => probeAudioWindows(rt, cfg, stopOpts?.peerRelay),
    });
    windowsSynced = winRes.ok;
    windowsVia = winRes.via;
    relayError = winRes.relayError;
    windowsRestoredMonitor = Boolean(winRes.ok && winRes.restoredMonitor && restoreMonitor);
  }

  const safeReceiverLabel = sanitizeAudioServiceLabel(cfg.receiverLabel, "dev.panedeck.audio-receiver");
  const safeServerLabel = sanitizeAudioServiceLabel(cfg.serverLabel, "dev.panedeck.aooserver");
  const svc = (label: string) => `gui/${rt.uid}/${label}`;
  await Promise.all([
    rt.exec(["launchctl", "kill", "SIGTERM", svc(safeReceiverLabel)], 2500),
    rt.exec(["launchctl", "kill", "SIGTERM", svc(safeServerLabel)], 2500),
  ]);
  await rt.waitMs(240);

  const [udpStillUp, pgrepSb] = await Promise.all([
    isAudioUdpBound(rt.exec, cfg.macUdpPort, "sonobus", { inspectLocalSockets: rt.inspectLocalSockets }),
    rt.exec(["pgrep", "-f", "SonoBus.*--headless"], 1500),
  ]);
  if (udpStillUp || (pgrepSb.code === 0 && pgrepSb.stdout.length > 0)) {
    await rt.exec(["launchctl", "bootout", svc(safeReceiverLabel)], 2500);
    await rt.exec(["pkill", "-TERM", "-f", "SonoBus.*--headless"], 2000);
  }
  const [tcpStillUp, pgrepAoo] = await Promise.all([
    inspectAudioTcpPort(rt.exec, cfg.serverPort, "", { inspectLocalSockets: rt.inspectLocalSockets }),
    rt.exec(["pgrep", "-f", "aoo-lan-server"], 1500),
  ]);
  if (tcpStillUp.listening || (pgrepAoo.code === 0 && pgrepAoo.stdout.length > 0)) {
    await rt.exec(["launchctl", "bootout", svc(safeServerLabel)], 2500);
    await rt.exec(["pkill", "-TERM", "-f", "aoo-lan-server"], 2000);
  }
  await rt.waitMs(160);

  const afterSnap = rt.inspectLocalSockets
    ? await rt.inspectLocalSockets([cfg.serverPort, cfg.macUdpPort], { useCache: false })
    : null;
  const [udpAfterTerm, pgrepSbAfterTerm, tcpAfterTerm, pgrepAooAfterTerm] = await Promise.all([
    isAudioUdpBound(rt.exec, cfg.macUdpPort, "sonobus", {
      inspectLocalSockets: rt.inspectLocalSockets,
      snapshot: afterSnap,
    }),
    rt.exec(["pgrep", "-f", "SonoBus.*--headless"], 1500),
    inspectAudioTcpPort(rt.exec, cfg.serverPort, "", {
      inspectLocalSockets: rt.inspectLocalSockets,
      snapshot: afterSnap,
    }),
    rt.exec(["pgrep", "-f", "aoo-lan-server"], 1500),
  ]);
  let escalatedKill = false;
  if (udpAfterTerm || (pgrepSbAfterTerm.code === 0 && pgrepSbAfterTerm.stdout.length > 0)) {
    escalatedKill = true;
    await rt.exec(["launchctl", "kill", "SIGKILL", svc(safeReceiverLabel)], 2000);
    await rt.exec(["pkill", "-KILL", "-f", "SonoBus.*--headless"], 1500);
  }
  if (tcpAfterTerm.listening || (pgrepAooAfterTerm.code === 0 && pgrepAooAfterTerm.stdout.length > 0)) {
    escalatedKill = true;
    await rt.exec(["launchctl", "kill", "SIGKILL", svc(safeServerLabel)], 2000);
    await rt.exec(["pkill", "-KILL", "-f", "aoo-lan-server"], 1500);
  }
  if (escalatedKill) await rt.waitMs(120);

  rt.state.activeDirection = null;
  try {
    rt.writeTextFile(rt.paths.roleFile, "receiver\n");
  } catch {
    // ignore
  }
  await restoreMacOutputFromLoopback(rt, cfg);

  rt.invalidateSocketCaches();
  const st = await getAudioStatus(rt, cfg, { fresh: true, peerRelay: stopOpts?.peerRelay });
  if (!st.active && stopOpts?.manual !== undefined) {
    rt.state.manualOverride = stopOpts.manual ? "off" : null;
  }
  rt.state.lastChangedAt = new Date().toISOString();
  rt.state.lastEvent = st.active
    ? "Audio stop attempted, background process still active"
    : windowsSynced && restoreMonitor
      ? "LAN audio bridge stopped and peer output restored"
      : `LAN audio bridge stopped (${cfg.outputDevice} released)`;

  return {
    ok: !st.active,
    active: st.active,
    state: st.state,
    windowsSynced,
    windowsVia,
    relayError,
    windowsRestoredMonitor: windowsSynced && (windowsRestoredMonitor || restoreMonitor),
    error: st.active ? "audio_stop_incomplete" : undefined,
  };
}

function createCoreAudioAdapters(
  platform: PlatformAdapter,
  exec: ExecFn,
  pathExists: (path: string) => boolean,
  useCustomExecOrExists: boolean
) {
  const resolveMacAudioBin = (): string | null =>
    process.platform === "darwin" && pathExists(HW_WORKER_BIN) ? HW_WORKER_BIN : null;

  const inspectMacAudio = async (): Promise<MacAudioDevices | null> => {
    if (!useCustomExecOrExists) return platform.inspectAudioDevices();
    const bin = resolveMacAudioBin();
    if (!bin) return null;
    const res = await exec([bin, "audio-devices"], 2000);
    if (res.code !== 0 || !res.stdout) return null;
    try {
      const parsed = JSON.parse(res.stdout) as {
        ok?: boolean;
        defaultOutput?: string;
        outputs?: string[];
        inputs?: string[];
      };
      if (!parsed.ok || !Array.isArray(parsed.outputs) || !Array.isArray(parsed.inputs)) return null;
      return {
        defaultOutput: typeof parsed.defaultOutput === "string" ? parsed.defaultOutput : "",
        outputs: parsed.outputs,
        inputs: parsed.inputs,
      };
    } catch {
      return null;
    }
  };

  const setMacOutput = async (
    deviceName: string
  ): Promise<{ ok: boolean; previous?: string; selected?: string; error?: string }> => {
    if (!useCustomExecOrExists) return platform.setDefaultAudioOutput(deviceName);
    const bin = resolveMacAudioBin();
    if (!bin) return { ok: false, error: "coreaudio_unavailable" };
    const res = await exec([bin, "audio-set-output", deviceName], 2500);
    if (!res.stdout) return { ok: false, error: res.stderr || "coreaudio_set_failed" };
    try {
      return JSON.parse(res.stdout) as { ok: boolean; previous?: string; selected?: string; error?: string };
    } catch {
      return { ok: false, error: "invalid_coreaudio_json" };
    }
  };

  return { inspectMacAudio, setMacOutput };
}

export function createAudioController(opts?: {
  paths?: ReturnType<typeof getAudioPaths>;
  sonoBusBin?: string;
  platformAdapter?: PlatformAdapter;
  exec?: ExecFn;
  probeHost?: (host: string, ports?: number[], timeoutMs?: number) => Promise<boolean>;
  exists?: (path: string) => boolean;
  sleepMs?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
  inspectMacAudio?: () => Promise<MacAudioDevices | null>;
  setMacOutput?: (
    deviceName: string
  ) => Promise<{ ok: boolean; previous?: string; selected?: string; error?: string }>;
  writeTextFile?: (path: string, content: string) => void;
  readTextFile?: (path: string) => string | null;
}): AudioController {
  const exec = opts?.exec ?? execPlatformQuiet;
  const pathExists = opts?.exists ?? existsSync;
  const hasCustomExecOrExists = Boolean(opts?.exec || opts?.exists);
  const platform = opts?.platformAdapter ?? createPlatformAdapter();
  const coreAudio = createCoreAudioAdapters(platform, exec, pathExists, hasCustomExecOrExists);
  const inspectLocalSockets =
    platform.inspectLocalSockets && (!hasCustomExecOrExists || Boolean(opts?.platformAdapter?.inspectLocalSockets))
      ? platform.inspectLocalSockets
      : undefined;

  let actionQueue: Promise<void> = Promise.resolve();
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = actionQueue.then(fn, fn);
    actionQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  const rt: AudioRuntimeCtx = {
    paths: opts?.paths ?? getAudioPaths(),
    sonoBusBin: opts?.sonoBusBin ?? SONOBUS_BIN,
    exec,
    probeHost: opts?.probeHost ?? probeHostOnline,
    pathExists,
    waitMs: opts?.sleepMs ?? ((ms: number) => Bun.sleep(ms)),
    fetchImpl: opts?.fetchImpl ?? fetch,
    inspectLocalSockets,
    invalidateSocketCaches: () => {
      invalidateNetstatSnapshotCache(exec);
      platform.invalidateLocalSocketsCache?.();
    },
    inspectMacAudio: opts?.inspectMacAudio ?? coreAudio.inspectMacAudio,
    setMacOutput: opts?.setMacOutput ?? coreAudio.setMacOutput,
    writeTextFile:
      opts?.writeTextFile ??
      ((filePath: string, content: string) => {
        mkdirSync(dirname(filePath), { recursive: true });
        writeFileSync(filePath, content, "utf8");
      }),
    readTextFile:
      opts?.readTextFile ??
      ((filePath: string) => {
        try {
          return readFileSync(filePath, "utf8");
        } catch {
          return null;
        }
      }),
    uid: typeof process.getuid === "function" ? process.getuid() : 501,
    state: {
      manualOverride: null,
      activeDirection: null,
      savedMacOutput: null,
      lastEvent: null,
      lastChangedAt: null,
    },
  };

  return {
    getStatus: (cfg, peerRelay) => getAudioStatus(rt, cfg, { peerRelay }),
    start: (cfg, startOpts) => enqueue(() => startAudioBridge(rt, cfg, startOpts)),
    stop: (cfg, stopOpts) => enqueue(() => stopAudioBridge(rt, cfg, stopOpts)),
    syncWindowsOnly: (cfg, peerRelay) =>
      enqueue(async () => {
        if (!hasEnabledPeerRelay(peerRelay) && !(await probeAudioWindows(rt, cfg, peerRelay))) {
          return { ok: false, synced: false, via: "none" as const, error: "windows_offline" };
        }
        const res = await runWindowsAudioControl({
          exec: rt.exec,
          fetchImpl: rt.fetchImpl,
          cfg,
          action: "start",
          peerRelay,
          forceRestart: true,
          probeSsh: () => probeAudioWindows(rt, cfg, peerRelay),
        });
        if (res.ok) {
          rt.state.lastChangedAt = new Date().toISOString();
          rt.state.lastEvent = "Peer online — synced 48 kHz PCM audio";
        }
        return { ok: res.ok, synced: res.ok, via: res.via, relayError: res.relayError, error: res.error };
      }),
    ensureMacOutput: (cfg) =>
      enqueue(async () => {
        const devs = await rt.inspectMacAudio();
        if (!devs) return { ok: false, error: "coreaudio_unavailable" };
        const loopbackName = cfg.macLoopbackDevice?.trim() || "BlackHole 2ch";
        const target = cfg.outputDevice?.trim();
        if (
          target &&
          target !== "System Default" &&
          !matchesAudioDevice([target], loopbackName) &&
          matchesAudioDevice(devs.outputs, target)
        ) {
          if (matchesAudioDevice([devs.defaultOutput], target)) {
            return { ok: true, selected: devs.defaultOutput };
          }
          const r = await rt.setMacOutput(target);
          return { ok: r.ok, selected: r.selected ?? target, error: r.error };
        }
        await restoreMacOutputFromLoopback(rt, cfg, devs);
        return { ok: false, error: "output_device_not_attached" };
      }),
    listNativeOutputs: rt.inspectMacAudio,
    setNativeOutput: (deviceName) => enqueue(() => rt.setMacOutput(deviceName)),
    getManualOverride: () => rt.state.manualOverride,
    clearManualOverride: () => {
      rt.state.manualOverride = null;
    },
  };
}
