import { existsSync } from "node:fs";
import type { KvmProvider, SplitModeConfig, UsbHubBinding } from "../config";
import { HW_WORKER_BIN } from "./hw-client";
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

/** Parses PowerShell `Get-PnpDevice -Class USB` JSON output into normalized `UsbDeviceInfo[]`. */
export function parseWindowsPnpUsb(jsonOutput: string): UsbDeviceInfo[] {
  const trimmed = jsonOutput.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const out: UsbDeviceInfo[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const r = row as Record<string, unknown>;
      const instanceId = typeof r.InstanceId === "string" ? r.InstanceId : "";
      const friendly = typeof r.FriendlyName === "string" ? r.FriendlyName.trim() : "";
      const match = instanceId.match(/VID_([0-9A-Fa-f]{4})&PID_([0-9A-Fa-f]{4})/);
      if (!match) continue;
      const vidPid = `${match[1]!.toLowerCase()}:${match[2]!.toLowerCase()}`;
      const name = friendly || `USB Device (${vidPid})`;
      const dedupeKey = `${vidPid}:${name}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({
        vidPid,
        name,
        isHub: /\bhub\b/i.test(name),
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Parses PowerShell AudioDeviceCmdlets / Win32_SoundDevice JSON inventory. */
export function parseWindowsAudioJson(jsonOutput: string): AudioDeviceInventory | null {
  const trimmed = jsonOutput.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as {
      defaultOutput?: string;
      outputs?: unknown[];
      inputs?: unknown[];
      Name?: string;
    };
    if (Array.isArray(parsed.outputs)) {
      const outputs = parsed.outputs
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => x.trim());
      const inputs = Array.isArray(parsed.inputs)
        ? parsed.inputs
            .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
            .map((x) => x.trim())
        : [];
      return {
        defaultOutput: typeof parsed.defaultOutput === "string" ? parsed.defaultOutput : outputs[0] ?? "",
        outputs,
        inputs,
      };
    }
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const names = rows
      .map((r) => (r && typeof r === "object" ? (r as Record<string, unknown>).Name : null))
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .map((x) => x.trim());
    if (names.length === 0) return null;
    return {
      defaultOutput: names[0]!,
      outputs: names,
      inputs: [],
    };
  } catch {
    return null;
  }
}

const WIN_SET_AUDIO_PS = [
  "$needle = $env:PANEDECK_AUDIO_DEVICE;",
  "if (-not $needle) { Write-Output '{\"ok\":false,\"error\":\"empty_device_name\"}'; exit 1 }",
  "if (Get-Command Set-AudioDevice -ErrorAction SilentlyContinue) {",
  "  $prev = (Get-AudioDevice -Playback -ErrorAction SilentlyContinue).Name;",
  "  $target = Get-AudioDevice -List | Where-Object { $_.Type -eq 'Playback' -and $_.Name -eq $needle } | Select-Object -First 1;",
  "  if (-not $target) { $target = Get-AudioDevice -List | Where-Object { $_.Type -eq 'Playback' -and $_.Name.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | Select-Object -First 1 };",
  "  if ($target) {",
  "    Set-AudioDevice -InputObject $target | Out-Null;",
  "    @{ ok = $true; previous = $prev; selected = $target.Name } | ConvertTo-Json -Compress; exit 0",
  "  }",
  "}",
  "$cs = 'using System; using System.Runtime.InteropServices; public class PdPolCfg { [ComImport, Guid(\"870af99c-171d-4f9e-af0d-e63df40c2bc9\")] class C {} [Guid(\"f8679f50-850a-41cf-9c72-430f290290c8\"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface I { int a(); int b(); int c(); int d(); int e(); int f(); int g(); int h(); int i(); int j(); int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string id, int role); int k(); } public static void Set(string id) { var p = (I)new C(); for (int r=0; r<=2; r++) p.SetDefaultEndpoint(id, r); } }';",
  "Add-Type -TypeDefinition $cs -ErrorAction Stop;",
  "$chosen = $null; $chosenName = '';",
  "foreach ($item in (Get-ChildItem 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\MMDevices\\Audio\\Render' -ErrorAction SilentlyContinue)) {",
  "  if ((Get-ItemProperty $item.PSPath -ErrorAction SilentlyContinue).DeviceState -ne 1) { continue }",
  "  $props = Get-ItemProperty ($item.PSPath + '\\Properties') -ErrorAction SilentlyContinue;",
  "  if (-not $props) { continue }",
  "  $desc = [string]$props.'{a45c254e-df1c-4efd-8020-67d146a850e0},2';",
  "  $devName = [string]$props.'{b3f8fa53-0004-438e-9003-51a46e139bfc},6';",
  "  $full = if ($devName) { \"$desc ($devName)\" } else { $desc };",
  "  if ($desc -eq $needle -or $full -eq $needle -or $desc.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or $full.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {",
  "    $chosen = \"{0.0.0.00000000}.$($item.PSChildName)\"; $chosenName = $full; break",
  "  }",
  "}",
  "if (-not $chosen) { Write-Output '{\"ok\":false,\"error\":\"audio_device_not_found\"}'; exit 1 }",
  "[PdPolCfg]::Set($chosen);",
  "@{ ok = $true; selected = $chosenName } | ConvertTo-Json -Compress",
].join(" ");

const WIN_LIST_AUDIO_PS = [
  "if (Get-Command Get-AudioDevice -ErrorAction SilentlyContinue) {",
  "  $all = Get-AudioDevice -List;",
  "  $outs = @($all | Where-Object { $_.Type -eq 'Playback' });",
  "  $ins = @($all | Where-Object { $_.Type -eq 'Recording' });",
  "  $def = ($outs | Where-Object { $_.Default } | Select-Object -First 1).Name;",
  "  @{ defaultOutput = $def; outputs = @($outs | ForEach-Object { $_.Name }); inputs = @($ins | ForEach-Object { $_.Name }) } | ConvertTo-Json -Compress",
  "} else {",
  "  Get-CimInstance Win32_SoundDevice | Where-Object { $_.Status -eq 'OK' } | Select-Object Name | ConvertTo-Json -Compress",
  "}",
].join(" ");

function detectWinKvmBinary(provider: KvmProvider, exists: (p: string) => boolean): string | null {
  if (provider === "deskflow") {
    return firstExistingPath(
      ["C:\\Program Files\\Deskflow\\deskflow-core.exe", "C:\\Program Files\\Deskflow\\deskflow.exe"],
      exists
    );
  }
  if (provider === "input-leap") {
    return firstExistingPath(
      ["C:\\Program Files\\Input Leap\\input-leaps.exe", "C:\\Program Files\\InputLeap\\input-leaps.exe"],
      exists
    );
  }
  return null;
}

function holdWindowsDisplayWake(
  seconds: number,
  hwBin: string | null,
  exec: PlatformAdapterOptions["exec"]
): () => void {
  const clamped = Math.max(2, Math.min(30, Math.round(seconds)));
  let released = false;
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  try {
    const ps =
      "$t='using System;using System.Runtime.InteropServices;public class PdWake{[DllImport(\"kernel32.dll\")]public static extern uint SetThreadExecutionState(uint f);}';" +
      `Add-Type -TypeDefinition $t; [PdWake]::SetThreadExecutionState(0x80000003) | Out-Null; Start-Sleep -Seconds ${clamped}; [PdWake]::SetThreadExecutionState(0x80000000) | Out-Null`;
    proc = Bun.spawn(["powershell.exe", "-NoProfile", "-Command", ps], {
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore",
    });
  } catch {
    if (hwBin) void (exec ?? execPlatformQuiet)([hwBin, "wake"], 2000);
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
}

function createWindowsKvmMethods(
  exec: PlatformAdapterOptions["exec"],
  exists: (p: string) => boolean
) {
  const run = exec ?? execPlatformQuiet;
  return {
    detectKvmBinary: (provider: KvmProvider) => detectWinKvmBinary(provider, exists),
    getKvmServiceStatus: async (label: string, provider: KvmProvider): Promise<PlatformServiceStatus> => {
      if (provider === "hardware-usb" || provider === "none") {
        return { installed: false, running: false, manager: "none" };
      }
      const taskName = sanitizeTaskOrUnitName(label, "PaneDeck-KVM");
      const installed = detectWinKvmBinary(provider, exists) !== null;
      const res = await run(["schtasks.exe", "/Query", "/TN", taskName, "/FO", "LIST"], 2500);
      return { installed, running: res.code === 0 && /Running/i.test(res.stdout), manager: "schtasks" };
    },
    startKvmService: async (
      label: string,
      provider: KvmProvider,
      _split?: SplitModeConfig
    ): Promise<{ ok: boolean; error?: string }> => {
      if (provider === "hardware-usb" || provider === "none") return { ok: true };
      const taskName = sanitizeTaskOrUnitName(label, "PaneDeck-KVM");
      const res = await run(["schtasks.exe", "/Run", "/TN", taskName], 3000);
      return res.code === 0 ? { ok: true } : { ok: false, error: res.stderr || "schtasks_run_failed" };
    },
    stopKvmService: async (label: string, provider: KvmProvider): Promise<{ ok: boolean; error?: string }> => {
      if (provider === "hardware-usb" || provider === "none") return { ok: true };
      const taskName = sanitizeTaskOrUnitName(label, "PaneDeck-KVM");
      const res = await run(["schtasks.exe", "/End", "/TN", taskName], 3000);
      return res.code === 0 ? { ok: true } : { ok: false, error: res.stderr || "schtasks_end_failed" };
    },
  };
}

const WIN_MONITOR_USB_LAN_RE =
  /10[/_]100[/_]1000(?:[/_]2500)?|\bAX8817[89][A-Z]?\b|\bRTL815[236]\b|realtek[^\n"]*(?:usb|lan|ethernet|gbe|fe|pci)|monitor.*lan|usb.*ethernet|ethernet adapter/i;

/** Windows 10/11 PlatformAdapter (PnP VID:PID USB, AudioDeviceCmdlets/CIM audio, schtasks KVM). */
export function createWindowsPlatformAdapter(opts?: PlatformAdapterOptions): PlatformAdapter {
  const exec = opts?.exec ?? execPlatformQuiet;
  const exists = opts?.exists ?? existsSync;
  const envBin = process.env.PANEDECK_HW_BIN?.trim();
  const hwBin =
    opts?.hwBin !== undefined
      ? opts.hwBin
      : firstExistingPath([...(envBin ? [envBin] : []), HW_WORKER_BIN], exists);

  const inspectUsbDevices = async (): Promise<UsbDeviceInfo[]> => {
    const ps =
      "Get-PnpDevice -Class USB -Status OK -ErrorAction SilentlyContinue | Select-Object FriendlyName,InstanceId | ConvertTo-Json -Compress";
    const res = await exec(["powershell.exe", "-NoProfile", "-Command", ps], 4000);
    return res.code === 0 && res.stdout ? parseWindowsPnpUsb(res.stdout) : [];
  };

  const inspectUsbHub = async (binding?: UsbHubBinding): Promise<UsbHubInspection> => {
    const devices = await inspectUsbDevices();
    const targetVidPid = binding?.vidPid?.trim().toLowerCase() ?? "";
    const matchedDev = targetVidPid ? devices.find((d) => d.vidPid.toLowerCase() === targetVidPid) : undefined;
    const webcamDetected = devices.some((d) => /webcam|camera|uvc/i.test(d.name));
    const monitorLanDetected = devices.some((d) => WIN_MONITOR_USB_LAN_RE.test(d.name));
    const hubAttachedToMac = targetVidPid
      ? Boolean(matchedDev)
      : devices.some((d) => !d.isHub && !/root hub/i.test(d.name));
    const peripherals = devices.filter((d) => !d.isHub && !/root hub/i.test(d.name)).map((d) => d.name);
    return {
      hubAttachedToMac,
      webcamDetected,
      monitorLanDetected,
      peripherals,
      ...(matchedDev ? { matchedVidPid: matchedDev.vidPid } : {}),
      devices,
    };
  };

  const inspectAudioDevices = async (): Promise<AudioDeviceInventory | null> => {
    const res = await exec(["powershell.exe", "-NoProfile", "-Command", WIN_LIST_AUDIO_PS], 4000);
    return res.code === 0 && res.stdout ? parseWindowsAudioJson(res.stdout) : null;
  };

  const setDefaultAudioOutput = async (
    deviceName: string
  ): Promise<{ ok: boolean; previous?: string; selected?: string; error?: string }> => {
    const needle = deviceName.trim();
    if (!needle) return { ok: false, error: "empty_device_name" };
    // Pass device name strictly via environment variable ($env:PANEDECK_AUDIO_DEVICE) — zero PowerShell string interpolation.
    const res = await exec(["powershell.exe", "-NoProfile", "-Command", WIN_SET_AUDIO_PS], 8000, {
      PANEDECK_AUDIO_DEVICE: needle,
    });
    if (!res.stdout) return { ok: false, error: res.stderr || "windows_audio_set_failed" };
    try {
      return JSON.parse(res.stdout) as { ok: boolean; previous?: string; selected?: string; error?: string };
    } catch {
      return { ok: false, error: "invalid_windows_audio_json" };
    }
  };

  return {
    platform: "win32",
    displayName: "Windows",
    inspectUsbDevices,
    inspectUsbHub,
    holdDisplayWake: (seconds = 14) => holdWindowsDisplayWake(seconds, hwBin, exec),
    inspectAudioDevices,
    setDefaultAudioOutput,
    ...createWindowsKvmMethods(opts?.exec, exists),
  };
}
