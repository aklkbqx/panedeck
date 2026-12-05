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

function Get-InteractiveDeskflowCore {
  return @(Get-Process -Name "deskflow-core" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 })
}

if ($Action -eq "start") {
  $existing = Get-InteractiveDeskflowCore
  if ($Force -and $existing.Count -gt 0) {
    $existing | Stop-Process -Force -ErrorAction SilentlyContinue
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    for ($i = 0; $i -lt 8; $i++) {
      Start-Sleep -Milliseconds 80
      if ((Get-InteractiveDeskflowCore).Count -eq 0) { break }
    }
    $existing = @()
  }
  if ($existing.Count -eq 0) {
    Start-ScheduledTask -TaskName $TaskName
    for ($i = 0; $i -lt 12; $i++) {
      Start-Sleep -Milliseconds 100
      if ((Get-InteractiveDeskflowCore).Count -gt 0) { break }
    }
  }
} elseif ($Action -eq "stop") {
  Get-InteractiveDeskflowCore | Stop-Process -Force -ErrorAction SilentlyContinue
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  for ($i = 0; $i -lt 8; $i++) {
    Start-Sleep -Milliseconds 80
    if ((Get-InteractiveDeskflowCore).Count -eq 0) { break }
  }
}

$proc = Get-InteractiveDeskflowCore | Select-Object -First 1
$ok = $true
$err = $null
if ($Action -eq "start" -and $null -eq $proc) {
  $ok = $false
  $err = "deskflow_failed_to_start"
} elseif ($Action -eq "stop" -and $null -ne $proc) {
  $ok = $false
  $err = "process_stop_failed_check_runlevel"
}

$out = [PSCustomObject]@{
  ok        = $ok
  action    = $Action
  running   = ($null -ne $proc)
  pid       = if ($proc) { $proc.Id } else { $null }
  sessionId = if ($proc) { $proc.SessionId } else { $null }
}
if ($err) {
  $out | Add-Member -NotePropertyName "error" -NotePropertyValue $err
}
$out | ConvertTo-Json -Compress
if (-not $ok) { exit 1 }
