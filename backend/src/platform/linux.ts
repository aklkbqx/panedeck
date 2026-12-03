import { existsSync, readdirSync, readFileSync } from "node:fs";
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

function readTrimmed(filePath: string): string {
  try {
    return readFileSync(filePath, "utf8").trim();
  } catch {
    return "";
  }
}

/** Zero-subprocess reader for `/sys/bus/usb/devices` exposing vendor/product VID:PID + labels. */
export function readLinuxSysfsUsb(root = "/sys/bus/usb/devices"): UsbDeviceInfo[] {
  let entries: string[];
  try {
    entries = readdirSync(root).sort();
  } catch {
    return [];
  }

  const out: UsbDeviceInfo[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.includes(":")) continue; // skip per-interface subdirs like 1-2:1.0
    const dir = join(root, entry);
    const idVendor = readTrimmed(join(dir, "idVendor")).toLowerCase();
    const idProduct = readTrimmed(join(dir, "idProduct")).toLowerCase();
    if (!/^[0-9a-f]{4}$/.test(idVendor) || !/^[0-9a-f]{4}$/.test(idProduct)) continue;
    if (idVendor === "1d6b") continue; // Linux Foundation root hub

    const vidPid = `${idVendor}:${idProduct}`;
    const product = readTrimmed(join(dir, "product"));
    const manufacturer = readTrimmed(join(dir, "manufacturer"));
    const devClass = readTrimmed(join(dir, "bDeviceClass")).toLowerCase();
    const name = product || (manufacturer ? `${manufacturer} (${vidPid})` : `USB Device (${vidPid})`);
    const key = `${vidPid}:${name}`;
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({
      vidPid,
      name,
      ...(manufacturer ? { vendor: manufacturer } : {}),
      ...(devClass === "09" || /\bhub\b/i.test(name) ? { isHub: true } : {}),
    });
  }
  return out;
}

export interface WpctlSinkEntry {
  id: string;
  name: string;
  isDefault: boolean;
}

/** Parses `wpctl status` (PipeWire) Audio → Sinks list cleanly. */
export function parseWpctlSinks(stdout: string): WpctlSinkEntry[] {
  const sinks: WpctlSinkEntry[] = [];
  let inAudio = false;
  let inSinks = false;

  for (const rawLine of stdout.split("\n")) {
    const clean = rawLine.replace(/[│├└─]/g, " ");
    const trimmed = clean.trim();
    if (/^Audio\b/i.test(trimmed)) {
      inAudio = true;
      inSinks = false;
      continue;
    }
    if (inAudio && /^(Video|Settings)\b/i.test(trimmed)) {
      break;
    }
    if (!inAudio) continue;
    if (/^Sinks:/i.test(trimmed)) {
      inSinks = true;
      continue;
    }
    if (inSinks && /^(Sources:|Sink endpoints:|Source endpoints:|Streams:|Filters:)/i.test(trimmed)) {
      inSinks = false;
      continue;
    }
    if (!inSinks) continue;

    const m = trimmed.match(/^(\*?)\s*(\d+)\.\s+(.+?)(?:\s+\[vol:[^\]]*\])?$/);
    if (m) {
      sinks.push({
        isDefault: m[1] === "*",
        id: m[2]!,
        name: m[3]!.trim(),
      });
    }
  }
  return sinks;
}

/** Parses `wpctl status` (PipeWire) Audio → Sources list cleanly. */
export function parseWpctlSources(stdout: string): WpctlSinkEntry[] {
  const sources: WpctlSinkEntry[] = [];
  let inAudio = false;
  let inSources = false;

  for (const rawLine of stdout.split("\n")) {
    const clean = rawLine.replace(/[│├└─]/g, " ");
    const trimmed = clean.trim();
    if (/^Audio\b/i.test(trimmed)) {
      inAudio = true;
      inSources = false;
      continue;
    }
    if (inAudio && /^(Video|Settings)\b/i.test(trimmed)) {
      break;
    }
    if (!inAudio) continue;
    if (/^Sources:/i.test(trimmed)) {
      inSources = true;
      continue;
    }
    if (inSources && /^(Sinks:|Sink endpoints:|Source endpoints:|Streams:|Filters:)/i.test(trimmed)) {
      inSources = false;
      continue;
    }
    if (!inSources) continue;

    const m = trimmed.match(/^(\*?)\s*(\d+)\.\s+(.+?)(?:\s+\[vol:[^\]]*\])?$/);
    if (m) {
      sources.push({
        isDefault: m[1] === "*",
        id: m[2]!,
        name: m[3]!.trim(),
      });
    }
  }
  return sources;
}

/** Parses PulseAudio `pactl info` + `pactl list short sinks` (+ optional `sources`) output. */
export function parsePactlSinks(
  infoStdout: string,
  sinksStdout: string,
  sourcesStdout = ""
): AudioDeviceInventory | null {
  const defaultMatch = infoStdout.match(/Default Sink:\s*(.+)/i);
  const defaultOutput = defaultMatch ? defaultMatch[1]!.trim() : "";
  const outputs: string[] = [];
  for (const line of sinksStdout.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols.length >= 2 && cols[1]) {
      outputs.push(cols[1].trim());
    }
  }
  const inputs: string[] = [];
  for (const line of sourcesStdout.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols.length >= 2 && cols[1] && !cols[1].endsWith(".monitor")) {
      inputs.push(cols[1].trim());
    }
  }
  if (outputs.length === 0 && !defaultOutput) return null;
  return {
    defaultOutput: defaultOutput || outputs[0] || "",
    outputs,
    inputs,
  };
}

const LINUX_MONITOR_USB_LAN_RE =
  /10[/_]100[/_]1000(?:[/_]2500)?|\bAX8817[89][A-Z]?\b|\bRTL815[236]\b|realtek[^\n"]*(?:lan|ethernet|gbe|nic)|ethernet/i;

/** Linux PlatformAdapter supporting sysfs VID:PID USB, PipeWire/PulseAudio, systemd-inhibit, and systemctl --user. */
export function createLinuxPlatformAdapter(opts?: PlatformAdapterOptions): PlatformAdapter {
  const exec = opts?.exec ?? execPlatformQuiet;
  const exists = opts?.exists ?? existsSync;
  const sysUsbRoot = opts?.sysUsbRoot ?? "/sys/bus/usb/devices";

  const inspectUsbDevices = async (): Promise<UsbDeviceInfo[]> => readLinuxSysfsUsb(sysUsbRoot);

  const inspectUsbHub = async (binding?: UsbHubBinding): Promise<UsbHubInspection> => {
    const devices = readLinuxSysfsUsb(sysUsbRoot);
    const targetVidPid = binding?.vidPid?.trim().toLowerCase() ?? "";
    const matchedDev = targetVidPid
      ? devices.find((d) => d.vidPid.toLowerCase() === targetVidPid)
      : undefined;
    const webcamDetected = devices.some((d) => /webcam|camera|uvc/i.test(d.name));
    const monitorLanDetected = devices.some((d) => LINUX_MONITOR_USB_LAN_RE.test(d.name));
    const hubAttachedToMac = targetVidPid
      ? Boolean(matchedDev)
      : webcamDetected || monitorLanDetected || devices.some((d) => Boolean(d.isHub));
    const peripherals = devices.filter((d) => !d.isHub).map((d) => d.name);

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
      proc = Bun.spawn(
        [
          "systemd-inhibit",
          "--what=idle:sleep",
          "--who=PaneDeck",
          "--why=Display mode transition",
          "--mode=block",
          "sleep",
          String(clamped),
        ],
        { stdout: "ignore", stderr: "ignore", stdin: "ignore" }
      );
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
    const wp = await exec(["wpctl", "status"], 2500);
    if (wp.code === 0 && wp.stdout) {
      const sinks = parseWpctlSinks(wp.stdout);
      const sources = parseWpctlSources(wp.stdout);
      if (sinks.length > 0) {
        const def = sinks.find((s) => s.isDefault) ?? sinks[0]!;
        return {
          defaultOutput: def.name,
          outputs: sinks.map((s) => s.name),
          inputs: sources.map((s) => s.name),
        };
      }
    }

    const [info, sinksRes, sourcesRes] = await Promise.all([
      exec(["pactl", "info"], 2500),
      exec(["pactl", "list", "short", "sinks"], 2500),
      exec(["pactl", "list", "short", "sources"], 2500),
    ]);
    if (sinksRes.code === 0 && sinksRes.stdout) {
      return parsePactlSinks(info.stdout, sinksRes.stdout, sourcesRes.code === 0 ? sourcesRes.stdout : "");
    }
    return null;
  };

  const setDefaultAudioOutput = async (
    deviceName: string
  ): Promise<{ ok: boolean; previous?: string; selected?: string; error?: string }> => {
    const q = deviceName.trim().toLowerCase();
    if (!q) return { ok: false, error: "empty_device_name" };

    const wp = await exec(["wpctl", "status"], 2500);
    if (wp.code === 0 && wp.stdout) {
      const sinks = parseWpctlSinks(wp.stdout);
      if (sinks.length > 0) {
        const prev = sinks.find((s) => s.isDefault)?.name;
        const match =
          sinks.find((s) => s.name.toLowerCase() === q) ??
          sinks.find((s) => s.name.toLowerCase().includes(q));
        if (!match) return { ok: false, previous: prev, error: "audio_device_not_found" };
        const setRes = await exec(["wpctl", "set-default", match.id], 2500);
        return setRes.code === 0
          ? { ok: true, previous: prev, selected: match.name }
          : { ok: false, previous: prev, error: setRes.stderr || "wpctl_set_failed" };
      }
    }

    const [info, sinksRes] = await Promise.all([
      exec(["pactl", "info"], 2500),
      exec(["pactl", "list", "short", "sinks"], 2500),
    ]);
    if (sinksRes.code === 0 && sinksRes.stdout) {
      const inv = parsePactlSinks(info.stdout, sinksRes.stdout);
      if (!inv) return { ok: false, error: "audio_unavailable" };
      const match =
        inv.outputs.find((s) => s.toLowerCase() === q) ??
        inv.outputs.find((s) => s.toLowerCase().includes(q));
      if (!match) {
        return { ok: false, previous: inv.defaultOutput, error: "audio_device_not_found" };
      }
      const setRes = await exec(["pactl", "set-default-sink", match], 2500);
      return setRes.code === 0
        ? { ok: true, previous: inv.defaultOutput, selected: match }
        : { ok: false, previous: inv.defaultOutput, error: setRes.stderr || "pactl_set_failed" };
    }

    return { ok: false, error: "linux_audio_backend_missing" };
  };

  const detectKvmBinary = (provider: KvmProvider): string | null => {
    if (provider === "deskflow") {
      return firstExistingPath(
        ["/usr/bin/deskflow-core", "/usr/local/bin/deskflow-core"],
        exists
      );
    }
    if (provider === "input-leap") {
      return firstExistingPath(
        ["/usr/bin/input-leaps", "/usr/local/bin/input-leaps", "/usr/bin/barriers"],
        exists
      );
    }
    return null;
  };

  const getKvmServiceStatus = async (
    label: string,
    provider: KvmProvider
  ): Promise<PlatformServiceStatus> => {
    if (provider === "hardware-usb" || provider === "none") {
      return { installed: false, running: false, manager: "none" };
    }
    const unit = sanitizeTaskOrUnitName(label, "deskflow");
    const installed = detectKvmBinary(provider) !== null;
    const res = await exec(["systemctl", "--user", "is-active", unit], 2500);
    return {
      installed,
      running: res.code === 0 && res.stdout === "active",
      manager: "systemd",
    };
  };

  const startKvmService = async (
    label: string,
    provider: KvmProvider,
    _split?: SplitModeConfig
  ): Promise<{ ok: boolean; error?: string }> => {
    if (provider === "hardware-usb" || provider === "none") return { ok: true };
    const unit = sanitizeTaskOrUnitName(label, "deskflow");
    const res = await exec(["systemctl", "--user", "restart", unit], 3000);
    return res.code === 0
      ? { ok: true }
      : { ok: false, error: res.stderr || "systemd_start_failed" };
  };

  const stopKvmService = async (
    label: string,
    provider: KvmProvider
  ): Promise<{ ok: boolean; error?: string }> => {
    if (provider === "hardware-usb" || provider === "none") return { ok: true };
    const unit = sanitizeTaskOrUnitName(label, "deskflow");
    const res = await exec(["systemctl", "--user", "stop", unit], 3000);
    return res.code === 0
      ? { ok: true }
      : { ok: false, error: res.stderr || "systemd_stop_failed" };
  };

  return {
    platform: "linux",
    displayName: "Linux",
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
