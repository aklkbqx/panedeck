import { dirname, join } from "node:path";
import {
  normalizeAllowedPeerUrl,
  sanitizeWindowsToolsDir,
  type AudioShareConfig,
  type PeerRelayConfig,
  type getAudioPaths,
} from "./config";
import { callPeerRelayAction } from "./ddc";
import {
  matchLocalTcpSockets,
  matchLocalUdpSockets,
  parseNetstatTcp,
  parseNetstatUdp,
  readNetstatSnapshot,
} from "./kvm-config";
import {
  execPlatformQuiet,
  sanitizeTaskOrUnitName,
  type LocalSocketSnapshot,
  type PlatformAdapter,
} from "./platform/types";

export type AudioDirection = "win-to-mac" | "mac-to-win";
export type ExecFn = (
  cmd: string[],
  timeoutMs?: number
) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface MacAudioDevices {
  defaultOutput: string;
  outputs: string[];
  inputs: string[];
}

export const execQuiet = execPlatformQuiet;

/** Strictly validates a launchd/systemd/task label before interpolation into plist paths or launchctl commands. */
export function sanitizeAudioServiceLabel(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed) || trimmed.includes("..")) {
    return fallback;
  }
  return sanitizeTaskOrUnitName(trimmed, fallback);
}

export function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function buildMacSenderSonoBusXml(opts: {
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

export function buildMacReceiverSonoBusXml(opts: {
  outputDevice: string;
  macUdpPort: number;
  userName: string;
}): string {
  const filterState = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<SonoBusAoO>`,
    `  <PARAM id="ingain" value="1.0"/>`,
    `  <PARAM id="dry" value="0.0"/>`,
    `  <PARAM id="wet" value="1.0"/>`,
    `  <PARAM id="defnetbuf" value="0.024"/>`,
    `  <PARAM id="defnetauto" value="1"/>`,
    `  <PARAM id="defsendqual" value="10"/>`,
    `  <PARAM id="sendchannels" value="2"/>`,
    `  <PARAM id="mastsendmute" value="1.0"/>`,
    `  <PARAM id="mastinmute" value="1.0"/>`,
    `  <PARAM id="mastrecvmute" value="0.0"/>`,
    `  <PARAM id="mastmonsolo" value="0.0"/>`,
    `  <PARAM id="metenabled" value="0.0"/>`,
    `  <PARAM id="dynamicresampling" value="1.0"/>`,
    `  <PARAM id="reconnectlast" value="0.0"/>`,
    `  <PARAM id="defPeerLevel" value="1.0"/>`,
    `  <ExtraState UseUdpPort="${opts.macUdpPort}" ChangeQualForAll="1" ChangeRecvQualForAll="1" reconnServLoss="1" lastUsername="${xmlEscape(opts.userName)}"/>`,
    `</SonoBusAoO>`,
  ].join("\n");
  const outName = opts.outputDevice && opts.outputDevice !== "System Default" ? opts.outputDevice : "";
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    ``,
    `<PROPERTIES>`,
    `  <VALUE name="shouldOverrideSampleRate" val="1"/>`,
    `  <VALUE name="shouldCheckForNewVersion" val="0"/>`,
    `  <VALUE name="filterStateXML" val="${xmlEscape(filterState)}"/>`,
    `  <VALUE name="audioSetup">`,
    `    <DEVICESETUP deviceType="CoreAudio"`,
    `                 audioOutputDeviceName="${xmlEscape(outName)}"`,
    `                 audioInputDeviceName=""`,
    `                 audioDeviceRate="48000"`,
    `                 audioDeviceBufferSize="128"`,
    `                 audioDeviceInChans="0"`,
    `                 audioDeviceOutChans="11"/>`,
    `  </VALUE>`,
    `</PROPERTIES>`,
    ``,
  ].join("\n");
}

export function matchesAudioDevice(list: string[], query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return false;
  return list.some((name) => {
    const n = name.trim().toLowerCase();
    if (!n) return false;
    if (n === q || n.includes(q)) return true;
    return n.length >= 6 && q.includes(n);
  });
}

export function resolveAudioRuntimePaths(
  paths: ReturnType<typeof getAudioPaths>,
  cfg: AudioShareConfig,
  pathExists: (path: string) => boolean
) {
  const launchAgentsDir = dirname(paths.aooServerPlist);
  const safeServerLabel = sanitizeAudioServiceLabel(cfg.serverLabel, "");
  const safeReceiverLabel = sanitizeAudioServiceLabel(cfg.receiverLabel, "");
  const labelServerPlist = safeServerLabel ? join(launchAgentsDir, `${safeServerLabel}.plist`) : "";
  const labelReceiverPlist = safeReceiverLabel ? join(launchAgentsDir, `${safeReceiverLabel}.plist`) : "";

  const aooServerPlist =
    labelServerPlist && pathExists(labelServerPlist) ? labelServerPlist : paths.aooServerPlist;
  const receiverPlist =
    labelReceiverPlist && pathExists(labelReceiverPlist) ? labelReceiverPlist : paths.receiverPlist;

  const legacySecret = join(dirname(dirname(dirname(paths.secretFile))), "display-control-audio", "secret");
  const secretFile = pathExists(paths.secretFile)
    ? paths.secretFile
    : pathExists(legacySecret)
      ? legacySecret
      : paths.secretFile;

  const legacySenderSetup = join(dirname(paths.senderSetupFile), "display-audio-sender.sonobus");
  const senderSetupFile = paths.senderSetupFile;

  return { aooServerPlist, receiverPlist, secretFile, senderSetupFile, legacySenderSetup };
}

function matchesRemotePeer(line: string, host: string): boolean {
  if (!host) return false;
  return (
    line.includes(`->${host}:`) ||
    line.includes(`->[${host}]:`) ||
    line.includes(`->[::ffff:${host}]:`)
  );
}

export async function inspectAudioTcpPort(
  exec: ExecFn,
  port: number,
  peerHost: string,
  opts?: {
    useCache?: boolean;
    inspectLocalSockets?: PlatformAdapter["inspectLocalSockets"];
    snapshot?: LocalSocketSnapshot | null;
  }
): Promise<{ listening: boolean; peerEstablished: boolean }> {
  const nativeSnap =
    opts?.snapshot !== undefined
      ? opts.snapshot
      : opts?.inspectLocalSockets
        ? await opts.inspectLocalSockets([port], { useCache: opts.useCache })
        : null;
  if (nativeSnap) return matchLocalTcpSockets(nativeSnap.tcp, port, peerHost);
  const snap = await readNetstatSnapshot(exec, "tcp", opts);
  if (snap !== null) return parseNetstatTcp(snap, port, peerHost);
  const res = await exec(["lsof", "-nP", `-iTCP:${port}`], 2000);
  if (res.code !== 0 || !res.stdout) return { listening: false, peerEstablished: false };
  const cleanHost = peerHost.trim();
  let listening = false;
  let peerEstablished = false;
  for (const line of res.stdout.split("\n")) {
    if (line.includes("(LISTEN)")) listening = true;
    else if (cleanHost && line.includes("(ESTABLISHED)") && matchesRemotePeer(line, cleanHost)) {
      peerEstablished = true;
    }
  }
  return { listening, peerEstablished };
}

export async function isAudioUdpBound(
  exec: ExecFn,
  port: number,
  procHint: string,
  opts?: {
    useCache?: boolean;
    verifyProc?: boolean;
    inspectLocalSockets?: PlatformAdapter["inspectLocalSockets"];
    snapshot?: LocalSocketSnapshot | null;
  }
): Promise<boolean> {
  const nativeSnap =
    opts?.snapshot !== undefined
      ? opts.snapshot
      : opts?.inspectLocalSockets
        ? await opts.inspectLocalSockets([port], { useCache: opts.useCache })
        : null;
  if (nativeSnap) return matchLocalUdpSockets(nativeSnap.udp, port, procHint, opts?.verifyProc);
  const snap = await readNetstatSnapshot(exec, "udp", opts);
  if (snap !== null) {
    if (!parseNetstatUdp(snap, port)) return false;
    if (opts?.verifyProc && procHint.trim()) {
      const lsof = await exec(["lsof", "-nP", `-iUDP:${port}`], 2000);
      if (lsof.code === 0 && lsof.stdout.trim().length > 0) {
        return lsof.stdout.toLowerCase().includes(procHint.trim().toLowerCase());
      }
    }
    return true;
  }
  const res = await exec(["lsof", "-nP", `-iUDP:${port}`], 2000);
  return res.code === 0 && res.stdout.toLowerCase().includes(procHint.trim().toLowerCase());
}

export async function isMacAudioProcessRunning(exec: ExecFn): Promise<boolean> {
  const [sb, aoo] = await Promise.all([
    exec(["pgrep", "-f", "SonoBus.*--headless"], 1500),
    exec(["pgrep", "-f", "aoo-lan-server"], 1500),
  ]);
  return (sb.code === 0 && sb.stdout.length > 0) || (aoo.code === 0 && aoo.stdout.length > 0);
}

export async function runWindowsAudioControl(opts: {
  exec: ExecFn;
  fetchImpl: typeof fetch;
  cfg: AudioShareConfig;
  action: "start" | "stop";
  keepCable?: boolean;
  peerRelay?: PeerRelayConfig;
  forceRestart?: boolean;
  direction?: AudioDirection;
  timeoutMs?: number;
  probeSsh?: () => Promise<boolean>;
}): Promise<{
  ok: boolean;
  via: "windows-relay" | "ssh" | "none";
  relayError?: string;
  restoredMonitor?: boolean;
  error?: string;
}> {
  const { exec, fetchImpl, cfg, action, keepCable = false, peerRelay, forceRestart = false, direction = "win-to-mac", timeoutMs, probeSsh } = opts;
  let relayError: string | undefined;
  if (peerRelay?.enabled && normalizeAllowedPeerUrl(peerRelay.windowsUrl)) {
    const targetDevice =
      cfg.outputDevice && cfg.outputDevice !== "System Default" ? cfg.outputDevice : "";
    const body =
      action === "stop"
        ? { keepCable, ...(targetDevice ? { targetDevice } : {}) }
        : { force: forceRestart, direction, ...(targetDevice ? { targetDevice } : {}) };
    const relayRes = await callPeerRelayAction(peerRelay, `/audio/${action}`, {
      method: "POST",
      body,
      timeoutMs: timeoutMs ?? (direction === "mac-to-win" ? 4500 : 3000),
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

  if (probeSsh && !(await probeSsh())) {
    return {
      ok: false,
      via: "none",
      relayError,
      error: relayError ?? "windows_offline",
    };
  }

  const rawAlias = cfg.windowsSshAlias?.trim() || "windows";
  const alias = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(rawAlias) ? rawAlias : "windows";
  const safeAction = action === "stop" ? "stop" : "start";
  const safeDirection = direction === "mac-to-win" ? "mac-to-win" : "win-to-mac";
  const keepFlag = safeAction === "stop" && keepCable ? " -KeepCable" : "";
  const dirFlag = safeAction === "start" ? ` -Direction ${safeDirection}` : "";
  const rawTarget =
    cfg.outputDevice && cfg.outputDevice !== "System Default" ? cfg.outputDevice.trim() : "";
  const safeTarget =
    rawTarget && !rawTarget.startsWith("-") && /^[A-Za-z0-9 ._()\/-]{1,64}$/.test(rawTarget)
      ? ` -TargetDevice '${rawTarget}'`
      : "";
  const toolsDir = sanitizeWindowsToolsDir(cfg.windowsToolsDir);
  const remoteCmd = `powershell -NoProfile -ExecutionPolicy Bypass -File ${toolsDir}\\audio-control.ps1 -Action ${safeAction}${dirFlag}${safeTarget}${keepFlag}`;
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
}
