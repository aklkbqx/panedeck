import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

function readRepoFile(relPath: string): string {
  return readFileSync(join(REPO_ROOT, relPath), "utf8");
}

function extractBetween(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  if (start < 0) throw new Error(`Missing start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start + startMarker.length);
  if (end < 0) throw new Error(`Missing end marker: ${endMarker}`);
  return src.slice(start, end);
}

describe("Windows Relay & Bridge Script Contracts", () => {
  const monitorRelay = readRepoFile("windows/monitor-relay.ps1");
  const kvmControl = readRepoFile("windows/kvm-control.ps1");
  const setupDeskflow = readRepoFile("windows/setup-deskflow-client.ps1");
  const winAudioControlPath = join(REPO_ROOT, "windows/audio-control.ps1");
  const extrasAudioControlPath = join(REPO_ROOT, "extras/lan-audio/windows/audio-control.ps1");
  const setupAudioShare = readRepoFile("extras/lan-audio/windows/setup-audio-share.ps1");
  const macReceiverSh = readRepoFile("extras/lan-audio/macos/run-mac-sonobus-receiver.sh");
  const macSetupSh = readRepoFile("extras/lan-audio/macos/setup-mac-audio-share.sh");

  it("[REM-01] maps mouse buttons identically to wire contract (1=Left, 2=Middle, 3=Right)", () => {
    const fn = extractBetween(monitorRelay, "private static bool TryMakeButtonInput", "private static byte ExplicitModMaskLocked");
    expect(fn).toMatch(/case 1:\s*flags\s*=\s*down\s*\?\s*MOUSEEVENTF_LEFTDOWN\s*:\s*MOUSEEVENTF_LEFTUP/);
    expect(fn).toMatch(/case 2:\s*flags\s*=\s*down\s*\?\s*MOUSEEVENTF_MIDDLEDOWN\s*:\s*MOUSEEVENTF_MIDDLEUP/);
    expect(fn).toMatch(/case 3:\s*flags\s*=\s*down\s*\?\s*MOUSEEVENTF_RIGHTDOWN\s*:\s*MOUSEEVENTF_RIGHTUP/);
    expect(fn).toMatch(/case 4:\s*flags\s*=\s*down\s*\?\s*MOUSEEVENTF_XDOWN\s*:\s*MOUSEEVENTF_XUP;\s*data\s*=\s*XBUTTON1/);
    expect(fn).toMatch(/case 5:\s*flags\s*=\s*down\s*\?\s*MOUSEEVENTF_XDOWN\s*:\s*MOUSEEVENTF_XUP;\s*data\s*=\s*XBUTTON2/);
  });

  it("[REM-02] scales Windows scroll with WHEEL_SCALE=5 and persistent >=30 remainder accumulator", () => {
    expect(monitorRelay).toContain("private const int WHEEL_SCALE = 5;");
    expect(monitorRelay).toContain("private const int WHEEL_STEP_THRESHOLD = 30;");
    const injectWheel = extractBetween(monitorRelay, "private static void InjectWheel", "private static void InjectMouseBtn");
    expect(injectWheel).toContain("_wheelAccY += dy * WHEEL_SCALE;");
    expect(injectWheel).toContain("_wheelAccX += dx * WHEEL_SCALE;");
    expect(injectWheel).toContain("Math.Abs(_wheelAccY) >= WHEEL_STEP_THRESHOLD");
    expect(injectWheel).toContain("_wheelAccY -= emitY;");
    expect(injectWheel).toContain("Math.Abs(_wheelAccX) >= WHEEL_STEP_THRESHOLD");
    expect(injectWheel).toContain("_wheelAccX -= emitX;");
    expect(injectWheel).toContain("MOUSEEVENTF_WHEEL");
    expect(injectWheel).toContain("MOUSEEVENTF_HWHEEL");
    const releaseAll = extractBetween(monitorRelay, "private static void ReleaseAllLocked()", "public static void ReleaseAll()");
    expect(releaseAll).toContain("_wheelAccX = 0;");
    expect(releaseAll).toContain("_wheelAccY = 0;");
  });

  it("[REM-03] parses and releases mods on 0x10 MOUSE_BTN (data[3..4]) and 0x11 KEY (data[5..6]) with deadman tracking", () => {
    const dispatchBin = extractBetween(monitorRelay, "private static void DispatchBinaryFrame", "public static void AcceptAsync");
    expect(dispatchBin).toMatch(/op == 0x10 && len == 5[\s\S]*ReadUInt16LE\(data,\s*3\)/);
    expect(dispatchBin).toMatch(/op == 0x11 && len == 7[\s\S]*ReadUInt16LE\(data,\s*5\)/);

    const mouseBtn = extractBetween(monitorRelay, "private static void InjectMouseBtn", "private static void InjectKey");
    expect(mouseBtn).toContain("PressSynthModsIntoListLocked(mods, explicitMask, nextSynth, list)");
    expect(mouseBtn).toContain("ReleaseSynthModsIntoListLocked(releaseMask, nextSynth, list)");
    expect(mouseBtn).toContain("ActiveRequiredSynthModsLocked(false, 0, true, btn, explicitMask)");
    expect(mouseBtn).toContain("if (!SendInputsLocked(list)) return;");
    expect(mouseBtn).not.toContain("ReleaseAllSyntheticModsLocked");

    const keyFn = extractBetween(monitorRelay, "private static void InjectKey", "private static bool InjectTextUtf8");
    expect(keyFn).toContain("PressSynthModsIntoListLocked(otherMods, explicitMask, nextSynth, list)");
    expect(keyFn).toContain("PressSynthModsIntoListLocked(mods, explicitMask, nextSynth, list)");
    expect(keyFn).toContain("ReleaseSynthModsIntoListLocked(releaseMask, nextSynth, list)");
    expect(keyFn).toContain("_keySynthMods[hid]");
    expect(keyFn).toContain("if (!SendInputsLocked(list)) return;");
    expect(keyFn).not.toContain("ReleaseAllSyntheticModsLocked");

    const deadman = extractBetween(monitorRelay, "private static void ArmDeadmanLocked", "private static void ReleaseAllLocked");
    expect(deadman).toContain("_heldSyntheticMods == 0");

    const releaseAll = extractBetween(monitorRelay, "private static void ReleaseAllLocked()", "public static void ReleaseAll()");
    expect(releaseAll).toContain("_keySynthMods.Clear();");
    expect(releaseAll).toContain("_btnSynthMods.Clear();");
    expect(releaseAll).toContain("ReleaseAllSyntheticModsLocked(list);");
  });

  it("[REM-04, REM-08, HOST-06] hardens WS input serialization, rate-limit release exemption, 0x30 validation, fragmentation close, and strict JSON", () => {
    const runSession = extractBetween(monitorRelay, "private static async Task RunSessionAsync", "function Test-PrivateClientIp");
    // Exempts 0x14 plus 0x10/0x11 down==0 and strict JSON release frames from MAX_FRAMES_PER_SEC
    expect(runSession).toContain("IsTextReleaseJsonFrame(payload)");
    expect(runSession).toContain("payload.Length == 1 && payload[0] == 0x14");
    expect(runSession).toContain("payload.Length == 5 && payload[0] == 0x10 && payload[2] == 0");
    expect(runSession).toContain("payload.Length == 7 && payload[0] == 0x11 && payload[3] == 0");
    expect(runSession).toContain("if (!isReleaseFrame && windowFrames >= MAX_FRAMES_PER_SEC)");
    const textRateIdx = runSession.indexOf("if (!isReleaseFrame && windowFrames >= MAX_FRAMES_PER_SEC)");
    const textDispatchIdx = runSession.indexOf("DispatchTextJsonFrame(payload)");
    expect(textRateIdx).toBeGreaterThan(-1);
    expect(textDispatchIdx).toBeGreaterThan(textRateIdx);
    // Guards finally ReleaseAll with ReferenceEquals(_activeCts, myCts)
    expect(runSession).toContain("if (ReferenceEquals(_activeCts, myCts))");
    expect(runSession).toContain("ReleaseAllLocked()");
    // Closes/aborts ctx.Response on failed AcceptWebSocketAsync
    expect(runSession).toContain("if (ws == null)");
    expect(runSession).toContain("ctx.Response.Abort()");
    // Closes WS on oversized/unclosed fragments instead of draining forever
    expect(runSession).toContain("MAX_WS_FRAGMENTS");
    expect(runSession).toContain("WebSocketCloseStatus.MessageTooBig");
    // Strict JSON parsing instead of IndexOf substring matching
    expect(runSession).toContain("DispatchTextJsonFrame(payload)");
    expect(runSession).not.toContain('IndexOf("release_all"');
    expect(runSession).not.toContain('IndexOf("ping"');
    expect(monitorRelay).toContain("private sealed class StrictJsonParser");

    // SendInputsLocked checks Win32 SendInput return count for atomic state rollback
    const sendInputsFn = extractBetween(monitorRelay, "private static bool SendInputsLocked", "private static ushort HidToWinVk");
    expect(sendInputsFn).toContain("return sent == (uint)arr.Length;");

    // 0x30 length validation
    const dispatchBin = extractBetween(monitorRelay, "private static void DispatchBinaryFrame", "public static void AcceptAsync");
    expect(dispatchBin).toContain("if (op == 0x30 && len == 1)");

    // All SendInputsLocked calls occur inside lock (_stateLock) and never bare SendInputs outside lock
    expect(monitorRelay).not.toMatch(/\bSendInputs\(/);
    expect(monitorRelay).toContain("SendInputsLocked(list);");
  });

  it("[REM-09] maps mouse-abs displayId onto the target monitor rect via EnumDisplayMonitors + GetMonitorInfoW", () => {
    const nativeBlock = extractBetween(monitorRelay, "public static class PaneDeckWinNative", "public static class PaneDeckWinInput");
    expect(nativeBlock).toContain("GetMonitorInfoW");
    expect(nativeBlock).toContain("TryGetMonitorRect");
    const dispatchBin = extractBetween(monitorRelay, "private static void DispatchBinaryFrame", "public static void AcceptAsync");
    expect(dispatchBin).toMatch(/op == 0x02 && len == 11[\s\S]*ReadUInt16LE\(data,\s*7\)/);
    const absFn = extractBetween(monitorRelay, "private static void InjectMouseAbs", "private static void InjectWheel");
    expect(absFn).toContain("TryGetMonitorRect(displayId, out monRc)");
    expect(absFn).toContain("SM_XVIRTUALSCREEN");
    expect(absFn).toContain("SM_CXVIRTUALSCREEN");
    expect(absFn).toContain("MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK");

    const enumFn = extractBetween(nativeBlock, "private static List<MonitorEntry> EnumerateMonitors()", "public static bool TryGetMonitorRect");
    expect(enumFn).toContain("(mi.dwFlags & 1u) != 0");
    expect(enumFn).toContain("primary.AddRange(secondary);");
  });

  it("returns HTTP 500 on failed POST /kvm/start and reports activeDisplay on /remote/health", () => {
    const kvmStartRoute = extractBetween(
      monitorRelay,
      'if ($method -eq "POST" -and $path -eq "/kvm/start")',
      'if ($method -eq "POST" -and $path -eq "/kvm/stop")'
    );
    expect(kvmStartRoute).toContain("if (-not $snap.running)");
    expect(kvmStartRoute).toContain('$snap.error = "deskflow_failed_to_start"');
    expect(kvmStartRoute).toContain("Write-Json $resp 500 $snap");

    const remoteHealthRoute = extractBetween(
      monitorRelay,
      'if ($method -eq "GET" -and $path -eq "/remote/health")',
      'if ($path -eq "/input/stream")'
    );
    expect(remoteHealthRoute).toContain("TryGetMonitorRect(0, [ref]$monRc)");
    expect(remoteHealthRoute).toContain("$healthPayload.activeDisplay");
    expect(remoteHealthRoute).toContain("aspectRatio");
  });

  it("keeps embedded Add-Type C# compatible with Windows PowerShell 5.1 (C# 5 compiler)", () => {
    const csharpType = extractBetween(monitorRelay, 'Add-Type -TypeDefinition @"', '"@');
    expect(csharpType).not.toMatch(/\bout\s+var\b/);
    expect(csharpType).not.toMatch(/\?\./);
    expect(csharpType).not.toMatch(/\$"/);
  });

  it("[HOST-06] offloads slow routes onto bounded RunspacePool without starving /health, /remote/health, or WS upgrades, and enforces UTF-8/64KiB + safe /power flush", () => {
    expect(monitorRelay).toContain("CreateRunspacePool(1, 8");
    expect(monitorRelay).toContain("GetContextAsync()");
    expect(monitorRelay).toContain("Invoke-SlowRelayRoute");
    expect(monitorRelay).toContain("ScheduleSleepAsync");

    // /health, /remote/health, /input/stream execute on accept path before RunspacePool dispatch
    const acceptLoop = monitorRelay.slice(monitorRelay.indexOf("while ($listener.IsListening)"));
    const healthIdx = acceptLoop.indexOf('$path -eq "/health"');
    const remoteHealthIdx = acceptLoop.indexOf('$path -eq "/remote/health"');
    const inputIdx = acceptLoop.indexOf('$path -eq "/input/stream"');
    const poolDispatchIdx = acceptLoop.indexOf("Invoke-SlowRelayRoute");
    expect(healthIdx).toBeGreaterThan(-1);
    expect(remoteHealthIdx).toBeGreaterThan(healthIdx);
    expect(inputIdx).toBeGreaterThan(remoteHealthIdx);
    expect(poolDispatchIdx).toBeGreaterThan(inputIdx);

    // Read-JsonBody forces UTF-8 and 64 KiB cap
    const readJson = extractBetween(monitorRelay, "function Read-JsonBody", "function Write-Json");
    expect(readJson).toContain("65536");
    expect(readJson).toContain("UTF8Encoding");
    expect(readJson).toContain("body_too_large");

    // Write-Json preserves nested depth
    expect(monitorRelay).toContain("ConvertTo-Json -Depth 6 -Compress");

    // POST /power validates LockWorkStation and shutdown.exe before Write-Json 200, and sleeps asynchronously after flush
    const powerRoute = extractBetween(monitorRelay, 'if ($method -eq "POST" -and $path -eq "/power")', "# ── DDC / VCP");
    const lockCheckIdx = powerRoute.indexOf("LockWorkStation()");
    const lockFlushIdx = powerRoute.indexOf("Write-Json $resp 200", lockCheckIdx);
    expect(lockCheckIdx).toBeGreaterThan(-1);
    expect(lockFlushIdx).toBeGreaterThan(lockCheckIdx);

    const shutdownSpawnIdx = powerRoute.indexOf('FilePath "shutdown.exe"');
    const shutdownFlushIdx = powerRoute.indexOf("Write-Json $resp 200", shutdownSpawnIdx);
    expect(shutdownSpawnIdx).toBeGreaterThan(-1);
    expect(shutdownFlushIdx).toBeGreaterThan(shutdownSpawnIdx);

    const sleepFlushIdx = powerRoute.indexOf("Write-Json $resp 200", shutdownFlushIdx + 10);
    const sleepAsyncIdx = powerRoute.indexOf("ScheduleSleepAsync");
    expect(sleepFlushIdx).toBeGreaterThan(-1);
    expect(sleepAsyncIdx).toBeGreaterThan(sleepFlushIdx);
  });

  it("[DDC-09] targets serviceIndex with serialized DXVA2 mutex, retry/verify, and bounds-checked Parse-Num", () => {
    expect(monitorRelay).not.toContain("GetVcpFirst");
    expect(monitorRelay).not.toContain("SetVcpAll");
    const nativeBlock = extractBetween(monitorRelay, "public static class PaneDeckWinNative", "public static class PaneDeckWinInput");
    expect(nativeBlock).toContain("_ddcLock");
    expect(nativeBlock).toContain("lock (_ddcLock)");
    expect(nativeBlock).toContain("OpenTargetPhysicalLocked");
    expect(nativeBlock).toContain("TryReadVcpRaw");
    expect(nativeBlock).toContain("public static bool SetVcp(");
    expect(nativeBlock).toContain("public static bool GetVcp(");
    expect(nativeBlock).toContain("GetVcpBatch(");

    const vcpRoutes = extractBetween(monitorRelay, "# ── DDC / VCP", "# ── DESKFLOW KVM CLIENT CONTROL");
    expect(vcpRoutes).toContain("invalid_service_index");
    expect(vcpRoutes).toContain('[PaneDeckWinNative]::GetVcp(');
    expect(vcpRoutes).toContain('[PaneDeckWinNative]::GetVcpBatch(');
    expect(vcpRoutes).toContain('[PaneDeckWinNative]::SetVcp(');

    const parseNum = extractBetween(monitorRelay, "function Parse-Num", "function Read-JsonBody");
    expect(parseNum).toContain("TryParse");
    expect(parseNum).toContain("ToInt64");
  });

  it("[KVM-10] filters Windows deskflow-core by SessionId > 0 and uses synchronous sh.Run in start-deskflow-client.vbs", () => {
    expect(monitorRelay).toContain('Get-Process -Name "deskflow-core" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 }');
    expect(monitorRelay).not.toMatch(/Get-Process\s+-Name\s+"deskflow-core"(?!.*SessionId)/);

    expect(kvmControl).toContain('Get-Process -Name "deskflow-core" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 }');
    expect(kvmControl).not.toMatch(/Get-Process\s+-Name\s+"deskflow-core"(?!.*SessionId)/);
    expect(kvmControl).toContain("if (-not $ok) { exit 1 }");

    expect(setupDeskflow).toMatch(/sh\.Run\(.*deskflow-core\.exe.*0,\s*True\)/);
    expect(setupDeskflow).toContain("WScript.Quit rc");
    expect(setupDeskflow).not.toMatch(/deskflow-core\.exe.*0,\s*False/);
  });

  it("[KVM-07, KVM-13] ships synced windows/audio-control.ps1, aligns PaneDeck-Audio-Sender, XML-escapes & batch-safely encodes passwords", () => {
    expect(existsSync(winAudioControlPath)).toBe(true);
    expect(existsSync(extrasAudioControlPath)).toBe(true);
    const winAudioControl = readFileSync(winAudioControlPath, "utf8");
    const extrasAudioControl = readFileSync(extrasAudioControlPath, "utf8");
    expect(winAudioControl).toBe(extrasAudioControl);

    // audio-control.ps1 contracts
    expect(winAudioControl).toContain("[string]$TargetDevice");
    expect(winAudioControl).toContain('[string]$TaskName = "PaneDeck-Audio-Sender"');
    expect(winAudioControl).toContain("audio-role.txt");
    expect(winAudioControl).toContain("Remove-Item -Path $audioRoleFile");
    expect(winAudioControl).toContain("SetUnmutedOnly");
    expect(winAudioControl).toContain("Ensure-WindowsReceiverPreset");
    expect(winAudioControl).toContain("display-audio-receiver.sonobus");
    expect(winAudioControl).toContain('UseUdpPort="$safeUdpPort"');
    expect(winAudioControl).toContain("sonobus_failed_to_start");
    expect(winAudioControl).toContain("Find-PreferredPlaybackRender");

    // monitor-relay.ps1 audio contracts
    expect(monitorRelay).toContain('[string]$AudioTaskName = "PaneDeck-Audio-Sender"');
    expect(monitorRelay).toContain('UseUdpPort="$safeUdpPort"');
    expect(monitorRelay).toContain("Write-SafeSonoBusLauncherCmd");
    expect(monitorRelay).toContain('$snap.error = "sonobus_failed_to_start"');
    expect(monitorRelay).toContain("Write-Json $resp 500 $snap");
    const findPref = extractBetween(monitorRelay, "function Find-PreferredPlaybackRender", "function Normalize-SonoBusCmdPassword");
    const exactIdx = findPref.indexOf(".Equals($hint");
    const substrIdx = findPref.indexOf(".IndexOf($hint");
    const tokenIdx = findPref.indexOf("$genericTokens");
    expect(exactIdx).toBeGreaterThan(-1);
    expect(substrIdx).toBeGreaterThan(exactIdx);
    expect(tokenIdx).toBeGreaterThan(substrIdx);

    // setup-audio-share.ps1 contracts
    expect(setupAudioShare).toContain('$taskName = "PaneDeck-Audio-Sender"');
    expect(setupAudioShare).not.toContain('$taskName = "SonoBus-Audio-Sender"');
    expect(setupAudioShare).toContain("[System.Security.SecurityElement]::Escape($fallbackOutName)");
    expect(setupAudioShare).toContain("[System.Security.SecurityElement]::Escape($captureName)");
    expect(setupAudioShare).toContain("[System.Security.SecurityElement]::Escape($UserName)");
    expect(setupAudioShare).toContain("setlocal DisableDelayedExpansion");
    expect(setupAudioShare).toContain("FromBase64String");
    expect(setupAudioShare).toContain("display-audio-sender.sonobus");
    expect(setupAudioShare).toContain("sonobus-sender.log");
    expect(setupAudioShare).not.toContain('-p "$GroupPassword"');
  });

  it("[KVM-13] bounds macOS SonoBus nc readiness wait <=3s, standardizes panedeck-audio-sender.sonobus, and passes bash -n", () => {
    expect(macReceiverSh).toContain("panedeck-audio-sender.sonobus");
    expect(macReceiverSh).toContain("panedeck-audio-receiver.sonobus");
    expect(macReceiverSh).toContain("wait_deadline=$((SECONDS + 3))");
    expect(macReceiverSh).not.toContain("seq 1 20");
    expect(macReceiverSh).not.toContain("sleep 1");

    expect(macSetupSh).toContain("panedeck-audio-sender.sonobus");
    expect(macSetupSh).toContain("panedeck-audio-receiver.sonobus");
    expect(macSetupSh).toContain("xml_escape");

    const syntaxCheck = spawnSync(
      "bash",
      [
        "-n",
        join(REPO_ROOT, "extras/lan-audio/macos/run-mac-sonobus-receiver.sh"),
        join(REPO_ROOT, "extras/lan-audio/macos/setup-mac-audio-share.sh"),
      ],
      { encoding: "utf8" }
    );
    expect(syntaxCheck.status).toBe(0);
  });

  it("exposes /kvm/game-state with Win32 cursor clip, cursor visibility, and D3D fullscreen checks excluding non-game browsers", () => {
    expect(monitorRelay).toContain("public static class PaneDeckWinGameState");
    expect(monitorRelay).toContain("GetClipCursor");
    expect(monitorRelay).toContain("GetCursorInfo");
    expect(monitorRelay).toContain("SHQueryUserNotificationState");
    expect(monitorRelay).toContain("bool nonGame = IsNonGameProcess(proc);");
    expect(monitorRelay).toContain('"obs64"');
    expect(monitorRelay).toContain('"figma"');
    expect(monitorRelay).toContain('"parsec"');
    expect(monitorRelay).toContain('"cursor"');
    expect(monitorRelay).toContain('"idea64"');
    expect(monitorRelay).toContain('"powerpnt"');
    expect(monitorRelay).toContain('"fl64"');
    expect(monitorRelay).toContain('"reaper"');
    expect(monitorRelay).toContain('"resolve"');
    expect(monitorRelay).toContain("_nonGameProcessPrefixes");
    expect(monitorRelay).toContain("GetGUIThreadInfo");
    expect(monitorRelay).toContain("HasActiveTextCaret");
    expect(monitorRelay).toContain("(ci.flags & CURSOR_SHOWING) == 0u && !nonGame");
    expect(monitorRelay).toContain("(narrower || shorter) && !nonGame");
    expect(monitorRelay).toContain("(quns == 3 && !nonGame)");
    expect(monitorRelay).toContain("snap.cursorHidden && (snap.coversMonitor || snap.borderless || snap.cursorClipped || snap.d3dFullscreen)");
    expect(monitorRelay).toContain("coversMonitor && borderless && (quns == 2 || quns == 3 || quns == 5)");
    expect(monitorRelay).toContain('version      = "3.5.1"');
    expect(monitorRelay).toContain('version           = "3.5.1"');
    expect(monitorRelay).toContain("quns           = [int]$gs.quns");
    expect(monitorRelay).toContain("coversMonitor  = [bool]$gs.coversMonitor");
    expect(monitorRelay).toContain("borderless     = [bool]$gs.borderless");
    expect(monitorRelay).not.toContain("_shellClipIgnore");
    expect(monitorRelay).toContain('"/kvm/game-state"');
    expect(monitorRelay).toContain('"game-state"');
  });

  it("parses all modified PowerShell scripts cleanly with pwsh or Windows PowerShell when installed on runner", () => {
    const pwsh = Bun.which("pwsh");
    const winPsPath = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
    const winPs = existsSync(winPsPath) ? winPsPath : Bun.which("powershell.exe");
    const psBin = pwsh ?? winPs;
    if (!psBin) {
      return;
    }
    const useWslPath = !pwsh && psBin.endsWith(".exe") && existsSync("/proc/version") && Boolean(Bun.which("wslpath"));
    const psScripts = [
      "windows/monitor-relay.ps1",
      "windows/kvm-control.ps1",
      "windows/setup-deskflow-client.ps1",
      "windows/audio-control.ps1",
      "extras/lan-audio/windows/audio-control.ps1",
      "extras/lan-audio/windows/setup-audio-share.ps1",
    ];
    for (const rel of psScripts) {
      let targetPath = join(REPO_ROOT, rel);
      if (useWslPath) {
        const wslRes = spawnSync("wslpath", ["-w", targetPath], { encoding: "utf8" });
        if (wslRes.status === 0 && wslRes.stdout.trim()) {
          targetPath = wslRes.stdout.trim();
        }
      }
      const parseCmd =
        `$errs = $null; $null = [System.Management.Automation.Language.Parser]::ParseFile('${targetPath.replace(/'/g, "''")}', [ref]$null, [ref]$errs); if ($errs -and $errs.Count -gt 0) { $errs | ForEach-Object { Write-Error $_ }; exit 1 }`;
      const res = spawnSync(psBin, ["-NoProfile", "-NonInteractive", "-Command", parseCmd], { encoding: "utf8" });
      expect(res.status).toBe(0);
    }

    // Compile embedded C# Add-Type blocks when Windows PowerShell is available (verifies C# 5 compatibility)
    if (!pwsh && winPs) {
      for (const rel of ["windows/monitor-relay.ps1", "windows/audio-control.ps1"]) {
        let targetPath = join(REPO_ROOT, rel);
        if (useWslPath) {
          const wslRes = spawnSync("wslpath", ["-w", targetPath], { encoding: "utf8" });
          if (wslRes.status === 0 && wslRes.stdout.trim()) {
            targetPath = wslRes.stdout.trim();
          }
        }
        const compileCmd = `$raw = [System.IO.File]::ReadAllText('${targetPath.replace(/'/g, "''")}'); $ms = [regex]::Matches($raw, '(?s)Add-Type -TypeDefinition @"\\r?\\n(.*?)\\r?\\n"@'); if ($ms.Count -eq 0) { throw 'missing_add_type' }; foreach ($m in $ms) { Add-Type -TypeDefinition $m.Groups[1].Value }`;
        const res = spawnSync(psBin, ["-NoProfile", "-NonInteractive", "-Command", compileCmd], { encoding: "utf8" });
        expect(res.status).toBe(0);
      }
    }
  }, 20_000);
});
