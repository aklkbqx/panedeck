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

export interface LocalTcpSocket {
  pid: number;
  proc: string;
  localPort: number;
  remoteIp: string;
  remotePort: number;
  state: "LISTEN" | "ESTABLISHED";
}

export interface LocalUdpSocket {
  pid: number;
  proc: string;
  localPort: number;
}

export interface LocalSocketSnapshot {
  tcp: LocalTcpSocket[];
  udp: LocalUdpSocket[];
}

export interface PlatformExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type PlatformExecFn = (
  cmd: string[],
  timeoutMs?: number,
  env?: Record<string, string>
) => Promise<PlatformExecResult>;

export interface PlatformAdapterOptions {
  exec?: PlatformExecFn;
  exists?: (path: string) => boolean;
  sysUsbRoot?: string;
  hwBin?: string | null;
  ddc?: { run(args: string[]): Promise<Record<string, unknown>> };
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
  inspectLocalSockets?(
    ports: number[],
    opts?: { useCache?: boolean }
  ): Promise<LocalSocketSnapshot | null>;
  invalidateLocalSocketsCache?: () => void;
  resolveRemotePlatform?: () => Promise<{
    platform: string;
    kvmBinaries: { deskflow: boolean; inputLeap: boolean };
  } | null>;
  close?: () => void;
}

/** Shared bounded-timeout subprocess runner used by all OS platform adapters. */
export async function execPlatformQuiet(
  cmd: string[],
  timeoutMs = 5000,
  extraEnv?: Record<string, string>
): Promise<PlatformExecResult> {
  try {
    const proc = Bun.spawn(cmd, {
      stdout: "pipe",
      stderr: "pipe",
      ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
    });
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<PlatformExecResult>((resolve) => {
      timer = setTimeout(() => {
        try {
          if (process.platform !== "win32" && typeof proc.pid === "number" && proc.pid > 0) {
            try {
              process.kill(-proc.pid, "SIGKILL");
            } catch {
              // fallback to direct child kill
            }
          }
          proc.kill("SIGKILL");
        } catch {
          // already exited
        }
        resolve({ code: 124, stdout: "", stderr: "exec_timeout" });
      }, timeoutMs);
    });
    const runPromise = Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]).then(([stdout, stderr, code]) => ({
      code,
      stdout: stdout.trim(),
      stderr: stderr.trim(),
    }));
    const result = await Promise.race([runPromise, timeoutPromise]);
    if (timer) clearTimeout(timer);
    if (result.code === 124 && result.stderr === "exec_timeout") {
      void runPromise.catch(() => undefined);
    }
    return result;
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
