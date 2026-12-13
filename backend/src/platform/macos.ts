import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { KvmProvider, SplitModeConfig, UsbHubBinding } from "../config";
import { createPersistentHwClient, HW_WORKER_BIN } from "./hw-client";
import {
  execPlatformQuiet,
  firstExistingPath,
  sanitizeTaskOrUnitName,
  type AudioDeviceInventory,
  type LocalSocketSnapshot,
  type LocalTcpSocket,
  type LocalUdpSocket,
  type PlatformAdapter,
  type PlatformAdapterOptions,
  type PlatformServiceStatus,
  type UsbDeviceInfo,
  type UsbHubInspection,
} from "./types";

const APPLE_INTERNAL_USB_RE =
  /^Apple\s*(USB|T\d|Internal|Embedded|Bus|Root|Virtual|Mobile|Sensor|Keystore|Bluetooth|MagSafe)/i;

/** Matches built-in monitor USB Gigabit Ethernet controllers (Realtek RTL815x, ASIX AX88178/AX88179, generic USB LAN/Ethernet). */
const MONITOR_USB_LAN_RE =
  /USB 10[/_]100[/_]1000(?:[/_]2500)? LAN|\bAX8817[89][A-Z]?\b|\bRTL815[236]\b|Realtek[^\n"]*(?:LAN|Ethernet)|Ethernet Adapter/i;

const MAC_IGNORE_USB_NAMES = new Set([
  "Root",
  "USB3 Gen2 Hub",
  "USB2 Hub",
  "4-Port USB 2.0 Hub",
  "4-Port USB 3.0 Hub",
  "USB2.1 Hub",
  "USB2.0 Hub",
  "Billboard Device",
  "Receiver Update",
]);

function toHex4(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  const n = s.startsWith("0x") || s.startsWith("0X")
    ? Number.parseInt(s.slice(2), 16)
    : Number.parseInt(s, 10);
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) return null;
  return n.toString(16).padStart(4, "0");
}

/** Parses `ioreg -p IOUSB -l -w 0` text output into structured USB devices + VID:PID pairs. */
export function parseMacIoregUsb(output: string): UsbDeviceInfo[] {
  const seen = new Map<string, UsbDeviceInfo>();
  let current: {
    name: string;
    vendorId: string | null;
    productId: string | null;
    vendor?: string;
    isHub: boolean;
  } | null = null;

  const flush = () => {
    if (!current || !current.name) return;
    if (APPLE_INTERNAL_USB_RE.test(current.name)) return;
    if (current.vendorId && current.productId) {
      const vidPid = `${current.vendorId}:${current.productId}`;
      const existing = seen.get(`${vidPid}:${current.name}`);
      if (!existing) {
        seen.set(`${vidPid}:${current.name}`, {
          vidPid,
          name: current.name,
          ...(current.vendor ? { vendor: current.vendor } : {}),
          ...(current.isHub ? { isHub: true } : {}),
        });
      }
    }
  };

  for (const line of output.split("\n")) {
    const nodeMatch = line.match(/\+-o\s+([^@<]+)@[0-9a-fA-F]+/);
    if (nodeMatch) {
      flush();
      const name = nodeMatch[1]!.trim();
      current = {
        name,
        vendorId: null,
        productId: null,
        isHub: /\bhub\b/i.test(name),
      };
      continue;
    }
    if (!current) continue;
    const vidMatch = line.match(/"idVendor"\s*=\s*(0x[0-9a-fA-F]+|\d+)/);
    if (vidMatch) {
      current.vendorId = toHex4(vidMatch[1]!);
      continue;
    }
    const pidMatch = line.match(/"idProduct"\s*=\s*(0x[0-9a-fA-F]+|\d+)/);
    if (pidMatch) {
      current.productId = toHex4(pidMatch[1]!);
      continue;
    }
    const vendorMatch = line.match(/"USB Vendor Name"\s*=\s*"([^"]+)"/);
    if (vendorMatch) {
      current.vendor = vendorMatch[1]!.trim();
      continue;
    }
    const classMatch = line.match(/"bDeviceClass"\s*=\s*(\d+)/);
    if (classMatch && classMatch[1] === "9") {
      current.isHub = true;
    }
  }
  flush();

  return Array.from(seen.values());
}

function defaultMacHwBin(exists: (p: string) => boolean): string | null {
  const envBin = process.env.PANEDECK_HW_BIN?.trim();
  return firstExistingPath([...(envBin ? [envBin] : []), HW_WORKER_BIN], exists);
}

function detectMacKvmBinary(provider: KvmProvider, exists: (p: string) => boolean): string | null {
  if (provider === "deskflow") {
    return firstExistingPath(["/Applications/Deskflow.app/Contents/MacOS/deskflow-core"], exists);
  }
  if (provider === "input-leap") {
    return firstExistingPath(
      [
        "/Applications/InputLeap.app/Contents/MacOS/input-leaps",
        "/opt/homebrew/bin/input-leaps",
        "/usr/local/bin/input-leaps",
      ],
      exists
    );
  }
  return null;
}

function holdMacDisplayWake(seconds = 14): () => void {
  const clamped = Math.max(2, Math.min(30, Math.round(seconds)));
  let released = false;
  let exited = false;
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let exitedPromise: Promise<void> = Promise.resolve();
  try {
    proc = Bun.spawn(["/usr/bin/caffeinate", "-u", "-d", "-t", String(clamped)], {
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore",
    });
    exitedPromise = proc.exited
      .then(() => {
        exited = true;
      })
      .catch(() => {
        exited = true;
      });
  } catch {
    return () => {};
  }
  return () => {
    if (released) return;
    released = true;
    const p = proc;
    proc = null;
    if (!p || exited) return;
    try {
      p.kill("SIGTERM");
    } catch {
      // already exited
    }
    void (async () => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        exitedPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 400);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!exited) {
        try {
          p.kill("SIGKILL");
        } catch {
          // already exited
        }
        await exitedPromise;
      }
    })();
  };
}

export function parseMacUsbHubOutput(stdout: string, binding?: UsbHubBinding): UsbHubInspection {
  if (!stdout) {
    return {
      hubAttachedToMac: false,
      webcamDetected: false,
      monitorLanDetected: false,
      peripherals: [],
    };
  }
  const lines = stdout.split("\n");
  const devices = parseMacIoregUsb(stdout);
  const webcamDetected = lines.some((l) => l.includes("UVC WebCam"));
  const monitorLanDetected = lines.some((l) => MONITOR_USB_LAN_RE.test(l));
  const targetVidPid = binding?.vidPid?.trim().toLowerCase() ?? "";
  const matchedDev = targetVidPid
    ? devices.find((d) => d.vidPid.toLowerCase() === targetVidPid)
    : undefined;
  const hubAttachedToMac = targetVidPid
    ? Boolean(matchedDev)
    : webcamDetected || monitorLanDetected || lines.some((l) => l.includes("4-Port USB 3.0 Hub"));

  const peripherals: string[] = [];
  for (const line of lines) {
    const m = line.match(/\+-o\s+([^@<]+)@[0-9a-fA-F]+/);
    if (!m) continue;
    const name = m[1]!.trim();
    if (!name || APPLE_INTERNAL_USB_RE.test(name) || MAC_IGNORE_USB_NAMES.has(name)) continue;
    if (!peripherals.includes(name)) peripherals.push(name);
  }
  return {
    hubAttachedToMac,
    webcamDetected,
    monitorLanDetected,
    peripherals,
    ...(matchedDev ? { matchedVidPid: matchedDev.vidPid } : {}),
    devices,
  };
}

function createMacKvmMethods(
  exec: PlatformAdapterOptions["exec"],
  exists: (p: string) => boolean
) {
  const run = exec ?? execPlatformQuiet;
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;

  const getKvmServiceStatus = async (
    label: string,
    provider: KvmProvider
  ): Promise<PlatformServiceStatus> => {
    if (provider === "hardware-usb" || provider === "none") {
      return { installed: false, running: false, manager: "none" };
    }
    const cleanLabel = sanitizeTaskOrUnitName(label, "org.deskflow.server");
    const installed = detectMacKvmBinary(provider, exists) !== null;
    const res = await run(["launchctl", "print", `gui/${uid}/${cleanLabel}`], 2500);
    const running = res.code === 0 && /state\s*=\s*running/i.test(res.stdout);
    return { installed, running, manager: "launchd" };
  };

  const startKvmService = async (
    label: string,
    provider: KvmProvider,
    _split?: SplitModeConfig
  ): Promise<{ ok: boolean; error?: string }> => {
    if (provider === "hardware-usb" || provider === "none") return { ok: true };
    const cleanLabel = sanitizeTaskOrUnitName(label, "org.deskflow.server");
    const target = `gui/${uid}/${cleanLabel}`;
    const check = await run(["launchctl", "print", target], 2500);
    if (check.code !== 0) {
      const plistPath = join(homedir(), "Library", "LaunchAgents", `${cleanLabel}.plist`);
      const boot = await run(["launchctl", "bootstrap", `gui/${uid}`, plistPath], 3000);
      if (boot.code !== 0 && !/already|exists/i.test(boot.stderr)) {
        return { ok: false, error: boot.stderr || "launchctl_bootstrap_failed" };
      }
    }
    const kick = await run(["launchctl", "kickstart", "-k", target], 3000);
    return kick.code === 0
      ? { ok: true }
      : { ok: false, error: kick.stderr || "launchctl_kickstart_failed" };
  };

  const stopKvmService = async (
    label: string,
    provider: KvmProvider
  ): Promise<{ ok: boolean; error?: string }> => {
    if (provider === "hardware-usb" || provider === "none") return { ok: true };
    const cleanLabel = sanitizeTaskOrUnitName(label, "org.deskflow.server");
    const target = `gui/${uid}/${cleanLabel}`;
    const res = await run(["launchctl", "kill", "SIGKILL", target], 2000);
    if (res.code !== 0) {
      const bootout = await run(["launchctl", "bootout", target], 2500);
      if (
        bootout.code !== 0 &&
        !/Could not find service|No such process|not loaded|No such file/i.test(bootout.stderr)
      ) {
        return { ok: false, error: bootout.stderr || res.stderr || "launchctl_stop_failed" };
      }
    }
    return { ok: true };
  };

  return {
    detectKvmBinary: (provider: KvmProvider) => detectMacKvmBinary(provider, exists),
    getKvmServiceStatus,
    startKvmService,
    stopKvmService,
  };
}

/** macOS PlatformAdapter supporting launchctl, IOUSB VID:PID inspection, CoreAudio, and caffeinate. */
export function createMacosPlatformAdapter(opts?: PlatformAdapterOptions): PlatformAdapter {
  const exec = opts?.exec ?? execPlatformQuiet;
  const hasCustomExec = Boolean(opts?.exec);
  const exists = opts?.exists ?? existsSync;
  const resolveHwBin = () =>
    opts?.hwBin !== undefined ? opts.hwBin : defaultMacHwBin(exists);
  let audioClient: ReturnType<typeof createPersistentHwClient> | null = null;
  let audioClientBin = "";

  const callHwAudio = async (args: string[], timeoutMs: number): Promise<Record<string, unknown> | null> => {
    if (opts?.ddc && !hasCustomExec) {
      return opts.ddc.run(args);
    }
    const bin = resolveHwBin();
    if (!bin) return null;
    if (hasCustomExec) {
      const res = await exec([bin, ...args], timeoutMs);
      if (!res.stdout) return null;
      try {
        return JSON.parse(res.stdout) as Record<string, unknown>;
      } catch {
        // Malformed CoreAudio JSON from worker; report unavailable cleanly.
        return null;
      }
    }
    if (!audioClient || audioClientBin !== bin) {
      audioClient?.close();
      audioClient = createPersistentHwClient(bin);
      audioClientBin = bin;
    }
    return audioClient.call(args);
  };

  let inflightIoreg: Promise<string> | null = null;
  let cachedIoreg: { stdout: string; at: number } | null = null;
  const IOREG_CACHE_TTL_MS = 1_500;
  const SOCKET_CACHE_TTL_MS = 500;
  let socketCacheGen = 0;
  const cachedSockets = new Map<string, { snapshot: LocalSocketSnapshot; at: number }>();
  const inflightSockets = new Map<string, Promise<LocalSocketSnapshot | null>>();

  const invalidateLocalSocketsCache = () => {
    socketCacheGen++;
    cachedSockets.clear();
    inflightSockets.clear();
  };

  const readMacIoregUsb = async (): Promise<string> => {
    if (!hasCustomExec && cachedIoreg && Date.now() - cachedIoreg.at < IOREG_CACHE_TTL_MS) {
      return cachedIoreg.stdout;
    }
    if (inflightIoreg) return inflightIoreg;
    const task = exec(["ioreg", "-p", "IOUSB", "-l", "-w", "0"], 3000).then((res) => {
      if (!hasCustomExec && res.stdout) {
        cachedIoreg = { stdout: res.stdout, at: Date.now() };
      }
      return res.stdout;
    });
    inflightIoreg = task;
    try {
      return await task;
    } finally {
      if (inflightIoreg === task) inflightIoreg = null;
    }
  };

  const inspectUsbDevices = async (): Promise<UsbDeviceInfo[]> => {
    const stdout = await readMacIoregUsb();
    return stdout ? parseMacIoregUsb(stdout) : [];
  };

  const inspectUsbHub = async (binding?: UsbHubBinding): Promise<UsbHubInspection> => {
    const stdout = await readMacIoregUsb();
    return parseMacUsbHubOutput(stdout, binding);
  };

  const inspectAudioDevices = async (): Promise<AudioDeviceInventory | null> => {
    const parsed = (await callHwAudio(["audio-devices"], 2000)) as {
      ok?: boolean;
      defaultOutput?: string;
      outputs?: string[];
      inputs?: string[];
    } | null;
    if (!parsed?.ok || !Array.isArray(parsed.outputs) || !Array.isArray(parsed.inputs)) {
      return null;
    }
    return {
      defaultOutput: typeof parsed.defaultOutput === "string" ? parsed.defaultOutput : "",
      outputs: parsed.outputs,
      inputs: parsed.inputs,
    };
  };

  const setDefaultAudioOutput = async (
    deviceName: string
  ): Promise<{ ok: boolean; previous?: string; selected?: string; error?: string }> => {
    if (!(opts?.ddc && !hasCustomExec) && !resolveHwBin()) {
      return { ok: false, error: "coreaudio_unavailable" };
    }
    const parsed = await callHwAudio(["audio-set-output", deviceName], 2500);
    if (!parsed) return { ok: false, error: "coreaudio_set_failed" };
    return parsed as { ok: boolean; previous?: string; selected?: string; error?: string };
  };

  const inspectLocalSockets = async (
    ports: number[],
    sockOpts?: { useCache?: boolean }
  ): Promise<LocalSocketSnapshot | null> => {
    const cleanPorts = Array.from(
      new Set(ports.map((p) => Math.round(p)).filter((p) => Number.isInteger(p) && p > 0 && p <= 65535))
    ).sort((a, b) => a - b);
    const cacheKey = cleanPorts.join(",");
    const useCache = Boolean(sockOpts?.useCache);
    if (useCache) {
      const cached = cachedSockets.get(cacheKey);
      if (cached && Date.now() - cached.at < SOCKET_CACHE_TTL_MS) {
        return cached.snapshot;
      }
      const pending = inflightSockets.get(cacheKey);
      if (pending) return pending;
    }

    const myGen = socketCacheGen;
    const run = (async (): Promise<LocalSocketSnapshot | null> => {
      const args = cleanPorts.length > 0 ? ["net-ports", "--ports", cacheKey] : ["net-ports"];
      const parsed = (await callHwAudio(args, 1500)) as {
        ok?: boolean;
        tcp?: unknown;
        udp?: unknown;
      } | null;
      if (!parsed || parsed.ok !== true || !Array.isArray(parsed.tcp) || !Array.isArray(parsed.udp)) {
        return null;
      }
      const tcp: LocalTcpSocket[] = [];
      for (const item of parsed.tcp) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const state = rec.state === "LISTEN" || rec.state === "ESTABLISHED" ? rec.state : null;
        const localPort = typeof rec.localPort === "number" ? rec.localPort : -1;
        if (!state || localPort <= 0) continue;
        tcp.push({
          pid: typeof rec.pid === "number" ? rec.pid : 0,
          proc: typeof rec.proc === "string" ? rec.proc : "",
          localPort,
          remoteIp: typeof rec.remoteIp === "string" ? rec.remoteIp : "",
          remotePort: typeof rec.remotePort === "number" ? rec.remotePort : 0,
          state,
        });
      }
      const udp: LocalUdpSocket[] = [];
      for (const item of parsed.udp) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const localPort = typeof rec.localPort === "number" ? rec.localPort : -1;
        if (localPort <= 0) continue;
        udp.push({
          pid: typeof rec.pid === "number" ? rec.pid : 0,
          proc: typeof rec.proc === "string" ? rec.proc : "",
          localPort,
        });
      }
      const snapshot: LocalSocketSnapshot = { tcp, udp };
      if (myGen === socketCacheGen) {
        cachedSockets.set(cacheKey, { snapshot, at: Date.now() });
      }
      return snapshot;
    })();

    if (!useCache) {
      return run;
    }

    inflightSockets.set(cacheKey, run);
    try {
      return await run;
    } finally {
      if (inflightSockets.get(cacheKey) === run) {
        inflightSockets.delete(cacheKey);
      }
    }
  };

  const kvm = createMacKvmMethods(opts?.exec, exists);

  return {
    platform: "darwin",
    displayName: "macOS",
    inspectUsbDevices,
    inspectUsbHub,
    holdDisplayWake: holdMacDisplayWake,
    inspectAudioDevices,
    setDefaultAudioOutput,
    inspectLocalSockets,
    invalidateLocalSocketsCache,
    close: () => {
      invalidateLocalSocketsCache();
      audioClient?.close();
      audioClient = null;
      audioClientBin = "";
    },
    ...kvm,
  };
}
