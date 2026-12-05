<#
.SYNOPSIS
  Fast on-demand Audio Share controller on Windows (called by PaneDeck over LAN SSH).
  Actions:
    -Action start           : Switch Windows default output -> CABLE Input (win-to-mac) or monitor/USB DAC (mac-to-win) and start PaneDeck-Audio-Sender / SonoBus-Audio-Receiver
    -Action stop            : Kill SonoBus.exe cleanly, remove audio-role.txt, and restore/unmute default monitor audio (unless -KeepCable)
    -Action status          : Print JSON status (running, pid, defaultRenderId, direction)
#>
param(
  [ValidateSet("start", "stop", "status")]
  [string]$Action = "status",
  [ValidateSet("win-to-mac", "mac-to-win")]
  [string]$Direction = "win-to-mac",
  [string]$TargetDevice = "",
  [int]$WindowsUdpPort = 10996,
  [string]$ServerHost = "",
  [int]$ServerPort = 10999,
  [string]$GroupName = "panedeck-lan-audio",
  [string]$GroupPassword = "",
  [string]$UserName = $env:COMPUTERNAME,
  [switch]$KeepCable,
  [switch]$Force,
  [string]$TaskName = "PaneDeck-Audio-Sender",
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

    public static void SetUnmutedOnly(string deviceId) {
        var en = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        IMMDevice dev;
        if (en.GetDevice(deviceId, out dev) != 0 || dev == null) return;
        Guid iid = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");
        object iface;
        if (dev.Activate(ref iid, 23, IntPtr.Zero, out iface) != 0 || iface == null) return;
        var vol = (IAudioEndpointVolume)iface;
        Guid ctx = Guid.Empty;
        vol.SetMute(false, ref ctx);
    }
}
"@

function Get-ActiveRenderDevices {
  $list = @()
  $root = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render"
  foreach ($item in Get-ChildItem $root -ErrorAction SilentlyContinue) {
    $st = (Get-ItemProperty $item.PSPath -ErrorAction SilentlyContinue).DeviceState
    if ($st -ne 1) { continue }
    $p = Get-ItemProperty ($item.PSPath + "\Properties") -ErrorAction SilentlyContinue
    if (-not $p) { continue }
    $desc = "$($p.'{a45c254e-df1c-4efd-8020-67d146a850e0},2')"
    $name = "$($p.'{b3f8fa53-0004-438e-9003-51a46e139bfc},6')"
    $friendly = if ($desc -and $name) { "$desc ($name)" } elseif ($name) { $name } else { $desc }
    $list += [PSCustomObject]@{
      id           = "{0.0.0.00000000}.$($item.PSChildName)"
      desc         = $desc
      name         = $name
      friendlyName = $friendly
    }
  }
  return $list
}

function Find-RenderId {
  param([string]$DescMatch, [string]$NameMatch)
  foreach ($dev in Get-ActiveRenderDevices) {
    if ($dev.desc -like $DescMatch -and $dev.name -like $NameMatch) {
      return $dev.id
    }
  }
  return $null
}

function Find-CaptureId {
  param([string]$DescMatch, [string]$NameMatch)
  $root = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Capture"
  foreach ($item in Get-ChildItem $root -ErrorAction SilentlyContinue) {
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

function Find-PreferredPlaybackRender {
  param([string]$TargetHint = "")
  $devices = Get-ActiveRenderDevices
  $physical = @($devices | Where-Object {
    $_.name -notlike "*VB-Audio*" -and $_.desc -notlike "*CABLE*" -and $_.name -notlike "*Steam Streaming*"
  })
  $hint = if ($TargetHint) { $TargetHint.Trim() } else { "" }
  if ($hint) {
    foreach ($dev in $physical) {
      if ($dev.friendlyName.Equals($hint, [System.StringComparison]::OrdinalIgnoreCase) -or
          $dev.name.Equals($hint, [System.StringComparison]::OrdinalIgnoreCase) -or
          $dev.desc.Equals($hint, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $dev
      }
    }
    foreach ($dev in $physical) {
      if ($dev.friendlyName.IndexOf($hint, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
          $dev.name.IndexOf($hint, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
          $dev.desc.IndexOf($hint, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        return $dev
      }
    }
    $genericTokens = @("audio", "usb", "dac", "device", "speaker", "speakers", "headphone", "headphones", "display", "output", "sound", "high", "definition", "realtek", "nvidia", "intel", "amd", "microsoft", "system", "default")
    $tokens = @($hint -split '[\s()\[\],._-]+' | ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object {
      $_.Length -ge 4 -and ($genericTokens -notcontains $_)
    } | Select-Object -Unique)
    if ($tokens.Count -gt 0) {
      $bestDev = $null
      $bestScore = 0
      foreach ($dev in $physical) {
        $score = 0
        foreach ($tok in $tokens) {
          if ($dev.friendlyName.IndexOf($tok, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            $score += $tok.Length
          }
        }
        if ($score -gt $bestScore) {
          $bestScore = $score
          $bestDev = $dev
        }
      }
      if ($null -ne $bestDev) {
        return $bestDev
      }
    }
  }
  foreach ($pat in @("*USB Audio*", "*USB DAC*", "*PHL*", "*HDMI*", "*DisplayPort*")) {
    foreach ($dev in $physical) {
      if ($dev.friendlyName -like $pat) {
        return $dev
      }
    }
  }
  if ($physical.Count -gt 0) { return $physical[0] }
  return $null
}

function Normalize-SonoBusCmdPassword {
  param([string]$Raw)
  if (-not $Raw) { return $Raw }
  return [Regex]::Replace($Raw, '(-p\s+")''([^''"\r\n]+)''(")', '$1$2$3')
}

function Write-SafeSonoBusLauncherCmd {
  param(
    [string]$CmdPath,
    [string]$ServerAddr,
    [string]$GroupName,
    [string]$GroupPassword,
    [string]$UserName,
    [string]$SetupPath,
    [string]$LogPath
  )
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $hostB64 = [Convert]::ToBase64String($utf8NoBom.GetBytes($ServerAddr))
  $grpB64 = [Convert]::ToBase64String($utf8NoBom.GetBytes($GroupName))
  $pwB64 = [Convert]::ToBase64String($utf8NoBom.GetBytes($GroupPassword))
  $usrB64 = [Convert]::ToBase64String($utf8NoBom.GetBytes($UserName))
  $psSetup = $SetupPath.Replace("'", "''").Replace("%", "%%")
  $cmdLog = $LogPath.Replace("%", "%%")
  $pwPart = if ($GroupPassword) { " -p '+(& `$f (& `$d '$pwB64'))+'" } else { " " }
  $psLine = "`$q=[char]34; `$d={param(`$b)[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(`$b))}; `$f={param(`$a)`$q+([Regex]::Replace(`$a,'(\\*)'+`$q,'`$1`$1\'+`$q)-replace '(\\*)$','`$1`$1') + `$q}; `$psi=New-Object System.Diagnostics.ProcessStartInfo; `$psi.FileName='C:\Program Files\SonoBus\SonoBus.exe'; `$psi.UseShellExecute=`$false; `$psi.Arguments=('--headless -c '+(& `$f (& `$d '$hostB64'))+' -g '+(& `$f (& `$d '$grpB64'))+'$pwPart -n '+(& `$f (& `$d '$usrB64'))+' -l '+(& `$f '$psSetup')); `$p=[System.Diagnostics.Process]::Start(`$psi); `$p.WaitForExit(); exit `$p.ExitCode"
  $cmdBody = "@echo off`r`nsetlocal DisableDelayedExpansion`r`npowershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command `"$psLine`" > `"$cmdLog`" 2>&1`r`n"
  [System.IO.File]::WriteAllText($CmdPath, $cmdBody, $utf8NoBom)
}

function Ensure-WindowsReceiverPreset {
  param(
    [string]$OutputFriendlyName = "",
    [int]$UdpPort = 10996,
    [string]$ServerAddrHost = "",
    [int]$ServerAddrPort = 10999,
    [string]$AudioGroup = "panedeck-lan-audio",
    [string]$AudioPassword = "",
    [string]$AudioUser = $env:COMPUTERNAME
  )
  if ($UdpPort -lt 1024 -or $UdpPort -gt 65535) { $UdpPort = 10996 }
  if ($ServerAddrPort -lt 1 -or $ServerAddrPort -gt 65535) { $ServerAddrPort = 10999 }
  $sbDir = Join-Path $env:APPDATA "SonoBus"
  if (-not (Test-Path $sbDir)) {
    New-Item -ItemType Directory -Path $sbDir -Force | Out-Null
  }
  $presetPath = Join-Path $sbDir "display-audio-receiver.sonobus"
  $safeOut = [System.Security.SecurityElement]::Escape($OutputFriendlyName)
  $cableOutId = Find-CaptureId -DescMatch "CABLE Output" -NameMatch "VB-Audio Virtual Cable"
  $inDevName = ""
  $inChans = "0"
  if ($cableOutId) {
    $inDevName = "CABLE Output (VB-Audio Virtual Cable)"
    $inChans = "11"
  }
  $safeIn = [System.Security.SecurityElement]::Escape($inDevName)
  $safeUser = [System.Security.SecurityElement]::Escape($(if ($AudioUser) { $AudioUser } else { $env:COMPUTERNAME }))
  $safeUdpPort = [System.Security.SecurityElement]::Escape("$UdpPort")
  $filterXml = @"
<?xml version="1.0" encoding="UTF-8"?>
<SonoBusAoO>
  <PARAM id="ingain" value="0.0"/>
  <PARAM id="dry" value="0.0"/>
  <PARAM id="wet" value="1.0"/>
  <PARAM id="defnetbuf" value="0.024"/>
  <PARAM id="defnetauto" value="1"/>
  <PARAM id="defsendqual" value="10"/>
  <PARAM id="sendchannels" value="2"/>
  <PARAM id="mastsendmute" value="1.0"/>
  <PARAM id="mastinmute" value="1.0"/>
  <PARAM id="mastrecvmute" value="0.0"/>
  <PARAM id="mastmonsolo" value="0.0"/>
  <PARAM id="metenabled" value="0.0"/>
  <PARAM id="dynamicresampling" value="1.0"/>
  <PARAM id="reconnectlast" value="0.0"/>
  <PARAM id="defPeerLevel" value="1.0"/>
  <ExtraState UseUdpPort="$safeUdpPort" ChangeQualForAll="1" ChangeRecvQualForAll="1" reconnServLoss="1" lastUsername="$safeUser"/>
</SonoBusAoO>
"@
  $escapedFilter = [System.Security.SecurityElement]::Escape($filterXml)
  $setupXml = @"
<?xml version="1.0" encoding="UTF-8"?>

<PROPERTIES>
  <VALUE name="shouldOverrideSampleRate" val="1"/>
  <VALUE name="shouldCheckForNewVersion" val="0"/>
  <VALUE name="filterStateXML" val="$escapedFilter"/>
  <VALUE name="audioSetup">
    <DEVICESETUP deviceType="Windows Audio"
                 audioOutputDeviceName="$safeOut"
                 audioInputDeviceName="$safeIn"
                 audioDeviceRate="48000"
                 audioDeviceBufferSize="480"
                 audioDeviceInChans="$inChans"
                 audioDeviceOutChans="11"/>
  </VALUE>
</PROPERTIES>
"@
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($presetPath, $setupXml, $utf8NoBom)

  $senderCmd = Join-Path $PSScriptRoot "run-sonobus-sender.cmd"
  $receiverCmd = Join-Path $PSScriptRoot "run-sonobus-receiver.cmd"
  $receiverVbs = Join-Path $PSScriptRoot "run-sonobus-receiver.vbs"
  if (Test-Path $senderCmd) {
    $raw = Get-Content -Raw -Path $senderCmd
    $cleanRaw = Normalize-SonoBusCmdPassword -Raw $raw
    if ($cleanRaw -ne $raw) {
      [System.IO.File]::WriteAllText($senderCmd, $cleanRaw, $utf8NoBom)
    }
    $recvRaw = $cleanRaw.Replace("display-audio-sender.sonobus", "display-audio-receiver.sonobus").Replace("panedeck-audio-sender.sonobus", "display-audio-receiver.sonobus").Replace("sonobus-sender.log", "sonobus-receiver.log")
    [System.IO.File]::WriteAllText($receiverCmd, $recvRaw, $utf8NoBom)
  } elseif (-not (Test-Path $receiverCmd) -or $ServerAddrHost -or $AudioPassword) {
    $effHost = if ($ServerAddrHost) { $ServerAddrHost } else { "127.0.0.1" }
    $effGroup = if ($AudioGroup) { $AudioGroup } else { "panedeck-lan-audio" }
    $effPw = $AudioPassword
    if (-not $effPw) {
      foreach ($secCand in @((Join-Path $PSScriptRoot "audio-secret.txt"), (Join-Path $PSScriptRoot "secret"))) {
        if (Test-Path $secCand) {
          $effPw = (Get-Content -Raw -Path $secCand -ErrorAction SilentlyContinue).Trim()
          if ($effPw) { break }
        }
      }
    }
    $recvLog = Join-Path $sbDir "sonobus-receiver.log"
    Write-SafeSonoBusLauncherCmd -CmdPath $receiverCmd -ServerAddr "${effHost}:${ServerAddrPort}" -GroupName $effGroup -GroupPassword $effPw -UserName $(if ($AudioUser) { $AudioUser } else { $env:COMPUTERNAME }) -SetupPath $presetPath -LogPath $recvLog
  }
  $vbs = "Set sh = CreateObject(""WScript.Shell"")`r`nsh.Run """"""$receiverCmd"""""", 0, False`r`n"
  [System.IO.File]::WriteAllText($receiverVbs, $vbs, $utf8NoBom)
  return $presetPath
}

function Start-AudioTaskOrVbs {
  param([string[]]$TaskNames, [string]$VbsFileName)
  foreach ($tn in $TaskNames) {
    if (-not $tn) { continue }
    $t = Get-ScheduledTask -TaskName $tn -ErrorAction SilentlyContinue
    if ($t) {
      Start-ScheduledTask -TaskName $tn
      return $true
    }
  }
  $vbsPath = Join-Path $PSScriptRoot $VbsFileName
  if (Test-Path $vbsPath) {
    Start-Process -FilePath "wscript.exe" -ArgumentList "`"$vbsPath`"" -WindowStyle Hidden
    return $true
  }
  return $false
}

function Stop-AudioTasks {
  param([string[]]$TaskNames)
  foreach ($tn in $TaskNames) {
    if ($tn) {
      Stop-ScheduledTask -TaskName $tn -ErrorAction SilentlyContinue
    }
  }
}

$audioRoleFile = Join-Path $PSScriptRoot "audio-role.txt"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$senderTasks = @($TaskName, "SonoBus-Audio-Sender") | Select-Object -Unique
$receiverTasks = @($ReceiverTaskName, "PaneDeck-Audio-Receiver") | Select-Object -Unique

function Get-AudioRole {
  if (Test-Path $audioRoleFile) {
    $r = (Get-Content -Raw -Path $audioRoleFile -ErrorAction SilentlyContinue).Trim()
    if ($r -eq "win-to-mac" -or $r -eq "mac-to-win") { return $r }
  }
  return $null
}

$actionFailed = $false
$actionError = $null

if ($Action -eq "start") {
  $prevRole = Get-AudioRole
  $forceRestart = [bool]$Force -or ($prevRole -and $prevRole -ne $Direction)

  if ($Direction -eq "mac-to-win") {
    $chosen = $null
    for ($i = 0; $i -lt 6; $i++) {
      $cand = Find-PreferredPlaybackRender -TargetHint $TargetDevice
      if ($cand -and ($cand.friendlyName -like "*USB Audio*" -or $cand.friendlyName -like "*USB DAC*" -or ($TargetDevice -and $cand.friendlyName.IndexOf($TargetDevice, [System.StringComparison]::OrdinalIgnoreCase) -ge 0))) {
        $chosen = $cand
        break
      }
      $chosen = $cand
      if ($i -lt 5) { Start-Sleep -Milliseconds 250 }
    }
    $outFriendly = ""
    if ($chosen) {
      if ([FastCoreAudio]::GetDefaultRenderId() -ne $chosen.id) {
        [FastCoreAudio]::SetDefault($chosen.id)
      }
      [FastCoreAudio]::SetUnmutedOnly($chosen.id)
      $outFriendly = $chosen.friendlyName
    }
    Ensure-WindowsReceiverPreset -OutputFriendlyName $outFriendly -UdpPort $WindowsUdpPort -ServerAddrHost $ServerHost -ServerAddrPort $ServerPort -AudioGroup $GroupName -AudioPassword $GroupPassword -AudioUser $UserName | Out-Null
    [System.IO.File]::WriteAllText($audioRoleFile, "mac-to-win`n", $utf8NoBom)

    $existing = @(Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 })
    if ($existing.Count -gt 0 -and $forceRestart) {
      $existing | Stop-Process -Force -ErrorAction SilentlyContinue
      Stop-AudioTasks ($senderTasks + $receiverTasks)
      for ($i = 0; $i -lt 8; $i++) {
        Start-Sleep -Milliseconds 80
        if (@(Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 }).Count -eq 0) { break }
      }
      $existing = @()
    } else {
      Stop-AudioTasks $senderTasks
    }
    if ($existing.Count -eq 0) {
      [void](Start-AudioTaskOrVbs -TaskNames $receiverTasks -VbsFileName "run-sonobus-receiver.vbs")
      for ($i = 0; $i -lt 12; $i++) {
        Start-Sleep -Milliseconds 100
        if (@(Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 }).Count -gt 0) { break }
      }
    }
  } else {
    $cableIn = Find-RenderId -DescMatch "CABLE Input" -NameMatch "VB-Audio Virtual Cable"
    $cableOut = Find-CaptureId -DescMatch "CABLE Output" -NameMatch "VB-Audio Virtual Cable"
    if ($cableIn) {
      if ([FastCoreAudio]::GetDefaultRenderId() -ne $cableIn) {
        [FastCoreAudio]::SetDefault($cableIn)
      }
      [FastCoreAudio]::SetUnityUnmuted($cableIn)
    }
    if ($cableOut) {
      [FastCoreAudio]::SetUnityUnmuted($cableOut)
    }
    $senderCmdPath = Join-Path $PSScriptRoot "run-sonobus-sender.cmd"
    if (Test-Path $senderCmdPath) {
      $rawSender = Get-Content -Raw -Path $senderCmdPath
      $cleanSender = Normalize-SonoBusCmdPassword -Raw $rawSender
      if ($cleanSender -ne $rawSender) {
        [System.IO.File]::WriteAllText($senderCmdPath, $cleanSender, $utf8NoBom)
        $forceRestart = $true
      }
    }
    [System.IO.File]::WriteAllText($audioRoleFile, "win-to-mac`n", $utf8NoBom)

    $existing = @(Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 })
    if ($existing.Count -gt 0 -and $forceRestart) {
      $existing | Stop-Process -Force -ErrorAction SilentlyContinue
      Stop-AudioTasks ($senderTasks + $receiverTasks)
      for ($i = 0; $i -lt 8; $i++) {
        Start-Sleep -Milliseconds 80
        if (@(Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 }).Count -eq 0) { break }
      }
      $existing = @()
    } else {
      Stop-AudioTasks $receiverTasks
    }
    if ($existing.Count -eq 0) {
      [void](Start-AudioTaskOrVbs -TaskNames $senderTasks -VbsFileName "run-sonobus-sender.vbs")
      for ($i = 0; $i -lt 12; $i++) {
        Start-Sleep -Milliseconds 100
        if (@(Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 }).Count -gt 0) { break }
      }
    }
  }
} elseif ($Action -eq "stop") {
  @(Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 }) | Stop-Process -Force -ErrorAction SilentlyContinue
  Stop-AudioTasks ($senderTasks + $receiverTasks)
  for ($i = 0; $i -lt 8; $i++) {
    Start-Sleep -Milliseconds 80
    if (@(Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 }).Count -eq 0) { break }
  }
  if (Test-Path $audioRoleFile) {
    Remove-Item -Path $audioRoleFile -Force -ErrorAction SilentlyContinue
  }
  if (-not $KeepCable) {
    $pref = Find-PreferredPlaybackRender -TargetHint $TargetDevice
    if ($pref) {
      [FastCoreAudio]::SetDefault($pref.id)
      [FastCoreAudio]::SetUnmutedOnly($pref.id)
    }
  }
}

$proc = Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 } | Select-Object -First 1
$defId = [FastCoreAudio]::GetDefaultRenderId()
$cableCheck = Find-RenderId -DescMatch "CABLE Input" -NameMatch "VB-Audio Virtual Cable"
$activeDevs = Get-ActiveRenderDevices
$defDev = $activeDevs | Where-Object { $_.id -eq $defId } | Select-Object -First 1

if ($Action -eq "start" -and $null -eq $proc) {
  $actionFailed = $true
  $actionError = "sonobus_failed_to_start"
} elseif ($Action -eq "stop" -and $null -ne $proc) {
  $actionFailed = $true
  $actionError = "process_stop_failed_check_runlevel"
}

$out = [PSCustomObject]@{
  ok                = (-not $actionFailed)
  action            = $Action
  running           = ($null -ne $proc)
  pid               = if ($proc) { $proc.Id } else { $null }
  sessionId         = if ($proc) { $proc.SessionId } else { $null }
  defaultRenderId   = $defId
  defaultRenderName = if ($defDev) { $defDev.friendlyName } else { "" }
  usingCableInput   = ([bool]$cableCheck -and $defId -eq $cableCheck)
  direction         = if ($proc) { Get-AudioRole } else { $null }
}
if ($actionError) {
  $out | Add-Member -NotePropertyName "error" -NotePropertyValue $actionError
}
$out | ConvertTo-Json -Compress
if ($actionFailed) { exit 1 }
