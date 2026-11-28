import type { KvmProvider, SplitModeConfig, UsbHubBinding } from "../config";

export type PlatformId = "darwin" | "win32" | "linux";

export interface UsbDeviceInfo {
  vidPid: string;
  name: string;
  vendor?: string;
  isHub?: boolean;
}

export interface UsbHubInspection {
  hubAttachedToMac: boolean;
  webcamDetected: boolean;
  monitorLanDetected: boolean;
  peripherals: string[];
  matchedVidPid?: string;
  devices?: UsbDeviceInfo[];
}

export interface AudioDeviceInventory {
  defaultOutput: string;
  outputs: string[];
  inputs: string[];
}

export interface PlatformServiceStatus {
  installed: boolean;
  running: boolean;
  manager: "launchd" | "schtasks" | "systemd" | "none";
  detail?: string;
}

export interface PlatformExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type PlatformExecFn = (
  cmd: string[],
  timeoutMs?: number
) => Promise<PlatformExecResult>;

export interface PlatformAdapterOptions {
  exec?: PlatformExecFn;
  exists?: (path: string) => boolean;
  sysUsbRoot?: string;
  hwBin?: string | null;
}

export interface PlatformAdapter {
  readonly platform: PlatformId;
  readonly displayName: string;
  inspectUsbDevices(): Promise<UsbDeviceInfo[]>;
  inspectUsbHub(binding?: UsbHubBinding): Promise<UsbHubInspection>;
  holdDisplayWake(seconds?: number): () => void;
  inspectAudioDevices(): Promise<AudioDeviceInventory | null>;
  setDefaultAudioOutput(
    deviceName: string
  ): Promise<{ ok: boolean; previous?: string; selected?: string; error?: string }>;
  detectKvmBinary(provider: KvmProvider): string | null;
  getKvmServiceStatus(label: string, provider: KvmProvider): Promise<PlatformServiceStatus>;
  startKvmService(
    label: string,
    provider: KvmProvider,
    split?: SplitModeConfig
  ): Promise<{ ok: boolean; error?: string }>;
  stopKvmService(
    label: string,
    provider: KvmProvider
  ): Promise<{ ok: boolean; error?: string }>;
}

/** Shared bounded-timeout subprocess runner used by all OS platform adapters. */
export async function execPlatformQuiet(
  cmd: string[],
  timeoutMs = 5000
): Promise<PlatformExecResult> {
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

export function firstExistingPath(
  candidates: string[],
  exists: (path: string) => boolean
): string | null {
  for (const p of candidates) {
    if (exists(p)) return p;
  }
  return null;
}

export function sanitizeTaskOrUnitName(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 64) : fallback;
}
