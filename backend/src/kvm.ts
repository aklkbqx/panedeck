import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AudioController } from "./audio";
import {
  getDeskflowPaths,
  normalizeAllowedPeerUrl,
  type AudioShareConfig,
  type KvmProvider,
  type PeerRelayConfig,
  type SplitLayout,
  type SplitModeConfig,
} from "./config";
import { callPeerRelayAction, HW_WORKER_BIN, type DdcRunner, type DisplaySummary } from "./ddc";
import type { SystemLogger } from "./logger";
import { createPlatformAdapter, type PlatformAdapter } from "./platform";

export const DESKFLOW_BIN = "/Applications/Deskflow.app/Contents/MacOS/deskflow-core";

export type PbpWatcherState = "idle" | "watching" | "pbp-active" | "fullscreen" | "disabled";
export type KvmManualOverride = "on" | "off" | null;

export interface KvmStatus {
  deskflowInstalled: boolean;
  plistInstalled: boolean;
  tlsCertPresent: boolean;
  serverRunning: boolean;
  portListening: boolean;
  windowsReachable: boolean;
  windowsClientConnected: boolean;
  windowsHost: string;
  deskflowPort: number;
  layout: SplitLayout;
  autoWatchPbp: boolean;
  autoManageDeskflow: boolean;
  autoStartDeskflowOnSplit?: boolean;
  provider?: KvmProvider;
  manualOverride: KvmManualOverride;
  watcherState: PbpWatcherState;
  lastEvent: string | null;
  lastChangedAt: string | null;
}

export interface KvmController {
  getStatus(split: SplitModeConfig, provider?: KvmProvider): Promise<KvmStatus>;
  writeConfigs(
    split: SplitModeConfig,
    provider?: KvmProvider
  ): Promise<{ ok: boolean; settingsFile: string; layoutFile: string }>;
  start(
    split: SplitModeConfig,
    opts?: {
      manual?: boolean;
      windowsSshAlias?: string;
      forceRestart?: boolean;
      peerRelay?: PeerRelayConfig;
      provider?: KvmProvider;
    }
  ): Promise<{
    ok: boolean;
    running: boolean;
    windowsSynced?: boolean;
    windowsClientConnected?: boolean;
    windowsVia?: "windows-relay" | "ssh" | "none";
    relayError?: string;
    error?: string;
  }>;
  stop(
    split: SplitModeConfig,
    opts?: {
      manual?: boolean;
      windowsSshAlias?: string;
      peerRelay?: PeerRelayConfig;
      provider?: KvmProvider;
    }
  ): Promise<{
    ok: boolean;
    running: boolean;
    windowsSynced?: boolean;
    windowsVia?: "windows-relay" | "ssh" | "none";
    relayError?: string;
    skippedAlreadyStopped?: boolean;
    error?: string;
  }>;
  restart(
    split: SplitModeConfig,
    opts?: {
      manual?: boolean;
      windowsSshAlias?: string;
      peerRelay?: PeerRelayConfig;
      provider?: KvmProvider;
    }
  ): Promise<{
    ok: boolean;
    running: boolean;
    windowsSynced?: boolean;
    windowsClientConnected?: boolean;
    windowsVia?: "windows-relay" | "ssh" | "none";
    relayError?: string;
    error?: string;
  }>;
  syncWindowsOnly(
    split: SplitModeConfig,
    windowsSshAlias?: string,
    peerRelay?: PeerRelayConfig
  ): Promise<{
    ok: boolean;
    synced: boolean;
    via?: "windows-relay" | "ssh" | "none";
    relayError?: string;
    error?: string;
  }>;
  probeWindows(split: SplitModeConfig): Promise<boolean>;
  wakeWindows(opts?: {
    mac?: string;
    broadcast?: string;
    ddc?: DdcRunner;
  }): Promise<{ ok: boolean; via: string; output?: string; error?: string }>;
  getManualOverride(): KvmManualOverride;
  clearManualOverride(): void;
  noteWatcherState(state: PbpWatcherState, event?: string): void;
}

export function renderDeskflowLayout(split: SplitModeConfig): string {
  const mac = split.macScreenName || "primary-host";
  const win = split.windowsScreenName || "peer-host";
  const macEdge = split.layout === "mac-left" ? "right" : "left";
  const winEdge = split.layout === "mac-left" ? "left" : "right";
  const diagram =
    split.layout === "mac-left"
      ? `# | ${mac.padEnd(8)} | ${win.padEnd(8)} |`
      : `# | ${win.padEnd(8)} | ${mac.padEnd(8)} |`;

  return [
    `# Managed by PaneDeck (layout: ${split.layout})`,
    `# +----------+----------+`,
    diagram,
    `# +----------+----------+`,
    ``,
    `section: links`,
    `\t${mac}:`,
    `\t\t${macEdge} = ${win}`,
    `\t${win}:`,
    `\t\t${winEdge} = ${mac}`,
    `end`,
    ``,
    `section: options`,
    `\tkeystroke(alt+control+l) = lockCursorToScreen(toggle)`,
    `\tkeystroke(control+super+right) = switchInDirection(right)`,
    `\tkeystroke(control+super+left) = switchInDirection(left)`,
    `end`,
    ``,
  ].join("\n");
}

export function renderDeskflowSettings(
  split: SplitModeConfig,
  paths = getDeskflowPaths()
): string {
  const mac = split.macScreenName || "primary-host";
  const win = split.windowsScreenName || "peer-host";
  const logFile = join(paths.dir, "deskflow-server.log");
  const lines = [
    `[core]`,
    `computerName=${mac}`,
    `coreMode=2`,
    `port=${split.deskflowPort}`,
    `preventSleep=false`,
    ``,
    `[log]`,
    `level=INFO`,
    `toFile=true`,
    `file=${logFile}`,
    ``,
    `[security]`,
    `tlsEnabled=true`,
    `checkPeerFingerprints=true`,
    `keySize=2048`,
    ``,
    `[server]`,
    `enableClipboard=true`,
    `clipboardSize=3`,
    `externalConfig=true`,
    `externalConfigFile=${paths.layoutFile}`,
    `disableLockToComputer=false`,
    `enableSwitchDelay=false`,
    `relativeMouseMoves=false`,
    ``,
    `[computer_${mac}]`,
    `name=${mac}`,
    `halfDuplexCapsLock=true`,
    ``,
    `[computer_${win}]`,
    `name=${win}`,
  ];

  if (split.swapCmdCtrlOnWindows) {
    lines.push(`modifierSuper=ctrl`, `modifierMeta=ctrl`, `modifierCtrl=super`);
  }

  lines.push(``);
  return lines.join("\n");
}

/** Renders Synergy / Input Leap `.sgc` screen link configuration for non-Deskflow KVM setups. */
export function renderInputLeapLayout(split: SplitModeConfig): string {
  const mac = split.macScreenName || "primary-host";
  const win = split.windowsScreenName || "peer-host";
  const macEdge = split.layout === "mac-left" ? "right" : "left";
  const winEdge = split.layout === "mac-left" ? "left" : "right";

  return [
    `# Managed by PaneDeck (Input Leap layout: ${split.layout})`,
    `section: screens`,
    `\t${mac}:`,
    `\t\thalfDuplexCapsLock = false`,
    `\t\thalfDuplexNumLock = false`,
    `\t\thalfDuplexScrollLock = false`,
    `\t${win}:`,
    `\t\thalfDuplexCapsLock = false`,
    `\t\thalfDuplexNumLock = false`,
    `\t\thalfDuplexScrollLock = false`,
    `end`,
    ``,
    `section: links`,
    `\t${mac}:`,
    `\t\t${macEdge} = ${win}`,
    `\t${win}:`,
    `\t\t${winEdge} = ${mac}`,
    `end`,
    ``,
    `section: options`,
    `\tkeystroke(alt+control+l) = lockCursorToScreen(toggle)`,
    `end`,
    ``,
  ].join("\n");
}

function normalizeIpHost(raw: string): string {
  let h = raw.trim().replace(/^\[|\]$/g, "").toLowerCase();
  const pct = h.indexOf("%");
  if (pct >= 0) h = h.slice(0, pct);
  if (h.startsWith("::ffff:")) h = h.slice(7);
  return h;
}

function extractHostPort(addr: string): { host: string; port: number | null } {
  const trimmed = addr.trim();
  if (!trimmed || trimmed === "*.*") return { host: "*", port: null };
  // Bracketed IPv6 e.g. [::ffff:192.0.2.1]:24800 or [::]:24800
  const brMatch = trimmed.match(/^\[([^\]]+)\]:(\d+|\*)$/);
  if (brMatch) {
    const host = normalizeIpHost(brMatch[1]!);
    const port = brMatch[2] === "*" ? null : Number.parseInt(brMatch[2]!, 10);
    return { host, port };
  }
  const lastColon = trimmed.lastIndexOf(":");
  const lastDot = trimmed.lastIndexOf(".");
  if (lastDot > lastColon) {
    const portStr = trimmed.slice(lastDot + 1);
    const hostRaw = trimmed.slice(0, lastDot);
    if (portStr === "*") return { host: normalizeIpHost(hostRaw), port: null };
    if (/^\d+$/.test(portStr)) {
      return { host: normalizeIpHost(hostRaw), port: Number.parseInt(portStr, 10) };
    }
    return { host: normalizeIpHost(trimmed), port: null };
  }
  if (lastColon >= 0) {
    const portStr = trimmed.slice(lastColon + 1);
    const hostRaw = trimmed.slice(0, lastColon);
    if (portStr === "*") return { host: normalizeIpHost(hostRaw), port: null };
    if (/^\d+$/.test(portStr)) {
      return { host: normalizeIpHost(hostRaw), port: Number.parseInt(portStr, 10) };
    }
  }
  return { host: normalizeIpHost(trimmed), port: null };
}

/**
 * Parses `netstat -an -p tcp` (macOS/BSD `.port`, Linux `:port`, Windows 4-col `LISTENING`)
 * and `ss -Htan` output with exact IP/port matching.
 */
export function parseNetstatTcp(
  stdout: string,
  port: number,
  peerHost = ""
): { listening: boolean; peerEstablished: boolean } {
  const cleanPeer = peerHost.trim() ? normalizeIpHost(peerHost) : "";
  let listening = false;
  let peerEstablished = false;
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const col0 = parts[0]?.toLowerCase() ?? "";
    let localRaw = "";
    let foreignRaw = "";
    let state = "";

    if (col0 === "listen" || col0 === "estab" || col0 === "established") {
      // `ss -Htan` (5 cols: State Recv-Q Send-Q Local Foreign)
      if (parts.length < 5) continue;
      state = col0 === "listen" ? "LISTEN" : "ESTABLISHED";
      localRaw = parts[3] ?? "";
      foreignRaw = parts[4] ?? "";
    } else if (col0.startsWith("tcp") && parts.length === 4) {
      // Windows `netstat -an -p tcp` (4 cols: Proto Local Foreign State)
      localRaw = parts[1] ?? "";
      foreignRaw = parts[2] ?? "";
      const stUpper = parts[3]?.toUpperCase() ?? "";
      state = stUpper === "LISTENING" ? "LISTEN" : stUpper;
    } else if (col0.startsWith("tcp") && parts.length >= 6) {
      // POSIX `netstat` or `ss -tan` with Netid col: check whether col1 is state (`ss`) or numeric (`netstat`)
      const col1Upper = parts[1]?.toUpperCase() ?? "";
      if (col1Upper === "LISTEN" || col1Upper === "ESTAB") {
        state = col1Upper === "LISTEN" ? "LISTEN" : "ESTABLISHED";
        localRaw = parts[4] ?? "";
        foreignRaw = parts[5] ?? "";
      } else {
        localRaw = parts[3] ?? "";
        foreignRaw = parts[4] ?? "";
        state = parts[5]?.toUpperCase() ?? "";
        if (state === "ESTAB") state = "ESTABLISHED";
        if (state === "LISTENING") state = "LISTEN";
      }
    } else {
      continue;
    }

    const local = extractHostPort(localRaw);
    if (local.port !== port) continue;
    if (state === "LISTEN") {
      listening = true;
    } else if (state === "ESTABLISHED" && cleanPeer) {
      const foreign = extractHostPort(foreignRaw);
      if (foreign.host === cleanPeer) {
        peerEstablished = true;
      }
    }
  }
  return { listening, peerEstablished };
}

/**
 * Parses `netstat -an -p udp` (macOS/BSD/Linux/Windows) and `ss -Huan` output with exact port matching.
 */
export function parseNetstatUdp(stdout: string, port: number): boolean {
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const col0 = parts[0]?.toLowerCase() ?? "";
    let localRaw = "";
    if (col0 === "unconn" || col0 === "estab") {
      if (parts.length < 5) continue;
      localRaw = parts[3] ?? "";
    } else if (col0.startsWith("udp") && parts.length === 4) {
      localRaw = parts[1] ?? "";
    } else if (col0.startsWith("udp") && parts.length >= 5) {
      const col1Upper = parts[1]?.toUpperCase() ?? "";
      localRaw =
        col1Upper === "UNCONN" || col1Upper === "ESTAB" ? (parts[4] ?? "") : (parts[3] ?? "");
    } else {
      continue;
    }
    const local = extractHostPort(localRaw);
    if (local.port === port) return true;
  }
  return false;
}

export function probeTcp(host: string, port: number, timeoutMs = 220): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

const hostProbeCache = new Map<string, { ok: boolean; checkedAt: number }>();
const HOST_PROBE_TTL_MS = 2000;

/**
 * Fast passive LAN probe across one or more TCP ports concurrently with 2s cache.
 * NEVER triggers Wake-on-LAN.
 */
export async function probeHostOnline(
  host: string,
  ports: number[] = [22, 445],
  timeoutMs = 220
): Promise<boolean> {
  const cleanHost = host.trim();
  if (!cleanHost) return false;
  const key = `${cleanHost}:${ports.join(",")}`;
  const cached = hostProbeCache.get(key);
  if (cached && Date.now() - cached.checkedAt < HOST_PROBE_TTL_MS) {
    return cached.ok;
  }
  const ok = await new Promise<boolean>((resolve) => {
    let remaining = ports.length;
    let settled = false;
    if (remaining === 0) {
      resolve(false);
      return;
    }
    for (const p of ports) {
      void probeTcp(cleanHost, p, timeoutMs).then((up) => {
        if (settled) return;
        if (up) {
          settled = true;
          resolve(true);
          return;
        }
        remaining--;
        if (remaining === 0) {
          settled = true;
          resolve(false);
        }
      });
    }
  });
  hostProbeCache.set(key, { ok, checkedAt: Date.now() });
  return ok;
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

export function createKvmController(opts?: {
  paths?: ReturnType<typeof getDeskflowPaths>;
  binPath?: string;
  platformAdapter?: PlatformAdapter;
  exec?: (
    cmd: string[],
    timeoutMs?: number
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
  probeHost?: (host: string, ports?: number[], timeoutMs?: number) => Promise<boolean>;
  exists?: (path: string) => boolean;
  sleepMs?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
}): KvmController {
  const paths = opts?.paths ?? getDeskflowPaths();
  const binPath = opts?.binPath ?? DESKFLOW_BIN;
  const exec = opts?.exec ?? execQuiet;
  const probeHost = opts?.probeHost ?? probeHostOnline;
  const pathExists = opts?.exists ?? existsSync;
  const waitMs = opts?.sleepMs ?? ((ms: number) => Bun.sleep(ms));
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const platform = opts?.platformAdapter ?? createPlatformAdapter();
  const useCustomExecOrExists = Boolean(opts?.exec || opts?.exists);
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;

  let watcherState: PbpWatcherState = "idle";
  let manualOverride: KvmManualOverride = null;
  let lastEvent: string | null = null;
  let lastChangedAt: string | null = null;
  let pendingConfigReload = false;

  const domain = () => `gui/${uid}`;
  const serviceTarget = (label: string) => `gui/${uid}/${label}`;

  const isRunning = async (label: string): Promise<boolean> => {
    const res = await exec(["launchctl", "print", serviceTarget(label)], 2500);
    if (res.code === 0 && /state\s*=\s*running/i.test(res.stdout)) return true;
    const pg = await exec(["pgrep", "-f", "deskflow-core.*server"], 2000);
    return pg.code === 0 && pg.stdout.length > 0;
  };

  const hasTlsCert = (): boolean => {
    const candidates = [
      join(paths.dir, "tls", "deskflow.pem"),
      join(paths.dir, "SSL", "Deskflow.pem"),
      join(homedir(), "Library", "Deskflow", "tls", "deskflow.pem"),
    ];
    return candidates.some((p) => pathExists(p));
  };

  const writeFileIfChanged = (filePath: string, content: string): boolean => {
    try {
      if (existsSync(filePath) && readFileSync(filePath, "utf8") === content) {
        return false;
      }
    } catch {
      // fall through and write
    }
    writeFileSync(filePath, content, "utf8");
    return true;
  };

  const writeConfigs = async (split: SplitModeConfig, provider: KvmProvider = "deskflow") => {
    if (provider === "hardware-usb" || provider === "none") {
      return { ok: true, settingsFile: paths.settingsFile, layoutFile: paths.layoutFile };
    }
    mkdirSync(paths.dir, { recursive: true });
    if (provider === "input-leap") {
      const leapFile = join(paths.dir, "input-leap.sgc");
      writeFileIfChanged(leapFile, renderInputLeapLayout(split));
      return { ok: true, settingsFile: paths.settingsFile, layoutFile: leapFile };
    }
    const layoutChanged = writeFileIfChanged(paths.layoutFile, renderDeskflowLayout(split));
    const settingsChanged = writeFileIfChanged(
      paths.settingsFile,
      renderDeskflowSettings(split, paths)
    );
    if (layoutChanged || settingsChanged) {
      pendingConfigReload = true;
    }
    return { ok: true, settingsFile: paths.settingsFile, layoutFile: paths.layoutFile };
  };

  const runWindowsKvmControl = async (
    action: "start" | "stop",
    windowsSshAlias = "windows",
    windowsToolsDir = "C:\\Tools\\panedeck",
    peerRelay?: PeerRelayConfig,
    forceRestart = false
  ): Promise<{
    ok: boolean;
    via: "windows-relay" | "ssh";
    relayError?: string;
    error?: string;
  }> => {
    let relayError: string | undefined;
    if (peerRelay?.enabled && normalizeAllowedPeerUrl(peerRelay.windowsUrl)) {
      const relayRes = await callPeerRelayAction(peerRelay, `/kvm/${action}`, {
        method: "POST",
        ...(action === "start" ? { body: { force: forceRestart } } : {}),
        timeoutMs: 2500,
        fetchImpl,
      });
      if (relayRes.ok) {
        return { ok: true, via: "windows-relay" };
      }
      relayError = relayRes.error ?? `relay_http_${relayRes.status}`;
    }

    const rawAlias = windowsSshAlias?.trim() || "windows";
    const safeAlias = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(rawAlias) ? rawAlias : "windows";
    const toolsDir = windowsToolsDir || "C:\\Tools\\panedeck";
    const forceFlag = action === "start" && forceRestart ? " -Force" : "";
    const remoteCmd = `powershell -NoProfile -ExecutionPolicy Bypass -File ${toolsDir}\\kvm-control.ps1 -Action ${action}${forceFlag}`;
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
        safeAlias,
        remoteCmd,
      ],
      9000
    );
    return {
      ok: res.code === 0,
      via: "ssh",
      relayError,
      error: res.code === 0 ? undefined : res.stderr || res.stdout || "windows_kvm_ssh_failed",
    };
  };

  const start = async (
    split: SplitModeConfig,
    startOpts?: {
      manual?: boolean;
      windowsSshAlias?: string;
      forceRestart?: boolean;
      peerRelay?: PeerRelayConfig;
      provider?: KvmProvider;
    }
  ) => {
    const provider = startOpts?.provider ?? "deskflow";
    if (startOpts?.manual !== undefined) {
      manualOverride = startOpts.manual ? "on" : null;
    }
    if (provider === "hardware-usb" || provider === "none") {
      return { ok: true, running: false, windowsSynced: false, windowsVia: "none" as const };
    }
    if (!useCustomExecOrExists && platform.platform !== "darwin") {
      await writeConfigs(split, provider);
      const label = split.launchAgentLabel || "deskflow";
      const sRes = await platform.startKvmService(label, provider, split);
      return {
        ok: sRes.ok,
        running: sRes.ok,
        windowsSynced: false,
        windowsVia: "none" as const,
        error: sRes.error,
      };
    }
    if (!pathExists(binPath)) {
      return { ok: false, running: false, error: "deskflow_not_installed" };
    }
    if (!pathExists(paths.plistPath)) {
      return { ok: false, running: false, error: "launch_agent_plist_missing" };
    }
    await writeConfigs(split, provider);
    const label = split.launchAgentLabel || "org.deskflow.server";

    /* Fast path for automatic mode switches: if Deskflow is already listening with client connected and config unchanged, avoid kickstart + SSH + polling */
    if (startOpts?.manual !== true && !startOpts?.forceRestart && !pendingConfigReload) {
      const tcp = await inspectTcpPort(split.deskflowPort, split.windowsHost);
      if (tcp.listening && tcp.clientConnected) {
        return {
          ok: true,
          running: true,
          windowsSynced: true,
          windowsClientConnected: true,
          windowsVia: "none" as const,
        };
      }
    }

    /* Load Aqua LaunchAgent if not yet bootstrapped */
    const check = await exec(["launchctl", "print", serviceTarget(label)], 2500);
    if (check.code !== 0) {
      const boot = await exec(["launchctl", "bootstrap", domain(), paths.plistPath], 3000);
      if (boot.code !== 0 && !/already|exists/i.test(boot.stderr)) {
        return { ok: false, running: false, error: boot.stderr || "launchctl_bootstrap_failed" };
      }
    }

    const kick = await exec(["launchctl", "kickstart", "-k", serviceTarget(label)], 3000);
    if (kick.code !== 0) {
      return { ok: false, running: false, error: kick.stderr || "launchctl_kickstart_failed" };
    }
    pendingConfigReload = false;

    /* Wait until Deskflow server binds TCP port before signalling Windows client (avoids 30-60s backoff) */
    await waitMs(220);
    let tcpAfterKick = await inspectTcpPort(split.deskflowPort, split.windowsHost);
    if (!tcpAfterKick.listening) {
      for (let i = 0; i < 5; i++) {
        await waitMs(200);
        tcpAfterKick = await inspectTcpPort(split.deskflowPort, split.windowsHost);
        if (tcpAfterKick.listening) break;
      }
    }
    const portListening = tcpAfterKick.listening;
    const running = portListening || (await isRunning(label));

    /* Also start/nudge Windows Session-1 Deskflow client if Windows is already online (NEVER triggers WOL) */
    let windowsSynced = false;
    let windowsClientConnected = tcpAfterKick.clientConnected;
    let windowsVia: "windows-relay" | "ssh" | "none" = "none";
    let relayError: string | undefined;
    if (running && portListening && (await probeWindows(split))) {
      const winRes = await runWindowsKvmControl(
        "start",
        startOpts?.windowsSshAlias || "windows",
        split.windowsToolsDir,
        startOpts?.peerRelay,
        !tcpAfterKick.clientConnected
      );
      windowsSynced = winRes.ok;
      windowsVia = winRes.via;
      relayError = winRes.relayError;
      if (winRes.ok && split.windowsHost && !windowsClientConnected) {
        for (let i = 0; i < 12; i++) {
          if (await isClientConnected(split.deskflowPort, split.windowsHost)) {
            windowsClientConnected = true;
            break;
          }
          await waitMs(250);
        }
      }
    }

    lastChangedAt = new Date().toISOString();
    lastEvent = !running
      ? "Deskflow launch requested (verify accessibility permissions)"
      : !portListening
        ? "Deskflow started without listening port (check display / permissions)"
        : windowsClientConnected
          ? "Deskflow KVM connected"
          : windowsSynced
            ? "Deskflow started on primary and peer hosts"
            : "Deskflow server started";
    return {
      ok: running,
      running,
      windowsSynced,
      windowsClientConnected,
      windowsVia,
      relayError,
      error: !running
        ? "deskflow_exited_check_tcc_or_tls"
        : !portListening
          ? "deskflow_port_not_listening"
          : undefined,
    };
  };

  const stop = async (
    split: SplitModeConfig,
    stopOpts?: {
      manual?: boolean;
      windowsSshAlias?: string;
      peerRelay?: PeerRelayConfig;
      provider?: KvmProvider;
    }
  ) => {
    const provider = stopOpts?.provider ?? "deskflow";
    if (stopOpts?.manual !== undefined) {
      manualOverride = stopOpts.manual ? "off" : null;
    }
    if (provider === "hardware-usb" || provider === "none") {
      return { ok: true, running: false, windowsSynced: false, windowsVia: "none" as const };
    }
    if (!useCustomExecOrExists && platform.platform !== "darwin") {
      const label = split.launchAgentLabel || "deskflow";
      const st = await platform.stopKvmService(label, provider);
      return {
        ok: st.ok,
        running: false,
        windowsSynced: false,
        windowsVia: "none" as const,
        error: st.error,
      };
    }
    const label = split.launchAgentLabel || "org.deskflow.server";

    /* Fast path for automatic mode switches: if Deskflow is already stopped locally, skip slow SSH + sleeps,
       but still stop peer Deskflow via fast (~15ms) Relay HTTP when Peer Relay is enabled */
    if (stopOpts?.manual !== true) {
      const [localRunning, listening] = await Promise.all([
        isRunning(label),
        isPortListening(split.deskflowPort),
      ]);
      if (!localRunning && !listening) {
        pendingConfigReload = false;
        let windowsSynced = false;
        let windowsVia: "windows-relay" | "ssh" | "none" = "none";
        let relayError: string | undefined;
        if (
          stopOpts?.peerRelay?.enabled &&
          normalizeAllowedPeerUrl(stopOpts.peerRelay.windowsUrl) &&
          (await probeWindows(split))
        ) {
          const relayRes = await callPeerRelayAction(stopOpts.peerRelay, "/kvm/stop", {
            method: "POST",
            timeoutMs: 2000,
            fetchImpl,
          });
          windowsSynced = relayRes.ok;
          windowsVia = relayRes.ok ? "windows-relay" : "none";
          relayError = relayRes.ok ? undefined : relayRes.error;
        }
        return {
          ok: true,
          running: false,
          windowsSynced,
          windowsVia,
          relayError,
          skippedAlreadyStopped: true,
        };
      }
    }

    let windowsSynced = false;
    let windowsVia: "windows-relay" | "ssh" | "none" = "none";
    let relayError: string | undefined;
    if (await probeWindows(split)) {
      const winRes = await runWindowsKvmControl(
        "stop",
        stopOpts?.windowsSshAlias || "windows",
        split.windowsToolsDir,
        stopOpts?.peerRelay
      );
      windowsSynced = winRes.ok;
      windowsVia = winRes.via;
      relayError = winRes.relayError;
    }

    await exec(["launchctl", "kill", "SIGTERM", serviceTarget(label)], 2500);
    await waitMs(200);
    if (await isRunning(label)) {
      await exec(["launchctl", "bootout", serviceTarget(label)], 2500);
      await exec(["pkill", "-TERM", "-f", "deskflow-core.*server"], 2000);
      await waitMs(180);
    }

    const running = (await isRunning(label)) || (await isPortListening(split.deskflowPort));
    if (!running) pendingConfigReload = false;
    lastChangedAt = new Date().toISOString();
    lastEvent = windowsSynced
      ? "Stopped Deskflow on primary and peer hosts"
      : "Stopped Deskflow server";
    return { ok: !running, running, windowsSynced, windowsVia, relayError };
  };

  const restart = async (
    split: SplitModeConfig,
    restartOpts?: { manual?: boolean; windowsSshAlias?: string; peerRelay?: PeerRelayConfig }
  ) => start(split, { ...restartOpts, forceRestart: true });

  const syncWindowsOnly = async (
    split: SplitModeConfig,
    windowsSshAlias = "windows",
    peerRelay?: PeerRelayConfig
  ) => {
    if (!(await probeWindows(split))) {
      return { ok: false, synced: false, via: "none" as const, error: "windows_offline" };
    }
    const res = await runWindowsKvmControl("start", windowsSshAlias, split.windowsToolsDir, peerRelay);
    if (res.ok) {
      lastChangedAt = new Date().toISOString();
      lastEvent = "Peer online — synced Deskflow client";
    }
    return {
      ok: res.ok,
      synced: res.ok,
      via: res.via,
      relayError: res.relayError,
      error: res.error,
    };
  };

  const probeWindows = async (split: SplitModeConfig): Promise<boolean> => {
    const host = split.windowsHost?.trim();
    if (!host) return false;
    /* Fast <220ms concurrent passive LAN probe with 2s cache — NEVER triggers Wake-on-LAN */
    return probeHost(host, [22, 445], 220);
  };

  const wakeWindows = async (wakeOpts?: {
    mac?: string;
    broadcast?: string;
    ddc?: DdcRunner;
  }) => {
    const mac = wakeOpts?.mac?.trim() ?? "";
    if (!mac) {
      return { ok: false, via: "none", error: "missing_wol_mac" };
    }
    const wolArgs = [
      "wol",
      mac,
      ...(wakeOpts?.broadcast?.trim() ? [wakeOpts.broadcast.trim()] : []),
    ];
    if (wakeOpts?.ddc) {
      const res = await wakeOpts.ddc.run(wolArgs);
      return {
        ok: Boolean(res.ok),
        via: typeof res.via === "string" ? res.via : "panedeck-hw-wol",
        ...(res.error ? { error: String(res.error) } : {}),
      };
    }
    if (pathExists(HW_WORKER_BIN)) {
      const res = await exec([HW_WORKER_BIN, ...wolArgs], 6000);
      return {
        ok: res.code === 0,
        via: "panedeck-hw-wol",
        output: res.stdout || undefined,
        error: res.code === 0 ? undefined : res.stderr || "wol_failed",
      };
    }
    return { ok: false, via: "none", error: "hw_worker_unavailable" };
  };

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
    clientHost: string
  ): Promise<{ listening: boolean; clientConnected: boolean }> => {
    /* Fast netstat avoids 2-7s lsof hangs during USB/display wake events */
    const ns = await exec(["netstat", "-an", "-p", "tcp"], 2000);
    if (ns.code === 0 && ns.stdout) {
      const parsed = parseNetstatTcp(ns.stdout, port, clientHost);
      return { listening: parsed.listening, clientConnected: parsed.peerEstablished };
    }
    const ssRes = await exec(["ss", "-Htan"], 2000);
    if (ssRes.code === 0 && ssRes.stdout) {
      const parsed = parseNetstatTcp(ssRes.stdout, port, clientHost);
      return { listening: parsed.listening, clientConnected: parsed.peerEstablished };
    }
    /* Fallback for environments without `netstat -p tcp` or `ss` */
    const res = await exec(["lsof", "-nP", `-iTCP:${port}`], 2000);
    if (res.code !== 0 || !res.stdout) {
      return { listening: false, clientConnected: false };
    }
    const cleanHost = clientHost.trim();
    let listening = false;
    let clientConnected = false;
    for (const line of res.stdout.split("\n")) {
      if (line.includes("(LISTEN)")) {
        listening = true;
      } else if (
        cleanHost &&
        line.includes("(ESTABLISHED)") &&
        matchesRemotePeer(line, cleanHost)
      ) {
        clientConnected = true;
      }
    }
    return { listening, clientConnected };
  };

  const isPortListening = async (port: number): Promise<boolean> => {
    const res = await inspectTcpPort(port, "");
    return res.listening;
  };

  const isClientConnected = async (port: number, clientIp: string): Promise<boolean> => {
    if (!clientIp.trim()) return false;
    const res = await inspectTcpPort(port, clientIp);
    return res.clientConnected;
  };

  const getStatus = async (
    split: SplitModeConfig,
    provider: KvmProvider = "deskflow"
  ): Promise<KvmStatus> => {
    if (provider === "hardware-usb" || provider === "none") {
      return {
        deskflowInstalled: false,
        plistInstalled: false,
        tlsCertPresent: false,
        serverRunning: false,
        portListening: false,
        windowsReachable: await probeWindows(split),
        windowsClientConnected: false,
        windowsHost: split.windowsHost,
        deskflowPort: split.deskflowPort,
        layout: split.layout,
        autoWatchPbp: split.autoWatchPbp,
        autoManageDeskflow: split.autoManageDeskflow,
        autoStartDeskflowOnSplit: split.autoStartDeskflowOnSplit,
        provider,
        manualOverride,
        watcherState: split.autoWatchPbp ? watcherState : "disabled",
        lastEvent,
        lastChangedAt,
      };
    }
    const label = split.launchAgentLabel || "org.deskflow.server";
    if (!useCustomExecOrExists && platform.platform !== "darwin") {
      const [svc, windowsReachable, tcp] = await Promise.all([
        platform.getKvmServiceStatus(label, provider),
        probeWindows(split),
        inspectTcpPort(split.deskflowPort, split.windowsHost),
      ]);
      return {
        deskflowInstalled: svc.installed,
        plistInstalled: svc.installed,
        tlsCertPresent: hasTlsCert(),
        serverRunning: svc.running || tcp.listening,
        portListening: tcp.listening,
        windowsReachable,
        windowsClientConnected: tcp.clientConnected,
        windowsHost: split.windowsHost,
        deskflowPort: split.deskflowPort,
        layout: split.layout,
        autoWatchPbp: split.autoWatchPbp,
        autoManageDeskflow: split.autoManageDeskflow,
        autoStartDeskflowOnSplit: split.autoStartDeskflowOnSplit,
        provider,
        manualOverride,
        watcherState: split.autoWatchPbp ? watcherState : "disabled",
        lastEvent,
        lastChangedAt,
      };
    }
    const [tcp, windowsReachable] = await Promise.all([
      inspectTcpPort(split.deskflowPort, split.windowsHost),
      probeWindows(split),
    ]);
    const serverRunning = tcp.listening ? true : await isRunning(label);
    return {
      deskflowInstalled: pathExists(binPath),
      plistInstalled: pathExists(paths.plistPath),
      tlsCertPresent: hasTlsCert(),
      serverRunning,
      portListening: tcp.listening,
      windowsReachable,
      windowsClientConnected: tcp.clientConnected,
      windowsHost: split.windowsHost,
      deskflowPort: split.deskflowPort,
      layout: split.layout,
      autoWatchPbp: split.autoWatchPbp,
      autoManageDeskflow: split.autoManageDeskflow,
      autoStartDeskflowOnSplit: split.autoStartDeskflowOnSplit,
      provider,
      manualOverride,
      watcherState: split.autoWatchPbp ? watcherState : "disabled",
      lastEvent,
      lastChangedAt,
    };
  };

  const noteWatcherState = (state: PbpWatcherState, event?: string) => {
    watcherState = state;
    if (event) {
      lastEvent = event;
      lastChangedAt = new Date().toISOString();
    }
  };

  return {
    getStatus,
    writeConfigs,
    start,
    stop,
    restart,
    syncWindowsOnly,
    probeWindows,
    wakeWindows,
    getManualOverride: () => manualOverride,
    clearManualOverride: () => {
      manualOverride = null;
    },
    noteWatcherState,
  };
}

export function createPbpWatcher(opts: {
  getSplitConfig: () => SplitModeConfig;
  getAudioConfig?: () => AudioShareConfig;
  getPeerRelayConfig?: () => PeerRelayConfig;
  inspectDisplay: () => Promise<DisplaySummary>;
  kvm: KvmController;
  audio?: AudioController;
  autoMirror?: () => Promise<unknown>;
  logger?: SystemLogger;
  intervalMs?: number;
}) {
  const intervalMs = opts.intervalMs ?? 4000;
  let timer: ReturnType<typeof setInterval> | null = null;
  let busy = false;
  let lastPbp: boolean | null = null;
  let lastWindowsOnline: boolean | null = null;
  let syncEpoch = 0;
  let activeTransitions = 0;

  const tick = async () => {
    if (busy || activeTransitions > 0) return;
    busy = true;
    const epoch = syncEpoch;
    const aborted = () => activeTransitions > 0 || syncEpoch !== epoch;
    try {
      const split = opts.getSplitConfig();
      const audioCfg = opts.getAudioConfig?.();
      const peerRelay = opts.getPeerRelayConfig?.();
      if (!split.autoWatchPbp) {
        opts.kvm.noteWatcherState("disabled");
        return;
      }
      const display = await opts.inspectDisplay();
      if (aborted()) return;
      /* Sleeping displays report stale last-known resolution/mirror flags; never spam autoMirror or PBP actions */
      if (display.asleep) {
        return;
      }
      /* Automatically collapse Extended Ghost Screen if Mac dual-cable mirroring breaks */
      if (display.ghostExtendedRisk && opts.autoMirror) {
        await opts.autoMirror().catch(() => undefined);
        opts.logger?.info("pbp-watcher", "display.auto_mirror", "Collapsed dual-cable ghost extended display");
        if (aborted()) return;
      }

      const windowsOnline = await opts.kvm.probeWindows(split);
      if (aborted()) return;

      if (display.pbpDetected) {
        opts.kvm.noteWatcherState("pbp-active");
        const enteredPbp = lastPbp === false;
        const firstSightPbp = lastPbp === null;

        if (enteredPbp) {
          /* Physical transition into PBP resets stale fullscreen overrides */
          opts.kvm.clearManualOverride();
          opts.audio?.clearManualOverride();
        }

        if (enteredPbp || firstSightPbp) {
          if (
            split.autoStartDeskflowOnSplit &&
            split.autoManageDeskflow &&
            opts.kvm.getManualOverride() !== "off"
          ) {
            const st = await opts.kvm.getStatus(split);
            if (aborted()) return;
            if (!st.serverRunning) {
              await opts.kvm.start(split, { windowsSshAlias: audioCfg?.windowsSshAlias, peerRelay });
              if (aborted()) return;
              opts.kvm.noteWatcherState("pbp-active", "PBP detected · Auto-started Deskflow");
              opts.logger?.info("pbp-watcher", "kvm.auto_start", "PBP detected, auto-started Deskflow");
            }
          } else if (
            !split.autoStartDeskflowOnSplit &&
            opts.kvm.getManualOverride() !== "on"
          ) {
            /* Default split policy: keep Deskflow OFF in Split PBP unless user turns it ON manually */
            const st = await opts.kvm.getStatus(split);
            if (aborted()) return;
            if (st.serverRunning) {
              await opts.kvm.stop(split, { windowsSshAlias: audioCfg?.windowsSshAlias, peerRelay });
              if (aborted()) return;
              opts.kvm.noteWatcherState(
                "pbp-active",
                "PBP detected · Paused Deskflow (manual toggle stays open)"
              );
              opts.logger?.info(
                "pbp-watcher",
                "kvm.split_default_off",
                "PBP detected, stopped Deskflow per split policy (manual toggle stays open)"
              );
            }
          }
        }
        if (
          (enteredPbp || firstSightPbp) &&
          opts.audio &&
          audioCfg?.autoManageWithMode &&
          opts.audio.getManualOverride() !== "off"
        ) {
          const ast = await opts.audio.getStatus(audioCfg);
          if (aborted()) return;
          if (!ast.active) {
            await opts.audio.start(audioCfg, { peerRelay });
            if (aborted()) return;
            opts.logger?.info("pbp-watcher", "audio.auto_start", "PBP detected, started 48 kHz LAN audio");
          }
        }
        if (aborted()) return;
        lastPbp = true;
      } else if (display.pixelWidth === 5120) {
        opts.kvm.noteWatcherState("fullscreen");
        if (lastPbp === true) {
          /* Physical exit from PBP -> Fullscreen Mac: reset overrides & stop background KVM/Audio */
          opts.kvm.clearManualOverride();
          opts.audio?.clearManualOverride();
          if (split.autoManageDeskflow) {
            const st = await opts.kvm.getStatus(split);
            if (aborted()) return;
            if (st.serverRunning) {
              await opts.kvm.stop(split, { windowsSshAlias: audioCfg?.windowsSshAlias, peerRelay });
              if (aborted()) return;
              opts.kvm.noteWatcherState(
                "fullscreen",
                "Fullscreen display detected · Paused Deskflow to prevent ghost edge"
              );
              opts.logger?.info("pbp-watcher", "kvm.auto_stop", "Fullscreen 5120x1440 detected, stopped Deskflow");
            }
          }
          if (opts.audio && audioCfg?.autoManageWithMode) {
            const ast = await opts.audio.getStatus(audioCfg);
            if (aborted()) return;
            if (ast.active) {
              await opts.audio.stop(audioCfg, { peerRelay });
              if (aborted()) return;
              opts.logger?.info("pbp-watcher", "audio.auto_stop", "Fullscreen 5120x1440 detected, stopped 48 kHz LAN audio");
            }
          }
        }
        if (aborted()) return;
        lastPbp = false;
      } else {
        opts.kvm.noteWatcherState("watching");
      }

      /* If Windows passively wakes up (offline -> online) while Mac KVM or Audio is active, sync Windows side */
      if (lastWindowsOnline === false && windowsOnline) {
        if (opts.kvm.getManualOverride() !== "off") {
          const kst = await opts.kvm.getStatus(split);
          if (aborted()) return;
          if (kst.serverRunning && !kst.windowsClientConnected) {
            await opts.kvm.syncWindowsOnly(split, audioCfg?.windowsSshAlias, peerRelay);
            if (aborted()) return;
            opts.logger?.info("pbp-watcher", "kvm.sync_peer", "Peer came online while Deskflow active, synced client");
          }
        }
        if (opts.audio && audioCfg && opts.audio.getManualOverride() !== "off") {
          const ast = await opts.audio.getStatus(audioCfg);
          if (aborted()) return;
          if (ast.active && !ast.windowsPeerConnected) {
            await opts.audio.syncWindowsOnly(audioCfg, peerRelay);
            if (aborted()) return;
            opts.logger?.info("pbp-watcher", "audio.sync_peer", "Peer came online while audio active, synced sender");
          }
        }
      }
      if (!aborted()) {
        lastWindowsOnline = windowsOnline;
      }
    } finally {
      busy = false;
    }
  };

  const start = () => {
    if (timer) return;
    opts.kvm.noteWatcherState("watching");
    timer = setInterval(() => {
      void tick();
    }, intervalMs);
  };

  const stop = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  };

  /**
   * Suppresses watcher ticks and invalidates any in-flight tick while an API mode
   * transition (hardware DDC + HPD renegotiation + bridge sync) is executing.
   */
  const beginModeTransition = () => {
    activeTransitions++;
    syncEpoch++;
  };

  const endModeTransition = (inPbp?: boolean) => {
    activeTransitions = Math.max(0, activeTransitions - 1);
    syncEpoch++;
    if (typeof inPbp === "boolean") {
      lastPbp = inPbp;
      opts.kvm.noteWatcherState(inPbp ? "pbp-active" : "fullscreen");
    }
  };

  /**
   * Synchronizes observed PBP state immediately after an API-initiated mode transition
   * (`POST /api/mode/split|mac|windows`) so the next watcher tick does not misinterpret
   * an already-handled switch as a fresh physical OSD transition and overwrite a manual toggle.
   */
  const syncObservedPbp = (inPbp: boolean) => {
    syncEpoch++;
    lastPbp = inPbp;
    opts.kvm.noteWatcherState(inPbp ? "pbp-active" : "fullscreen");
  };

  return { start, stop, tick, syncObservedPbp, beginModeTransition, endModeTransition };
}
