<#
.SYNOPSIS
  Fast on-demand Deskflow Client controller on Windows (called by PaneDeck over LAN SSH).
  Never stops the Windows deskflow-daemon service; cleanly starts/stops interactive Session-1 deskflow-core.exe.
#>
param(
  [ValidateSet("start", "stop", "status")]
  [string]$Action = "status",
  [string]$TaskName = "Deskflow-Client-Interactive",
  [switch]$Force
)

$ErrorActionPreference = "Stop"

if ($Action -eq "start") {
  $existing = Get-Process -Name "deskflow-core" -ErrorAction SilentlyContinue
  if ($Force -and $existing) {
    $existing | Stop-Process -Force -ErrorAction SilentlyContinue
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 150
    $existing = $null
  }
  if (-not $existing) {
    Start-ScheduledTask -TaskName $TaskName
    Start-Sleep -Milliseconds 900
  }
} elseif ($Action -eq "stop") {
  Get-Process -Name "deskflow-core" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 250
}

$proc = Get-Process -Name "deskflow-core" -ErrorAction SilentlyContinue | Select-Object -First 1
[PSCustomObject]@{
  ok        = $true
  action    = $Action
  running   = ($null -ne $proc)
  pid       = if ($proc) { $proc.Id } else { $null }
  sessionId = if ($proc) { $proc.SessionId } else { $null }
} | ConvertTo-Json -Compress
