import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import {
  buildMacSenderSonoBusXml,
  execQuiet,
  inspectAudioTcpPort,
  isAudioUdpBound,
  isMacAudioProcessRunning,
  matchesAudioDevice,
  resolveAudioRuntimePaths,
  runWindowsAudioControl,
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
  getStatus(cfg: AudioShareConfig): Promise<AudioStatus>;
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
  if (!host) return false;
  return rt.probeHost(host, [22], 220);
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
  const candidates = [
    cfg.outputDevice && cfg.outputDevice !== "System Default" ? cfg.outputDevice : "",
    rt.state.savedMacOutput ?? "",
    ...devs.outputs.filter((d) => !matchesAudioDevice([d], loopbackName)),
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
  plistPath: string
): Promise<boolean> {
  const target = `gui/${rt.uid}/${label}`;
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
  opts?: { fresh?: boolean }
): Promise<AudioStatus> {
  const useCache = !opts?.fresh;
  const [tcp, macReceiverRunning, windowsReachable, macDevs] = await Promise.all([
    inspectAudioTcpPort(rt.exec, cfg.serverPort, cfg.windowsHost, { useCache }),
    isAudioUdpBound(rt.exec, cfg.macUdpPort, "sonobus", { useCache }),
    probeAudioWindows(rt, cfg),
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
  if (
    macDevs &&
    cfg.outputDevice &&
    cfg.outputDevice !== "System Default" &&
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
  peerRelay?: PeerRelayConfig
): Promise<AudioActionResult | null> {
  const loopbackName = cfg.macLoopbackDevice?.trim() || "BlackHole 2ch";
  if (resolvedDirection !== "mac-to-win") {
    await restoreMacOutputFromLoopback(rt, cfg, macDevs);
    try {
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
  try {
    rt.writeTextFile(
      senderSetupFile,
      buildMacSenderSonoBusXml({
        loopbackDevice: loopbackName,
        macUdpPort: cfg.macUdpPort,
        userName: hostname().replace(/\.local$/i, "") || "primary-host",
      })
    );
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
  rt.state.manualOverride = startOpts?.manual ? "on" : null;
  if (!isAudioInstalled(rt, cfg)) {
    return { ok: false, active: false, state: "stopped", error: "audio_bridge_not_installed" };
  }

  const effectiveHost = resolvePeerHostFromConfig(cfg.windowsHost, startOpts?.peerRelay);
  const resolvedPaths = resolveAudioRuntimePaths(rt.paths, cfg, rt.pathExists);
  const [tcpInitial, macUp, macDevs] = await Promise.all([
    inspectAudioTcpPort(rt.exec, cfg.serverPort, effectiveHost),
    isAudioUdpBound(rt.exec, cfg.macUdpPort, "sonobus"),
    rt.inspectMacAudio(),
  ]);
  const aooUp = tcpInitial.listening;
  const resolvedDirection = resolveDirection(cfg, macDevs, startOpts?.direction);
  const directionChanged = macUp && (readPersistedRole(rt) ?? "win-to-mac") !== resolvedDirection;

  if (startOpts?.manual !== true && !directionChanged && aooUp && macUp && tcpInitial.peerEstablished) {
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
    startOpts?.peerRelay
  );
  if (prepErr) return prepErr;

  if (!aooUp) {
    await ensureLaunchAgentRunning(rt, cfg.serverLabel, resolvedPaths.aooServerPlist);
    let aooReady = false;
    for (let i = 0; i < 12; i++) {
      if ((await inspectAudioTcpPort(rt.exec, cfg.serverPort, "")).listening) {
        aooReady = true;
        break;
      }
      await rt.waitMs(150);
    }
    if (aooReady) await rt.waitMs(250);
  }

  if (!macUp || directionChanged || resolvedDirection === "mac-to-win") {
    await ensureLaunchAgentRunning(rt, cfg.receiverLabel, resolvedPaths.receiverPlist);
    for (let i = 0; i < 16; i++) {
      if (await isAudioUdpBound(rt.exec, cfg.macUdpPort, "sonobus")) break;
      await rt.waitMs(200);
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
        if ((await inspectAudioTcpPort(rt.exec, cfg.serverPort, effectiveHost)).peerEstablished) break;
        await rt.waitMs(250);
      }
    }
  }

  invalidateNetstatSnapshotCache(rt.exec);
  rt.state.activeDirection = resolvedDirection;
  const st = await getAudioStatus(rt, cfg, { fresh: true });
  if (!st.active && resolvedDirection === "mac-to-win") {
    // Prevent leaving macOS muted on BlackHole loopback when bridge startup failed.
    await restoreMacOutputFromLoopback(rt, cfg);
    rt.state.activeDirection = null;
  }
  rt.state.lastChangedAt = new Date().toISOString();
  rt.state.lastEvent =
    st.state === "streaming"
      ? resolvedDirection === "mac-to-win"
        ? `LAN Audio 48 kHz PCM streaming (Mac -> Windows ${cfg.outputDevice})`
        : `LAN Audio 48 kHz PCM streaming (Windows -> Mac ${cfg.outputDevice})`
      : st.active
        ? "Audio bridge started (waiting for peer connection)"
        : "Failed to start LAN audio bridge";

  return {
    ok: st.active,
    active: st.active,
    state: st.state,
    direction: resolvedDirection,
    windowsSynced,
    windowsVia,
    relayError,
    error: st.active ? undefined : "audio_receiver_failed_to_start",
  };
}

async function stopAudioBridge(
  rt: AudioRuntimeCtx,
  cfg: AudioShareConfig,
  stopOpts?: { manual?: boolean; restoreMonitorAudio?: boolean; peerRelay?: PeerRelayConfig }
): Promise<AudioActionResult> {
  rt.state.manualOverride = stopOpts?.manual ? "off" : null;
  const restoreMonitor = stopOpts?.restoreMonitorAudio ?? cfg.restoreMonitorAudioOnOff;
  await restoreMacOutputFromLoopback(rt, cfg);

  if (stopOpts?.manual !== true) {
    const [aooTcp, macUp, procUp] = await Promise.all([
      inspectAudioTcpPort(rt.exec, cfg.serverPort, ""),
      isAudioUdpBound(rt.exec, cfg.macUdpPort, "sonobus"),
      isMacAudioProcessRunning(rt.exec),
    ]);
    if (!aooTcp.listening && !macUp && !procUp) {
      rt.state.activeDirection = null;
      if (hasEnabledPeerRelay(stopOpts?.peerRelay) && stopOpts?.peerRelay) {
        const targetDevice =
          cfg.outputDevice && cfg.outputDevice !== "System Default" ? cfg.outputDevice : "";
        const relayRes = await callPeerRelayAction(stopOpts.peerRelay, "/audio/stop", {
          method: "POST",
          body: { keepCable: !restoreMonitor, ...(targetDevice ? { targetDevice } : {}) },
          timeoutMs: 2500,
          fetchImpl: rt.fetchImpl,
        });
        return {
          ok: true,
          active: false,
          state: "stopped",
          windowsSynced: relayRes.ok,
          windowsVia: relayRes.ok ? "windows-relay" : "none",
          ...(relayRes.ok ? {} : { relayError: relayRes.error }),
          windowsRestoredMonitor: relayRes.ok && Boolean(relayRes.data?.restoredMonitor) && restoreMonitor,
        };
      }
      return {
        ok: true,
        active: false,
        state: "stopped",
        windowsSynced: false,
        windowsVia: "none",
        windowsRestoredMonitor: false,
      };
    }
  }

  let windowsSynced = false;
  let windowsVia: "windows-relay" | "ssh" | "none" = "none";
  let relayError: string | undefined;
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
  }

  const svc = (label: string) => `gui/${rt.uid}/${label}`;
  await Promise.all([
    rt.exec(["launchctl", "kill", "SIGTERM", svc(cfg.receiverLabel)], 2500),
    rt.exec(["launchctl", "kill", "SIGTERM", svc(cfg.serverLabel)], 2500),
  ]);
  await rt.waitMs(240);

  const [udpStillUp, pgrepSb] = await Promise.all([
    isAudioUdpBound(rt.exec, cfg.macUdpPort, "sonobus"),
    rt.exec(["pgrep", "-f", "SonoBus.*--headless"], 1500),
  ]);
  if (udpStillUp || (pgrepSb.code === 0 && pgrepSb.stdout.length > 0)) {
    await rt.exec(["launchctl", "bootout", svc(cfg.receiverLabel)], 2500);
    await rt.exec(["pkill", "-TERM", "-f", "SonoBus.*--headless"], 2000);
  }
  const [tcpStillUp, pgrepAoo] = await Promise.all([
    inspectAudioTcpPort(rt.exec, cfg.serverPort, ""),
    rt.exec(["pgrep", "-f", "aoo-lan-server"], 1500),
  ]);
  if (tcpStillUp.listening || (pgrepAoo.code === 0 && pgrepAoo.stdout.length > 0)) {
    await rt.exec(["launchctl", "bootout", svc(cfg.serverLabel)], 2500);
    await rt.exec(["pkill", "-TERM", "-f", "aoo-lan-server"], 2000);
  }
  await rt.waitMs(160);

  rt.state.activeDirection = null;
  try {
    rt.writeTextFile(rt.paths.roleFile, "receiver\n");
  } catch {
    // ignore
  }
  await restoreMacOutputFromLoopback(rt, cfg);

  invalidateNetstatSnapshotCache(rt.exec);
  const st = await getAudioStatus(rt, cfg, { fresh: true });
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
    windowsRestoredMonitor: windowsSynced && restoreMonitor,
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
  const exec = opts?.exec ?? execQuiet;
  const pathExists = opts?.exists ?? existsSync;
  const platform = opts?.platformAdapter ?? createPlatformAdapter();
  const coreAudio = createCoreAudioAdapters(platform, exec, pathExists, Boolean(opts?.exec || opts?.exists));

  const rt: AudioRuntimeCtx = {
    paths: opts?.paths ?? getAudioPaths(),
    sonoBusBin: opts?.sonoBusBin ?? SONOBUS_BIN,
    exec,
    probeHost: opts?.probeHost ?? probeHostOnline,
    pathExists,
    waitMs: opts?.sleepMs ?? ((ms: number) => Bun.sleep(ms)),
    fetchImpl: opts?.fetchImpl ?? fetch,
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
    getStatus: (cfg) => getAudioStatus(rt, cfg),
    start: (cfg, startOpts) => startAudioBridge(rt, cfg, startOpts),
    stop: (cfg, stopOpts) => stopAudioBridge(rt, cfg, stopOpts),
    async syncWindowsOnly(cfg, peerRelay) {
      if (!hasEnabledPeerRelay(peerRelay) && !(await probeAudioWindows(rt, cfg, peerRelay))) {
        return { ok: false, synced: false, via: "none" as const, error: "windows_offline" };
      }
      const res = await runWindowsAudioControl({
        exec: rt.exec,
        fetchImpl: rt.fetchImpl,
        cfg,
        action: "start",
        peerRelay,
        probeSsh: () => probeAudioWindows(rt, cfg, peerRelay),
      });
      if (res.ok) {
        rt.state.lastChangedAt = new Date().toISOString();
        rt.state.lastEvent = "Peer online — synced 48 kHz PCM audio";
      }
      return { ok: res.ok, synced: res.ok, via: res.via, relayError: res.relayError, error: res.error };
    },
    async ensureMacOutput(cfg) {
      const devs = await rt.inspectMacAudio();
      if (!devs) return { ok: false, error: "coreaudio_unavailable" };
      const target = cfg.outputDevice?.trim();
      if (target && target !== "System Default" && matchesAudioDevice(devs.outputs, target)) {
        if (matchesAudioDevice([devs.defaultOutput], target)) {
          return { ok: true, selected: devs.defaultOutput };
        }
        const r = await rt.setMacOutput(target);
        return { ok: r.ok, selected: r.selected ?? target, error: r.error };
      }
      await restoreMacOutputFromLoopback(rt, cfg, devs);
      return { ok: false, error: "output_device_not_attached" };
    },
    listNativeOutputs: rt.inspectMacAudio,
    setNativeOutput: rt.setMacOutput,
    getManualOverride: () => rt.state.manualOverride,
    clearManualOverride: () => {
      rt.state.manualOverride = null;
    },
  };
}
