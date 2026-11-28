import { existsSync } from "node:fs";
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

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Windows 10/11 PlatformAdapter (PnP VID:PID USB, AudioDeviceCmdlets/CIM audio, schtasks KVM). */
export function createWindowsPlatformAdapter(opts?: PlatformAdapterOptions): PlatformAdapter {
  const exec = opts?.exec ?? execPlatformQuiet;
  const exists = opts?.exists ?? existsSync;
  const hwBin =
    opts?.hwBin !== undefined
      ? opts.hwBin
      : firstExistingPath([join(import.meta.dir, "../../native/panedeck-hw-bin.exe")], exists);

  const inspectUsbDevices = async (): Promise<UsbDeviceInfo[]> => {
    const ps =
      "Get-PnpDevice -Class USB -Status OK -ErrorAction SilentlyContinue | Select-Object FriendlyName,InstanceId | ConvertTo-Json -Compress";
    const res = await exec(["powershell.exe", "-NoProfile", "-Command", ps], 4000);
    if (res.code !== 0 || !res.stdout) return [];
    return parseWindowsPnpUsb(res.stdout);
  };

  const inspectUsbHub = async (binding?: UsbHubBinding): Promise<UsbHubInspection> => {
    const devices = await inspectUsbDevices();
    const targetVidPid = binding?.vidPid?.trim().toLowerCase() ?? "";
    const matchedDev = targetVidPid
      ? devices.find((d) => d.vidPid.toLowerCase() === targetVidPid)
      : undefined;
    const webcamDetected = devices.some((d) => /webcam|camera|uvc/i.test(d.name));
    const monitorLanDetected = devices.some((d) => /10\/100\/1000|realtek usb|monitor.*lan/i.test(d.name));
    const hubAttachedToMac = targetVidPid
      ? Boolean(matchedDev)
      : devices.some((d) => !d.isHub && !/root hub/i.test(d.name));
    const peripherals = devices
      .filter((d) => !d.isHub && !/root hub/i.test(d.name))
      .map((d) => d.name);

    return {
      hubAttachedToMac,
      webcamDetected,
      monitorLanDetected,
      peripherals,
      ...(matchedDev ? { matchedVidPid: matchedDev.vidPid } : {}),
      devices,
    };
  };

  const holdDisplayWake = (_seconds = 14): (() => void) => {
    if (hwBin) {
      void exec([hwBin, "wake"], 2000);
    }
    return () => {};
  };

  const inspectAudioDevices = async (): Promise<AudioDeviceInventory | null> => {
    const ps = [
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
    const res = await exec(["powershell.exe", "-NoProfile", "-Command", ps], 4000);
    if (res.code !== 0 || !res.stdout) return null;
    return parseWindowsAudioJson(res.stdout);
  };

  const setDefaultAudioOutput = async (
    deviceName: string
  ): Promise<{ ok: boolean; previous?: string; selected?: string; error?: string }> => {
    const qName = psSingleQuote(deviceName.trim());
    const ps = [
      `$needle = ${qName};`,
      "if (Get-Command Set-AudioDevice -ErrorAction SilentlyContinue) {",
      "  $prev = (Get-AudioDevice -Playback -ErrorAction SilentlyContinue).Name;",
      "  $target = Get-AudioDevice -List | Where-Object { $_.Type -eq 'Playback' -and $_.Name -eq $needle } | Select-Object -First 1;",
      "  if (-not $target) { $target = Get-AudioDevice -List | Where-Object { $_.Type -eq 'Playback' -and $_.Name -like ('*' + $needle + '*') } | Select-Object -First 1 };",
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
      "  if ($desc -eq $needle -or $full -eq $needle -or $desc -like ('*' + $needle + '*') -or $full -like ('*' + $needle + '*')) {",
      "    $chosen = \"{0.0.0.00000000}.$($item.PSChildName)\"; $chosenName = $full; break",
      "  }",
      "}",
      "if (-not $chosen) { Write-Output '{\"ok\":false,\"error\":\"audio_device_not_found\"}'; exit 1 }",
      "[PdPolCfg]::Set($chosen);",
      "@{ ok = $true; selected = $chosenName } | ConvertTo-Json -Compress",
    ].join(" ");
    const res = await exec(["powershell.exe", "-NoProfile", "-Command", ps], 4000);
    if (!res.stdout) {
      return { ok: false, error: res.stderr || "windows_audio_set_failed" };
    }
    try {
      return JSON.parse(res.stdout) as {
        ok: boolean;
        previous?: string;
        selected?: string;
        error?: string;
      };
    } catch {
      return { ok: false, error: "invalid_windows_audio_json" };
    }
  };

  const detectKvmBinary = (provider: KvmProvider): string | null => {
    if (provider === "deskflow") {
      return firstExistingPath(
        [
          "C:\\Program Files\\Deskflow\\deskflow-core.exe",
          "C:\\Program Files\\Deskflow\\deskflow.exe",
        ],
        exists
      );
    }
    if (provider === "input-leap") {
      return firstExistingPath(
        [
          "C:\\Program Files\\Input Leap\\input-leaps.exe",
          "C:\\Program Files\\InputLeap\\input-leaps.exe",
        ],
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
    const taskName = sanitizeTaskOrUnitName(label, "PaneDeck-KVM");
    const installed = detectKvmBinary(provider) !== null;
    const res = await exec(["schtasks.exe", "/Query", "/TN", taskName, "/FO", "LIST"], 2500);
    const running = res.code === 0 && /Running/i.test(res.stdout);
    return { installed, running, manager: "schtasks" };
  };

  const startKvmService = async (
    label: string,
    provider: KvmProvider,
    _split?: SplitModeConfig
  ): Promise<{ ok: boolean; error?: string }> => {
    if (provider === "hardware-usb" || provider === "none") return { ok: true };
    const taskName = sanitizeTaskOrUnitName(label, "PaneDeck-KVM");
    const res = await exec(["schtasks.exe", "/Run", "/TN", taskName], 3000);
    return res.code === 0
      ? { ok: true }
      : { ok: false, error: res.stderr || "schtasks_run_failed" };
  };

  const stopKvmService = async (
    label: string,
    provider: KvmProvider
  ): Promise<{ ok: boolean; error?: string }> => {
    if (provider === "hardware-usb" || provider === "none") return { ok: true };
    const taskName = sanitizeTaskOrUnitName(label, "PaneDeck-KVM");
    const res = await exec(["schtasks.exe", "/End", "/TN", taskName], 3000);
    return res.code === 0
      ? { ok: true }
      : { ok: false, error: res.stderr || "schtasks_end_failed" };
  };

  return {
    platform: "win32",
    displayName: "Windows",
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
