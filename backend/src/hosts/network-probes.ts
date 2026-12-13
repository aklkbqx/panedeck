import { execFileSync } from "node:child_process";
import dgram from "node:dgram";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { networkInterfaces } from "node:os";
import {
  BLOCKED_WAKE_PROBE_PORTS,
  isAllowedPrivatePeerIpv4,
  sanitizeBroadcastIp,
  sanitizeMacAddress,
  type HostNode,
  type HostOs,
  type HostPowerAction,
} from "../config";

export type TcpProbeOutcome = "open" | "refused" | "timeout";

export interface LocalNicMacInfo {
  iface: string;
  ip: string;
  mac: string;
  broadcast: string;
}

export function buildMagicPacketBuffer(mac: string): Buffer | null {
  const canonical = sanitizeMacAddress(mac);
  if (!canonical) return null;
  const macBytes = Buffer.from(canonical.replace(/:/g, ""), "hex");
  const packet = Buffer.alloc(6 + 16 * 6);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i++) {
    macBytes.copy(packet, 6 + i * 6);
  }
  return packet;
}

export function ipv4ToUint32(ip: string): number | null {
  const parts = ip.trim().split(".");
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    acc = ((acc << 8) | n) >>> 0;
  }
  return acc;
}

export function uint32ToIpv4(val: number): string {
  return [
    (val >>> 24) & 0xff,
    (val >>> 16) & 0xff,
    (val >>> 8) & 0xff,
    val & 0xff,
  ].join(".");
}

export function computeDirectedBroadcast(ip: string, netmask: string): string {
  const ipNum = ipv4ToUint32(ip);
  const maskNum = ipv4ToUint32(netmask);
  if (ipNum === null || maskNum === null) return "";
  const bcast = uint32ToIpv4((ipNum | (~maskNum >>> 0)) >>> 0);
  return sanitizeBroadcastIp(bcast);
}

export function deriveSubnet24Broadcast(ip: string): string {
  const parts = ip.trim().split(".");
  if (parts.length !== 4) return "";
  const candidate = `${parts[0]}.${parts[1]}.${parts[2]}.255`;
  return sanitizeBroadcastIp(candidate);
}

const DARWIN_HW_PORTS_CACHE_TTL_MS = 60_000;
let darwinHwPortsCache: { at: number; map: Map<string, string> } | null = null;

/** Parses `/usr/sbin/networksetup -listallhardwareports` into a device -> sanitized MAC map. */
export function parseNetworkSetupHardwarePorts(stdout: string): Map<string, string> {
  const result = new Map<string, string>();
  let currentDevice = "";
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      currentDevice = "";
      continue;
    }
    const devMatch = /^Device:\s*([A-Za-z0-9._-]+)$/i.exec(line);
    if (devMatch?.[1]) {
      currentDevice = devMatch[1];
      continue;
    }
    const addrMatch = /^Ethernet Address:\s*([0-9a-fA-F:-]{17})$/i.exec(line);
    if (currentDevice && addrMatch?.[1]) {
      const mac = sanitizeMacAddress(addrMatch[1]);
      if (mac) result.set(currentDevice, mac);
    }
  }
  return result;
}

function resolveDarwinHardwarePortMacs(): Map<string, string> {
  if (process.platform !== "darwin") return new Map();
  const now = Date.now();
  if (darwinHwPortsCache && now - darwinHwPortsCache.at < DARWIN_HW_PORTS_CACHE_TTL_MS) {
    return darwinHwPortsCache.map;
  }
  try {
    const stdout = execFileSync("/usr/sbin/networksetup", ["-listallhardwareports"], {
      encoding: "utf8",
      timeout: 1500,
    });
    const map = parseNetworkSetupHardwarePorts(stdout);
    darwinHwPortsCache = { at: now, map };
    return map;
  } catch {
    return darwinHwPortsCache?.map ?? new Map();
  }
}

/** Enumerates non-internal private IPv4 NICs with exact MAC and directed broadcast via `os.networkInterfaces()`. */
export function collectLocalMacAddresses(): LocalNicMacInfo[] {
  const out: LocalNicMacInfo[] = [];
  const seen = new Set<string>();
  const ifaces = networkInterfaces();
  let darwinMap: Map<string, string> | null = null;
  for (const [iface, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== "IPv4" || info.internal) continue;
      if (!isAllowedPrivatePeerIpv4(info.address)) continue;
      let mac = sanitizeMacAddress(info.mac);
      if (!mac && process.platform === "darwin") {
        darwinMap ??= resolveDarwinHardwarePortMacs();
        mac = darwinMap.get(iface) ?? "";
      }
      if (!mac) continue;
      const broadcast = computeDirectedBroadcast(info.address, info.netmask) || deriveSubnet24Broadcast(info.address);
      const key = `${info.address}|${mac}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ iface, ip: info.address, mac, broadcast: broadcast || "255.255.255.255" });
    }
  }
  return out;
}

/**
 * Passive TCP probe distinguishing `open` (SYN-ACK), `refused` (RST = OS TCP stack alive),
 * and `timeout` (unreachable/offline). Never triggers Wake-on-LAN.
 */
export function probeTcpDetailed(host: string, port: number, timeoutMs = 350): Promise<TcpProbeOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (outcome: TcpProbeOutcome) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(outcome);
    };
    const socket = createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done("open"));
    socket.once("timeout", () => done("timeout"));
    socket.once("error", (err: NodeJS.ErrnoException) => {
      if (err?.code === "ECONNREFUSED") {
        done("refused");
      } else {
        done("timeout");
      }
    });
  });
}

function sendSingleUdpBurst(
  packet: Buffer,
  targets: string[],
  port: 7 | 9
): Promise<{ ok: boolean; sent: number; error?: string }> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket("udp4");
    let settled = false;
    const finish = (res: { ok: boolean; sent: number; error?: string }) => {
      if (settled) return;
      settled = true;
      try {
        sock.close();
      } catch {
        // ignore close error
      }
      resolve(res);
    };
    sock.on("error", (err) => finish({ ok: false, sent: 0, error: err.message || "wol_socket_error" }));
    sock.bind(0, () => {
      try {
        sock.setBroadcast(true);
      } catch {
        // ignore if unsupported
      }
      let sent = 0;
      let pending = targets.length;
      for (const addr of targets) {
        sock.send(packet, 0, packet.length, port, addr, (err) => {
          if (!err) sent++;
          pending--;
          if (pending === 0) {
            finish(sent > 0 ? { ok: true, sent } : { ok: false, sent: 0, error: "wol_send_failed" });
          }
        });
      }
    });
  });
}

/**
 * Sends a staggered Wake-on-LAN UDP magic packet burst (default 3 bursts: 0ms, 150ms, 350ms)
 * strictly to sanitized literal RFC1918 / `255.255.255.255` targets on port 7 or 9.
 */
export async function sendStaggeredWolUdp(
  mac: string,
  rawTargets: string[] = [],
  port: 7 | 9 = 9,
  burst = 3,
  sleepMs: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms)
): Promise<{ ok: boolean; targets?: string[]; error?: string }> {
  const packet = buildMagicPacketBuffer(mac);
  if (!packet) return { ok: false, error: "invalid_mac" };
  const safePort: 7 | 9 = port === 7 ? 7 : 9;
  const clampedBurst = Math.max(1, Math.min(5, Math.round(burst)));
  const envTargets = (process.env.PANEDECK_WOL_BROADCAST ?? "")
    .split(",")
    .map((s) => sanitizeBroadcastIp(s))
    .filter(Boolean);
  const localBroadcasts = collectLocalMacAddresses()
    .map((n) => sanitizeBroadcastIp(n.broadcast))
    .filter((b) => b && b !== "255.255.255.255");
  const targets = Array.from(
    new Set([
      ...rawTargets.map((s) => sanitizeBroadcastIp(s)).filter(Boolean),
      ...envTargets,
      ...localBroadcasts,
      "255.255.255.255",
    ])
  );
  if (targets.length === 0) return { ok: false, error: "no_valid_broadcast_target" };

  const delays = [0, 150, 200, 250, 300];
  let anySent = false;
  let lastError: string | undefined;
  for (let i = 0; i < clampedBurst; i++) {
    const delay = delays[i] ?? 200;
    if (delay > 0) await sleepMs(delay);
    const res = await sendSingleUdpBurst(packet, targets, safePort);
    if (res.ok) anySent = true;
    else if (res.error) lastError = res.error;
  }
  return anySent ? { ok: true, targets } : { ok: false, error: lastError ?? "wol_send_failed" };
}

/**
 * Returns true when running inside an isolated container bridge (`/.dockerenv` or `PANEDECK_HUB_CONTAINER=1`)
 * where Tier-3 local UDP broadcast packets cannot reach physical L2 LAN hosts without an awake LAN relay.
 */
export function isContainerIsolatedBridge(opts?: {
  hasDockerEnv?: boolean;
  env?: Record<string, string | undefined>;
}): boolean {
  const env = opts?.env ?? process.env;
  if (env.PANEDECK_ALLOW_CONTAINER_UDP_WOL === "1" || env.PANEDECK_HUB_CONTAINER === "0") {
    return false;
  }
  return env.PANEDECK_HUB_CONTAINER === "1" || (opts?.hasDockerEnv ?? existsSync("/.dockerenv"));
}

export function defaultProbePortsForOs(os: HostOs, remotePort?: number): number[] {
  const base =
    os === "windows"
      ? [3850, 47984, 3389, 445]
      : os === "macos"
        ? [3850, 47984, 5900, 22]
        : [3850, 47984, 22];
  const merged = remotePort && !BLOCKED_WAKE_PROBE_PORTS.has(remotePort) ? [remotePort, ...base] : base;
  return Array.from(new Set(merged)).filter((p) => !BLOCKED_WAKE_PROBE_PORTS.has(p)).slice(0, 4);
}

export function resolveHostProbePorts(host: HostNode): number[] {
  const configured = (host.wakeProbePorts ?? []).filter(
    (p) => Number.isInteger(p) && p >= 1 && p <= 65535 && !BLOCKED_WAKE_PROBE_PORTS.has(p)
  );
  if (configured.length > 0) return configured.slice(0, 4);
  return defaultProbePortsForOs(host.os, host.remote?.port);
}

export function recoveryHintForFailure(
  error: "network_timeout" | "agent_timeout" | "remote_service_timeout" | "wol_send_failed",
  os: HostOs
): string {
  if (error === "wol_send_failed") return "check_lan_cable";
  if (error === "agent_timeout") return "check_agent_autostart";
  if (error === "remote_service_timeout") return "check_remote_service_session0";
  if (os === "macos") return "macos_shutdown_not_wakeable";
  if (os === "linux") return "check_ethtool_wol";
  return "check_bios_erp";
}

/** Parses `ip -4 neigh show`, `arp -n`, or Windows `arp -a` output for a specific IPv4 target. */
export function parseArpOutputForIp(stdout: string, targetIp: string): string | null {
  const escaped = targetIp.replace(/\./g, "\\.");
  const ipRegex = new RegExp(`(?:^|[\\s(])${escaped}(?:[\\s)]|$)`);
  const macRegex = /\b([0-9a-fA-F]{1,2}(?:[:-][0-9a-fA-F]{1,2}){5})\b/;
  for (const line of stdout.split("\n")) {
    if (!ipRegex.test(line)) continue;
    const m = line.match(macRegex);
    if (!m) continue;
    const normalized = m[1]!
      .replace(/-/g, ":")
      .split(":")
      .map((oct) => oct.padStart(2, "0"))
      .join(":");
    const clean = sanitizeMacAddress(normalized);
    if (clean) return clean;
  }
  return null;
}

/** Runs an ARP lookup strictly via static argv (zero shell interpolation). */
export async function execArpLookupQuiet(
  cmd: string[],
  timeoutMs = 2000
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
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
    return { code: 127, stdout: "", stderr: err instanceof Error ? err.message : "spawn_failed" };
  }
}

const MACOS_CGSESSION_PATH =
  "/System/Library/CoreServices/Menu Extras/User.menu/Contents/Resources/CGSession";
const WIN32_SLEEP_PS_CMD =
  "Add-Type -MemberDefinition '[DllImport(\"powrprof.dll\")] public static extern bool SetSuspendState(bool h, bool f, bool d);' -Name P -Namespace W; [W.P]::SetSuspendState($false,$false,$false) | Out-Null";

/**
 * Sleeps for `ms` while waking immediately if `signal` aborts.
 * When `customSleep` is omitted, uses a real cancellable timer so no handle leaks after abort.
 */
export function sleepAbortable(
  ms: number,
  signal?: AbortSignal,
  customSleep?: (ms: number) => Promise<void>
): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  if (!customSleep) {
    return new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, Math.max(0, ms));
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  if (!signal) return customSleep(ms);
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => finish();
    signal.addEventListener("abort", onAbort, { once: true });
    void customSleep(ms).then(finish, finish);
  });
}

/** Verifies absolute-path OS power binaries exist before returning HTTP 200. */
export function preflightOsPowerCommand(cmd: string[]): { ok: true } | { ok: false; error: string } {
  const bin = cmd[0]?.trim() ?? "";
  if (!bin) return { ok: false, error: "empty_power_command" };
  if (bin.startsWith("/") && !existsSync(bin)) {
    return { ok: false, error: `power_binary_missing:${bin}` };
  }
  return { ok: true };
}

/** Builds fixed static argv for OS power actions (zero shell interpolation). */
export function buildOsPowerCommand(
  action: HostPowerAction,
  platform: NodeJS.Platform = process.platform,
  delaySec = 1,
  opts?: { isRoot?: boolean; embedDelay?: boolean }
): string[] | null {
  const safeDelay = Math.max(0, Math.min(30, Math.round(delaySec)));
  if (platform === "darwin") {
    const isRoot =
      opts?.isRoot ?? (typeof process.getuid === "function" ? process.getuid() === 0 : false);
    if (action === "lock") {
      // macOS 14+ removed CGSession; fall back cleanly to pmset displaysleepnow
      if (existsSync(MACOS_CGSESSION_PATH)) {
        return [MACOS_CGSESSION_PATH, "-suspend"];
      }
      return ["/usr/bin/pmset", "displaysleepnow"];
    }
    if (action === "sleep") return ["/usr/bin/pmset", "sleepnow"];
    if (action === "reboot") {
      return isRoot
        ? ["/sbin/shutdown", "-r", "now"]
        : ["/usr/bin/osascript", "-e", 'tell application "System Events" to restart'];
    }
    if (action === "shutdown") {
      return isRoot
        ? ["/sbin/shutdown", "-h", "now"]
        : ["/usr/bin/osascript", "-e", 'tell application "System Events" to shut down'];
    }
    return null;
  }
  if (platform === "win32") {
    const winDelay = opts?.embedDelay ? String(safeDelay) : "0";
    if (action === "lock") return ["rundll32.exe", "user32.dll,LockWorkStation"];
    if (action === "sleep") {
      // Native SetSuspendState($false,$false,$false) via P/Invoke avoids rundll32 hibernation bug
      return ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", WIN32_SLEEP_PS_CMD];
    }
    if (action === "reboot") return ["shutdown.exe", "/r", "/t", winDelay];
    if (action === "shutdown") return ["shutdown.exe", "/s", "/t", winDelay];
    return null;
  }
  if (platform === "linux") {
    if (action === "lock") return ["loginctl", "lock-sessions"];
    if (action === "sleep") return ["systemctl", "suspend"];
    if (action === "reboot") return ["systemctl", "reboot"];
    if (action === "shutdown") return ["systemctl", "poweroff"];
    return null;
  }
  return null;
}
