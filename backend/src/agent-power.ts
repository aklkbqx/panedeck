import { existsSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import {
  APP_VERSION,
  sanitizeBroadcastIp,
  sanitizeMacAddress,
  type HostPowerAction,
} from "./config";
import { inspectConnectedDisplays, inspectDisplaySummary, type DdcRunner } from "./ddc";
import {
  buildOsPowerCommand,
  collectLocalMacAddresses,
  probeTcpDetailed,
  sendStaggeredWolUdp,
} from "./hosts/network-probes";
import { execPlatformQuiet } from "./platform";

function quietFields(getQuietUntilMs?: () => number) {
  const until = getQuietUntilMs?.() ?? 0;
  const remaining = Math.max(0, until - Date.now());
  return remaining > 0
    ? { ddcQuietUntilMs: until, ddcQuietRemainingMs: remaining }
    : {};
}

export async function handleAgentRemoteHealth(opts: {
  ddc: DdcRunner;
  baseCapabilities: string[];
  allowPower: boolean;
  allowInput: boolean;
  allowVideo?: boolean;
  videoAvailable?: boolean;
  platform?: NodeJS.Platform;
  getQuietUntilMs?: () => number;
}) {
  const osPlatform = opts.platform ?? process.platform;
  const inputSupported = opts.allowInput && osPlatform !== "linux";
  const videoEnabled = Boolean(opts.allowVideo && opts.videoAvailable);
  const remoteProbePorts = [47984, 47989, 3389, 5900] as const;
  const [streamPorts, display] = await Promise.all([
    Promise.all(remoteProbePorts.map((p) => probeTcpDetailed("127.0.0.1", p, 180))),
    inspectDisplaySummary(opts.ddc).catch(() => null),
  ]);
  const openRemotePorts = remoteProbePorts.filter((_, idx) => streamPorts[idx] === "open");
  const streamDaemonOpen = openRemotePorts.length > 0;
  return {
    ok: true as const,
    service: "panedeck-node-agent",
    version: APP_VERSION,
    os: osPlatform,
    host: osHostname().replace(/\.local$/i, ""),
    capabilities: opts.baseCapabilities,
    macAddresses: collectLocalMacAddresses(),
    powerCapabilities: opts.allowPower ? (["lock", "sleep", "reboot", "shutdown"] as const) : [],
    inputEnabled: inputSupported,
    videoEnabled,
    openRemotePorts,
    remoteReady: streamDaemonOpen || inputSupported || videoEnabled,
    lockScreenActive: null as boolean | null,
    ...quietFields(opts.getQuietUntilMs),
    ...(display?.pixelWidth && display?.pixelHeight
      ? {
          activeDisplay: {
            width: display.pixelWidth,
            height: display.pixelHeight,
            aspectRatio: display.aspectRatio ?? "16:9",
          },
        }
      : {}),
  };
}

export async function handleAgentDisplayInspect(
  ddc: DdcRunner,
  armQuietWindow: (ms: number) => void,
  getQuietUntilMs?: () => number
) {
  const summary = await inspectDisplaySummary(ddc);
  if (summary.physicalCount === 0 && !summary.edidMissing) {
    const list = await inspectConnectedDisplays(ddc, { skipDdcProbe: true }).catch(() => []);
    const zeroVendor = list.find(
      (d) =>
        !d.builtin &&
        !d.asleep &&
        (d.edidMissing || (d.vendorHex !== undefined && /^(?:0x)?0+$/i.test(d.vendorHex.trim())))
    );
    if (zeroVendor) {
      armQuietWindow(4000);
      return {
        ...summary,
        name: "EDID Missing (Fallback)",
        resolution:
          zeroVendor.pixelWidth && zeroVendor.pixelHeight
            ? `${zeroVendor.pixelWidth} × ${zeroVendor.pixelHeight}`
            : summary.resolution,
        refreshHz: zeroVendor.refreshHz ?? summary.refreshHz,
        asleep: false,
        pixelWidth: zeroVendor.pixelWidth ?? summary.pixelWidth,
        pixelHeight: zeroVendor.pixelHeight ?? summary.pixelHeight,
        physicalCount: 0,
        edidMissing: true,
        ...quietFields(getQuietUntilMs),
      };
    }
  }
  if (summary.edidMissing) armQuietWindow(4000);
  return {
    ...summary,
    ...quietFields(getQuietUntilMs),
  };
}

export async function handleAgentRetrainDisplay(opts: {
  ddc: DdcRunner;
  body?: { sleepMs?: number; quietMs?: number };
  armQuietWindow: (ms: number) => void;
  clearWakeHold: () => void;
  acquireWakeHold: (seconds: number) => void;
  getQuietUntilMs?: () => number;
}) {
  const sleepMs =
    typeof opts.body?.sleepMs === "number"
      ? Math.max(1000, Math.min(5000, Math.round(opts.body.sleepMs)))
      : 2400;
  const quietMs = typeof opts.body?.quietMs === "number" ? opts.body.quietMs : 6500;
  opts.armQuietWindow(quietMs);
  opts.clearWakeHold();
  let res = await opts.ddc.run(["retrain-display", "--sleep-ms", String(sleepMs)]);
  if (res.ok === false && res.error === "invalid_arguments" && process.platform === "darwin") {
    try {
      const p = Bun.spawn(["/usr/bin/pmset", "displaysleepnow"], { stdout: "ignore", stderr: "ignore" });
      await p.exited;
      await Bun.sleep(sleepMs);
      await opts.ddc.run(["wake"]);
      res = { ok: true, retrained: true, sleepMs, via: "agent-pmset-fallback" };
    } catch (err) {
      res = { ok: false, error: err instanceof Error ? err.message : "pmset_fallback_failed" };
    }
  }
  opts.acquireWakeHold(12);
  return { ...res, ...quietFields(opts.getQuietUntilMs) };
}

export async function runDefaultPowerExec(cmd: string[]): Promise<void> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "pipe" });
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) {
      const detail = stderr.trim();
      console.error(`[panedeck-agent] power command failed (${cmd[0] ?? "cmd"}, code=${code})${detail ? `: ${detail}` : ""}`);
    }
  } catch (err) {
    console.error(`[panedeck-agent] power command spawn failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function handleAgentWol(opts: {
  ddc: DdcRunner;
  body: { mac: string; broadcast?: string; port?: number; burst?: number };
  set: { status?: number | string };
}) {
  const trimmedMac = opts.body.mac.trim();
  const normalizedMac = /^[0-9a-fA-F]{12}$/.test(trimmedMac)
    ? trimmedMac.match(/.{2}/g)!.join(":")
    : trimmedMac;
  const mac = sanitizeMacAddress(normalizedMac);
  if (!mac) {
    opts.set.status = 400;
    return { ok: false as const, error: "invalid_mac" };
  }
  const rawBcast =
    typeof opts.body.broadcast === "string" && opts.body.broadcast.trim() ? opts.body.broadcast.trim() : "";
  const broadcast = rawBcast ? sanitizeBroadcastIp(rawBcast) : "255.255.255.255";
  if (rawBcast && !broadcast) {
    opts.set.status = 400;
    return { ok: false as const, error: "invalid_broadcast_ip" };
  }
  const portVal = opts.body.port ?? 9;
  if (portVal !== 7 && portVal !== 9) {
    opts.set.status = 400;
    return { ok: false as const, error: "invalid_wol_port" };
  }
  const burst = Math.max(1, Math.min(5, Math.round(opts.body.burst ?? 3)));
  // Send multi-NIC UDP WoL directly so WoL never blocks behind DDC I2C queues.
  const udp = await sendStaggeredWolUdp(mac, [broadcast], portVal, burst);
  if (udp.ok) {
    return { ok: true as const, via: "agent-udp", mac, broadcast, port: portVal, burst };
  }
  const hw = await opts.ddc.run(["wol", mac, broadcast, String(portVal), String(burst)]);
  if (hw.ok) {
    return { ok: true as const, via: "panedeck-hw-wol", mac, broadcast, port: portVal, burst };
  }
  opts.set.status = 502;
  return { ok: false as const, error: udp.error ?? String(hw.error ?? "wol_send_failed") };
}

function resolveReliablePowerCommand(
  action: HostPowerAction,
  platform: NodeJS.Platform
): string[] | null {
  if (platform === "darwin") {
    if (action === "lock") {
      const legacy = "/System/Library/CoreServices/Menu Extras/User.menu/Contents/Resources/CGSession";
      return existsSync(legacy) ? [legacy, "-suspend"] : ["/usr/bin/pmset", "displaysleepnow"];
    }
    if (action === "sleep") return ["/usr/bin/pmset", "sleepnow"];
    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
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
    if (action === "sleep") {
      return [
        "powershell.exe",
        "-NoProfile",
        "-Command",
        "Add-Type -MemberDefinition '[DllImport(\"powrprof.dll\")] public static extern bool SetSuspendState(bool h,bool f,bool d);' -Name PdPwr -Namespace W; [W.PdPwr]::SetSuspendState($false,$false,$false) | Out-Null",
      ];
    }
    // Pass 0 to shutdown.exe /t because handleAgentPower already waits delaySec via setTimeout.
    return buildOsPowerCommand(action, platform, 0);
  }
  return buildOsPowerCommand(action, platform, 0);
}

export function handleAgentPower(opts: {
  allowPower: boolean;
  body: { action: HostPowerAction; delaySec?: number };
  set: { status?: number | string };
  pendingPowerTimers: Set<ReturnType<typeof setTimeout>>;
  powerExec: (cmd: string[]) => Promise<void> | void;
  ddc?: DdcRunner;
  platform?: NodeJS.Platform;
}) {
  if (!opts.allowPower) {
    opts.set.status = 403;
    return { ok: false as const, error: "power_disabled" };
  }
  const osPlatform = opts.platform ?? process.platform;
  const action = opts.body.action;
  const delaySec = Math.max(0, Math.min(30, Math.round(opts.body.delaySec ?? 1)));
  const useNativeMacLock = osPlatform === "darwin" && action === "lock" && Boolean(opts.ddc);
  const cmd = resolveReliablePowerCommand(action, osPlatform);
  if (!useNativeMacLock && !cmd) {
    opts.set.status = 501;
    return { ok: false as const, error: "unsupported_power_action" };
  }
  if (!useNativeMacLock && cmd?.[0]?.startsWith("/") && !existsSync(cmd[0])) {
    opts.set.status = 501;
    return { ok: false as const, error: "power_command_unavailable" };
  }
  const waitMs = action === "lock" ? Math.min(150, delaySec * 1000) : Math.max(200, delaySec * 1000);
  const timer = setTimeout(() => {
    opts.pendingPowerTimers.delete(timer);
    void (async () => {
      if (useNativeMacLock && opts.ddc) {
        const res = await opts.ddc.run(["lock-screen"]).catch(() => ({ ok: false }));
        if (res.ok === true) return;
      }
      if (cmd) {
        await Promise.resolve(opts.powerExec(cmd)).catch(() => undefined);
      }
    })();
  }, waitMs);
  opts.pendingPowerTimers.add(timer);
  return { ok: true as const, action, delaySec, scheduled: true as const };
}

const SAFE_SSH_ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;
const PEER_REVIVE_COOLDOWN_MS = 30_000;
const PEER_REVIVE_PS_CMD =
  "powershell -NoProfile -NonInteractive -Command \"Start-ScheduledTask -TaskName 'PaneDeck-Peer-Relay'\"";

/** Shared bounded-cooldown LAN SSH helper that restarts the Windows Peer Relay Scheduled Task. */
export async function reviveWindowsPeerViaSsh(opts: {
  windowsSshAlias?: string;
  cooldowns: Map<string, number>;
  customExec?: (cmd: string[]) => Promise<void> | void;
}): Promise<{ ok: boolean; status: number; via: "ssh" | "none"; throttled?: boolean; error?: string }> {
  const rawAlias =
    opts.windowsSshAlias === undefined || opts.windowsSshAlias === ""
      ? "windows"
      : opts.windowsSshAlias.trim();
  if (!SAFE_SSH_ALIAS_RE.test(rawAlias)) {
    return { ok: false, status: 400, via: "none", error: "invalid_ssh_alias" };
  }
  const now = Date.now();
  if (now < (opts.cooldowns.get(rawAlias) ?? 0)) {
    return { ok: true, status: 200, via: "ssh", throttled: true };
  }
  opts.cooldowns.set(rawAlias, now + PEER_REVIVE_COOLDOWN_MS);
  const sshCmd = [
    "ssh",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=3",
    "-o",
    "ServerAliveInterval=2",
    "--",
    rawAlias,
    PEER_REVIVE_PS_CMD,
  ];
  if (opts.customExec) {
    await opts.customExec(sshCmd);
    return { ok: true, status: 200, via: "ssh" };
  }
  const res = await execPlatformQuiet(sshCmd, 8000);
  if (res.code !== 0) {
    opts.cooldowns.delete(rawAlias);
    return {
      ok: false,
      status: 502,
      via: "ssh",
      error: res.stderr || res.stdout || "peer_revive_ssh_failed",
    };
  }
  return { ok: true, status: 200, via: "ssh" };
}

/** Revives the Windows Peer Relay Scheduled Task over LAN SSH with strict alias validation and cooldown. */
export async function handleAgentPeerRevive(opts: {
  body?: { windowsSshAlias?: string };
  set: { status?: number | string };
  cooldowns: Map<string, number>;
  powerExec?: (cmd: string[]) => Promise<void> | void;
  hasCustomPowerExec: boolean;
}) {
  const res = await reviveWindowsPeerViaSsh({
    windowsSshAlias: opts.body?.windowsSshAlias,
    cooldowns: opts.cooldowns,
    customExec: opts.hasCustomPowerExec ? opts.powerExec : undefined,
  });
  if (res.status !== 200) opts.set.status = res.status;
  return {
    ok: res.ok,
    via: res.via,
    ...(res.throttled ? { throttled: true as const } : {}),
    ...(res.error ? { error: res.error } : {}),
  };
}
