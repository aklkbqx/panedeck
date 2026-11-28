<#
.SYNOPSIS
  Fast on-demand Audio Share controller on Windows (called by PaneDeck over LAN SSH).
  Actions:
    -Action start           : Switch Windows default output -> CABLE Input (48kHz/24-bit, 100% unmuted) and start SonoBus-Audio-Sender
    -Action stop            : Kill SonoBus.exe cleanly and restore default monitor audio (unless -KeepCable)
    -Action status          : Print JSON status (running, pid, defaultRenderId)
#>
param(
  [ValidateSet("start", "stop", "status")]
  [string]$Action = "status",
  [ValidateSet("win-to-mac", "mac-to-win")]
  [string]$Direction = "win-to-mac",
  [string]$TargetDevice = "",
  [switch]$KeepCable,
  [string]$TaskName = "SonoBus-Audio-Sender",
  [string]$ReceiverTaskName = "SonoBus-Audio-Receiver"
)

$ErrorActionPreference = "Stop"

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class FastCoreAudio {
    [ComImport, Guid("870af99c-171d-4f9e-af0d-e63df40c2bc9")]
    private class PolicyConfigClient {}

    [Guid("f8679f50-850a-41cf-9c72-430f290290c8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPolicyConfig {
        int GetMixFormat(string pszDeviceName, out IntPtr ppFormat);
        int GetDeviceFormat(string pszDeviceName, int bDefault, out IntPtr ppFormat);
        int ResetDeviceFormat(string pszDeviceName);
        int SetDeviceFormat(string pszDeviceName, IntPtr pEndpointFormat, IntPtr mixFormat);
        int GetProcessingPeriod(string pszDeviceName, int bDefault, out long pmftDefaultPeriod, out long pmftMinimumPeriod);
        int SetProcessingPeriod(string pszDeviceName, ref long pmftPeriod);
        int GetShareMode(string pszDeviceName, out IntPtr pMode);
        int SetShareMode(string pszDeviceName, IntPtr mode);
        int GetPropertyValue(string pszDeviceName, IntPtr key, out IntPtr pv);
        int SetPropertyValue(string pszDeviceName, IntPtr key, IntPtr pv);
        int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int eRole);
        int SetEndpointVisibility([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bVisible);
    }

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class MMDeviceEnumerator {}

    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceEnumerator {
        int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
        int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string pwstrId, out IMMDevice ppDevice);
    }

    [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDevice {
        int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
        int OpenPropertyStore(int stgmAccess, out IntPtr ppProperties);
        int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
        int GetState(out int pdwState);
    }

    [Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioEndpointVolume {
        int RegisterControlChangeNotify(IntPtr pNotify);
        int UnregisterControlChangeNotify(IntPtr pNotify);
        int GetChannelCount(out uint pnChannelCount);
        int SetMasterVolumeLevel(float fLevelDB, ref Guid pguidEventContext);
        int SetMasterVolumeLevelScalar(float fLevel, ref Guid pguidEventContext);
        int GetMasterVolumeLevel(out float pfLevelDB);
        int GetMasterVolumeLevelScalar(out float pfLevel);
        int SetChannelVolumeLevel(uint nChannel, float fLevelDB, ref Guid pguidEventContext);
        int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, ref Guid pguidEventContext);
        int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
        int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
        int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, ref Guid pguidEventContext);
        int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
    }

    public static void SetDefault(string deviceId) {
        var client = (IPolicyConfig)new PolicyConfigClient();
        for (int role = 0; role <= 2; role++) {
            client.SetDefaultEndpoint(deviceId, role);
        }
    }

    public static string GetDefaultRenderId() {
        var en = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        IMMDevice dev;
        if (en.GetDefaultAudioEndpoint(0, 0, out dev) != 0 || dev == null) return "";
        string id;
        dev.GetId(out id);
        return id ?? "";
    }

    public static void SetUnityUnmuted(string deviceId) {
        var en = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        IMMDevice dev;
        if (en.GetDevice(deviceId, out dev) != 0 || dev == null) return;
        Guid iid = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");
        object iface;
        if (dev.Activate(ref iid, 23, IntPtr.Zero, out iface) != 0 || iface == null) return;
        var vol = (IAudioEndpointVolume)iface;
        Guid ctx = Guid.Empty;
        vol.SetMute(false, ref ctx);
        vol.SetMasterVolumeLevelScalar(1.0f, ref ctx);
    }
}
"@

function Find-RenderId {
  param([string]$DescMatch, [string]$NameMatch)
  $root = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render"
  foreach ($item in Get-ChildItem $root) {
    $st = (Get-ItemProperty $item.PSPath -ErrorAction SilentlyContinue).DeviceState
    if ($st -ne 1) { continue }
    $p = Get-ItemProperty ($item.PSPath + "\Properties") -ErrorAction SilentlyContinue
    if (-not $p) { continue }
    $desc = $p.'{a45c254e-df1c-4efd-8020-67d146a850e0},2'
    $name = $p.'{b3f8fa53-0004-438e-9003-51a46e139bfc},6'
    if ($desc -like $DescMatch -and $name -like $NameMatch) {
      return "{0.0.0.00000000}.$($item.PSChildName)"
    }
  }
  return $null
}

function Find-CaptureId {
  param([string]$DescMatch, [string]$NameMatch)
  $root = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Capture"
  foreach ($item in Get-ChildItem $root) {
    $st = (Get-ItemProperty $item.PSPath -ErrorAction SilentlyContinue).DeviceState
    if ($st -ne 1) { continue }
    $p = Get-ItemProperty ($item.PSPath + "\Properties") -ErrorAction SilentlyContinue
    if (-not $p) { continue }
    $desc = $p.'{a45c254e-df1c-4efd-8020-67d146a850e0},2'
    $name = $p.'{b3f8fa53-0004-438e-9003-51a46e139bfc},6'
    if ($desc -like $DescMatch -and $name -like $NameMatch) {
      return "{0.0.1.00000000}.$($item.PSChildName)"
    }
  }
  return $null
}

if ($Action -eq "start") {
  if ($Direction -eq "mac-to-win") {
    $chosen = $null
    $pats = @()
    if ($TargetDevice) { $pats += "*$TargetDevice*" }
    $pats += @("*USB Audio*", "*USB DAC*", "*PHL*", "*HDMI*")
    foreach ($pat in $pats) {
      $chosen = Find-RenderId -DescMatch "*" -NameMatch $pat
      if ($chosen) { break }
      $chosen = Find-RenderId -DescMatch $pat -NameMatch "*"
      if ($chosen) { break }
    }
    if ($chosen) {
      [FastCoreAudio]::SetDefault($chosen)
    }
    $existing = Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue
    if ($existing) {
      $existing | Stop-Process -Force -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 300
    }
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Start-ScheduledTask -TaskName $ReceiverTaskName -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 1200
  } else {
    $cableIn = Find-RenderId -DescMatch "CABLE Input" -NameMatch "VB-Audio Virtual Cable"
    $cableOut = Find-CaptureId -DescMatch "CABLE Output" -NameMatch "VB-Audio Virtual Cable"
    if ($cableIn) {
      [FastCoreAudio]::SetDefault($cableIn)
      [FastCoreAudio]::SetUnityUnmuted($cableIn)
    }
    if ($cableOut) {
      [FastCoreAudio]::SetUnityUnmuted($cableOut)
    }
    $existing = Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue
    if ($existing) {
      $existing | Stop-Process -Force -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 300
    }
    Stop-ScheduledTask -TaskName $ReceiverTaskName -ErrorAction SilentlyContinue
    Start-ScheduledTask -TaskName $TaskName
    Start-Sleep -Milliseconds 1200
  }
} elseif ($Action -eq "stop") {
  Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Stop-ScheduledTask -TaskName $ReceiverTaskName -ErrorAction SilentlyContinue
  if (-not $KeepCable) {
    $pref = Find-RenderId -DescMatch "*" -NameMatch "*USB Audio*"
    if (-not $pref) { $pref = Find-RenderId -DescMatch "*PHL*" -NameMatch "*NVIDIA*" }
    if (-not $pref) { $pref = Find-RenderId -DescMatch "*HDMI*" -NameMatch "*" }
    if ($pref) {
      [FastCoreAudio]::SetDefault($pref)
    }
  }
  Start-Sleep -Milliseconds 250
}

$proc = Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Select-Object -First 1
$defId = [FastCoreAudio]::GetDefaultRenderId()
$cableCheck = Find-RenderId -DescMatch "CABLE Input" -NameMatch "VB-Audio Virtual Cable"

[PSCustomObject]@{
  ok              = $true
  action          = $Action
  running         = ($null -ne $proc)
  pid             = if ($proc) { $proc.Id } else { $null }
  sessionId       = if ($proc) { $proc.SessionId } else { $null }
  defaultRenderId = $defId
  usingCableInput = ($cableCheck -and $defId -eq $cableCheck)
} | ConvertTo-Json -Compress
