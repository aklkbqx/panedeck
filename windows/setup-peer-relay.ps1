<#
.SYNOPSIS
  Automated setup for the PaneDeck Windows Peer Relay (DDC + KVM + 48 kHz Audio).
  - Generates a 256-bit shared X-Relay-Token (or keeps existing unless -RotateToken)
  - Restricts relay.token file ACLs to the current user + SYSTEM
  - Configures HTTP.SYS URL ACL + LAN-only Windows Defender Firewall rule (when elevated)
  - Installs a hidden At-Logon Interactive Scheduled Task ("PaneDeck-Peer-Relay")
  - Starts the relay and verifies GET /health with X-Relay-Token
#>
param(
  [int]$Port = 3850,
  [string]$InstallDir = "",
  [string]$Token = "",
  [switch]$RotateToken,
  [string[]]$AllowedRemoteIps = @(),
  [switch]$AllowPower,
  [switch]$AllowInput,
  [switch]$AllowVideo,
  [switch]$NoStart,
  [switch]$Json
)

$ErrorActionPreference = "Stop"

if (-not $InstallDir) {
  $InstallDir = $PSScriptRoot
}
$relayScript = Join-Path $InstallDir "monitor-relay.ps1"
if (-not (Test-Path $relayScript)) {
  throw "monitor-relay.ps1 not found at $relayScript"
}

$tokenFile = Join-Path $InstallDir "relay.token"
$resolvedToken = $Token.Trim()
if (-not $resolvedToken -and -not $RotateToken -and (Test-Path $tokenFile)) {
  $resolvedToken = (Get-Content -Raw -Path $tokenFile).Trim()
}
if (-not $resolvedToken) {
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($bytes)
  } finally {
    $rng.Dispose()
  }
  $resolvedToken = ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""
}

[System.IO.File]::WriteAllText($tokenFile, $resolvedToken + "`n", (New-Object System.Text.UTF8Encoding($false)))

# Lock down relay.token ACLs to current user + SYSTEM (best-effort)
$currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
if (-not $currentUser) {
  $currentUser = "$env:COMPUTERNAME\$env:USERNAME"
}
try {
  & icacls $tokenFile /inheritance:r /grant:r "${currentUser}:(R,W)" "SYSTEM:(F)" | Out-Null
} catch {
  # ignore if icacls restricted
}

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)

$urlAclConfigured = $false
$firewallConfigured = $false
if ($isAdmin) {
  $urlPrefix = "http://+:$Port/"
  $existingAcl = (& netsh http show urlacl url=$urlPrefix 2>&1) -join "`n"
  if ($existingAcl -notmatch [Regex]::Escape($urlPrefix)) {
    $null = & netsh http add urlacl "url=$urlPrefix" "user=$currentUser" 2>&1
    if ($LASTEXITCODE -eq 0) {
      $urlAclConfigured = $true
    } else {
      $fallbackUser = "$env:COMPUTERNAME\$env:USERNAME"
      $null = & netsh http add urlacl "url=$urlPrefix" "user=$fallbackUser" 2>&1
      $urlAclConfigured = ($LASTEXITCODE -eq 0)
    }
  } else {
    $urlAclConfigured = $true
  }

  $ruleName = "PaneDeck Peer Relay (LAN $Port)"
  $remoteScope = if ($AllowedRemoteIps.Count -gt 0) {
    $AllowedRemoteIps
  } else {
    @("LocalSubnet", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10")
  }
  $existingRule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
  if ($existingRule) {
    Set-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Profile Any -RemoteAddress $remoteScope | Out-Null
  } else {
    New-NetFirewallRule `
      -DisplayName $ruleName `
      -Direction Inbound `
      -Action Allow `
      -Protocol TCP `
      -LocalPort $Port `
      -Profile Any `
      -RemoteAddress $remoteScope | Out-Null
  }
  $firewallConfigured = $true
}

# Hidden VBS launcher prevents flashing PowerShell window and waits synchronously so Task Scheduler RestartCount works
$vbsPath = Join-Path $InstallDir "start-peer-relay-hidden.vbs"
$extraRelayFlags = ""
if ($AllowPower) { $extraRelayFlags += " -AllowPower" }
if ($AllowInput) { $extraRelayFlags += " -AllowInput" }
if ($AllowVideo) { $extraRelayFlags += " -AllowVideo" }
$vbsContent = @"
Set sh = CreateObject("WScript.Shell")
rc = sh.Run("powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""$relayScript"" -Port $Port -TokenFile ""$tokenFile""$extraRelayFlags", 0, True)
WScript.Quit rc
"@
[System.IO.File]::WriteAllText($vbsPath, $vbsContent, (New-Object System.Text.UTF8Encoding($false)))

$taskName = "PaneDeck-Peer-Relay"
$userAccount = "$env:COMPUTERNAME\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$vbsPath`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $userAccount
$relayRunLevel = if ($isAdmin) { "Highest" } else { "Limited" }
$principal = New-ScheduledTaskPrincipal -UserId $userAccount -LogonType Interactive -RunLevel $relayRunLevel
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit (New-TimeSpan -Days 0)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

# Also register interactive hidden SonoBus-Audio-Receiver task for bidirectional Mac -> Windows audio
$senderCmdPath = Join-Path $InstallDir "run-sonobus-sender.cmd"
if (Test-Path $senderCmdPath) {
  $recvCmdPath = Join-Path $InstallDir "run-sonobus-receiver.cmd"
  $recvVbsPath = Join-Path $InstallDir "run-sonobus-receiver.vbs"
  $rawSender = Get-Content -Raw -Path $senderCmdPath
  $cleanSender = [Regex]::Replace($rawSender, '(-p\s+")''([^''"\r\n]+)''(")', '$1$2$3')
  if ($cleanSender -ne $rawSender) {
    [System.IO.File]::WriteAllText($senderCmdPath, $cleanSender, (New-Object System.Text.UTF8Encoding($false)))
  }
  $rawRecv = $cleanSender.Replace("display-audio-sender.sonobus", "display-audio-receiver.sonobus").Replace("sonobus-sender.log", "sonobus-receiver.log")
  [System.IO.File]::WriteAllText($recvCmdPath, $rawRecv, (New-Object System.Text.UTF8Encoding($false)))
  $recvVbs = "Set sh = CreateObject(""WScript.Shell"")`r`nsh.Run """"""$recvCmdPath"""""", 0, False`r`n"
  [System.IO.File]::WriteAllText($recvVbsPath, $recvVbs, (New-Object System.Text.UTF8Encoding($false)))

  $recvAction = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$recvVbsPath`""
  $recvPrincipal = New-ScheduledTaskPrincipal -UserId $userAccount -LogonType Interactive -RunLevel Limited
  $recvSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0)
  Register-ScheduledTask -TaskName "SonoBus-Audio-Receiver" -Action $recvAction -Principal $recvPrincipal -Settings $recvSettings -Force | Out-Null
}

$healthOk = $false
$capabilities = @()
if (-not $NoStart) {
  # Stop any old task instance and monitor-relay.ps1 process cleanly before starting the fresh task
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -like "*monitor-relay.ps1*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

  Start-Sleep -Milliseconds 250
  Start-ScheduledTask -TaskName $taskName

  $headers = @{ "X-Relay-Token" = $resolvedToken }
  for ($i = 0; $i -lt 32; $i++) {
    Start-Sleep -Milliseconds 250
    try {
      $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -Headers $headers -TimeoutSec 2
      if ($resp -and $resp.ok -eq $true) {
        $healthOk = $true
        if ($resp.capabilities) { $capabilities = @($resp.capabilities) }
        break
      }
    } catch {
      # keep waiting while Add-Type compiles on first boot
    }
  }
}

$result = [PSCustomObject]@{
  ok                 = $true
  port               = $Port
  taskName           = $taskName
  tokenFile          = $tokenFile
  token              = $resolvedToken
  isAdmin            = $isAdmin
  urlAclConfigured   = $urlAclConfigured
  firewallConfigured = $firewallConfigured
  healthOk           = $healthOk
  capabilities       = $capabilities
}

if ($Json) {
  $result | ConvertTo-Json -Compress
} else {
  Write-Host "PaneDeck Peer Relay setup complete:" -ForegroundColor Green
  Write-Host "  Task:         $taskName ($userAccount)"
  Write-Host "  Port:         $Port (URL ACL: $urlAclConfigured, Firewall: $firewallConfigured)"
  Write-Host "  Token File:   $tokenFile"
  Write-Host "  Health OK:    $healthOk (capabilities: $($capabilities -join ', '))"
}
