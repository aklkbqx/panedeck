<#
.SYNOPSIS
  Configure Deskflow v1.27+ Client on Windows for PaneDeck Split PBP cross-screen KVM.
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$ServerHost,
  [int]$Port = 24800,
  [string]$ComputerName = $env:COMPUTERNAME,
  [string]$ServerSha256 = "",
  [string[]]$AllowedRemoteIps = @(),
  [switch]$EnableMouseKeys,
  [switch]$InstallDeskflowStartup,
  [switch]$InstallRelayTask,
  [string]$RelayScriptPath = "C:\Tools\panedeck\monitor-relay.ps1"
)

$ErrorActionPreference = "Stop"
if ($AllowedRemoteIps.Count -eq 0) {
  $AllowedRemoteIps = @($ServerHost)
}

Write-Host "[1/4] Writing %APPDATA%\Deskflow\Deskflow.conf ..." -ForegroundColor Cyan
$dfDir = Join-Path $env:APPDATA "Deskflow"
$tlsDir = Join-Path $dfDir "tls"
New-Item -ItemType Directory -Path $tlsDir -Force | Out-Null

$logPath = (Join-Path $dfDir "deskflow-client.log").Replace('\', '/')
$confContent = @"
[core]
computerName=$ComputerName
coreMode=1
port=$Port
preventSleep=false
useHooks=true

[client]
remoteHost=$ServerHost
invertYScroll=false
invertXScroll=false
yScrollScale=1
xScrollScale=1
languageSync=false
dynamicConnectionInterval=false

[log]
level=INFO
toFile=true
file=$logPath

[security]
tlsEnabled=true
checkPeerFingerprints=true
keySize=2048

[gui]
closeToTray=true
autoHide=true
startCoreWithGui=true
showGenericClientFailureDialog=true
"@

$confPath = Join-Path $dfDir "Deskflow.conf"
[System.IO.File]::WriteAllText($confPath, $confContent, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "  Wrote $confPath" -ForegroundColor Green

if ($ServerSha256 -ne "") {
  $cleanHex = ($ServerSha256 -replace "[:\s]", "").ToLowerInvariant()
  $line = "v2:sha256:$cleanHex"
  foreach ($tDir in @("C:\ProgramData\Deskflow\tls", $tlsDir)) {
    New-Item -ItemType Directory -Path $tDir -Force | Out-Null
    $trustFile = Join-Path $tDir "trusted-servers"
    $existing = @()
    if (Test-Path $trustFile) { $existing = Get-Content $trustFile }
    if ($existing -notcontains $line) {
      $all = @($existing | Where-Object { $_ -and $_.Trim() -ne "" }) + $line
      [System.IO.File]::WriteAllText($trustFile, ($all -join "`n") + "`n", (New-Object System.Text.UTF8Encoding($false)))
    }
    Write-Host "  Trusted Primary Host TLS fingerprint -> $trustFile" -ForegroundColor Green
  }
}

Write-Host "[2/4] Syncing HKCU\Software\Deskflow\Deskflow fallback keys ..." -ForegroundColor Cyan
$baseKey = "HKCU:\Software\Deskflow\Deskflow"
foreach ($sub in @("core", "client", "security", "gui")) {
  $p = Join-Path $baseKey $sub
  if (-not (Test-Path $p)) { New-Item -Path $p -Force | Out-Null }
}
Set-ItemProperty -Path "$baseKey\core" -Name "computerName" -Value $ComputerName -Type String
Set-ItemProperty -Path "$baseKey\core" -Name "coreMode" -Value 1 -Type DWord
Set-ItemProperty -Path "$baseKey\core" -Name "port" -Value $Port -Type DWord
Set-ItemProperty -Path "$baseKey\client" -Name "remoteHost" -Value $ServerHost -Type String
Set-ItemProperty -Path "$baseKey\client" -Name "invertYScroll" -Value "false" -Type String
Set-ItemProperty -Path "$baseKey\client" -Name "invertXScroll" -Value "false" -Type String
Set-ItemProperty -Path "$baseKey\client" -Name "yScrollScale" -Value 1 -Type DWord
Set-ItemProperty -Path "$baseKey\client" -Name "xScrollScale" -Value 1 -Type DWord
Set-ItemProperty -Path "$baseKey\client" -Name "languageSync" -Value "false" -Type String
Set-ItemProperty -Path "$baseKey\security" -Name "tlsEnabled" -Value "true" -Type String
Set-ItemProperty -Path "$baseKey\security" -Name "checkPeerFingerprints" -Value "true" -Type String

Write-Host "[3/4] Tightening Windows Firewall rules for Deskflow to Primary Host IPs ..." -ForegroundColor Cyan
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)
if ($isAdmin) {
  foreach ($ruleName in @("Deskflow Client", "Deskflow Server")) {
    $rule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
    if ($rule) {
      Set-NetFirewallRule -DisplayName $ruleName -Profile Private -RemoteAddress $AllowedRemoteIps | Out-Null
      Write-Host "  Updated firewall rule '$ruleName' -> Private only, RemoteIP: $($AllowedRemoteIps -join ', ')" -ForegroundColor Green
    }
  }
  $tcpRule = Get-NetFirewallRule -DisplayName "Deskflow LAN 24800 (PaneDeck)" -ErrorAction SilentlyContinue
  if (-not $tcpRule) {
    New-NetFirewallRule `
      -DisplayName "Deskflow LAN 24800 (PaneDeck)" `
      -Direction Inbound `
      -Action Allow `
      -Protocol TCP `
      -LocalPort $Port `
      -Profile Private `
      -RemoteAddress $AllowedRemoteIps `
      -Program "C:\Program Files\Deskflow\deskflow-core.exe" | Out-Null
  }
} else {
  Write-Warning "Not elevated — skipped Firewall tightening."
}

if ($EnableMouseKeys) {
  Write-Host "[Opt] Enabling Windows MouseKeys=63 (keeps cursor visible when USB mouse is detached) ..." -ForegroundColor Cyan
  Set-ItemProperty -Path "HKCU:\Control Panel\Accessibility\MouseKeys" -Name "Flags" -Value "63" -Type String
}

if ($InstallDeskflowStartup) {
  Write-Host "[Opt] Registering Interactive At-Logon task for Deskflow Client (headless Session 1) ..." -ForegroundColor Cyan
  $userAccount = "$env:COMPUTERNAME\$env:USERNAME"
  $launcherPath = Join-Path $dfDir "start-deskflow-client.vbs"
  $vbs = @"
Set sh = CreateObject("WScript.Shell")
rc = sh.Run("""C:\Program Files\Deskflow\deskflow-core.exe"" client -s ""$confPath""", 0, True)
WScript.Quit rc
"@
  [System.IO.File]::WriteAllText($launcherPath, $vbs, (New-Object System.Text.UTF8Encoding($false)))
  $action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$launcherPath`""
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $userAccount
  $principal = New-ScheduledTaskPrincipal -UserId $userAccount -LogonType Interactive -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 0)
  Register-ScheduledTask -TaskName "Deskflow-Client-Interactive" -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  Write-Host "  Registered 'Deskflow-Client-Interactive' ($userAccount, Interactive Session 1)" -ForegroundColor Green
}

if ($InstallRelayTask) {
  Write-Host "[Opt] Registering Interactive At-Logon task for Windows DDC Relay ..." -ForegroundColor Cyan
  if (-not (Test-Path $RelayScriptPath)) {
    Write-Warning "Relay script not found at $RelayScriptPath — copy windows\monitor-relay.ps1 there first."
  } else {
    $userAccount = "$env:COMPUTERNAME\$env:USERNAME"
    $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$RelayScriptPath`""
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $userAccount
    $principal = New-ScheduledTaskPrincipal -UserId $userAccount -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName "PaneDeck-DDC-Relay" -Action $action -Trigger $trigger -Principal $principal -Force | Out-Null
    Write-Host "  Registered 'PaneDeck-DDC-Relay' ($userAccount, Interactive Session 1)" -ForegroundColor Green
  }
}

Write-Host "[4/4] Done!" -ForegroundColor Green
