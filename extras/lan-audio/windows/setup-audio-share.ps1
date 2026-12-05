<#
.SYNOPSIS
  Configure Studio-Grade 48kHz Uncompressed PCM LAN Audio Sharing on Windows -> Primary Host via PaneDeck.
  - Routes Windows default playback to VB-Audio Virtual Cable ("CABLE Input", 48kHz / 24-bit Stereo)
  - Sets CABLE Input & CABLE Output unity volume (100%, unmuted)
  - Writes SonoBus sender setup XML (Uncompressed PCM 32-bit float @ 48kHz Stereo, Receive Muted, UDP 10996)
  - Restricts Windows Firewall for SonoBus strictly to Private profile + Primary Host LAN IP
  - Registers & starts Interactive Session 1 hidden Scheduled Task "PaneDeck-Audio-Sender"
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$ServerHost,
  [int]$ServerPort = 10999,
  [int]$LocalUdpPort = 10996,
  [string]$GroupName = "panedeck-lan-audio",
  [Parameter(Mandatory = $true)]
  [string]$GroupPassword,
  [string]$UserName = $env:COMPUTERNAME,
  [string[]]$AllowedRemoteIps = @(),
  [string]$MonitorAudioMatch = "*Display Audio*",
  [string]$ToolsDir = "C:\Tools\panedeck",
  [switch]$RestoreMonitorAudio,
  [switch]$StartNow
)

$ErrorActionPreference = "Stop"
if ($AllowedRemoteIps.Count -eq 0) {
  $AllowedRemoteIps = @($ServerHost)
}

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class CoreAudioHelper {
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
        int GetPropertyValue(string pszDeviceName, ref PropertyKey key, out PropVariant pv);
        int SetPropertyValue(string pszDeviceName, ref PropertyKey key, ref PropVariant pv);
        int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int eRole);
        int SetEndpointVisibility([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bVisible);
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PropertyKey {
        public Guid fmtid;
        public uint pid;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PropVariant {
        public ushort vt;
        public ushort wReserved1;
        public ushort wReserved2;
        public ushort wReserved3;
        public IntPtr p1;
        public IntPtr p2;
    }

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class MMDeviceEnumerator {}

    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceEnumerator {
        int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IMMDeviceCollection ppDevices);
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
        int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string pwstrId, out IMMDevice ppDevice);
    }

    [Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceCollection {
        int GetCount(out uint pcDevices);
        int Item(uint nDevice, out IMMDevice ppDevice);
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

    public static void SetDefaultEndpointAllRoles(string deviceId) {
        var client = (IPolicyConfig)new PolicyConfigClient();
        for (int role = 0; role <= 2; role++) {
            int hr = client.SetDefaultEndpoint(deviceId, role);
            if (hr != 0) throw new COMException("SetDefaultEndpoint failed for role " + role, hr);
        }
    }

    public static string GetDefaultRenderId() {
        var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        IMMDevice dev;
        int hr = enumerator.GetDefaultAudioEndpoint(0, 0, out dev);
        if (hr != 0) throw new COMException("GetDefaultAudioEndpoint failed", hr);
        string id;
        dev.GetId(out id);
        return id;
    }

    public static void SetUnityUnmuted(string deviceId) {
        var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        IMMDevice dev;
        int hr = enumerator.GetDevice(deviceId, out dev);
        if (hr != 0) throw new COMException("GetDevice failed: " + deviceId, hr);
        Guid iid = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");
        object iface;
        hr = dev.Activate(ref iid, 23, IntPtr.Zero, out iface);
        if (hr != 0) throw new COMException("Activate IAudioEndpointVolume failed", hr);
        var vol = (IAudioEndpointVolume)iface;
        Guid ctx = Guid.Empty;
        vol.SetMute(false, ref ctx);
        vol.SetMasterVolumeLevelScalar(1.0f, ref ctx);
    }
}
"@

function Find-AudioEndpointId {
  param([string]$Direction, [string]$DescMatch, [string]$NameMatch)
  $root = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\$Direction"
  $prefix = if ($Direction -eq "Render") { "{0.0.0.00000000}." } else { "{0.0.1.00000000}." }
  foreach ($item in Get-ChildItem $root) {
    $st = (Get-ItemProperty $item.PSPath -ErrorAction SilentlyContinue).DeviceState
    if ($st -ne 1) { continue }
    $p = Get-ItemProperty ($item.PSPath + "\Properties") -ErrorAction SilentlyContinue
    if (-not $p) { continue }
    $desc = $p.'{a45c254e-df1c-4efd-8020-67d146a850e0},2'
    $name = $p.'{b3f8fa53-0004-438e-9003-51a46e139bfc},6'
    if ($desc -like $DescMatch -and $name -like $NameMatch) {
      return [PSCustomObject]@{
        EndpointId = "$prefix$($item.PSChildName)"
        Guid       = $item.PSChildName
        Desc       = $desc
        Name       = $name
      }
    }
  }
  return $null
}

if ($RestoreMonitorAudio) {
  $phl = Find-AudioEndpointId -Direction "Render" -DescMatch $MonitorAudioMatch -NameMatch "*"
  if (-not $phl) { throw "Monitor audio endpoint ($MonitorAudioMatch) not found" }
  [CoreAudioHelper]::SetDefaultEndpointAllRoles($phl.EndpointId)
  Write-Host "Restored Windows default playback to $($phl.Desc) ($($phl.Name))" -ForegroundColor Green
  exit 0
}

Write-Host "[1/5] Routing Windows Default Playback -> VB-Audio Virtual Cable (48kHz/24-bit Stereo) ..." -ForegroundColor Cyan
$cableIn  = Find-AudioEndpointId -Direction "Render"  -DescMatch "CABLE Input"  -NameMatch "VB-Audio Virtual Cable"
$cableOut = Find-AudioEndpointId -Direction "Capture" -DescMatch "CABLE Output" -NameMatch "VB-Audio Virtual Cable"
$phlOut   = Find-AudioEndpointId -Direction "Render"  -DescMatch $MonitorAudioMatch -NameMatch "*"
if (-not $cableIn -or -not $cableOut) {
  throw "VB-Audio Virtual Cable endpoints not found. Install VBCABLE_Setup_x64.exe first."
}

[CoreAudioHelper]::SetDefaultEndpointAllRoles($cableIn.EndpointId)
[CoreAudioHelper]::SetUnityUnmuted($cableIn.EndpointId)
[CoreAudioHelper]::SetUnityUnmuted($cableOut.EndpointId)
$activeId = [CoreAudioHelper]::GetDefaultRenderId()
Write-Host "  Default Render: $activeId ($($cableIn.Desc) / $($cableIn.Name))" -ForegroundColor Green
Write-Host "  Capture Source: $($cableOut.EndpointId) ($($cableOut.Desc) / $($cableOut.Name))" -ForegroundColor Green

Write-Host "[2/5] Writing SonoBus Sender Setup XML (Uncompressed PCM 32-bit float @ 48kHz Stereo) ..." -ForegroundColor Cyan
$sbDir = Join-Path $env:APPDATA "SonoBus"
New-Item -ItemType Directory -Path $sbDir -Force | Out-Null

# JUCE WASAPI friendly output name (receive is muted & output channels disabled so zero feedback loop)
$fallbackOutName = if ($phlOut) { "$($phlOut.Desc) ($($phlOut.Name))" } else { "" }
$captureName = "$($cableOut.Desc) ($($cableOut.Name))"
$safeUdpPort = [System.Security.SecurityElement]::Escape("$LocalUdpPort")
$safeUserName = [System.Security.SecurityElement]::Escape($UserName)
$safeOutName = [System.Security.SecurityElement]::Escape($fallbackOutName)
$safeCaptureName = [System.Security.SecurityElement]::Escape($captureName)

$filterStateXml = @"
<?xml version="1.0" encoding="UTF-8"?>
<SonoBusAoO>
  <PARAM id="ingain" value="1.0"/>
  <PARAM id="dry" value="0.0"/>
  <PARAM id="wet" value="0.0"/>
  <PARAM id="defnetbuf" value="0.016"/>
  <PARAM id="defnetauto" value="1"/>
  <PARAM id="defsendqual" value="10"/>
  <PARAM id="sendchannels" value="2"/>
  <PARAM id="mastsendmute" value="0.0"/>
  <PARAM id="mastinmute" value="0.0"/>
  <PARAM id="mastrecvmute" value="1.0"/>
  <PARAM id="mastmonsolo" value="0.0"/>
  <PARAM id="metenabled" value="0.0"/>
  <PARAM id="dynamicresampling" value="1.0"/>
  <PARAM id="reconnectlast" value="0.0"/>
  <PARAM id="defPeerLevel" value="0.0"/>
  <ExtraState UseUdpPort="$safeUdpPort" ChangeQualForAll="1" ChangeRecvQualForAll="1" reconnServLoss="1" lastUsername="$safeUserName"/>
</SonoBusAoO>
"@

$escapedFilter = [System.Security.SecurityElement]::Escape($filterStateXml)

$setupXml = @"
<?xml version="1.0" encoding="UTF-8"?>

<PROPERTIES>
  <VALUE name="shouldOverrideSampleRate" val="1"/>
  <VALUE name="shouldCheckForNewVersion" val="0"/>
  <VALUE name="filterStateXML" val="$escapedFilter"/>
  <VALUE name="audioSetup">
    <DEVICESETUP deviceType="Windows Audio"
                 audioOutputDeviceName="$safeOutName"
                 audioInputDeviceName="$safeCaptureName"
                 audioDeviceRate="48000"
                 audioDeviceBufferSize="480"
                 audioDeviceInChans="11"
                 audioDeviceOutChans="11"/>
  </VALUE>
</PROPERTIES>
"@

$setupPath = Join-Path $sbDir "display-audio-sender.sonobus"
$settingsPath = Join-Path $sbDir "SonoBus.settings"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($setupPath, $setupXml, $utf8NoBom)
[System.IO.File]::WriteAllText($settingsPath, $setupXml, $utf8NoBom)
Write-Host "  Wrote $setupPath and $settingsPath" -ForegroundColor Green

Write-Host "[3/5] Hardening Windows Firewall for SonoBus (Private LAN + Primary Host IPs only) ..." -ForegroundColor Cyan
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)
$sonoExe = "C:\Program Files\SonoBus\SonoBus.exe"
if ($isAdmin) {
  # Remove any overly broad default SonoBus rules if present
  Get-NetFirewallRule -DisplayName "SonoBus*" -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
  New-NetFirewallRule `
    -DisplayName "SonoBus Audio LAN UDP In (PaneDeck)" `
    -Direction Inbound `
    -Action Allow `
    -Protocol UDP `
    -LocalPort $LocalUdpPort `
    -Profile Private `
    -RemoteAddress $AllowedRemoteIps `
    -Program $sonoExe | Out-Null
  New-NetFirewallRule `
    -DisplayName "SonoBus Audio LAN UDP Out (PaneDeck)" `
    -Direction Outbound `
    -Action Allow `
    -Protocol UDP `
    -RemotePort 10996-10999 `
    -Profile Private `
    -RemoteAddress $AllowedRemoteIps `
    -Program $sonoExe | Out-Null
  New-NetFirewallRule `
    -DisplayName "SonoBus Audio LAN TCP Out (PaneDeck)" `
    -Direction Outbound `
    -Action Allow `
    -Protocol TCP `
    -RemotePort $ServerPort `
    -Profile Private `
    -RemoteAddress $AllowedRemoteIps `
    -Program $sonoExe | Out-Null
  Write-Host "  Firewall locked to Private profile + RemoteAddress: $($AllowedRemoteIps -join ', ')" -ForegroundColor Green
} else {
  Write-Warning "Not running as Administrator; skipped Firewall rules."
}

Write-Host "[4/5] Writing hidden Session-1 launcher script ..." -ForegroundColor Cyan
$toolsDir = $ToolsDir
New-Item -ItemType Directory -Path $toolsDir -Force | Out-Null
$cmdPath = Join-Path $toolsDir "run-sonobus-sender.cmd"
$vbsPath = Join-Path $toolsDir "run-sonobus-sender.vbs"
$logPath = Join-Path $sbDir "sonobus-sender.log"

$serverAddr = "${ServerHost}:${ServerPort}"
$hostB64 = [Convert]::ToBase64String($utf8NoBom.GetBytes($serverAddr))
$grpB64 = [Convert]::ToBase64String($utf8NoBom.GetBytes($GroupName))
$pwB64 = [Convert]::ToBase64String($utf8NoBom.GetBytes($GroupPassword))
$usrB64 = [Convert]::ToBase64String($utf8NoBom.GetBytes($UserName))
$psSetup = $setupPath.Replace("'", "''").Replace("%", "%%")
$cmdLog = $logPath.Replace("%", "%%")
$psSonoExe = $sonoExe.Replace("'", "''").Replace("%", "%%")
$psLine = "`$q=[char]34; `$d={param(`$b)[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(`$b))}; `$f={param(`$a)`$q+([Regex]::Replace(`$a,'(\\*)'+`$q,'`$1`$1\'+`$q)-replace '(\\*)$','`$1`$1') + `$q}; `$psi=New-Object System.Diagnostics.ProcessStartInfo; `$psi.FileName='$psSonoExe'; `$psi.UseShellExecute=`$false; `$psi.Arguments=('--headless -c '+(& `$f (& `$d '$hostB64'))+' -g '+(& `$f (& `$d '$grpB64'))+' -p '+(& `$f (& `$d '$pwB64'))+' -n '+(& `$f (& `$d '$usrB64'))+' -l '+(& `$f '$psSetup')); `$p=[System.Diagnostics.Process]::Start(`$psi); `$p.WaitForExit(); exit `$p.ExitCode"

$cmdBody = @"
@echo off
setlocal DisableDelayedExpansion
powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command "$psLine" > "$cmdLog" 2>&1
"@
[System.IO.File]::WriteAllText($cmdPath, $cmdBody, $utf8NoBom)

$vbsBody = @"
Set sh = CreateObject("WScript.Shell")
sh.Run """$cmdPath""", 0, False
"@
[System.IO.File]::WriteAllText($vbsPath, $vbsBody, $utf8NoBom)
Write-Host "  Wrote $cmdPath and $vbsPath" -ForegroundColor Green

Write-Host "[5/5] Registering On-Demand Interactive Session-1 Scheduled Task 'PaneDeck-Audio-Sender' ..." -ForegroundColor Cyan
$taskName = "PaneDeck-Audio-Sender"
Stop-ScheduledTask -TaskName "SonoBus-Audio-Sender" -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName "SonoBus-Audio-Sender" -Confirm:$false -ErrorAction SilentlyContinue
$taskUser = "$env:COMPUTERNAME\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$vbsPath`""
$principal = New-ScheduledTaskPrincipal -UserId $taskUser -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit ([TimeSpan]::Zero)

# On-demand only (no AtLogOn / no RestartCount): PaneDeck is the single source of truth so OFF stays truly OFF
Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null
Write-Host "  Registered on-demand task '$taskName' (Interactive Session 1, hidden, no auto-respawn)" -ForegroundColor Green

if ($StartNow) {
  Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 500
  Start-ScheduledTask -TaskName $taskName
  Start-Sleep -Seconds 3
  $p = Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Select-Object Id, SessionId, ProcessName
  if ($p) {
    Write-Host "  SonoBus sender running: PID=$($p.Id) Session=$($p.SessionId)" -ForegroundColor Green
  } else {
    Write-Warning "SonoBus sender process did not stay running. Check $logPath"
    if (Test-Path $logPath) { Get-Content $logPath | Select-Object -Last 30 }
  }
}
