import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { KvmProvider, SplitModeConfig, UsbHubBinding } from "../config";
import {
  execPlatformQuiet,
  firstExistingPath,
  sanitizeTaskOrUnitName,
  type AudioDeviceInventory,
  type PlatformAdapter,
  type PlatformAdapterOptions,
  type PlatformServiceStatus,
  type UsbDeviceInfo,
  type UsbHubInspection,
} from "./types";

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
    if (current.name.startsWith("Apple")) return;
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
  const nativeDir = join(import.meta.dir, "../../native");
  return firstExistingPath([join(nativeDir, "panedeck-hw-bin")], exists);
}

/** macOS PlatformAdapter supporting launchctl, IOUSB VID:PID inspection, CoreAudio, and caffeinate. */
export function createMacosPlatformAdapter(opts?: PlatformAdapterOptions): PlatformAdapter {
  const exec = opts?.exec ?? execPlatformQuiet;
  const exists = opts?.exists ?? existsSync;
  const resolveHwBin = () =>
    opts?.hwBin !== undefined ? opts.hwBin : defaultMacHwBin(exists);

  const inspectUsbDevices = async (): Promise<UsbDeviceInfo[]> => {
    const res = await exec(["ioreg", "-p", "IOUSB", "-l", "-w", "0"], 3000);
    if (!res.stdout) return [];
    return parseMacIoregUsb(res.stdout);
  };

  const inspectUsbHub = async (binding?: UsbHubBinding): Promise<UsbHubInspection> => {
    const res = await exec(["ioreg", "-p", "IOUSB", "-l", "-w", "0"], 3000);
    if (!res.stdout) {
      return {
        hubAttachedToMac: false,
        webcamDetected: false,
        monitorLanDetected: false,
        peripherals: [],
      };
    }

    const lines = res.stdout.split("\n");
    const devices = parseMacIoregUsb(res.stdout);
    const webcamDetected = lines.some((l) => l.includes("UVC WebCam"));
    const monitorLanDetected = lines.some(
      (l) => l.includes("USB 10/100/1000 LAN") || l.includes("USB 10_100_1000 LAN")
    );

    const targetVidPid = binding?.vidPid?.trim().toLowerCase() ?? "";
    const matchedDev = targetVidPid
      ? devices.find((d) => d.vidPid.toLowerCase() === targetVidPid)
      : undefined;

    const hubAttachedToMac = targetVidPid
      ? Boolean(matchedDev)
      : webcamDetected ||
        monitorLanDetected ||
        lines.some((l) => l.includes("4-Port USB 3.0 Hub"));

    const peripherals: string[] = [];
    for (const line of lines) {
      const m = line.match(/\+-o\s+([^@<]+)@[0-9a-fA-F]+/);
      if (!m) continue;
      const name = m[1]!.trim();
      if (!name || name.startsWith("Apple") || MAC_IGNORE_USB_NAMES.has(name)) continue;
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
  };

  const holdDisplayWake = (seconds = 14): (() => void) => {
    const clamped = Math.max(2, Math.min(30, Math.round(seconds)));
    let released = false;
    let proc: ReturnType<typeof Bun.spawn> | null = null;
    try {
      proc = Bun.spawn(["/usr/bin/caffeinate", "-u", "-d", "-t", String(clamped)], {
        stdout: "ignore",
        stderr: "ignore",
        stdin: "ignore",
      });
    } catch {
      return () => {};
    }
    return () => {
      if (released) return;
      released = true;
      try {
        proc?.kill("SIGTERM");
      } catch {
        // already exited
      }
      proc = null;
    };
  };

  const inspectAudioDevices = async (): Promise<AudioDeviceInventory | null> => {
    const bin = resolveHwBin();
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
  };

  const setDefaultAudioOutput = async (
    deviceName: string
  ): Promise<{ ok: boolean; previous?: string; selected?: string; error?: string }> => {
    const bin = resolveHwBin();
    if (!bin) return { ok: false, error: "coreaudio_unavailable" };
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
  };

  const detectKvmBinary = (provider: KvmProvider): string | null => {
    if (provider === "deskflow") {
      return firstExistingPath(
        ["/Applications/Deskflow.app/Contents/MacOS/deskflow-core"],
        exists
      );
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
  };

  const uid = typeof process.getuid === "function" ? process.getuid() : 501;

  const getKvmServiceStatus = async (
    label: string,
    provider: KvmProvider
  ): Promise<PlatformServiceStatus> => {
    if (provider === "hardware-usb" || provider === "none") {
      return { installed: false, running: false, manager: "none" };
    }
    const cleanLabel = sanitizeTaskOrUnitName(label, "org.deskflow.server");
    const installed = detectKvmBinary(provider) !== null;
    const res = await exec(["launchctl", "print", `gui/${uid}/${cleanLabel}`], 2500);
    const running = res.code === 0 && /state\s*=\s*running/i.test(res.stdout);
    return { installed, running, manager: "launchd" };
  };

  const startKvmService = async (
    label: string,
    provider: KvmProvider,
    _split?: SplitModeConfig
  ): Promise<{ ok: boolean; error?: string }> => {
    if (provider === "hardware-usb" || provider === "none") {
      return { ok: true };
    }
    const cleanLabel = sanitizeTaskOrUnitName(label, "org.deskflow.server");
    const target = `gui/${uid}/${cleanLabel}`;
    const check = await exec(["launchctl", "print", target], 2500);
    if (check.code !== 0) {
      const plistPath = join(homedir(), "Library", "LaunchAgents", `${cleanLabel}.plist`);
      const boot = await exec(["launchctl", "bootstrap", `gui/${uid}`, plistPath], 3000);
      if (boot.code !== 0 && !/already|exists/i.test(boot.stderr)) {
        return { ok: false, error: boot.stderr || "launchctl_bootstrap_failed" };
      }
    }
    const kick = await exec(["launchctl", "kickstart", "-k", target], 3000);
    return kick.code === 0
      ? { ok: true }
      : { ok: false, error: kick.stderr || "launchctl_kickstart_failed" };
  };

  const stopKvmService = async (
    label: string,
    provider: KvmProvider
  ): Promise<{ ok: boolean; error?: string }> => {
    if (provider === "hardware-usb" || provider === "none") {
      return { ok: true };
    }
    const cleanLabel = sanitizeTaskOrUnitName(label, "org.deskflow.server");
    const target = `gui/${uid}/${cleanLabel}`;
    const res = await exec(["launchctl", "kill", "SIGTERM", target], 2500);
    if (res.code !== 0) {
      await exec(["launchctl", "bootout", target], 2500);
    }
    return { ok: true };
  };

  return {
    platform: "darwin",
    displayName: "macOS",
    inspectUsbDevices,
    inspectUsbHub,
    holdDisplayWake,
    inspectAudioDevices,
    setDefaultAudioOutput,
    detectKvmBinary,
    getKvmServiceStatus,
    startKvmService,
    stopKvmService,
  };
}
