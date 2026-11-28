import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import {
  getAudioPaths,
  normalizeAllowedPeerUrl,
  type AudioProvider,
  type AudioShareConfig,
  type PeerRelayConfig,
} from "./config";
import { callPeerRelayAction, HW_WORKER_BIN } from "./ddc";
import { parseNetstatTcp, parseNetstatUdp, probeHostOnline } from "./kvm";
import { createPlatformAdapter, type PlatformAdapter } from "./platform";

export const SONOBUS_BIN = "/Applications/SonoBus.app/Contents/MacOS/SonoBus";

export type AudioState = "streaming" | "waiting-windows" | "stopped";
export type AudioDirection = "win-to-mac" | "mac-to-win";
export type ManualOverride = "on" | "off" | null;

export interface MacAudioDevices {
  defaultOutput: string;
  outputs: string[];
  inputs: string[];
}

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

async function execQuiet(
  cmd: string[],
  timeoutMs = 8000
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already exited
      }
    }, timeoutMs);
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    return { code, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    return {
      code: 127,
      stdout: "",
      stderr: err instanceof Error ? err.message : "spawn_failed",
    };
  }
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildMacSenderSonoBusXml(opts: {
  loopbackDevice: string;
  macUdpPort: number;
  userName: string;
}): string {
  const filterState = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<SonoBusAoO>`,
    `  <PARAM id="ingain" value="1.0"/>`,
    `  <PARAM id="dry" value="0.0"/>`,
    `  <PARAM id="wet" value="0.0"/>`,
    `  <PARAM id="defnetbuf" value="0.016"/>`,
    `  <PARAM id="defnetauto" value="1"/>`,
    `  <PARAM id="defsendqual" value="10"/>`,
    `  <PARAM id="sendchannels" value="2"/>`,
    `  <PARAM id="mastsendmute" value="0.0"/>`,
    `  <PARAM id="mastinmute" value="0.0"/>`,
    `  <PARAM id="mastrecvmute" value="1.0"/>`,
    `  <PARAM id="mastmonsolo" value="0.0"/>`,
    `  <PARAM id="metenabled" value="0.0"/>`,
    `  <PARAM id="dynamicresampling" value="1.0"/>`,
    `  <PARAM id="reconnectlast" value="0.0"/>`,
    `  <PARAM id="defPeerLevel" value="0.0"/>`,
    `  <ExtraState UseUdpPort="${opts.macUdpPort}" ChangeQualForAll="1" ChangeRecvQualForAll="1" reconnServLoss="1" lastUsername="${xmlEscape(opts.userName)}"/>`,
    `</SonoBusAoO>`,
  ].join("\n");
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    ``,
    `<PROPERTIES>`,
    `  <VALUE name="shouldOverrideSampleRate" val="1"/>`,
    `  <VALUE name="shouldCheckForNewVersion" val="0"/>`,
    `  <VALUE name="filterStateXML" val="${xmlEscape(filterState)}"/>`,
    `  <VALUE name="audioSetup">`,
    `    <DEVICESETUP deviceType="CoreAudio"`,
    `                 audioOutputDeviceName=""`,
    `                 audioInputDeviceName="${xmlEscape(opts.loopbackDevice)}"`,
    `                 audioDeviceRate="48000"`,
    `                 audioDeviceBufferSize="256"`,
    `                 audioDeviceInChans="11"`,
    `                 audioDeviceOutChans="0"/>`,
    `  </VALUE>`,
    `</PROPERTIES>`,
    ``,
  ].join("\n");
}

function matchesAudioDevice(list: string[], query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return false;
  return list.some((name) => {
    const n = name.trim().toLowerCase();
    return n === q || n.includes(q) || q.includes(n);
  });
}

export function createAudioController(opts?: {
  paths?: ReturnType<typeof getAudioPaths>;
  sonoBusBin?: string;
  platformAdapter?: PlatformAdapter;
  exec?: (
    cmd: string[],
    timeoutMs?: number
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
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
  const paths = opts?.paths ?? getAudioPaths();
  const sonoBusBin = opts?.sonoBusBin ?? SONOBUS_BIN;
  const exec = opts?.exec ?? execQuiet;
  const probeHost = opts?.probeHost ?? probeHostOnline;
  const pathExists = opts?.exists ?? existsSync;
  const waitMs = opts?.sleepMs ?? ((ms: number) => Bun.sleep(ms));
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const platform = opts?.platformAdapter ?? createPlatformAdapter();
  const useCustomExecOrExists = Boolean(opts?.exec || opts?.exists);
  const writeTextFile =
    opts?.writeTextFile ??
    ((filePath: string, content: string) => {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, content, "utf8");
    });
  const readTextFile =
    opts?.readTextFile ??
    ((filePath: string) => {
      try {
        return readFileSync(filePath, "utf8");
      } catch {
        return null;
      }
    });
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;

  let manualOverride: ManualOverride = null;
  let activeDirection: AudioDirection | null = null;
  let savedMacOutput: string | null = null;
  let lastEvent: string | null = null;
  let lastChangedAt: string | null = null;

  const resolveMacAudioBin = (): string | null => {
    if (process.platform !== "darwin") return null;
    if (pathExists(HW_WORKER_BIN)) return HW_WORKER_BIN;
    return null;
  };

  const inspectMacAudio =
    opts?.inspectMacAudio ??
    (async (): Promise<MacAudioDevices | null> => {
      if (!useCustomExecOrExists) {
        return platform.inspectAudioDevices();
      }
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
        if (!parsed.ok || !Array.isArray(parsed.outputs) || !Array.isArray(parsed.inputs)) {
          return null;
        }
        return {
          defaultOutput: typeof parsed.defaultOutput === "string" ? parsed.defaultOutput : "",
          outputs: parsed.outputs,
          inputs: parsed.inputs,
        };
      } catch {
        return null;
      }
    });

  const setMacOutput =
    opts?.setMacOutput ??
    (async (
      deviceName: string
    ): Promise<{ ok: boolean; previous?: string; selected?: string; error?: string }> => {
      if (!useCustomExecOrExists) {
        return platform.setDefaultAudioOutput(deviceName);
      }
      const bin = resolveMacAudioBin();
      if (!bin) {
        return { ok: false, error: "coreaudio_unavailable" };
      }
      const res = await exec([bin, "audio-set-output", deviceName], 2500);
      if (!res.stdout) return { ok: false, error: res.stderr || "coreaudio_set_failed" };
      try {
        return JSON.parse(res.stdout) as {
          ok: boolean;
          previous?: string;
          selected?: string;
          error?: string;
        };
      } catch {
        return { ok: false, error: "invalid_coreaudio_json" };
      }
    });

  const readPersistedRole = (): AudioDirection | null => {
    if (activeDirection) return activeDirection;
    const raw = readTextFile(paths.roleFile)?.trim();
    if (raw === "sender") return "mac-to-win";
    if (raw === "receiver") return "win-to-mac";
    return null;
  };

  const restoreMacOutputFromLoopback = async (
    cfg: AudioShareConfig,
    macDevs?: MacAudioDevices | null
  ): Promise<void> => {
    const loopbackName = cfg.macLoopbackDevice?.trim() || "BlackHole 2ch";
    const devs = macDevs ?? (await inspectMacAudio());
    if (!devs) return;
    const onLoopback = matchesAudioDevice([devs.defaultOutput], loopbackName);
    if (!onLoopback) return;
    const candidates = [
      cfg.outputDevice && cfg.outputDevice !== "System Default" ? cfg.outputDevice : "",
      savedMacOutput ?? "",
      ...devs.outputs.filter((d) => !matchesAudioDevice([d], loopbackName)),
    ].filter(Boolean);
    for (const candidate of candidates) {
      if (matchesAudioDevice(devs.outputs, candidate)) {
        const r = await setMacOutput(candidate);
        if (r.ok) return;
      }
    }
  };

  const domain = () => `gui/${uid}`;
  const serviceTarget = (label: string) => `gui/${uid}/${label}`;

  const matchesRemotePeer = (line: string, host: string): boolean => {
    if (!host) return false;
    return (
      line.includes(`->${host}:`) ||
      line.includes(`->[${host}]:`) ||
      line.includes(`->[::ffff:${host}]:`)
    );
  };

  const inspectTcpPort = async (
    port: number,
    peerHost: string
  ): Promise<{ listening: boolean; peerEstablished: boolean }> => {
    const ns = await exec(["netstat", "-an", "-p", "tcp"], 2000);
    if (ns.code === 0 && ns.stdout) {
      return parseNetstatTcp(ns.stdout, port, peerHost);
    }
    const ssRes = await exec(["ss", "-Htan"], 2000);
    if (ssRes.code === 0 && ssRes.stdout) {
      return parseNetstatTcp(ssRes.stdout, port, peerHost);
    }
    const res = await exec(["lsof", "-nP", `-iTCP:${port}`], 2000);
    if (res.code !== 0 || !res.stdout) {
      return { listening: false, peerEstablished: false };
    }
    const cleanHost = peerHost.trim();
    let listening = false;
    let peerEstablished = false;
    for (const line of res.stdout.split("\n")) {
      if (line.includes("(LISTEN)")) {
        listening = true;
      } else if (cleanHost && line.includes("(ESTABLISHED)") && matchesRemotePeer(line, cleanHost)) {
        peerEstablished = true;
      }
    }
    return { listening, peerEstablished };
  };

  const isTcpListening = async (port: number): Promise<boolean> => {
    const res = await inspectTcpPort(port, "");
    return res.listening;
  };

  const isUdpBound = async (port: number, procHint: string): Promise<boolean> => {
    const ns = await exec(["netstat", "-an", "-p", "udp"], 2000);
    if (ns.code === 0 && ns.stdout) {
      return parseNetstatUdp(ns.stdout, port);
    }
    const ssRes = await exec(["ss", "-Huan"], 2000);
    if (ssRes.code === 0 && ssRes.stdout) {
      return parseNetstatUdp(ssRes.stdout, port);
    }
    const res = await exec(["lsof", "-nP", `-iUDP:${port}`], 2000);
    return res.code === 0 && res.stdout.toLowerCase().includes(procHint.toLowerCase());
  };

  const isMacAudioProcessRunning = async (): Promise<boolean> => {
    const [sb, aoo] = await Promise.all([
      exec(["pgrep", "-f", "SonoBus.*--headless"], 1500),
      exec(["pgrep", "-f", "aoo-lan-server"], 1500),
    ]);
    return (sb.code === 0 && sb.stdout.length > 0) || (aoo.code === 0 && aoo.stdout.length > 0);
  };

  const isPeerEstablished = async (port: number, peerIp: string): Promise<boolean> => {
    if (!peerIp.trim()) return false;
    const res = await inspectTcpPort(port, peerIp);
    return res.peerEstablished;
  };

  const isInstalled = (): boolean =>
    pathExists(sonoBusBin) &&
    pathExists(paths.aooServerBin) &&
    pathExists(paths.aooServerPlist) &&
    pathExists(paths.receiverPlist) &&
    pathExists(paths.secretFile);

  const probeWindows = async (cfg: AudioShareConfig): Promise<boolean> => {
    const host = cfg.windowsHost?.trim();
    if (!host) return false;
    /* Fast <220ms passive TCP probe sharing 2s cache — NEVER triggers Wake-on-LAN */
    return probeHost(host, [22], 220);
  };

  const runWindowsAudioControl = async (
    cfg: AudioShareConfig,
    action: "start" | "stop",
    keepCable = false,
    peerRelay?: PeerRelayConfig,
    forceRestart = false,
    direction: AudioDirection = "win-to-mac"
  ): Promise<{
    ok: boolean;
    via: "windows-relay" | "ssh";
    relayError?: string;
    restoredMonitor?: boolean;
    error?: string;
  }> => {
    let relayError: string | undefined;
    if (peerRelay?.enabled && normalizeAllowedPeerUrl(peerRelay.windowsUrl)) {
      const targetDevice =
        cfg.outputDevice && cfg.outputDevice !== "System Default" ? cfg.outputDevice : "";
      const body =
        action === "stop"
          ? { keepCable, ...(targetDevice ? { targetDevice } : {}) }
          : {
              force: forceRestart,
              direction,
              ...(targetDevice ? { targetDevice } : {}),
            };
      const relayRes = await callPeerRelayAction(peerRelay, `/audio/${action}`, {
        method: "POST",
        body,
        timeoutMs: direction === "mac-to-win" ? 4500 : 3000,
        fetchImpl,
      });
      if (relayRes.ok) {
        return {
          ok: true,
          via: "windows-relay",
          restoredMonitor: Boolean(relayRes.data?.restoredMonitor),
        };
      }
      relayError = relayRes.error ?? `relay_http_${relayRes.status}`;
    }

    const rawAlias = cfg.windowsSshAlias?.trim() || "windows";
    const alias = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(rawAlias) ? rawAlias : "windows";
    const keepFlag = action === "stop" && keepCable ? " -KeepCable" : "";
    const dirFlag = action === "start" ? ` -Direction ${direction}` : "";
    const toolsDir = cfg.windowsToolsDir || "C:\\Tools\\panedeck";
    const remoteCmd = `powershell -NoProfile -ExecutionPolicy Bypass -File ${toolsDir}\\audio-control.ps1 -Action ${action}${dirFlag}${keepFlag}`;
    const res = await exec(
      [
        "ssh",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=3",
        "-o",
        "ServerAliveInterval=2",
        "--",
        alias,
        remoteCmd,
      ],
      9000
    );
    return {
      ok: res.code === 0,
      via: "ssh",
      relayError,
      error: res.code === 0 ? undefined : res.stderr || res.stdout || "windows_audio_ssh_failed",
    };
  };

  const getStatus = async (cfg: AudioShareConfig): Promise<AudioStatus> => {
    const [tcp, macReceiverRunning, windowsReachable, macDevs] = await Promise.all([
      inspectTcpPort(cfg.serverPort, cfg.windowsHost),
      isUdpBound(cfg.macUdpPort, "sonobus"),
      probeWindows(cfg),
      inspectMacAudio(),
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
      ? matchesAudioDevice(macDevs.outputs, loopbackName) &&
        matchesAudioDevice(macDevs.inputs, loopbackName)
      : undefined;
    const outputDeviceOnMac = macDevs
      ? cfg.outputDevice === "System Default"
        ? true
        : matchesAudioDevice(macDevs.outputs, cfg.outputDevice)
      : undefined;
    const resolvedDir: AudioDirection | null = active ? (readPersistedRole() ?? "win-to-mac") : null;

    return {
      installed: isInstalled(),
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
      manualOverride,
      autoManageWithMode: cfg.autoManageWithMode,
      audioOnWindowsMode: cfg.audioOnWindowsMode,
      restoreMonitorAudioOnOff: cfg.restoreMonitorAudioOnOff,
      lastEvent,
      lastChangedAt,
    };
  };

  const ensureLaunchAgentRunning = async (label: string, plistPath: string): Promise<boolean> => {
    const check = await exec(["launchctl", "print", serviceTarget(label)], 2500);
    if (check.code !== 0) {
      const boot = await exec(["launchctl", "bootstrap", domain(), plistPath], 3000);
      if (boot.code !== 0 && !/already|exists/i.test(boot.stderr)) {
        return false;
      }
    }
    const kick = await exec(["launchctl", "kickstart", "-k", serviceTarget(label)], 3000);
    return kick.code === 0;
  };

  const start = async (
    cfg: AudioShareConfig,
    startOpts?: {
      manual?: boolean;
      direction?: AudioDirection | "auto";
      peerRelay?: PeerRelayConfig;
    }
  ): Promise<AudioActionResult> => {
    manualOverride = startOpts?.manual ? "on" : null;

    if (!isInstalled()) {
      return {
        ok: false,
        active: false,
        state: "stopped",
        error: "audio_bridge_not_installed",
      };
    }

    const [tcpInitial, macUpInitial, macDevs] = await Promise.all([
      inspectTcpPort(cfg.serverPort, cfg.windowsHost),
      isUdpBound(cfg.macUdpPort, "sonobus"),
      inspectMacAudio(),
    ]);
    const aooUp = tcpInitial.listening;
    const macUp = macUpInitial;

    /* Resolve direction: if configured outputDevice (e.g. USB DAC) migrated off Mac to Peer, flip to mac-to-win */
    let resolvedDirection: AudioDirection = "win-to-mac";
    if (startOpts?.direction === "mac-to-win" || startOpts?.direction === "win-to-mac") {
      resolvedDirection = startOpts.direction;
    } else if (
      macDevs &&
      cfg.outputDevice &&
      cfg.outputDevice !== "System Default" &&
      !matchesAudioDevice(macDevs.outputs, cfg.outputDevice)
    ) {
      resolvedDirection = "mac-to-win";
    }

    const currentRole = readPersistedRole() ?? "win-to-mac";
    const directionChanged = macUp && currentRole !== resolvedDirection;

    /* Fast path for automatic mode switches: skip redundant SSH/kickstart ONLY when direction matches too */
    if (
      startOpts?.manual !== true &&
      !directionChanged &&
      aooUp &&
      macUp &&
      tcpInitial.peerEstablished
    ) {
      activeDirection = resolvedDirection;
      return {
        ok: true,
        active: true,
        state: "streaming",
        direction: resolvedDirection,
        windowsSynced: true,
        windowsVia: "none",
      };
    }

    const loopbackName = cfg.macLoopbackDevice?.trim() || "BlackHole 2ch";
    if (resolvedDirection === "mac-to-win") {
      const hasLoopback =
        macDevs !== null &&
        matchesAudioDevice(macDevs.outputs, loopbackName) &&
        matchesAudioDevice(macDevs.inputs, loopbackName);
      if (!hasLoopback) {
        /* Never strand Windows on silent CABLE Input if Mac loopback isn't installed yet */
        if (await probeWindows(cfg)) {
          await runWindowsAudioControl(cfg, "stop", false, startOpts?.peerRelay);
        }
        lastChangedAt = new Date().toISOString();
        lastEvent = `Install ${loopbackName} on Primary Host to stream Mac -> Windows audio`;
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
        savedMacOutput = macDevs.defaultOutput;
      }
      await setMacOutput(loopbackName);
      try {
        writeTextFile(
          paths.senderSetupFile,
          buildMacSenderSonoBusXml({
            loopbackDevice: loopbackName,
            macUdpPort: cfg.macUdpPort,
            userName: hostname().replace(/\.local$/i, "") || "primary-host",
          })
        );
        writeTextFile(paths.roleFile, "sender\n");
      } catch {
        // ignore write errors in read-only test sandboxes
      }
    } else {
      await restoreMacOutputFromLoopback(cfg, macDevs);
      try {
        writeTextFile(paths.roleFile, "receiver\n");
      } catch {
        // ignore write errors in read-only test sandboxes
      }
    }

    if (!aooUp) {
      await ensureLaunchAgentRunning(cfg.serverLabel, paths.aooServerPlist);
      let aooReady = false;
      for (let i = 0; i < 12; i++) {
        if (await isTcpListening(cfg.serverPort)) {
          aooReady = true;
          break;
        }
        await waitMs(150);
      }
      if (aooReady) {
        await waitMs(250);
      }
    }

    if (!macUp || directionChanged || resolvedDirection === "mac-to-win") {
      await ensureLaunchAgentRunning(cfg.receiverLabel, paths.receiverPlist);
      for (let i = 0; i < 16; i++) {
        if (await isUdpBound(cfg.macUdpPort, "sonobus")) break;
        await waitMs(200);
      }
    }

    /* Passive TCP check avoids accidentally firing Wake-on-LAN during start */
    let windowsSynced = false;
    let windowsVia: "windows-relay" | "ssh" | "none" = "none";
    let relayError: string | undefined;
    const winOnline = await probeWindows(cfg);
    if (winOnline) {
      const winRes = await runWindowsAudioControl(
        cfg,
        "start",
        false,
        startOpts?.peerRelay,
        Boolean(startOpts?.manual) || directionChanged || resolvedDirection === "mac-to-win",
        resolvedDirection
      );
      windowsSynced = winRes.ok;
      windowsVia = winRes.via;
      relayError = winRes.relayError;
      if (winRes.ok) {
        for (let i = 0; i < 12; i++) {
          if (await isPeerEstablished(cfg.serverPort, cfg.windowsHost)) break;
          await waitMs(250);
        }
      }
    }

    activeDirection = resolvedDirection;
    const st = await getStatus(cfg);
    lastChangedAt = new Date().toISOString();
    lastEvent =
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
  };

  const stop = async (
    cfg: AudioShareConfig,
    stopOpts?: { manual?: boolean; restoreMonitorAudio?: boolean; peerRelay?: PeerRelayConfig }
  ): Promise<AudioActionResult> => {
    manualOverride = stopOpts?.manual ? "off" : null;
    const restoreMonitor = stopOpts?.restoreMonitorAudio ?? cfg.restoreMonitorAudioOnOff;

    /* Always ensure Mac default output is never left stranded on silent loopback */
    await restoreMacOutputFromLoopback(cfg);

    /* Fast path for automatic mode switches: if audio server + receiver + processes are all stopped locally,
       skip slow SSH + sleeps, but still stop peer side via fast Relay HTTP if Peer Relay is enabled */
    if (stopOpts?.manual !== true) {
      const [aooUp, macUp, procUp] = await Promise.all([
        isTcpListening(cfg.serverPort),
        isUdpBound(cfg.macUdpPort, "sonobus"),
        isMacAudioProcessRunning(),
      ]);
      if (!aooUp && !macUp && !procUp) {
        activeDirection = null;
        if (
          stopOpts?.peerRelay?.enabled &&
          normalizeAllowedPeerUrl(stopOpts.peerRelay.windowsUrl) &&
          (await probeWindows(cfg))
        ) {
          const targetDevice =
            cfg.outputDevice && cfg.outputDevice !== "System Default" ? cfg.outputDevice : "";
          const relayRes = await callPeerRelayAction(stopOpts.peerRelay, "/audio/stop", {
            method: "POST",
            body: {
              keepCable: !restoreMonitor,
              ...(targetDevice ? { targetDevice } : {}),
            },
            timeoutMs: 2500,
            fetchImpl,
          });
          return {
            ok: true,
            active: false,
            state: "stopped",
            windowsSynced: relayRes.ok,
            windowsVia: relayRes.ok ? "windows-relay" : "none",
            ...(relayRes.ok ? {} : { relayError: relayRes.error }),
            windowsRestoredMonitor:
              relayRes.ok && Boolean(relayRes.data?.restoredMonitor) && restoreMonitor,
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

    /* Passive check avoids accidentally waking peer via WOL during stop */
    let windowsSynced = false;
    let windowsVia: "windows-relay" | "ssh" | "none" = "none";
    let relayError: string | undefined;
    const winOnline = await probeWindows(cfg);
    if (winOnline) {
      const winRes = await runWindowsAudioControl(
        cfg,
        "stop",
        !restoreMonitor,
        stopOpts?.peerRelay
      );
      windowsSynced = winRes.ok;
      windowsVia = winRes.via;
      relayError = winRes.relayError;
    }

    await Promise.all([
      exec(["launchctl", "kill", "SIGTERM", serviceTarget(cfg.receiverLabel)], 2500),
      exec(["launchctl", "kill", "SIGTERM", serviceTarget(cfg.serverLabel)], 2500),
    ]);
    await waitMs(240);

    const [udpStillUp, pgrepSb] = await Promise.all([
      isUdpBound(cfg.macUdpPort, "sonobus"),
      exec(["pgrep", "-f", "SonoBus.*--headless"], 1500),
    ]);
    if (udpStillUp || (pgrepSb.code === 0 && pgrepSb.stdout.length > 0)) {
      await exec(["launchctl", "bootout", serviceTarget(cfg.receiverLabel)], 2500);
      await exec(["pkill", "-TERM", "-f", "SonoBus.*--headless"], 2000);
    }
    const [tcpStillUp, pgrepAoo] = await Promise.all([
      isTcpListening(cfg.serverPort),
      exec(["pgrep", "-f", "aoo-lan-server"], 1500),
    ]);
    if (tcpStillUp || (pgrepAoo.code === 0 && pgrepAoo.stdout.length > 0)) {
      await exec(["launchctl", "bootout", serviceTarget(cfg.serverLabel)], 2500);
      await exec(["pkill", "-TERM", "-f", "aoo-lan-server"], 2000);
    }
    await waitMs(160);

    activeDirection = null;
    try {
      writeTextFile(paths.roleFile, "receiver\n");
    } catch {
      // ignore
    }
    await restoreMacOutputFromLoopback(cfg);

    const st = await getStatus(cfg);
    lastChangedAt = new Date().toISOString();
    lastEvent = st.active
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
  };

  const syncWindowsOnly = async (cfg: AudioShareConfig, peerRelay?: PeerRelayConfig) => {
    const winOnline = await probeWindows(cfg);
    if (!winOnline) return { ok: false, synced: false, via: "none" as const, error: "windows_offline" };
    const res = await runWindowsAudioControl(cfg, "start", false, peerRelay);
    if (res.ok) {
      lastChangedAt = new Date().toISOString();
      lastEvent = "Peer online — synced 48 kHz PCM audio";
    }
    return {
      ok: res.ok,
      synced: res.ok,
      via: res.via,
      relayError: res.relayError,
      error: res.error,
    };
  };

  const ensureMacOutput = async (
    cfg: AudioShareConfig
  ): Promise<{ ok: boolean; selected?: string; error?: string }> => {
    const devs = await inspectMacAudio();
    if (!devs) {
      return { ok: false, error: "coreaudio_unavailable" };
    }
    const target = cfg.outputDevice?.trim();
    if (target && target !== "System Default" && matchesAudioDevice(devs.outputs, target)) {
      if (matchesAudioDevice([devs.defaultOutput], target)) {
        return { ok: true, selected: devs.defaultOutput };
      }
      const r = await setMacOutput(target);
      return { ok: r.ok, selected: r.selected ?? target, error: r.error };
    }
    await restoreMacOutputFromLoopback(cfg, devs);
    return { ok: false, error: "output_device_not_attached" };
  };

  return {
    getStatus,
    start,
    stop,
    syncWindowsOnly,
    ensureMacOutput,
    listNativeOutputs: inspectMacAudio,
    setNativeOutput: setMacOutput,
    getManualOverride: () => manualOverride,
    clearManualOverride: () => {
      manualOverride = null;
    },
  };
}
