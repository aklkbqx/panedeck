import { createConnection } from "node:net";
import { join } from "node:path";
import {
  getDeskflowPaths,
  normalizeAllowedPeerUrl,
  parseIntStrict,
  type PeerRelayConfig,
  type SplitModeConfig,
} from "./config";
import type { LocalTcpSocket, LocalUdpSocket } from "./platform/types";

export const DESKFLOW_SWITCH_DELAY_MS = 250;
export const DESKFLOW_SWITCH_CORNER_PX = 24;
export const DESKFLOW_HEARTBEAT_MS = 5000;

/** Validates single-line Deskflow/InputLeap screen names so config writes cannot inject INI/SGC lines. */
export function sanitizeScreenName(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!/^[A-Za-z0-9._-]{1,48}$/.test(trimmed)) return fallback;
  return trimmed;
}

function sanitizeSingleLinePath(raw: string): string {
  return raw.replace(/[\r\n\0]/g, "");
}

export function renderDeskflowLayout(split: SplitModeConfig): string {
  const mac = sanitizeScreenName(split.macScreenName, "primary-host");
  const win = sanitizeScreenName(split.windowsScreenName, "peer-host");
  const layout = split.layout === "mac-right" ? "mac-right" : "mac-left";
  const macEdge = layout === "mac-left" ? "right" : "left";
  const winEdge = layout === "mac-left" ? "left" : "right";
  const diagram =
    layout === "mac-left"
      ? `# | ${mac.padEnd(8)} | ${win.padEnd(8)} |`
      : `# | ${win.padEnd(8)} | ${mac.padEnd(8)} |`;

  return [
    `# Managed by PaneDeck (layout: ${layout})`,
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
    `\tkeystroke(F13) = switchToScreen(${mac})`,
    `\tkeystroke(F14) = lockCursorToScreen(toggle)`,
    `\tkeystroke(F15) = switchToScreen(${win})`,
    `\tkeystroke(alt+control+l) = lockCursorToScreen(toggle)`,
    `\tkeystroke(control+super+right) = switchInDirection(right)`,
    `\tkeystroke(control+super+left) = switchInDirection(left)`,
    `end`,
    ``,
  ].join("\n");
}

function renderCornerGuardLines(): string[] {
  return [
    `switchCornerSize=${DESKFLOW_SWITCH_CORNER_PX}`,
    `switchCornerTopLeft=true`,
    `switchCornerTopRight=true`,
    `switchCornerBottomLeft=true`,
    `switchCornerBottomRight=true`,
  ];
}

export function renderDeskflowSettings(
  split: SplitModeConfig,
  paths = getDeskflowPaths(),
  opts?: { defaultLockToComputer?: boolean }
): string {
  const mac = sanitizeScreenName(split.macScreenName, "primary-host");
  const win = sanitizeScreenName(split.windowsScreenName, "peer-host");
  const safePort = parseIntStrict(split.deskflowPort, 1024, 65535) ?? 24800;
  const logFile = sanitizeSingleLinePath(join(paths.dir, "deskflow-server.log"));
  const layoutFile = sanitizeSingleLinePath(paths.layoutFile);
  const corners = renderCornerGuardLines();
  const lines = [
    `[core]`,
    `computerName=${mac}`,
    `coreMode=2`,
    `port=${safePort}`,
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
    `clipboardSize=16`,
    `externalConfig=true`,
    `externalConfigFile=${layoutFile}`,
    `defaultLockToComputerState=${opts?.defaultLockToComputer ? "true" : "false"}`,
    `disableLockToComputer=false`,
    `enableSwitchDelay=true`,
    `switchDelay=${DESKFLOW_SWITCH_DELAY_MS}`,
    `enableHeartbeat=true`,
    `heartbeat=${DESKFLOW_HEARTBEAT_MS}`,
    `relativeMouseMoves=true`,
    `win32KeepForeground=false`,
    ``,
    `[computer_${mac}]`,
    `name=${mac}`,
    `halfDuplexCapsLock=true`,
    ...corners,
    ``,
    `[computer_${win}]`,
    `name=${win}`,
    ...corners,
  ];

  if (split.swapCmdCtrlOnWindows) {
    lines.push(`modifierSuper=ctrl`, `modifierMeta=ctrl`, `modifierCtrl=super`);
  }

  lines.push(``);
  return lines.join("\n");
}

/** Renders Synergy / Input Leap `.sgc` screen link configuration for non-Deskflow KVM setups. */
export function renderInputLeapLayout(split: SplitModeConfig): string {
  const mac = sanitizeScreenName(split.macScreenName, "primary-host");
  const win = sanitizeScreenName(split.windowsScreenName, "peer-host");
  const layout = split.layout === "mac-right" ? "mac-right" : "mac-left";
  const macEdge = layout === "mac-left" ? "right" : "left";
  const winEdge = layout === "mac-left" ? "left" : "right";

  return [
    `# Managed by PaneDeck (Input Leap layout: ${layout})`,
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
    `\tswitchDelay = ${DESKFLOW_SWITCH_DELAY_MS}`,
    `\tswitchCorners = all`,
    `\tswitchCornerSize = ${DESKFLOW_SWITCH_CORNER_PX}`,
    `\theartbeat = ${DESKFLOW_HEARTBEAT_MS}`,
    `\trelativeMouseMoves = true`,
    `\tscreenSaverSync = false`,
    `\tkeystroke(alt+control+shift+F13) = lockCursorToScreen(on)`,
    `\tkeystroke(alt+control+shift+F15) = lockCursorToScreen(off)`,
    `\tkeystroke(F13) = switchToScreen(${mac})`,
    `\tkeystroke(F15) = switchToScreen(${win})`,
    `\tkeystroke(ScrollLock) = lockCursorToScreen(toggle)`,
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
      if (parts.length < 5) continue;
      state = col0 === "listen" ? "LISTEN" : "ESTABLISHED";
      localRaw = parts[3] ?? "";
      foreignRaw = parts[4] ?? "";
    } else if (col0.startsWith("tcp") && parts.length === 4) {
      localRaw = parts[1] ?? "";
      foreignRaw = parts[2] ?? "";
      const stUpper = parts[3]?.toUpperCase() ?? "";
      state = stUpper === "LISTENING" ? "LISTEN" : stUpper;
    } else if (col0.startsWith("tcp") && parts.length >= 6) {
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
const MAX_HOST_PROBE_CACHE = 128;

export type NetstatExecFn = (
  cmd: string[],
  timeoutMs?: number
) => Promise<{ code: number; stdout: string; stderr: string }>;

const NETSTAT_SNAPSHOT_TTL_MS = 500;
const DARWIN_EMPTY_NETSTAT_TTL_MS = 30_000;
const netstatSnapshotCache = new WeakMap<
  NetstatExecFn,
  Map<"tcp" | "udp", { stdout: string; at: number }>
>();
const darwinEmptyNetstatCache = new WeakMap<NetstatExecFn, Map<"tcp" | "udp", number>>();

/** Matches TCP LISTEN and peer ESTABLISHED state from a native libproc socket snapshot. */
export function matchLocalTcpSockets(
  tcp: LocalTcpSocket[],
  port: number,
  peerHost: string
): { listening: boolean; peerEstablished: boolean } {
  let listening = false;
  let peerEstablished = false;
  const cleanHost = peerHost.trim().replace(/^::ffff:/i, "");
  for (const sock of tcp) {
    if (sock.localPort !== port) continue;
    if (sock.state === "LISTEN") {
      listening = true;
    } else if (sock.state === "ESTABLISHED" && cleanHost) {
      const remote = sock.remoteIp.trim().replace(/^::ffff:/i, "");
      if (remote === cleanHost) peerEstablished = true;
    }
  }
  return { listening, peerEstablished };
}

/** Matches bound UDP local port (and optional process name substring) from a native libproc socket snapshot. */
export function matchLocalUdpSockets(
  udp: LocalUdpSocket[],
  port: number,
  procHint = "",
  verifyProc = false
): boolean {
  const cleanHint = procHint.trim().toLowerCase();
  for (const sock of udp) {
    if (sock.localPort !== port) continue;
    if (verifyProc && cleanHint) {
      if (sock.proc.toLowerCase().includes(cleanHint)) return true;
    } else {
      return true;
    }
  }
  return false;
}

/** Clears cached netstat/ss output for an executor after local bridge start/stop mutations. */
export function invalidateNetstatSnapshotCache(exec: NetstatExecFn): void {
  netstatSnapshotCache.delete(exec);
  darwinEmptyNetstatCache.delete(exec);
}

/** Resolves effective peer hostname from explicit config or enabled Peer Relay URL. */
export function resolvePeerHostFromConfig(
  configuredHost: string | undefined,
  peerRelay?: PeerRelayConfig
): string {
  const direct = configuredHost?.trim() ?? "";
  if (direct) return direct;
  if (peerRelay?.enabled) {
    const safeUrl = normalizeAllowedPeerUrl(peerRelay.windowsUrl);
    if (safeUrl) {
      try {
        return new URL(safeUrl).hostname;
      } catch {
        // Malformed peer relay URL cannot supply a hostname; treat as empty
        return "";
      }
    }
  }
  return "";
}

/**
 * Captures local TCP or UDP socket table output, preferring `ss` on Linux and `netstat` on macOS/BSD/Windows.
 * Supports optional 500ms per-executor caching for concurrent status polls.
 */
export async function readNetstatSnapshot(
  exec: NetstatExecFn,
  proto: "tcp" | "udp",
  opts?: { useCache?: boolean }
): Promise<string | null> {
  if (opts?.useCache) {
    const byProto = netstatSnapshotCache.get(exec);
    const cached = byProto?.get(proto);
    if (cached && Date.now() - cached.at < NETSTAT_SNAPSHOT_TTL_MS) {
      return cached.stdout;
    }
    const emptyAt = darwinEmptyNetstatCache.get(exec)?.get(proto);
    if (emptyAt && Date.now() - emptyAt < DARWIN_EMPTY_NETSTAT_TTL_MS) {
      return null;
    }
  }

  const ssCmd = proto === "tcp" ? ["ss", "-Htan"] : ["ss", "-Huan"];
  const netstatCmd = ["netstat", "-an", "-p", proto];
  // macOS has no `ss`; skip trying it to save a doomed spawn on fallback.
  const cmds = process.platform === "linux" ? [ssCmd, netstatCmd] : [netstatCmd];

  let stdout: string | null = null;
  let emptyDarwinNetstat = false;
  for (const cmd of cmds) {
    const res = await exec(cmd, 2000);
    if (res.code === 0 && res.stdout) {
      stdout = res.stdout;
      break;
    }
    if (process.platform === "darwin" && cmd[0] === "netstat" && res.code === 0 && !res.stdout) {
      emptyDarwinNetstat = true;
    }
  }

  if (emptyDarwinNetstat && opts?.useCache) {
    let emptyByProto = darwinEmptyNetstatCache.get(exec);
    if (!emptyByProto) {
      emptyByProto = new Map();
      darwinEmptyNetstatCache.set(exec, emptyByProto);
    }
    emptyByProto.set(proto, Date.now());
  }

  if (stdout !== null && opts?.useCache) {
    let byProto = netstatSnapshotCache.get(exec);
    if (!byProto) {
      byProto = new Map();
      netstatSnapshotCache.set(exec, byProto);
    }
    byProto.set(proto, { stdout, at: Date.now() });
  }
  return stdout;
}

/**
 * Fast passive LAN probe across one or more TCP ports concurrently with bounded 2s cache.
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
  const now = Date.now();
  const cached = hostProbeCache.get(key);
  if (cached && now - cached.checkedAt < HOST_PROBE_TTL_MS) {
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
  if (!hostProbeCache.has(key) && hostProbeCache.size >= MAX_HOST_PROBE_CACHE) {
    for (const [k, v] of hostProbeCache.entries()) {
      if (now - v.checkedAt >= HOST_PROBE_TTL_MS) hostProbeCache.delete(k);
    }
    if (hostProbeCache.size >= MAX_HOST_PROBE_CACHE) {
      const oldest = hostProbeCache.keys().next().value;
      if (oldest !== undefined) hostProbeCache.delete(oldest);
    }
  }
  hostProbeCache.set(key, { ok, checkedAt: Date.now() });
  return ok;
}
