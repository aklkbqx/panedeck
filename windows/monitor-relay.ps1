<#
.SYNOPSIS
  Zero-dependency, precompiled Windows Peer Relay for PaneDeck (DDC/CI + Deskflow KVM + 48 kHz Audio).
  Compiles WinDdc (dxva2.dll) and FastCoreAudio (PolicyConfig/MMDevice) once at startup so
  LAN HTTP calls complete in ~20-150ms instead of 2-3s of cold SSH + PowerShell compilation.

  Security:
  - Enforces a 256-bit X-Relay-Token (constant-time SHA-256 comparison) on every request.
  - Accepts connections strictly from loopback / RFC1918 LAN / RFC6598 Tailscale / Link-Local IPs.
  - Exposes ONLY fixed actions (/health, /vcp, /kvm/*, /audio/*) with zero arbitrary shell execution.
  - Enforces the VCP factory-reset hard blocklist (0x04, 0x05, 0x06, 0x08, 0x0A, 0xB0).

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\monitor-relay.ps1 -Port 3850 -TokenFile .\relay.token
#>
param(
  [int]$Port = 3850,
  [string]$Token = "",
  [string]$TokenFile = "",
  [switch]$AllowInsecureNoToken,
  [switch]$AllowPower,
  [switch]$AllowInput,
  [switch]$AllowVideo,
  [string]$DeskflowTaskName = "Deskflow-Client-Interactive",
  [string]$AudioTaskName = "PaneDeck-Audio-Sender",
  [string]$AudioReceiverTaskName = "SonoBus-Audio-Receiver"
)

$ErrorActionPreference = "Stop"

# Resolve mandatory shared secret from param, TokenFile, env, or sibling relay.token
$resolvedToken = $Token.Trim()
if (-not $resolvedToken -and $TokenFile -and (Test-Path $TokenFile)) {
  $resolvedToken = (Get-Content -Raw -Path $TokenFile).Trim()
}
if (-not $resolvedToken -and $env:PANEDECK_RELAY_TOKEN) {
  $resolvedToken = $env:PANEDECK_RELAY_TOKEN.Trim()
}
if (-not $resolvedToken) {
  $siblingToken = Join-Path $PSScriptRoot "relay.token"
  if (Test-Path $siblingToken) {
    $resolvedToken = (Get-Content -Raw -Path $siblingToken).Trim()
  }
}
if (-not $resolvedToken -and -not $AllowInsecureNoToken) {
  Write-Error "PaneDeck Peer Relay requires a shared token (pass -TokenFile, set PANEDECK_RELAY_TOKEN, or run setup-peer-relay.ps1)."
  exit 2
}

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

public static class PaneDeckWinNative {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
    public struct PHYSICAL_MONITOR {
        public IntPtr hPhysicalMonitor;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string szPhysicalMonitorDescription;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int left;
        public int top;
        public int right;
        public int bottom;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct MONITORINFO {
        public uint cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
    }

    private struct MonitorEntry {
        public IntPtr hMonitor;
        public RECT rcMonitor;
        public uint dwFlags;
    }

    private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, IntPtr lprcMonitor, IntPtr dwData);

    [DllImport("user32.dll")]
    private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFO lpmi);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool LockWorkStation();

    [DllImport("powrprof.dll", SetLastError = true)]
    public static extern bool SetSuspendState(bool hibernate, bool forceCritical, bool disableWakeEvent);

    public static void ScheduleSleepAsync(int delayMs) {
        Task.Run(async delegate {
            try {
                if (delayMs > 0) await Task.Delay(delayMs);
                SetSuspendState(false, false, false);
            } catch { }
        });
    }

    [DllImport("dxva2.dll", SetLastError = true)]
    private static extern bool GetNumberOfPhysicalMonitorsFromHMONITOR(IntPtr hMonitor, out uint pdwNumberOfPhysicalMonitors);

    [DllImport("dxva2.dll", SetLastError = true)]
    private static extern bool GetPhysicalMonitorsFromHMONITOR(IntPtr hMonitor, uint dwPhysicalMonitorArraySize, [Out] PHYSICAL_MONITOR[] pPhysicalMonitorArray);

    [DllImport("dxva2.dll", SetLastError = true)]
    private static extern bool DestroyPhysicalMonitors(uint dwPhysicalMonitorArraySize, [In] PHYSICAL_MONITOR[] pPhysicalMonitorArray);

    [DllImport("dxva2.dll", SetLastError = true)]
    private static extern bool SetVCPFeature(IntPtr hMonitor, byte bVCPCode, uint dwNewValue);

    [DllImport("dxva2.dll", SetLastError = true)]
    private static extern bool GetVCPFeatureAndVCPFeatureReply(IntPtr hMonitor, byte bVCPCode, out uint pvct, out uint pdwCurrentValue, out uint pdwMaximumValue);

    public static bool ConstantTimeTokenEquals(string a, string b) {
        if (string.IsNullOrEmpty(a) || string.IsNullOrEmpty(b)) return false;
        using (var sha = SHA256.Create()) {
            byte[] ha = sha.ComputeHash(Encoding.UTF8.GetBytes(a));
            byte[] hb = sha.ComputeHash(Encoding.UTF8.GetBytes(b));
            int diff = 0;
            for (int i = 0; i < ha.Length; i++) {
                diff |= ha[i] ^ hb[i];
            }
            return diff == 0;
        }
    }

    private static readonly object _ddcLock = new object();

    private static List<MonitorEntry> EnumerateMonitors() {
        var raw = new List<IntPtr>();
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (hMon, hdc, rect, data) => {
            raw.Add(hMon);
            return true;
        }, IntPtr.Zero);
        var primary = new List<MonitorEntry>(raw.Count);
        var secondary = new List<MonitorEntry>(raw.Count);
        foreach (var hMon in raw) {
            MONITORINFO mi = new MONITORINFO();
            mi.cbSize = (uint)Marshal.SizeOf(typeof(MONITORINFO));
            if (!GetMonitorInfoW(hMon, ref mi)) continue;
            MonitorEntry entry = new MonitorEntry();
            entry.hMonitor = hMon;
            entry.rcMonitor = mi.rcMonitor;
            entry.dwFlags = mi.dwFlags;
            if ((mi.dwFlags & 1u) != 0) {
                primary.Add(entry);
            } else {
                secondary.Add(entry);
            }
        }
        primary.AddRange(secondary);
        return primary;
    }

    public static bool TryGetMonitorRect(int displayId, out RECT rect) {
        var monitors = EnumerateMonitors();
        if (monitors.Count == 0) {
            rect = new RECT();
            return false;
        }
        if (displayId >= 0 && displayId < monitors.Count) {
            rect = monitors[displayId].rcMonitor;
            return true;
        }
        for (int i = 0; i < monitors.Count; i++) {
            if ((monitors[i].dwFlags & 1u) != 0) {
                rect = monitors[i].rcMonitor;
                return true;
            }
        }
        rect = monitors[0].rcMonitor;
        return true;
    }

    private static bool TryReadVcpRaw(IntPtr pmHandle, byte code, out uint current, out uint maxVal) {
        current = 0;
        maxVal = 0;
        for (int attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0) Thread.Sleep(25);
            uint vct = 0;
            if (GetVCPFeatureAndVCPFeatureReply(pmHandle, code, out vct, out current, out maxVal)) {
                return true;
            }
        }
        return false;
    }

    private static int PickPhysicalMonitorIndex(PHYSICAL_MONITOR[] arr) {
        uint cur = 0;
        uint maxv = 0;
        uint vct = 0;
        for (int i = 0; i < arr.Length; i++) {
            IntPtr h = arr[i].hPhysicalMonitor;
            if (GetVCPFeatureAndVCPFeatureReply(h, 0x60, out vct, out cur, out maxv) ||
                GetVCPFeatureAndVCPFeatureReply(h, 0x10, out vct, out cur, out maxv)) {
                return i;
            }
        }
        return 0;
    }

    private static bool OpenTargetPhysicalLocked(
        int reqServiceIndex,
        out int resolvedIndex,
        out PHYSICAL_MONITOR[] arr,
        out int pmIdx,
        out string error
    ) {
        resolvedIndex = -1;
        arr = null;
        pmIdx = 0;
        error = "no_ddc_monitor_responded";

        var monitors = EnumerateMonitors();
        if (monitors.Count == 0) {
            return false;
        }

        if (reqServiceIndex >= 0) {
            if (reqServiceIndex >= monitors.Count) {
                error = "target_monitor_not_found";
                return false;
            }
            uint num = 0;
            if (!GetNumberOfPhysicalMonitorsFromHMONITOR(monitors[reqServiceIndex].hMonitor, out num) || num == 0) {
                error = "target_monitor_not_found";
                return false;
            }
            var candidate = new PHYSICAL_MONITOR[num];
            if (!GetPhysicalMonitorsFromHMONITOR(monitors[reqServiceIndex].hMonitor, num, candidate)) {
                error = "target_monitor_open_failed";
                return false;
            }
            arr = candidate;
            pmIdx = PickPhysicalMonitorIndex(arr);
            resolvedIndex = reqServiceIndex;
            error = "";
            return true;
        }

        for (int i = 0; i < monitors.Count; i++) {
            uint num = 0;
            if (!GetNumberOfPhysicalMonitorsFromHMONITOR(monitors[i].hMonitor, out num) || num == 0) continue;
            var candidate = new PHYSICAL_MONITOR[num];
            if (!GetPhysicalMonitorsFromHMONITOR(monitors[i].hMonitor, num, candidate)) continue;
            uint cur = 0, maxv = 0, vct = 0;
            for (int j = 0; j < candidate.Length; j++) {
                IntPtr h = candidate[j].hPhysicalMonitor;
                if (GetVCPFeatureAndVCPFeatureReply(h, 0x60, out vct, out cur, out maxv) ||
                    GetVCPFeatureAndVCPFeatureReply(h, 0x10, out vct, out cur, out maxv)) {
                    arr = candidate;
                    pmIdx = j;
                    resolvedIndex = i;
                    error = "";
                    return true;
                }
            }
            DestroyPhysicalMonitors(num, candidate);
        }

        for (int i = 0; i < monitors.Count; i++) {
            uint num = 0;
            if (!GetNumberOfPhysicalMonitorsFromHMONITOR(monitors[i].hMonitor, out num) || num == 0) continue;
            var candidate = new PHYSICAL_MONITOR[num];
            if (!GetPhysicalMonitorsFromHMONITOR(monitors[i].hMonitor, num, candidate)) continue;
            arr = candidate;
            pmIdx = 0;
            resolvedIndex = i;
            error = "";
            return true;
        }

        return false;
    }

    public static bool SetVcp(
        byte code,
        uint value,
        int reqServiceIndex,
        out int resolvedIndex,
        out bool verified,
        out uint readCurrent,
        out uint readMax,
        out string error
    ) {
        lock (_ddcLock) {
            verified = false;
            readCurrent = value;
            readMax = 0;
            resolvedIndex = -1;
            PHYSICAL_MONITOR[] arr = null;
            int pmIdx = 0;
            if (!OpenTargetPhysicalLocked(reqServiceIndex, out resolvedIndex, out arr, out pmIdx, out error)) {
                return false;
            }
            try {
                IntPtr pmHandle = arr[pmIdx].hPhysicalMonitor;
                bool setOk = false;
                for (int attempt = 0; attempt < 3; attempt++) {
                    if (attempt > 0) Thread.Sleep(25);
                    if (SetVCPFeature(pmHandle, code, value)) {
                        setOk = true;
                        break;
                    }
                }
                if (!setOk) {
                    error = "ddc_write_failed";
                    return false;
                }
                if (code != 0xD6 && code != 0x60) {
                    Thread.Sleep(40);
                    uint cur = 0;
                    uint maxv = 0;
                    bool rbOk = TryReadVcpRaw(pmHandle, code, out cur, out maxv);
                    if (rbOk && (code == 0x10 || code == 0x12 || code == 0x62) && cur != value && (maxv == 0 || value <= maxv)) {
                        if (SetVCPFeature(pmHandle, code, value)) {
                            Thread.Sleep(40);
                            uint cur2 = 0;
                            uint maxv2 = 0;
                            if (TryReadVcpRaw(pmHandle, code, out cur2, out maxv2)) {
                                cur = cur2;
                                maxv = maxv2;
                            }
                        }
                    }
                    if (rbOk) {
                        verified = true;
                        readCurrent = cur;
                        readMax = maxv;
                    }
                }
                error = "";
                return true;
            } finally {
                if (arr != null && arr.Length > 0) {
                    DestroyPhysicalMonitors((uint)arr.Length, arr);
                }
            }
        }
    }

    public static bool GetVcp(
        byte code,
        int reqServiceIndex,
        out int resolvedIndex,
        out uint current,
        out uint maxVal,
        out string error
    ) {
        lock (_ddcLock) {
            current = 0;
            maxVal = 0;
            resolvedIndex = -1;
            PHYSICAL_MONITOR[] arr = null;
            int pmIdx = 0;
            if (!OpenTargetPhysicalLocked(reqServiceIndex, out resolvedIndex, out arr, out pmIdx, out error)) {
                return false;
            }
            try {
                IntPtr pmHandle = arr[pmIdx].hPhysicalMonitor;
                if (TryReadVcpRaw(pmHandle, code, out current, out maxVal)) {
                    error = "";
                    return true;
                }
                error = "no_ddc_monitor_responded";
                return false;
            } finally {
                if (arr != null && arr.Length > 0) {
                    DestroyPhysicalMonitors((uint)arr.Length, arr);
                }
            }
        }
    }

    public static Dictionary<byte, uint[]> GetVcpBatch(
        byte[] codes,
        int reqServiceIndex,
        out int resolvedIndex,
        out string error
    ) {
        lock (_ddcLock) {
            var results = new Dictionary<byte, uint[]>();
            resolvedIndex = -1;
            PHYSICAL_MONITOR[] arr = null;
            int pmIdx = 0;
            if (!OpenTargetPhysicalLocked(reqServiceIndex, out resolvedIndex, out arr, out pmIdx, out error)) {
                return results;
            }
            try {
                IntPtr pmHandle = arr[pmIdx].hPhysicalMonitor;
                foreach (byte code in codes) {
                    uint cur = 0;
                    uint maxv = 0;
                    if (TryReadVcpRaw(pmHandle, code, out cur, out maxv)) {
                        results[code] = new uint[] { cur, maxv };
                    }
                }
                if (results.Count == 0) {
                    error = "no_ddc_monitor_responded";
                } else {
                    error = "";
                }
                return results;
            } finally {
                if (arr != null && arr.Length > 0) {
                    DestroyPhysicalMonitors((uint)arr.Length, arr);
                }
            }
        }
    }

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

    public static void SetDefaultAudio(string deviceId) {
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

public static class PaneDeckWinInput {
    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;
    private const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_XDOWN = 0x0080;
    private const uint MOUSEEVENTF_XUP = 0x0100;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_HWHEEL = 0x1000;
    private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    private const uint XBUTTON1 = 0x0001;
    private const uint XBUTTON2 = 0x0002;
    private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;
    private const int WHEEL_SCALE = 5;
    private const int WHEEL_STEP_THRESHOLD = 30;
    private const int DEADMAN_MS = 2000;
    private const int MAX_FRAME_BYTES = 4096;
    private const int MAX_FRAMES_PER_SEC = 240;
    private const int MAX_WS_FRAGMENTS = 32;
    private const int SM_XVIRTUALSCREEN = 76;
    private const int SM_YVIRTUALSCREEN = 77;
    private const int SM_CXVIRTUALSCREEN = 78;
    private const int SM_CYVIRTUALSCREEN = 79;

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct HARDWAREINPUT {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT {
        public uint type;
        public InputUnion u;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);

    private static readonly object _stateLock = new object();
    private static readonly HashSet<byte> _heldButtons = new HashSet<byte>();
    private static readonly HashSet<ushort> _heldHids = new HashSet<ushort>();
    private static readonly Dictionary<ushort, byte> _keySynthMods = new Dictionary<ushort, byte>();
    private static readonly Dictionary<byte, byte> _btnSynthMods = new Dictionary<byte, byte>();
    private static byte _heldSyntheticMods = 0;
    private static int _wheelAccX = 0;
    private static int _wheelAccY = 0;
    private static CancellationTokenSource _activeCts = null;
    private static Timer _deadmanTimer = null;
    private static readonly UTF8Encoding _strictUtf8 = new UTF8Encoding(false, true);

    private static INPUT MakeMouse(int dx, int dy, uint mouseData, uint flags) {
        INPUT inp = new INPUT();
        inp.type = INPUT_MOUSE;
        inp.u.mi.dx = dx;
        inp.u.mi.dy = dy;
        inp.u.mi.mouseData = mouseData;
        inp.u.mi.dwFlags = flags;
        inp.u.mi.time = 0;
        inp.u.mi.dwExtraInfo = IntPtr.Zero;
        return inp;
    }

    private static INPUT MakeKey(ushort vk, ushort scan, uint flags) {
        INPUT inp = new INPUT();
        inp.type = INPUT_KEYBOARD;
        inp.u.ki.wVk = vk;
        inp.u.ki.wScan = scan;
        inp.u.ki.dwFlags = flags;
        inp.u.ki.time = 0;
        inp.u.ki.dwExtraInfo = IntPtr.Zero;
        return inp;
    }

    private static bool SendInputsLocked(List<INPUT> list) {
        if (list == null || list.Count == 0) return true;
        INPUT[] arr = list.ToArray();
        uint sent = SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
        return sent == (uint)arr.Length;
    }

    private static ushort HidToWinVk(ushort hid) {
        if (hid >= 0x04 && hid <= 0x1D) return (ushort)(0x41 + (hid - 0x04));
        if (hid >= 0x1E && hid <= 0x26) return (ushort)(0x31 + (hid - 0x1E));
        if (hid >= 0x3A && hid <= 0x45) return (ushort)(0x70 + (hid - 0x3A));
        switch (hid) {
            case 0x27: return 0x30;
            case 0x28: return 0x0D;
            case 0x29: return 0x1B;
            case 0x2A: return 0x08;
            case 0x2B: return 0x09;
            case 0x2C: return 0x20;
            case 0x2D: return 0xBD;
            case 0x2E: return 0xBB;
            case 0x2F: return 0xDB;
            case 0x30: return 0xDD;
            case 0x31: return 0xDC;
            case 0x32: return 0xE2;
            case 0x33: return 0xBA;
            case 0x34: return 0xDE;
            case 0x35: return 0xC0;
            case 0x36: return 0xBC;
            case 0x37: return 0xBE;
            case 0x38: return 0xBF;
            case 0x39: return 0x14;
            case 0x46: return 0x2C;
            case 0x47: return 0x91;
            case 0x48: return 0x13;
            case 0x49: return 0x2D;
            case 0x4A: return 0x24;
            case 0x4B: return 0x21;
            case 0x4C: return 0x2E;
            case 0x4D: return 0x23;
            case 0x4E: return 0x22;
            case 0x4F: return 0x27;
            case 0x50: return 0x25;
            case 0x51: return 0x28;
            case 0x52: return 0x26;
            case 0x53: return 0x90;
            case 0x54: return 0x6F;
            case 0x55: return 0x6A;
            case 0x56: return 0x6D;
            case 0x57: return 0x6B;
            case 0x58: return 0x0D;
            case 0x59: return 0x61;
            case 0x5A: return 0x62;
            case 0x5B: return 0x63;
            case 0x5C: return 0x64;
            case 0x5D: return 0x65;
            case 0x5E: return 0x66;
            case 0x5F: return 0x67;
            case 0x60: return 0x68;
            case 0x61: return 0x69;
            case 0x62: return 0x60;
            case 0x63: return 0x6E;
            case 0xE0: return 0xA2;
            case 0xE1: return 0xA0;
            case 0xE2: return 0xA4;
            case 0xE3: return 0x5B;
            case 0xE4: return 0xA3;
            case 0xE5: return 0xA1;
            case 0xE6: return 0xA5;
            case 0xE7: return 0x5C;
            default: return 0;
        }
    }

    private static bool IsExtendedHid(ushort hid) {
        return (hid >= 0x49 && hid <= 0x52) || hid == 0x54 || hid == 0x58 || hid == 0xE3 || hid == 0xE4 || hid == 0xE6 || hid == 0xE7;
    }

    private static bool TryMakeButtonInput(byte btn, bool down, out INPUT inp) {
        uint flags = 0;
        uint data = 0;
        switch (btn) {
            case 1: flags = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP; break;
            case 2: flags = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP; break;
            case 3: flags = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP; break;
            case 4: flags = down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP; data = XBUTTON1; break;
            case 5: flags = down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP; data = XBUTTON2; break;
            default:
                inp = new INPUT();
                return false;
        }
        inp = MakeMouse(0, 0, data, flags);
        return true;
    }

    private static byte ExplicitModMaskLocked() {
        byte mask = 0;
        for (int bit = 0; bit < 8; bit++) {
            if (_heldHids.Contains((ushort)(0xE0 + bit))) {
                mask |= (byte)(1 << bit);
            }
        }
        return mask;
    }

    private static byte ActiveRequiredSynthModsLocked(bool skipKey, ushort skippedHid, bool skipBtn, byte skippedBtn, byte explicitMask) {
        byte mask = 0;
        foreach (KeyValuePair<ushort, byte> kv in _keySynthMods) {
            if (skipKey && kv.Key == skippedHid) continue;
            mask |= kv.Value;
        }
        foreach (KeyValuePair<byte, byte> kv in _btnSynthMods) {
            if (skipBtn && kv.Key == skippedBtn) continue;
            mask |= kv.Value;
        }
        return (byte)(mask & ~explicitMask);
    }

    private static void ClearModBitFromSynthDictsLocked(byte modBit) {
        if (modBit == 0) return;
        byte inv = (byte)~modBit;
        List<ushort> keys = new List<ushort>(_keySynthMods.Keys);
        for (int i = 0; i < keys.Count; i++) {
            ushort k = keys[i];
            byte updated = (byte)(_keySynthMods[k] & inv);
            if (updated == 0) _keySynthMods.Remove(k);
            else _keySynthMods[k] = updated;
        }
        List<byte> btns = new List<byte>(_btnSynthMods.Keys);
        for (int i = 0; i < btns.Count; i++) {
            byte b = btns[i];
            byte updated = (byte)(_btnSynthMods[b] & inv);
            if (updated == 0) _btnSynthMods.Remove(b);
            else _btnSynthMods[b] = updated;
        }
    }

    private static byte PressSynthModsIntoListLocked(byte mods, byte explicitMask, byte currentSynth, List<INPUT> list) {
        byte need = (byte)(mods & ~explicitMask & ~currentSynth);
        for (int bit = 0; bit < 8; bit++) {
            byte b = (byte)(1 << bit);
            if ((need & b) != 0) {
                ushort mHid = (ushort)(0xE0 + bit);
                ushort mVk = HidToWinVk(mHid);
                if (mVk != 0) {
                    list.Add(MakeKey(mVk, 0, IsExtendedHid(mHid) ? KEYEVENTF_EXTENDEDKEY : 0u));
                }
            }
        }
        return (byte)(currentSynth | need);
    }

    private static byte ReleaseSynthModsIntoListLocked(byte releaseMask, byte currentSynth, List<INPUT> list) {
        byte toRelease = (byte)(releaseMask & currentSynth);
        for (int bit = 7; bit >= 0; bit--) {
            byte b = (byte)(1 << bit);
            if ((toRelease & b) != 0) {
                ushort mHid = (ushort)(0xE0 + bit);
                ushort mVk = HidToWinVk(mHid);
                if (mVk != 0) {
                    list.Add(MakeKey(mVk, 0, KEYEVENTF_KEYUP | (IsExtendedHid(mHid) ? KEYEVENTF_EXTENDEDKEY : 0u)));
                }
            }
        }
        return (byte)(currentSynth & ~toRelease);
    }

    private static void ReleaseAllSyntheticModsLocked(List<INPUT> list) {
        if (_heldSyntheticMods == 0) return;
        for (int bit = 7; bit >= 0; bit--) {
            byte b = (byte)(1 << bit);
            if ((_heldSyntheticMods & b) != 0) {
                ushort mHid = (ushort)(0xE0 + bit);
                ushort mVk = HidToWinVk(mHid);
                if (mVk != 0) {
                    list.Add(MakeKey(mVk, 0, KEYEVENTF_KEYUP | (IsExtendedHid(mHid) ? KEYEVENTF_EXTENDEDKEY : 0u)));
                }
            }
        }
        _heldSyntheticMods = 0;
    }

    private static void ClearDeadmanLocked() {
        if (_deadmanTimer != null) {
            try { _deadmanTimer.Dispose(); } catch { }
            _deadmanTimer = null;
        }
    }

    private static void ArmDeadmanLocked() {
        ClearDeadmanLocked();
        if (_heldButtons.Count == 0 && _heldHids.Count == 0 && _heldSyntheticMods == 0) return;
        _deadmanTimer = new Timer(delegate(object state) {
            ReleaseAll();
        }, null, DEADMAN_MS, Timeout.Infinite);
    }

    private static void ReleaseAllLocked() {
        ClearDeadmanLocked();
        List<INPUT> list = new List<INPUT>();
        foreach (byte btn in _heldButtons) {
            INPUT mi;
            if (TryMakeButtonInput(btn, false, out mi)) list.Add(mi);
        }
        _heldButtons.Clear();
        foreach (ushort hid in _heldHids) {
            ushort vk = HidToWinVk(hid);
            if (vk != 0) {
                uint flags = KEYEVENTF_KEYUP | (IsExtendedHid(hid) ? KEYEVENTF_EXTENDEDKEY : 0u);
                list.Add(MakeKey(vk, 0, flags));
            }
        }
        _heldHids.Clear();
        _keySynthMods.Clear();
        _btnSynthMods.Clear();
        ReleaseAllSyntheticModsLocked(list);
        _wheelAccX = 0;
        _wheelAccY = 0;
        SendInputsLocked(list);
    }

    public static void ReleaseAll() {
        lock (_stateLock) {
            ReleaseAllLocked();
        }
    }

    private static short ReadInt16LE(byte[] buf, int off) {
        return (short)(buf[off] | (buf[off + 1] << 8));
    }

    private static ushort ReadUInt16LE(byte[] buf, int off) {
        return (ushort)(buf[off] | (buf[off + 1] << 8));
    }

    private static int Clamp(int val, int min, int max) {
        if (val < min) return min;
        if (val > max) return max;
        return val;
    }

    private static void InjectMouseRel(int dx, int dy) {
        dx = Clamp(dx, -4096, 4096);
        dy = Clamp(dy, -4096, 4096);
        lock (_stateLock) {
            List<INPUT> list = new List<INPUT>(1);
            list.Add(MakeMouse(dx, dy, 0, MOUSEEVENTF_MOVE));
            if (SendInputsLocked(list)) {
                for (int i = 0; i < hids.Count; i++) {
                    ushort h = hids[i];
                    _heldHids.Remove(h);
                    _keySynthMods.Remove(h);
                    if (h >= 0xE0 && h <= 0xE7) {
                        byte modBit = (byte)(1 << (h - 0xE0));
                        _heldSyntheticMods &= (byte)~modBit;
                        ClearModBitFromSynthDictsLocked(modBit);
                    }
                }
                ArmDeadmanLocked();
            }
        }
    }

    private static void InjectMouseAbs(int x, int y, int displayId) {
        x = Clamp(x, 0, 65535);
        y = Clamp(y, 0, 65535);
        int absX = x;
        int absY = y;
        PaneDeckWinNative.RECT monRc;
        if (PaneDeckWinNative.TryGetMonitorRect(displayId, out monRc)) {
            int vLeft = GetSystemMetrics(SM_XVIRTUALSCREEN);
            int vTop = GetSystemMetrics(SM_YVIRTUALSCREEN);
            int vW = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            int vH = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            if (vW > 0 && vH > 0) {
                int monW = Math.Max(1, monRc.right - monRc.left);
                int monH = Math.Max(1, monRc.bottom - monRc.top);
                double px = monRc.left + (x / 65535.0) * Math.Max(0, monW - 1);
                double py = monRc.top + (y / 65535.0) * Math.Max(0, monH - 1);
                absX = Clamp((int)Math.Round(((px - vLeft) * 65535.0) / Math.Max(1, vW - 1)), 0, 65535);
                absY = Clamp((int)Math.Round(((py - vTop) * 65535.0) / Math.Max(1, vH - 1)), 0, 65535);
            }
        }
        lock (_stateLock) {
            List<INPUT> list = new List<INPUT>(1);
            list.Add(MakeMouse(absX, absY, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK));
            if (SendInputsLocked(list)) {
                for (int i = 0; i < hids.Count; i++) {
                    ushort h = hids[i];
                    _heldHids.Remove(h);
                    _keySynthMods.Remove(h);
                    if (h >= 0xE0 && h <= 0xE7) {
                        byte modBit = (byte)(1 << (h - 0xE0));
                        _heldSyntheticMods &= (byte)~modBit;
                        ClearModBitFromSynthDictsLocked(modBit);
                    }
                }
                ArmDeadmanLocked();
            }
        }
    }

    private static void InjectWheel(int dx, int dy) {
        dx = Clamp(dx, -2048, 2048);
        dy = Clamp(dy, -2048, 2048);
        lock (_stateLock) {
            int prevAccY = _wheelAccY;
            int prevAccX = _wheelAccX;
            _wheelAccY += dy * WHEEL_SCALE;
            _wheelAccX += dx * WHEEL_SCALE;
            int emitY = 0;
            int emitX = 0;
            if (Math.Abs(_wheelAccY) >= WHEEL_STEP_THRESHOLD) {
                emitY = (_wheelAccY / WHEEL_STEP_THRESHOLD) * WHEEL_STEP_THRESHOLD;
                _wheelAccY -= emitY;
            }
            if (Math.Abs(_wheelAccX) >= WHEEL_STEP_THRESHOLD) {
                emitX = (_wheelAccX / WHEEL_STEP_THRESHOLD) * WHEEL_STEP_THRESHOLD;
                _wheelAccX -= emitX;
            }
            List<INPUT> list = new List<INPUT>(2);
            if (emitY != 0) list.Add(MakeMouse(0, 0, unchecked((uint)emitY), MOUSEEVENTF_WHEEL));
            if (emitX != 0) list.Add(MakeMouse(0, 0, unchecked((uint)emitX), MOUSEEVENTF_HWHEEL));
            if (!SendInputsLocked(list)) {
                _wheelAccY = prevAccY;
                _wheelAccX = prevAccX;
                return;
            }
            ArmDeadmanLocked();
        }
    }

    private static void InjectMouseBtn(byte btn, byte down, byte mods) {
        if (btn < 1 || btn > 5 || (down != 0 && down != 1)) return;
        INPUT mi;
        if (!TryMakeButtonInput(btn, down == 1, out mi)) return;
        lock (_stateLock) {
            List<INPUT> list = new List<INPUT>(10);
            byte explicitMask = ExplicitModMaskLocked();
            byte nextSynth = _heldSyntheticMods;
            if (down == 1) {
                nextSynth = PressSynthModsIntoListLocked(mods, explicitMask, nextSynth, list);
                list.Add(mi);
                if (!SendInputsLocked(list)) return;
                _heldSyntheticMods = nextSynth;
                _heldButtons.Add(btn);
                byte btnSynth = (byte)(mods & ~explicitMask);
                if (btnSynth != 0) _btnSynthMods[btn] = btnSynth;
                else _btnSynthMods.Remove(btn);
            } else {
                list.Add(mi);
                byte prevSynth = 0;
                _btnSynthMods.TryGetValue(btn, out prevSynth);
                byte stillNeeded = ActiveRequiredSynthModsLocked(false, 0, true, btn, explicitMask);
                byte releaseMask = (byte)((prevSynth | mods) & ~stillNeeded & ~explicitMask);
                nextSynth = ReleaseSynthModsIntoListLocked(releaseMask, nextSynth, list);
                if (!SendInputsLocked(list)) return;
                _heldSyntheticMods = nextSynth;
                _heldButtons.Remove(btn);
                _btnSynthMods.Remove(btn);
            }
            ArmDeadmanLocked();
        }
    }

    private static void InjectKey(ushort hid, byte down, byte mods) {
        if (hid < 0x04 || hid > 0xE7 || (down != 0 && down != 1)) return;
        ushort vk = HidToWinVk(hid);
        if (vk == 0) return;
        bool isModHid = (hid >= 0xE0 && hid <= 0xE7);
        uint flags = (IsExtendedHid(hid) ? KEYEVENTF_EXTENDEDKEY : 0u) | (down == 0 ? KEYEVENTF_KEYUP : 0u);
        lock (_stateLock) {
            List<INPUT> list = new List<INPUT>(10);
            byte explicitMask = ExplicitModMaskLocked();
            byte nextSynth = _heldSyntheticMods;
            if (isModHid) {
                byte modBit = (byte)(1 << (hid - 0xE0));
                if (down == 1) {
                    byte otherMods = (byte)(mods & ~modBit);
                    nextSynth = PressSynthModsIntoListLocked(otherMods, explicitMask, nextSynth, list);
                    bool alreadySynth = (nextSynth & modBit) != 0;
                    nextSynth &= (byte)~modBit;
                    bool newlyAdded = !_heldHids.Contains(hid);
                    if (!alreadySynth && newlyAdded) {
                        list.Add(MakeKey(vk, 0, flags));
                    }
                    if (!SendInputsLocked(list)) return;
                    _heldSyntheticMods = nextSynth;
                    _heldHids.Add(hid);
                    ClearModBitFromSynthDictsLocked(modBit);
                    byte nextExplicit = (byte)(explicitMask | modBit);
                    byte synthForMod = (byte)(otherMods & ~nextExplicit);
                    if (synthForMod != 0) _keySynthMods[hid] = synthForMod;
                    else _keySynthMods.Remove(hid);
                } else {
                    byte nextExplicit = (byte)(explicitMask & ~modBit);
                    nextSynth &= (byte)~modBit;
                    list.Add(MakeKey(vk, 0, flags));
                    byte prevSynth = 0;
                    _keySynthMods.TryGetValue(hid, out prevSynth);
                    byte stillNeeded = (byte)(ActiveRequiredSynthModsLocked(true, hid, false, 0, nextExplicit) & ~modBit);
                    byte releaseMask = (byte)((prevSynth | (mods & ~modBit)) & ~stillNeeded & ~nextExplicit);
                    nextSynth = ReleaseSynthModsIntoListLocked(releaseMask, nextSynth, list);
                    if (!SendInputsLocked(list)) return;
                    _heldSyntheticMods = nextSynth;
                    _heldHids.Remove(hid);
                    _keySynthMods.Remove(hid);
                    ClearModBitFromSynthDictsLocked(modBit);
                }
            } else if (down == 1) {
                nextSynth = PressSynthModsIntoListLocked(mods, explicitMask, nextSynth, list);
                list.Add(MakeKey(vk, 0, flags));
                if (!SendInputsLocked(list)) return;
                _heldSyntheticMods = nextSynth;
                _heldHids.Add(hid);
                byte keySynth = (byte)(mods & ~explicitMask);
                if (keySynth != 0) _keySynthMods[hid] = keySynth;
                else _keySynthMods.Remove(hid);
            } else {
                list.Add(MakeKey(vk, 0, flags));
                byte prevSynth = 0;
                _keySynthMods.TryGetValue(hid, out prevSynth);
                byte stillNeeded = ActiveRequiredSynthModsLocked(true, hid, false, 0, explicitMask);
                byte releaseMask = (byte)((prevSynth | mods) & ~stillNeeded & ~explicitMask);
                nextSynth = ReleaseSynthModsIntoListLocked(releaseMask, nextSynth, list);
                if (!SendInputsLocked(list)) return;
                _heldSyntheticMods = nextSynth;
                _heldHids.Remove(hid);
                _keySynthMods.Remove(hid);
            }
            ArmDeadmanLocked();
        }
    }

    private static bool InjectTextUtf8(string text) {
        if (string.IsNullOrEmpty(text)) return false;
        if (Encoding.UTF8.GetByteCount(text) > 256) return false;
        for (int i = 0; i < text.Length; i++) {
            char c = text[i];
            if (c == 0x7f || (c < 0x20 && c != '\t' && c != '\n' && c != '\r')) return false;
        }
        lock (_stateLock) {
            List<INPUT> list = new List<INPUT>(text.Length * 2);
            for (int i = 0; i < text.Length; i++) {
                ushort code = (ushort)text[i];
                list.Add(MakeKey(0, code, KEYEVENTF_UNICODE));
                list.Add(MakeKey(0, code, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
            }
            if (!SendInputsLocked(list)) return false;
            ArmDeadmanLocked();
        }
        return true;
    }

    private static void InjectCombo(List<ushort> hids) {
        if (hids == null || hids.Count < 1 || hids.Count > 6) return;
        lock (_stateLock) {
            List<INPUT> list = new List<INPUT>(hids.Count * 2);
            for (int i = 0; i < hids.Count; i++) {
                ushort vk = HidToWinVk(hids[i]);
                if (vk != 0) list.Add(MakeKey(vk, 0, IsExtendedHid(hids[i]) ? KEYEVENTF_EXTENDEDKEY : 0u));
            }
            for (int i = hids.Count - 1; i >= 0; i--) {
                ushort vk = HidToWinVk(hids[i]);
                if (vk != 0) list.Add(MakeKey(vk, 0, KEYEVENTF_KEYUP | (IsExtendedHid(hids[i]) ? KEYEVENTF_EXTENDEDKEY : 0u)));
            }
            if (SendInputsLocked(list)) {
                for (int i = 0; i < hids.Count; i++) {
                    ushort h = hids[i];
                    _heldHids.Remove(h);
                    _keySynthMods.Remove(h);
                    if (h >= 0xE0 && h <= 0xE7) {
                        byte modBit = (byte)(1 << (h - 0xE0));
                        _heldSyntheticMods &= (byte)~modBit;
                        ClearModBitFromSynthDictsLocked(modBit);
                    }
                }
                ArmDeadmanLocked();
            }
        }
    }

    private sealed class StrictJsonParser {
        private readonly string _src;
        private int _pos;

        public StrictJsonParser(string src) {
            _src = src ?? "";
            _pos = 0;
        }

        private void SkipWs() {
            while (_pos < _src.Length) {
                char c = _src[_pos];
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n') _pos++;
                else break;
            }
        }

        public bool TryParseRootObject(out Dictionary<string, object> result) {
            result = null;
            SkipWs();
            if (_pos >= _src.Length || _src[_pos] != '{') return false;
            object val;
            if (!TryParseObject(out val, 0)) return false;
            SkipWs();
            if (_pos != _src.Length) return false;
            result = (Dictionary<string, object>)val;
            return true;
        }

        private bool TryParseValue(out object val, int depth) {
            val = null;
            if (depth > 8) return false;
            SkipWs();
            if (_pos >= _src.Length) return false;
            char c = _src[_pos];
            if (c == '{') return TryParseObject(out val, depth + 1);
            if (c == '[') return TryParseArray(out val, depth + 1);
            if (c == '"') {
                string s;
                if (!TryParseString(out s)) return false;
                val = s;
                return true;
            }
            if (c == 't' && _src.Length - _pos >= 4 && _src.Substring(_pos, 4) == "true") {
                _pos += 4;
                val = true;
                return true;
            }
            if (c == 'f' && _src.Length - _pos >= 5 && _src.Substring(_pos, 5) == "false") {
                _pos += 5;
                val = false;
                return true;
            }
            if (c == 'n' && _src.Length - _pos >= 4 && _src.Substring(_pos, 4) == "null") {
                _pos += 4;
                val = null;
                return true;
            }
            return TryParseNumber(out val);
        }

        private bool TryParseObject(out object val, int depth) {
            val = null;
            if (depth > 8 || _pos >= _src.Length || _src[_pos] != '{') return false;
            _pos++;
            Dictionary<string, object> dict = new Dictionary<string, object>(StringComparer.Ordinal);
            SkipWs();
            if (_pos < _src.Length && _src[_pos] == '}') {
                _pos++;
                val = dict;
                return true;
            }
            while (_pos < _src.Length) {
                SkipWs();
                string key;
                if (!TryParseString(out key)) return false;
                SkipWs();
                if (_pos >= _src.Length || _src[_pos] != ':') return false;
                _pos++;
                object itemVal;
                if (!TryParseValue(out itemVal, depth + 1)) return false;
                dict[key] = itemVal;
                SkipWs();
                if (_pos >= _src.Length) return false;
                if (_src[_pos] == '}') {
                    _pos++;
                    val = dict;
                    return true;
                }
                if (_src[_pos] != ',') return false;
                _pos++;
            }
            return false;
        }

        private bool TryParseArray(out object val, int depth) {
            val = null;
            if (depth > 8 || _pos >= _src.Length || _src[_pos] != '[') return false;
            _pos++;
            List<object> list = new List<object>();
            SkipWs();
            if (_pos < _src.Length && _src[_pos] == ']') {
                _pos++;
                val = list;
                return true;
            }
            while (_pos < _src.Length) {
                object itemVal;
                if (!TryParseValue(out itemVal, depth + 1)) return false;
                list.Add(itemVal);
                SkipWs();
                if (_pos >= _src.Length) return false;
                if (_src[_pos] == ']') {
                    _pos++;
                    val = list;
                    return true;
                }
                if (_src[_pos] != ',') return false;
                _pos++;
            }
            return false;
        }

        private bool TryParseString(out string s) {
            s = null;
            if (_pos >= _src.Length || _src[_pos] != '"') return false;
            _pos++;
            StringBuilder sb = new StringBuilder();
            while (_pos < _src.Length) {
                char c = _src[_pos++];
                if (c == '"') {
                    s = sb.ToString();
                    return true;
                }
                if (c < 0x20) return false;
                if (c == '\\') {
                    if (_pos >= _src.Length) return false;
                    char esc = _src[_pos++];
                    switch (esc) {
                        case '"': sb.Append('"'); break;
                        case '\\': sb.Append('\\'); break;
                        case '/': sb.Append('/'); break;
                        case 'b': sb.Append('\b'); break;
                        case 'f': sb.Append('\f'); break;
                        case 'n': sb.Append('\n'); break;
                        case 'r': sb.Append('\r'); break;
                        case 't': sb.Append('\t'); break;
                        case 'u':
                            if (_pos + 4 > _src.Length) return false;
                            ushort codeUnit;
                            if (!ushort.TryParse(_src.Substring(_pos, 4), System.Globalization.NumberStyles.HexNumber, System.Globalization.CultureInfo.InvariantCulture, out codeUnit)) {
                                return false;
                            }
                            _pos += 4;
                            sb.Append((char)codeUnit);
                            break;
                        default:
                            return false;
                    }
                } else {
                    sb.Append(c);
                }
            }
            return false;
        }

        private bool TryParseNumber(out object val) {
            val = null;
            int start = _pos;
            if (_pos < _src.Length && _src[_pos] == '-') _pos++;
            if (_pos >= _src.Length || _src[_pos] < '0' || _src[_pos] > '9') return false;
            if (_src[_pos] == '0') {
                _pos++;
            } else {
                while (_pos < _src.Length && _src[_pos] >= '0' && _src[_pos] <= '9') _pos++;
            }
            bool isFloat = false;
            if (_pos < _src.Length && _src[_pos] == '.') {
                isFloat = true;
                _pos++;
                if (_pos >= _src.Length || _src[_pos] < '0' || _src[_pos] > '9') return false;
                while (_pos < _src.Length && _src[_pos] >= '0' && _src[_pos] <= '9') _pos++;
            }
            if (_pos < _src.Length && (_src[_pos] == 'e' || _src[_pos] == 'E')) {
                isFloat = true;
                _pos++;
                if (_pos < _src.Length && (_src[_pos] == '+' || _src[_pos] == '-')) _pos++;
                if (_pos >= _src.Length || _src[_pos] < '0' || _src[_pos] > '9') return false;
                while (_pos < _src.Length && _src[_pos] >= '0' && _src[_pos] <= '9') _pos++;
            }
            string numStr = _src.Substring(start, _pos - start);
            if (!isFloat) {
                long l;
                if (long.TryParse(numStr, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out l)) {
                    val = l;
                    return true;
                }
            }
            double d;
            if (double.TryParse(numStr, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out d) && !double.IsNaN(d) && !double.IsInfinity(d)) {
                val = d;
                return true;
            }
            return false;
        }
    }

    private static bool TryGetStrictInt(Dictionary<string, object> obj, string key, int min, int max, out int value) {
        value = 0;
        object raw;
        if (!obj.TryGetValue(key, out raw) || raw == null) return false;
        if (raw is long) {
            long l = (long)raw;
            if (l < min || l > max) return false;
            value = (int)l;
            return true;
        }
        if (raw is double) {
            double d = (double)raw;
            if (Math.Floor(d) != d || d < min || d > max) return false;
            value = (int)d;
            return true;
        }
        return false;
    }

    private static bool TryGetStrictBool(Dictionary<string, object> obj, string key, out bool value) {
        value = false;
        object raw;
        if (!obj.TryGetValue(key, out raw) || !(raw is bool)) return false;
        value = (bool)raw;
        return true;
    }

    private static bool TryParseTextJsonObject(byte[] payload, out Dictionary<string, object> msg) {
        msg = null;
        string txt;
        try {
            txt = _strictUtf8.GetString(payload);
        } catch {
            return false;
        }
        StrictJsonParser parser = new StrictJsonParser(txt);
        return parser.TryParseRootObject(out msg);
    }

    private static bool IsTextReleaseJsonFrame(byte[] payload) {
        Dictionary<string, object> msg;
        if (!TryParseTextJsonObject(payload, out msg)) return false;
        object rawType;
        if (!msg.TryGetValue("type", out rawType) || !(rawType is string)) return false;
        string msgType = (string)rawType;
        if (msgType == "release_all") return true;
        if (msgType == "key" || msgType == "mouse_btn") {
            bool down;
            return TryGetStrictBool(msg, "down", out down) && !down;
        }
        return false;
    }

    private static void DispatchTextJsonFrame(byte[] payload) {
        Dictionary<string, object> msg;
        if (!TryParseTextJsonObject(payload, out msg)) return;

        object rawType;
        if (!msg.TryGetValue("type", out rawType) || !(rawType is string)) return;
        string msgType = (string)rawType;

        if (msgType == "release_all") {
            ReleaseAll();
            return;
        }
        if (msgType == "ping" || msgType == "keepalive") {
            lock (_stateLock) { ArmDeadmanLocked(); }
            return;
        }
        if (msgType == "mouse_rel") {
            int dx, dy;
            if (TryGetStrictInt(msg, "dx", -4096, 4096, out dx) && TryGetStrictInt(msg, "dy", -4096, 4096, out dy)) {
                InjectMouseRel(dx, dy);
            }
            return;
        }
        if (msgType == "mouse_abs") {
            int x, y;
            if (!TryGetStrictInt(msg, "x", 0, 65535, out x) || !TryGetStrictInt(msg, "y", 0, 65535, out y)) return;
            int displayId = 0;
            if (msg.ContainsKey("displayId")) {
                if (!TryGetStrictInt(msg, "displayId", 0, 65535, out displayId)) {
                    object dispObj = msg["displayId"];
                    string dispStr = dispObj as string;
                    if (dispStr != null && dispStr.StartsWith("win-", StringComparison.OrdinalIgnoreCase)) {
                        int parsedIdx;
                        if (!int.TryParse(dispStr.Substring(4), System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out parsedIdx) || parsedIdx < 0 || parsedIdx > 65535) return;
                        displayId = parsedIdx;
                    } else {
                        return;
                    }
                }
            }
            InjectMouseAbs(x, y, displayId);
            return;
        }
        if (msgType == "wheel") {
            int dx, dy;
            if (TryGetStrictInt(msg, "dx", -2048, 2048, out dx) && TryGetStrictInt(msg, "dy", -2048, 2048, out dy)) {
                InjectWheel(dx, dy);
            }
            return;
        }
        if (msgType == "mouse_btn") {
            int btn;
            bool down;
            if (!TryGetStrictInt(msg, "button", 1, 5, out btn) || !TryGetStrictBool(msg, "down", out down)) return;
            int mods = 0;
            if (msg.ContainsKey("mods") && !TryGetStrictInt(msg, "mods", 0, 255, out mods)) return;
            InjectMouseBtn((byte)btn, down ? (byte)1 : (byte)0, (byte)mods);
            return;
        }
        if (msgType == "key") {
            int hid;
            bool down;
            if (!TryGetStrictInt(msg, "hid", 0x04, 0xE7, out hid) || !TryGetStrictBool(msg, "down", out down)) return;
            int mods = 0;
            if (msg.ContainsKey("mods") && !TryGetStrictInt(msg, "mods", 0, 255, out mods)) return;
            InjectKey((ushort)hid, down ? (byte)1 : (byte)0, (byte)mods);
            return;
        }
        if (msgType == "text_utf8") {
            object rawText;
            if (msg.TryGetValue("text", out rawText) && rawText is string) {
                InjectTextUtf8((string)rawText);
            }
            return;
        }
        if (msgType == "combo") {
            object rawHids;
            if (!msg.TryGetValue("hids", out rawHids) || !(rawHids is List<object>)) return;
            List<object> rawList = (List<object>)rawHids;
            if (rawList.Count < 1 || rawList.Count > 6) return;
            List<ushort> hids = new List<ushort>(rawList.Count);
            for (int i = 0; i < rawList.Count; i++) {
                object elem = rawList[i];
                if (elem is long) {
                    long l = (long)elem;
                    if (l < 0x04 || l > 0xE7) return;
                    hids.Add((ushort)l);
                } else {
                    return;
                }
            }
            InjectCombo(hids);
        }
    }

    private static void DispatchBinaryFrame(byte[] data, int len) {
        if (len <= 0 || len > MAX_FRAME_BYTES) return;
        byte op = data[0];
        if (op == 0x14 && len == 1) {
            ReleaseAll();
            return;
        }
        if (op == 0x30 && len == 1) {
            lock (_stateLock) { ArmDeadmanLocked(); }
            return;
        }
        if (op == 0x01 && len == 9) {
            InjectMouseRel(ReadInt16LE(data, 3), ReadInt16LE(data, 5));
            return;
        }
        if (op == 0x02 && len == 11) {
            InjectMouseAbs(ReadUInt16LE(data, 3), ReadUInt16LE(data, 5), ReadUInt16LE(data, 7));
            return;
        }
        if (op == 0x03 && len == 9) {
            InjectWheel(ReadInt16LE(data, 3), ReadInt16LE(data, 5));
            return;
        }
        if (op == 0x10 && len == 5) {
            byte mods = (byte)(ReadUInt16LE(data, 3) & 0xFF);
            InjectMouseBtn(data[1], data[2], mods);
            return;
        }
        if (op == 0x11 && len == 7) {
            ushort hid = ReadUInt16LE(data, 1);
            byte down = data[3];
            byte mods = (byte)(ReadUInt16LE(data, 5) & 0xFF);
            InjectKey(hid, down, mods);
            return;
        }
        if (op == 0x12 && len >= 3) {
            int textLen = ReadUInt16LE(data, 1);
            if (textLen <= 0 || textLen > 256 || len != 3 + textLen) return;
            string text;
            try {
                text = _strictUtf8.GetString(data, 3, textLen);
            } catch {
                return;
            }
            InjectTextUtf8(text);
            return;
        }
        if (op == 0x13 && len >= 2) {
            int count = data[1];
            if (count < 1 || count > 6 || len != 2 + count * 2) return;
            List<ushort> hids = new List<ushort>(count);
            for (int i = 0; i < count; i++) {
                ushort hid = ReadUInt16LE(data, 2 + i * 2);
                if (hid < 0x04 || hid > 0xE7) return;
                hids.Add(hid);
            }
            InjectCombo(hids);
        }
    }

    public static void AcceptAsync(HttpListenerContext ctx) {
        CancellationTokenSource myCts = new CancellationTokenSource();
        CancellationTokenSource prior = null;
        lock (_stateLock) {
            prior = _activeCts;
            _activeCts = myCts;
            ReleaseAllLocked();
        }
        if (prior != null) {
            try { prior.Cancel(); } catch { }
        }
        Task.Run(async delegate {
            await RunSessionAsync(ctx, myCts);
        });
    }

    private static async Task RunSessionAsync(HttpListenerContext ctx, CancellationTokenSource myCts) {
        WebSocket ws = null;
        try {
            HttpListenerWebSocketContext wsCtx = await ctx.AcceptWebSocketAsync(null);
            ws = wsCtx.WebSocket;
            byte[] chunk = new byte[4096];
            int windowStart = Environment.TickCount;
            int windowFrames = 0;
            while (ws.State == WebSocketState.Open && !myCts.IsCancellationRequested) {
                using (MemoryStream ms = new MemoryStream()) {
                    WebSocketReceiveResult res = null;
                    bool overflow = false;
                    int fragCount = 0;
                    do {
                        using (CancellationTokenSource recvCts = CancellationTokenSource.CreateLinkedTokenSource(myCts.Token)) {
                            recvCts.CancelAfter(60000);
                            res = await ws.ReceiveAsync(new ArraySegment<byte>(chunk), recvCts.Token);
                        }
                        if (res.MessageType == WebSocketMessageType.Close) {
                            break;
                        }
                        fragCount++;
                        if (ms.Length + res.Count > MAX_FRAME_BYTES || fragCount > MAX_WS_FRAGMENTS) {
                            overflow = true;
                            break;
                        }
                        if (res.Count > 0) {
                            ms.Write(chunk, 0, res.Count);
                        }
                    } while (!res.EndOfMessage);

                    if (res == null || res.MessageType == WebSocketMessageType.Close) break;
                    if (overflow) {
                        try {
                            if (ws.State == WebSocketState.Open) {
                                using (CancellationTokenSource closeCts = new CancellationTokenSource(400)) {
                                    await ws.CloseOutputAsync(WebSocketCloseStatus.MessageTooBig, "frame_too_large", closeCts.Token);
                                }
                            }
                        } catch { }
                        break;
                    }

                    byte[] payload = ms.ToArray();
                    bool isTextFrame = (res.MessageType == WebSocketMessageType.Text);
                    bool isReleaseFrame = isTextFrame
                        ? IsTextReleaseJsonFrame(payload)
                        : (payload.Length == 1 && payload[0] == 0x14) ||
                          (payload.Length == 5 && payload[0] == 0x10 && payload[2] == 0) ||
                          (payload.Length == 7 && payload[0] == 0x11 && payload[3] == 0);
                    int nowTick = Environment.TickCount;
                    if (unchecked(nowTick - windowStart) >= 1000) {
                        windowStart = nowTick;
                        windowFrames = 0;
                    }
                    if (!isReleaseFrame && windowFrames >= MAX_FRAMES_PER_SEC) {
                        continue;
                    }
                    if (!isReleaseFrame) {
                        windowFrames++;
                    }
                    if (isTextFrame) {
                        DispatchTextJsonFrame(payload);
                        continue;
                    }
                    DispatchBinaryFrame(payload, payload.Length);
                }
            }
        } catch {
            // Client disconnected, handshake failed, or session replaced
            if (ws == null) {
                try { ctx.Response.StatusCode = 400; } catch { }
                try { ctx.Response.Close(); } catch { }
                try { ctx.Response.Abort(); } catch { }
            }
        } finally {
            lock (_stateLock) {
                if (ReferenceEquals(_activeCts, myCts)) {
                    ReleaseAllLocked();
                    _activeCts = null;
                }
            }
            if (ws != null) {
                try {
                    if (ws.State == WebSocketState.Open || ws.State == WebSocketState.CloseReceived) {
                        ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "closed", CancellationToken.None).Wait(400);
                    }
                } catch { }
                try { ws.Dispose(); } catch { }
            }
            try { myCts.Dispose(); } catch { }
        }
    }
}

public static class PaneDeckWinGameState {
    [StructLayout(LayoutKind.Sequential)]
    public struct WRECT {
        public int left;
        public int top;
        public int right;
        public int bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct WPOINT {
        public int x;
        public int y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct CURSORINFO {
        public uint cbSize;
        public uint flags;
        public IntPtr hCursor;
        public WPOINT ptScreenPos;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WMONITORINFO {
        public uint cbSize;
        public WRECT rcMonitor;
        public WRECT rcWork;
        public uint dwFlags;
    }

    public sealed class GameStateSnapshot {
        public bool shouldLock;
        public string reason = "none";
        public string processName = "";
        public bool cursorHidden;
        public bool cursorClipped;
        public bool d3dFullscreen;
        public bool borderlessGame;
        public int quns;
        public bool coversMonitor;
        public bool borderless;
    }

    private const uint CURSOR_SHOWING = 0x00000001u;
    private const uint MONITOR_DEFAULTTONEAREST = 2u;
    private const int GWL_STYLE = -16;
    private const int WS_CAPTION = 0x00C00000;
    private const int SM_XVIRTUALSCREEN = 76;
    private const int SM_YVIRTUALSCREEN = 77;
    private const int SM_CXVIRTUALSCREEN = 78;
    private const int SM_CYVIRTUALSCREEN = 79;

    private static readonly HashSet<string> _nonGameProcesses = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "explorer", "searchhost", "shellexperiencehost", "startmenuexperiencehost",
        "lockapp", "logonui", "applicationframehost", "taskmgr",
        "chrome", "msedge", "firefox", "brave", "opera", "arc", "vivaldi",
        "vlc", "mpv", "potplayermini64", "potplayermini",
        "code", "windowsterminal", "powershell", "pwsh", "cmd",
        "wezterm-gui", "alacritty", "notepad++",
        "cursor", "windsurf", "antigravity", "idea64", "rider64", "pycharm64",
        "webstorm64", "goland64", "clion64", "devenv",
        "blender", "photoshop", "powerpnt", "winword", "excel", "acrobat",
        "zen", "floorp", "librewolf",
        "snippingtool", "screenclippinghost", "photos", "microsoft.photos",
        "obs64", "obs32", "figma", "slack", "telegram", "line",
        "steamwebhelper", "epicgameslauncher",
        "discord", "spotify", "notion", "obsidian", "teams", "ms-teams", "zoom",
        "mstsc", "parsec", "anydesk", "teamviewer", "rustdesk", "moonlight", "sunshine",
        "deskflow", "deskflow-core", "deskflow-client", "sonobus",
        "fl64", "fl", "fl32", "reaper", "audacity", "cakewalk", "reason",
        "studio one", "bitwig studio", "protools",
        "resolve", "davinciresolve", "adobe premiere pro", "afterfx",
        "illustrator", "lightroom", "adobe audition", "adobe media encoder", "indesign",
        "krita", "clipstudiopaint", "inkscape", "capcut", "kdenlive", "shotcut",
        "unity", "unrealeditor", "godot"
    };

    private static readonly string[] _nonGameProcessPrefixes = new string[] {
        "ableton live", "cubase", "nuendo", "studio one", "protools", "bitwig",
        "fl64 (", "fl (", "gimp", "affinity ", "godot_"
    };

    private static bool IsNonGameProcess(string proc) {
        if (string.IsNullOrEmpty(proc)) return false;
        if (_nonGameProcesses.Contains(proc)) return true;
        for (int i = 0; i < _nonGameProcessPrefixes.Length; i++) {
            if (proc.StartsWith(_nonGameProcessPrefixes[i], StringComparison.OrdinalIgnoreCase)) {
                return true;
            }
        }
        return false;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct GUITHREADINFO {
        public uint cbSize;
        public uint flags;
        public IntPtr hwndActive;
        public IntPtr hwndFocus;
        public IntPtr hwndCapture;
        public IntPtr hwndMenuOwner;
        public IntPtr hwndMoveSize;
        public IntPtr hwndCaret;
        public WRECT rcCaret;
    }

    [DllImport("user32.dll")]
    private static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out WRECT lpRect);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetMonitorInfoW(IntPtr hMonitor, ref WMONITORINFO lpmi);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
    private static extern int GetWindowLong32(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    private static extern bool GetClipCursor(out WRECT lpRect);

    [DllImport("user32.dll")]
    private static extern bool GetCursorInfo(ref CURSORINFO pci);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);

    [DllImport("shell32.dll")]
    private static extern int SHQueryUserNotificationState(out int pquns);

    private static long GetWindowStyle(IntPtr hWnd) {
        if (IntPtr.Size == 8) return GetWindowLongPtr64(hWnd, GWL_STYLE).ToInt64();
        return (long)GetWindowLong32(hWnd, GWL_STYLE);
    }

    private static string ResolveForegroundProcessName(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return "";
        try {
            uint pid = 0;
            GetWindowThreadProcessId(hWnd, out pid);
            if (pid == 0) return "";
            using (Process p = Process.GetProcessById((int)pid)) {
                return p != null && p.ProcessName != null ? p.ProcessName : "";
            }
        } catch {
            return "";
        }
    }

    private static bool HasActiveTextCaret(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return false;
        try {
            uint pid = 0;
            uint tid = GetWindowThreadProcessId(hWnd, out pid);
            if (tid == 0) return false;
            GUITHREADINFO gti = new GUITHREADINFO();
            gti.cbSize = (uint)Marshal.SizeOf(typeof(GUITHREADINFO));
            if (!GetGUIThreadInfo(tid, ref gti)) return false;
            return gti.hwndCaret != IntPtr.Zero;
        } catch {
            return false;
        }
    }

    public static GameStateSnapshot Inspect() {
        GameStateSnapshot snap = new GameStateSnapshot();
        try {
            IntPtr fg = GetForegroundWindow();
            string proc = ResolveForegroundProcessName(fg);
            snap.processName = proc;
            bool nonGame = IsNonGameProcess(proc);

            CURSORINFO ci = new CURSORINFO();
            ci.cbSize = (uint)Marshal.SizeOf(typeof(CURSORINFO));
            if (GetCursorInfo(ref ci)) {
                if ((ci.flags & CURSOR_SHOWING) == 0u && !nonGame) {
                    if (!HasActiveTextCaret(fg)) {
                        snap.cursorHidden = true;
                    }
                }
            }

            WRECT clipRect;
            if (GetClipCursor(out clipRect) && clipRect.right > clipRect.left && clipRect.bottom > clipRect.top) {
                int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
                int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
                int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
                int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
                if (vw > 0 && vh > 0) {
                    int clipW = clipRect.right - clipRect.left;
                    int clipH = clipRect.bottom - clipRect.top;
                    bool narrower = (clipRect.left > vx + 4) || (clipRect.right < vx + vw - 4) || (clipW < vw - 8);
                    bool shorter = (clipRect.top > vy + 4) || (clipRect.bottom < vy + vh - 4) || (clipH < vh - 8);
                    if ((narrower || shorter) && !nonGame) {
                        snap.cursorClipped = true;
                    }
                }
            }

            int quns = 0;
            if (SHQueryUserNotificationState(out quns) == 0) {
                snap.quns = quns;
                if (quns == 3 && !nonGame) {
                    snap.d3dFullscreen = true;
                }
            }

            if (fg != IntPtr.Zero && !nonGame && proc.Length > 0) {
                WRECT winRc;
                IntPtr hMon = MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST);
                if (hMon != IntPtr.Zero && GetWindowRect(fg, out winRc)) {
                    WMONITORINFO mi = new WMONITORINFO();
                    mi.cbSize = (uint)Marshal.SizeOf(typeof(WMONITORINFO));
                    if (GetMonitorInfoW(hMon, ref mi)) {
                        bool coversMonitor =
                            winRc.left <= mi.rcMonitor.left + 2 &&
                            winRc.top <= mi.rcMonitor.top + 2 &&
                            winRc.right >= mi.rcMonitor.right - 2 &&
                            winRc.bottom >= mi.rcMonitor.bottom - 2;
                        long style = GetWindowStyle(fg);
                        bool borderless = (style & WS_CAPTION) == 0;
                        snap.coversMonitor = coversMonitor;
                        snap.borderless = borderless;
                        if (coversMonitor && borderless && (quns == 2 || quns == 3 || quns == 5)) {
                            snap.borderlessGame = true;
                        }
                    }
                }
            }

            if (snap.d3dFullscreen) {
                snap.shouldLock = true;
                snap.reason = "d3d_fullscreen";
            } else if (snap.cursorClipped) {
                snap.shouldLock = true;
                snap.reason = "cursor_clipped";
            } else if (snap.borderlessGame) {
                snap.shouldLock = true;
                snap.reason = "borderless_game";
            } else if (snap.cursorHidden && (snap.coversMonitor || snap.borderless || snap.cursorClipped || snap.d3dFullscreen)) {
                snap.shouldLock = true;
                snap.reason = "cursor_hidden";
            }
        } catch {
            // Keep fast relay polling fault-tolerant
        }
        return snap;
    }
}
"@

function Test-PrivateClientIp([System.Net.IPAddress]$addr) {
  if ($null -eq $addr) { return $false }
  if ([System.Net.IPAddress]::IsLoopback($addr)) { return $true }
  if ($addr.IsIPv4MappedToIPv6) {
    $addr = $addr.MapToIPv4()
  }
  if ($addr.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) {
    $b = $addr.GetAddressBytes()
    if ($b[0] -eq 10) { return $true } # 10.0.0.0/8
    if ($b[0] -eq 127) { return $true } # Loopback
    if ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31) { return $true } # 172.16.0.0/12
    if ($b[0] -eq 192 -and $b[1] -eq 168) { return $true } # 192.168.0.0/16
    if ($b[0] -eq 100 -and $b[1] -ge 64 -and $b[1] -le 127) { return $true } # 100.64.0.0/10 (Tailscale/CGNAT)
    if ($b[0] -eq 169 -and $b[1] -eq 254) { return $true } # Link-Local
    return $false
  }
  if ($addr.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetworkV6) {
    if ($addr.IsIPv6LinkLocal) { return $true }
    $b = $addr.GetAddressBytes()
    if (($b[0] -band 0xFE) -eq 0xFC) { return $true } # fc00::/7 ULA
  }
  return $false
}

function Resolve-PaneDeckFfmpegPath {
  $cmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source -and (Test-Path $cmd.Source)) { return $cmd.Source }
  if ($env:LOCALAPPDATA) {
    $winget = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages"
    if (Test-Path $winget) {
      $found = Get-ChildItem -Path $winget -Filter "ffmpeg.exe" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($found -and (Test-Path $found.FullName)) { return $found.FullName }
    }
  }
  foreach ($candidate in @("C:\ProgramData\chocolatey\bin\ffmpeg.exe", "C:\ffmpeg\bin\ffmpeg.exe")) {
    if (Test-Path $candidate) { return $candidate }
  }
  return $null
}

$effectiveAllowVideo = [bool]$AllowVideo -or ($env:PANEDECK_RELAY_ALLOW_VIDEO -eq "1")
$resolvedFfmpegPath = Resolve-PaneDeckFfmpegPath

$RelayConfig = [hashtable]::Synchronized(@{
  RootDir               = $PSScriptRoot
  AudioRoleFile         = Join-Path $PSScriptRoot "audio-role.txt"
  DeskflowTaskName      = $DeskflowTaskName
  AudioTaskName         = $AudioTaskName
  AudioReceiverTaskName = $AudioReceiverTaskName
  AllowPower            = [bool]$AllowPower
  AllowInput            = [bool]$AllowInput
  AllowVideo            = [bool]$effectiveAllowVideo
  FfmpegPath            = $resolvedFfmpegPath
  VideoLock             = New-Object object
  VideoGen              = 0L
  ActiveVideoProcess    = $null
  BlockedCodes          = @(4, 5, 6, 8, 10, 176)
  MacCacheLock          = New-Object object
  CachedMacInventory    = $null
  CachedMacInventoryAt  = [DateTime]::MinValue
})

function Parse-Num([object]$raw) {
  if ($null -eq $raw) { return $null }
  $s = "$raw".Trim()
  if (-not $s) { return $null }
  if ($s -match '^0[xX]([0-9a-fA-F]+)$') {
    $hex = $Matches[1]
    if ($hex.Length -gt 8) { return $null }
    try {
      $v64 = [Convert]::ToInt64($hex, 16)
      if ($v64 -lt 0 -or $v64 -gt [int]::MaxValue) { return $null }
      return [int]$v64
    } catch {
      return $null
    }
  }
  if ($s -match '^\d+$') {
    $out = 0
    if ([int]::TryParse($s, [System.Globalization.NumberStyles]::None, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$out)) {
      return $out
    }
    return $null
  }
  return $null
}

function Read-JsonBody($req) {
  if (-not $req.HasEntityBody) { return @{} }
  $maxBytes = 65536
  if ($req.ContentLength64 -gt $maxBytes) {
    throw [System.InvalidOperationException]::new("body_too_large")
  }
  $ms = New-Object System.IO.MemoryStream
  $buf = New-Object byte[] 4096
  try {
    while ($true) {
      $read = $req.InputStream.Read($buf, 0, $buf.Length)
      if ($read -le 0) { break }
      if (($ms.Length + $read) -gt $maxBytes) {
        throw [System.InvalidOperationException]::new("body_too_large")
      }
      $ms.Write($buf, 0, $read)
    }
    if ($ms.Length -eq 0) { return @{} }
    $utf8 = New-Object System.Text.UTF8Encoding($false, $true)
    $text = $utf8.GetString($ms.ToArray())
    if (-not $text -or -not $text.Trim()) { return @{} }
    return ($text | ConvertFrom-Json)
  } finally {
    $ms.Dispose()
  }
}

function Write-Json($resp, [int]$status, $obj) {
  try {
    $resp.StatusCode = $status
    $resp.ContentType = "application/json; charset=utf-8"
    $resp.Headers["Cache-Control"] = "no-store"
    $resp.Headers["X-Content-Type-Options"] = "nosniff"
    $bytes = [System.Text.Encoding]::UTF8.GetBytes(($obj | ConvertTo-Json -Depth 6 -Compress))
    $resp.ContentLength64 = $bytes.Length
    $resp.OutputStream.Write($bytes, 0, $bytes.Length)
    $resp.OutputStream.Close()
  } catch {
    # Client timed out or aborted socket mid-response; abort cleanly so the HTTP listener loop stays alive.
    try { $resp.Abort() } catch {}
  }
}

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

function Find-PreferredPlaybackRender {
  param([string]$TargetHint = "")
  $devices = Get-ActiveRenderDevices
  $physical = @($devices | Where-Object {
    $_.name -notlike "*VB-Audio*" -and $_.desc -notlike "*CABLE*" -and $_.name -notlike "*Steam Streaming*"
  })
  $hint = if ($TargetHint) { $TargetHint.Trim() } else { "" }
  if ($hint) {
    # Tier 1: Exact case-insensitive match on friendlyName, name, or desc
    foreach ($dev in $physical) {
      if ($dev.friendlyName.Equals($hint, [System.StringComparison]::OrdinalIgnoreCase) -or
          $dev.name.Equals($hint, [System.StringComparison]::OrdinalIgnoreCase) -or
          $dev.desc.Equals($hint, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $dev
      }
    }
    # Tier 2: Full-string substring match (immune to wildcard metacharacters like [ ])
    foreach ($dev in $physical) {
      if ($dev.friendlyName.IndexOf($hint, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
          $dev.name.IndexOf($hint, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
          $dev.desc.IndexOf($hint, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        return $dev
      }
    }
    # Tier 3: Scored non-generic token match (excludes generic words like "Audio", "USB", "Device")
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
  # Tier 4: Preferred external monitor / USB DAC patterns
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
    [string]$ServerHost = "",
    [int]$ServerPort = 10999,
    [string]$GroupName = "panedeck-lan-audio",
    [string]$GroupPassword = "",
    [string]$UserName = $env:COMPUTERNAME
  )
  if ($UdpPort -lt 1024 -or $UdpPort -gt 65535) { $UdpPort = 10996 }
  if ($ServerPort -lt 1 -or $ServerPort -gt 65535) { $ServerPort = 10999 }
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
  $safeUser = [System.Security.SecurityElement]::Escape($(if ($UserName) { $UserName } else { $env:COMPUTERNAME }))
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

  # Ensure receiver cmd/vbs helper exists (derived from sender cmd if present, or standalone if sender cmd is absent)
  $rootDir = $RelayConfig.RootDir
  $senderCmd = Join-Path $rootDir "run-sonobus-sender.cmd"
  $receiverCmd = Join-Path $rootDir "run-sonobus-receiver.cmd"
  $receiverVbs = Join-Path $rootDir "run-sonobus-receiver.vbs"
  if (Test-Path $senderCmd) {
    $raw = Get-Content -Raw -Path $senderCmd
    $cleanRaw = Normalize-SonoBusCmdPassword -Raw $raw
    if ($cleanRaw -ne $raw) {
      [System.IO.File]::WriteAllText($senderCmd, $cleanRaw, $utf8NoBom)
    }
    $recvRaw = $cleanRaw.Replace("display-audio-sender.sonobus", "display-audio-receiver.sonobus").Replace("panedeck-audio-sender.sonobus", "display-audio-receiver.sonobus").Replace("sonobus-sender.log", "sonobus-receiver.log")
    [System.IO.File]::WriteAllText($receiverCmd, $recvRaw, $utf8NoBom)
  } elseif (-not (Test-Path $receiverCmd) -or $ServerHost -or $GroupPassword) {
    $effHost = if ($ServerHost) { $ServerHost } else { "127.0.0.1" }
    $effGroup = if ($GroupName) { $GroupName } else { "panedeck-lan-audio" }
    $effPw = $GroupPassword
    if (-not $effPw) {
      foreach ($secCand in @((Join-Path $rootDir "audio-secret.txt"), (Join-Path $rootDir "secret"))) {
        if (Test-Path $secCand) {
          $effPw = (Get-Content -Raw -Path $secCand -ErrorAction SilentlyContinue).Trim()
          if ($effPw) { break }
        }
      }
    }
    $recvLog = Join-Path $sbDir "sonobus-receiver.log"
    Write-SafeSonoBusLauncherCmd -CmdPath $receiverCmd -ServerAddr "${effHost}:${ServerPort}" -GroupName $effGroup -GroupPassword $effPw -UserName $(if ($UserName) { $UserName } else { $env:COMPUTERNAME }) -SetupPath $presetPath -LogPath $recvLog
  }
  $vbs = "Set sh = CreateObject(""WScript.Shell"")`r`nsh.Run """"""$receiverCmd"""""", 0, False`r`n"
  [System.IO.File]::WriteAllText($receiverVbs, $vbs, $utf8NoBom)
  return $presetPath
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

function Get-InteractiveDeskflowCore {
  return @(Get-Process -Name "deskflow-core" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 })
}

function Get-KvmSnapshot {
  $proc = Get-InteractiveDeskflowCore | Select-Object -First 1
  return @{
    ok        = $true
    running   = ($null -ne $proc)
    pid       = if ($proc) { $proc.Id } else { $null }
    sessionId = if ($proc) { $proc.SessionId } else { $null }
  }
}

function Get-AudioRole {
  $roleFile = $RelayConfig.AudioRoleFile
  if (Test-Path $roleFile) {
    $r = (Get-Content -Raw -Path $roleFile -ErrorAction SilentlyContinue).Trim()
    if ($r -eq "win-to-mac" -or $r -eq "mac-to-win") { return $r }
  }
  return $null
}

function Get-AudioSnapshot {
  $proc = Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 } | Select-Object -First 1
  $defId = [PaneDeckWinNative]::GetDefaultRenderId()
  $cableCheck = Find-RenderId -DescMatch "CABLE Input" -NameMatch "VB-Audio Virtual Cable"
  $activeDevs = Get-ActiveRenderDevices
  $defDev = $activeDevs | Where-Object { $_.id -eq $defId } | Select-Object -First 1
  return @{
    ok                = $true
    running           = ($null -ne $proc)
    pid               = if ($proc) { $proc.Id } else { $null }
    sessionId         = if ($proc) { $proc.SessionId } else { $null }
    defaultRenderId   = $defId
    defaultRenderName = if ($defDev) { $defDev.friendlyName } else { "" }
    usingCableInput   = ([bool]$cableCheck -and $defId -eq $cableCheck)
    direction         = if ($proc) { Get-AudioRole } else { $null }
  }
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
  $vbsPath = Join-Path $RelayConfig.RootDir $VbsFileName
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

function Normalize-ValidWolMac([string]$raw) {
  if (-not $raw) { return $null }
  $t = $raw.Trim()
  if ($t -notmatch '^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$') { return $null }
  $canon = $t.Replace('-', ':').ToUpperInvariant()
  if ($canon -eq '00:00:00:00:00:00' -or $canon -eq 'FF:FF:FF:FF:FF:FF') { return $null }
  $firstByte = [Convert]::ToInt32($canon.Substring(0, 2), 16)
  if (($firstByte -band 1) -eq 1) { return $null } # Reject multicast MAC
  return $canon
}

function Normalize-ValidBroadcastIpv4([string]$raw) {
  if (-not $raw -or -not $raw.Trim()) { return "255.255.255.255" }
  $t = $raw.Trim()
  if ($t -eq "255.255.255.255") { return $t }
  if ($t -notmatch '^\d{1,3}(\.\d{1,3}){3}$') { return $null }
  $ip = $null
  if (-not [System.Net.IPAddress]::TryParse($t, [ref]$ip)) { return $null }
  if ($ip.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) { return $null }
  $b = $ip.GetAddressBytes()
  if ($b[0] -eq 10) { return $t }
  if ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31) { return $t }
  if ($b[0] -eq 192 -and $b[1] -eq 168) { return $t }
  return $null
}

function Test-LocalTcpPort([int]$TargetPort, [int]$TimeoutMs = 180) {
  try {
    $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    foreach ($ep in $listeners) {
      if ($ep.Port -eq $TargetPort) {
        return $true
      }
    }
    return $false
  } catch {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
      $iar = $client.BeginConnect("127.0.0.1", $TargetPort, $null, $null)
      if ($iar.AsyncWaitHandle.WaitOne($TimeoutMs, $false)) {
        $client.EndConnect($iar)
        return $true
      }
      return $false
    } catch {
      return $false
    } finally {
      $client.Dispose()
    }
  }
}

function Get-OpenRemotePorts {
  $targets = @(47984, 47989, 3389, 5900)
  $found = @()
  try {
    $portSet = @{}
    foreach ($ep in [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()) {
      $portSet[$ep.Port] = $true
    }
    foreach ($p in $targets) {
      if ($portSet.ContainsKey($p)) { $found += $p }
    }
  } catch {
    foreach ($p in $targets) {
      if (Test-LocalTcpPort $p) { $found += $p }
    }
  }
  return $found
}

function Get-LocalMacInventory([switch]$Force) {
  $now = [DateTime]::UtcNow
  $lockObj = $RelayConfig.MacCacheLock
  [System.Threading.Monitor]::Enter($lockObj)
  try {
    if (-not $Force -and $null -ne $RelayConfig.CachedMacInventory -and (($now - $RelayConfig.CachedMacInventoryAt).TotalSeconds -lt 60)) {
      return $RelayConfig.CachedMacInventory
    }
  } finally {
    [System.Threading.Monitor]::Exit($lockObj)
  }
  $list = @()
  try {
    foreach ($ni in [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
      if ($ni.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up) { continue }
      if ($ni.NetworkInterfaceType -eq [System.Net.NetworkInformation.NetworkInterfaceType]::Loopback) { continue }
      $phys = $ni.GetPhysicalAddress().GetAddressBytes()
      if ($phys.Length -ne 6) { continue }
      $macStr = ($phys | ForEach-Object { $_.ToString("X2") }) -join ":"
      $canonMac = Normalize-ValidWolMac $macStr
      if (-not $canonMac) { continue }
      foreach ($ua in $ni.GetIPProperties().UnicastAddresses) {
        if ($ua.Address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) { continue }
        $b = $ua.Address.GetAddressBytes()
        $isPriv = ($b[0] -eq 10) -or ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31) -or ($b[0] -eq 192 -and $b[1] -eq 168) -or ($b[0] -eq 100 -and $b[1] -ge 64 -and $b[1] -le 127)
        if (-not $isPriv) { continue }
        $bcast = "$($b[0]).$($b[1]).$($b[2]).255"
        if ($ua.IPv4Mask) {
          $mb = $ua.IPv4Mask.GetAddressBytes()
          if ($mb.Length -eq 4) {
            $bcast = "$(($b[0] -bor (255 -bxor $mb[0]))).$(($b[1] -bor (255 -bxor $mb[1]))).$(($b[2] -bor (255 -bxor $mb[2]))).$(($b[3] -bor (255 -bxor $mb[3])))"
          }
        }
        $safeBcast = Normalize-ValidBroadcastIpv4 $bcast
        $list += @{
          iface     = $ni.Name
          ip        = $ua.Address.IPAddressToString
          mac       = $canonMac
          broadcast = if ($safeBcast) { $safeBcast } else { "255.255.255.255" }
        }
      }
    }
  } catch { }
  if ($list.Count -gt 0) {
    [System.Threading.Monitor]::Enter($lockObj)
    try {
      $RelayConfig.CachedMacInventory = $list
      $RelayConfig.CachedMacInventoryAt = $now
    } finally {
      [System.Threading.Monitor]::Exit($lockObj)
    }
  }
  return $list
}

function Send-MagicPacketBurst([string]$Mac, [string]$BroadcastIp, [int]$WolPort, [int]$Burst) {
  $hexParts = $Mac -split ':'
  $macBytes = New-Object byte[] 6
  for ($i = 0; $i -lt 6; $i++) { $macBytes[$i] = [Convert]::ToByte($hexParts[$i], 16) }
  $pkt = New-Object byte[] 102
  for ($i = 0; $i -lt 6; $i++) { $pkt[$i] = 0xFF }
  for ($r = 0; $r -lt 16; $r++) {
    [Array]::Copy($macBytes, 0, $pkt, 6 + ($r * 6), 6)
  }
  $udp = New-Object System.Net.Sockets.UdpClient
  try {
    $udp.EnableBroadcast = $true
    $targets = @($BroadcastIp)
    if ($BroadcastIp -ne "255.255.255.255") { $targets += "255.255.255.255" }
    $delays = @(0, 150, 200, 250, 300)
    for ($b = 0; $b -lt $Burst; $b++) {
      if ($delays[$b] -gt 0) { Start-Sleep -Milliseconds $delays[$b] }
      foreach ($t in $targets) {
        $ep = New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Parse($t), $WolPort)
        [void]$udp.Send($pkt, $pkt.Length, $ep)
      }
    }
  } finally {
    $udp.Close()
  }
}

function Stop-ActiveVideoProcess {
  $lock = $RelayConfig.VideoLock
  $old = $null
  [System.Threading.Monitor]::Enter($lock)
  try {
    $RelayConfig.VideoGen = [long]$RelayConfig.VideoGen + 1L
    $old = $RelayConfig.ActiveVideoProcess
    $RelayConfig.ActiveVideoProcess = $null
  } finally {
    [System.Threading.Monitor]::Exit($lock)
  }
  if ($null -ne $old) {
    try { if (-not $old.HasExited) { $old.Kill() } } catch { }
  }
}

function Invoke-VideoStreamRoute($req, $resp) {
  if (-not $RelayConfig.AllowVideo) {
    Write-Json $resp 403 @{ ok = $false; error = "video_disabled" }
    return
  }
  $ffmpeg = $RelayConfig.FfmpegPath
  if (-not $ffmpeg -or -not (Test-Path $ffmpeg)) {
    Write-Json $resp 503 @{ ok = $false; error = "ffmpeg_unavailable" }
    return
  }

  $fps = 30
  $rawFps = Parse-Num $req.QueryString["fps"]
  if ($null -ne $rawFps) { $fps = [Math]::Max(10, [Math]::Min(60, $rawFps)) }

  $bitrateKbps = 6000
  $rawBr = Parse-Num $req.QueryString["bitrateKbps"]
  if ($null -ne $rawBr) { $bitrateKbps = [Math]::Max(500, [Math]::Min(25000, $rawBr)) }

  $maxWidth = 1920
  $rawMw = Parse-Num $req.QueryString["maxWidth"]
  if ($null -ne $rawMw) { $maxWidth = [Math]::Max(640, [Math]::Min(2560, $rawMw)) }
  $gop = $fps * 2

  $lock = $RelayConfig.VideoLock
  $myGen = 0L
  $oldProc = $null
  [System.Threading.Monitor]::Enter($lock)
  try {
    $RelayConfig.VideoGen = [long]$RelayConfig.VideoGen + 1L
    $myGen = [long]$RelayConfig.VideoGen
    $oldProc = $RelayConfig.ActiveVideoProcess
    $RelayConfig.ActiveVideoProcess = $null
  } finally {
    [System.Threading.Monitor]::Exit($lock)
  }
  if ($null -ne $oldProc) {
    try { if (-not $oldProc.HasExited) { $oldProc.Kill() } } catch { }
  }

  $resp.StatusCode = 200
  $resp.ContentType = "video/h264"
  $resp.SendChunked = $true
  $resp.Headers["Cache-Control"] = "no-store"
  $resp.Headers["X-PaneDeck-Video-Fps"] = "$fps"
  $monRc = New-Object PaneDeckWinNative+RECT
  if ([PaneDeckWinNative]::TryGetMonitorRect(0, [ref]$monRc)) {
    $dispW = $monRc.right - $monRc.left
    $dispH = $monRc.bottom - $monRc.top
    if ($dispW -gt 0 -and $dispH -gt 0) {
      $scaledW = [Math]::Min($dispW, $maxWidth) -band (-bnot 1)
      if ($scaledW -lt 2) { $scaledW = $dispW }
      $scaledH = [Math]::Max(2, ([int][Math]::Round($dispH * ($scaledW / [double]$dispW))) -band (-bnot 1))
      $resp.Headers["X-PaneDeck-Video-Width"] = "$scaledW"
      $resp.Headers["X-PaneDeck-Video-Height"] = "$scaledH"
    }
  }

  $encoders = @("h264_nvenc", "libx264")
  $clientDisconnected = $false
  $preempted = $false
  $buf = New-Object byte[] 32768
  $outStream = $resp.OutputStream

  try {
    foreach ($enc in $encoders) {
      if ($clientDisconnected -or $preempted) { break }
      [System.Threading.Monitor]::Enter($lock)
      try {
        if ([long]$RelayConfig.VideoGen -ne $myGen) { $preempted = $true }
      } finally {
        [System.Threading.Monitor]::Exit($lock)
      }
      if ($preempted) { break }

      $encArgs = if ($enc -eq "h264_nvenc") {
        "-hide_banner -loglevel error -f gdigrab -framerate $fps -draw_mouse 1 -i desktop -vf scale=trunc(min(iw\,$maxWidth)/2)*2:-2 -pix_fmt yuv420p -c:v h264_nvenc -preset p1 -tune ull -zerolatency 1 -profile:v main -bf 0 -g $gop -rc cbr -b:v ${bitrateKbps}k -bsf:v dump_extra=freq=keyframe,h264_metadata=aud=insert -f h264 pipe:1"
      } else {
        "-hide_banner -loglevel error -f gdigrab -framerate $fps -draw_mouse 1 -i desktop -vf scale=trunc(min(iw\,$maxWidth)/2)*2:-2 -pix_fmt yuv420p -c:v libx264 -preset ultrafast -tune zerolatency -profile:v baseline -bf 0 -g $gop -b:v ${bitrateKbps}k -bsf:v h264_metadata=aud=insert -f h264 pipe:1"
      }

      $psi = New-Object System.Diagnostics.ProcessStartInfo
      $psi.FileName = $ffmpeg
      $psi.Arguments = $encArgs
      $psi.UseShellExecute = $false
      $psi.CreateNoWindow = $true
      $psi.RedirectStandardOutput = $true
      $psi.RedirectStandardError = $true

      $proc = New-Object System.Diagnostics.Process
      $proc.StartInfo = $psi
      [void]$proc.Start()
      $errTask = $proc.StandardError.ReadToEndAsync()

      $registered = $false
      [System.Threading.Monitor]::Enter($lock)
      try {
        if ([long]$RelayConfig.VideoGen -eq $myGen) {
          $RelayConfig.ActiveVideoProcess = $proc
          $registered = $true
        } else {
          $preempted = $true
        }
      } finally {
        [System.Threading.Monitor]::Exit($lock)
      }

      $totalBytes = 0L
      try {
        if ($registered) {
          $stdout = $proc.StandardOutput.BaseStream
          while ($true) {
            $n = $stdout.Read($buf, 0, $buf.Length)
            if ($n -le 0) { break }
            $totalBytes += $n
            try {
              $outStream.Write($buf, 0, $n)
              $outStream.Flush()
            } catch {
              $clientDisconnected = $true
              break
            }
          }
        }
      } finally {
        [System.Threading.Monitor]::Enter($lock)
        try {
          if ($RelayConfig.ActiveVideoProcess -eq $proc) {
            $RelayConfig.ActiveVideoProcess = $null
          }
          if ([long]$RelayConfig.VideoGen -ne $myGen) {
            $preempted = $true
          }
        } finally {
          [System.Threading.Monitor]::Exit($lock)
        }
        try { if (-not $proc.HasExited) { $proc.Kill() } } catch { }
        try { [void]$proc.WaitForExit(200) } catch { }
        try {
          if ($totalBytes -eq 0 -and $errTask.Wait(150) -and $errTask.Result) {
            $errText = $errTask.Result.Trim()
            if ($errText.Length -gt 2048) { $errText = $errText.Substring($errText.Length - 2048) }
            if ($errText) { Write-Warning "PaneDeck video ($enc) stderr: $errText" }
          }
        } catch { }
        try { $proc.Dispose() } catch { }
      }

      if ($totalBytes -gt 0 -or $clientDisconnected -or $preempted) { break }
    }
  } finally {
    try { $outStream.Close() } catch { }
    try { $resp.Close() } catch { }
  }
}

function Invoke-SlowRelayRoute($ctx) {
  $ErrorActionPreference = "Stop"
  $req = $ctx.Request
  $resp = $ctx.Response
  $method = $req.HttpMethod
  $path = $req.Url.AbsolutePath
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)

  try {
    if ($method -eq "GET" -and $path -eq "/video/stream") {
      Invoke-VideoStreamRoute $req $resp
      return
    }

    if ($method -eq "POST" -and $path -eq "/wol") {
      $body = Read-JsonBody $req
      $mac = Normalize-ValidWolMac "$($body.mac)"
      if (-not $mac) {
        Write-Json $resp 400 @{ ok = $false; error = "invalid_mac" }
        return
      }
      $bcast = Normalize-ValidBroadcastIpv4 "$($body.broadcast)"
      if (-not $bcast) {
        Write-Json $resp 400 @{ ok = $false; error = "invalid_broadcast_ip" }
        return
      }
      $wolPort = 9
      if ($null -ne $body.port) {
        $pNum = Parse-Num $body.port
        if ($null -eq $pNum -or ($pNum -ne 7 -and $pNum -ne 9)) {
          Write-Json $resp 400 @{ ok = $false; error = "invalid_wol_port" }
          return
        }
        $wolPort = $pNum
      }
      $burst = 3
      if ($null -ne $body.burst) {
        $bNum = Parse-Num $body.burst
        if ($null -eq $bNum) {
          Write-Json $resp 400 @{ ok = $false; error = "invalid_wol_burst" }
          return
        }
        $burst = [Math]::Max(1, [Math]::Min(5, $bNum))
      }
      Send-MagicPacketBurst -Mac $mac -BroadcastIp $bcast -WolPort $wolPort -Burst $burst
      Write-Json $resp 200 @{ ok = $true; via = "windows-relay-wol"; mac = $mac; broadcast = $bcast; port = $wolPort; burst = $burst }
      return
    }

    if ($method -eq "POST" -and $path -eq "/power") {
      if (-not $RelayConfig.AllowPower) {
        Write-Json $resp 403 @{ ok = $false; error = "power_disabled" }
        return
      }
      $body = Read-JsonBody $req
      $act = "$($body.action)".Trim().ToLowerInvariant()
      if ($act -notin @("lock", "sleep", "reboot", "shutdown")) {
        Write-Json $resp 400 @{ ok = $false; error = "invalid_power_action" }
        return
      }
      $delaySec = 1
      if ($null -ne $body.delaySec) {
        $dNum = Parse-Num $body.delaySec
        if ($null -eq $dNum) {
          Write-Json $resp 400 @{ ok = $false; error = "invalid_delay_sec" }
          return
        }
        $delaySec = [Math]::Max(0, [Math]::Min(30, $dNum))
      }

      if ($act -eq "lock") {
        if ($delaySec -gt 0) { Start-Sleep -Milliseconds ([Math]::Min(150, $delaySec * 1000)) }
        $locked = [PaneDeckWinNative]::LockWorkStation()
        if (-not $locked) {
          Write-Json $resp 500 @{ ok = $false; error = "lock_workstation_failed" }
          return
        }
        Write-Json $resp 200 @{ ok = $true; action = $act; delaySec = $delaySec; scheduled = $true }
        return
      }

      if ($act -eq "reboot" -or $act -eq "shutdown") {
        $flag = if ($act -eq "reboot") { "/r" } else { "/s" }
        $proc = Start-Process -FilePath "shutdown.exe" -ArgumentList @($flag, "/t", "$delaySec") -WindowStyle Hidden -PassThru
        if ($null -eq $proc) {
          Write-Json $resp 500 @{ ok = $false; error = "shutdown_spawn_failed" }
          return
        }
        Write-Json $resp 200 @{ ok = $true; action = $act; delaySec = $delaySec; scheduled = $true }
        return
      }

      # Sleep freezes the OS; flush HTTP 200 cleanly first, then dispatch delayed sleep asynchronously.
      $sleepDelayMs = [Math]::Max(250, $delaySec * 1000)
      Write-Json $resp 200 @{ ok = $true; action = $act; delaySec = $delaySec; scheduled = $true }
      [PaneDeckWinNative]::ScheduleSleepAsync($sleepDelayMs)
      return
    }

    # ── DDC / VCP ────────────────────────────────────────────────────────────
    if ($method -eq "GET" -and $path -eq "/vcp") {
      $code = Parse-Num $req.QueryString["code"]
      if ($null -eq $code -or $code -lt 0 -or $code -gt 255) {
        Write-Json $resp 400 @{ ok = $false; error = "invalid_code" }
        return
      }
      $svcIdx = -1
      $svcRaw = $req.QueryString["serviceIndex"]
      if (-not $svcRaw) { $svcRaw = $req.QueryString["service"] }
      if ($svcRaw) {
        $parsedSvc = Parse-Num $svcRaw
        if ($null -eq $parsedSvc -or $parsedSvc -lt 0 -or $parsedSvc -gt 63) {
          Write-Json $resp 400 @{ ok = $false; error = "invalid_service_index" }
          return
        }
        $svcIdx = $parsedSvc
      }
      [int]$resolvedIdx = -1
      [uint32]$cur = 0
      [uint32]$maxv = 0
      [string]$err = ""
      $ok = [PaneDeckWinNative]::GetVcp([byte]$code, [int]$svcIdx, [ref]$resolvedIdx, [ref]$cur, [ref]$maxv, [ref]$err)
      if ($ok) {
        Write-Json $resp 200 @{ ok = $true; code = $code; current = $cur; max = $maxv; serviceIndex = $resolvedIdx }
      } else {
        Write-Json $resp 502 @{ ok = $false; error = $err }
      }
      return
    }

    if ($method -eq "GET" -and $path -eq "/vcp/batch") {
      $codesRaw = $req.QueryString["codes"]
      if (-not $codesRaw) {
        Write-Json $resp 400 @{ ok = $false; error = "missing_codes" }
        return
      }
      $svcIdx = -1
      $svcRaw = $req.QueryString["serviceIndex"]
      if (-not $svcRaw) { $svcRaw = $req.QueryString["service"] }
      if ($svcRaw) {
        $parsedSvc = Parse-Num $svcRaw
        if ($null -eq $parsedSvc -or $parsedSvc -lt 0 -or $parsedSvc -gt 63) {
          Write-Json $resp 400 @{ ok = $false; error = "invalid_service_index" }
          return
        }
        $svcIdx = $parsedSvc
      }
      $tokens = @($codesRaw -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_.Length -gt 0 })
      if ($tokens.Count -eq 0 -or $tokens.Count -gt 16) {
        Write-Json $resp 400 @{ ok = $false; error = "invalid_codes" }
        return
      }
      $seen = @{}
      $codeList = New-Object System.Collections.Generic.List[byte]
      foreach ($tok in $tokens) {
        $code = Parse-Num $tok
        if ($null -eq $code -or $code -lt 0 -or $code -gt 255) { continue }
        $hexKey = "0x" + ([int]$code).ToString("X2")
        if ($seen.ContainsKey($hexKey)) { continue }
        $seen[$hexKey] = $true
        $codeList.Add([byte]$code)
      }
      if ($codeList.Count -eq 0) {
        Write-Json $resp 400 @{ ok = $false; error = "invalid_codes" }
        return
      }
      [int]$resolvedIdx = -1
      [string]$err = ""
      $rawMap = [PaneDeckWinNative]::GetVcpBatch($codeList.ToArray(), [int]$svcIdx, [ref]$resolvedIdx, [ref]$err)
      $values = @{}
      $okCount = 0
      foreach ($c in $codeList) {
        if ($rawMap.ContainsKey($c)) {
          $pair = $rawMap[$c]
          $hexKey = "0x" + ([int]$c).ToString("X2")
          $values[$hexKey] = @{ ok = $true; code = [int]$c; current = $pair[0]; max = $pair[1] }
          $okCount++
        }
      }
      if ($okCount -gt 0) {
        Write-Json $resp 200 @{ ok = $true; count = $okCount; values = $values; serviceIndex = $resolvedIdx }
      } else {
        Write-Json $resp 502 @{ ok = $false; count = 0; values = $values; error = $(if ($err) { $err } else { "vcp_batch_failed" }) }
      }
      return
    }

    if ($method -eq "POST" -and $path -eq "/vcp") {
      $body = Read-JsonBody $req
      $code = Parse-Num $body.code
      $val = Parse-Num $body.value
      if ($null -eq $code -or $code -lt 0 -or $code -gt 255 -or $null -eq $val -or $val -lt 0 -or $val -gt 65535) {
        Write-Json $resp 400 @{ ok = $false; error = "invalid_code_or_value" }
        return
      }
      $svcIdx = -1
      $svcProp = if ($null -ne $body.serviceIndex) { $body.serviceIndex } elseif ($null -ne $body.service) { $body.service } else { $null }
      if ($null -ne $svcProp -and "$svcProp".Trim() -ne "") {
        $parsedSvc = Parse-Num $svcProp
        if ($null -eq $parsedSvc -or $parsedSvc -lt 0 -or $parsedSvc -gt 63) {
          Write-Json $resp 400 @{ ok = $false; error = "invalid_service_index" }
          return
        }
        $svcIdx = $parsedSvc
      }
      if ($RelayConfig.BlockedCodes -contains $code) {
        Write-Json $resp 400 @{ ok = $false; error = "blocked_reset_vcp" }
        return
      }
      [int]$resolvedIdx = -1
      [bool]$verified = $false
      [uint32]$cur = 0
      [uint32]$maxv = 0
      [string]$err = ""
      $ok = [PaneDeckWinNative]::SetVcp([byte]$code, [uint32]$val, [int]$svcIdx, [ref]$resolvedIdx, [ref]$verified, [ref]$cur, [ref]$maxv, [ref]$err)
      if ($ok) {
        Write-Json $resp 200 @{
          ok           = $true
          code         = $code
          written      = $val
          verified     = $verified
          current      = $cur
          max          = $maxv
          serviceIndex = $resolvedIdx
          monitors     = 1
        }
      } else {
        Write-Json $resp 502 @{ ok = $false; error = $err }
      }
      return
    }

    # ── DESKFLOW KVM CLIENT CONTROL ──────────────────────────────────────────
    if ($method -eq "GET" -and $path -eq "/kvm/status") {
      Write-Json $resp 200 (Get-KvmSnapshot)
      return
    }

    if ($method -eq "POST" -and $path -eq "/kvm/start") {
      $body = Read-JsonBody $req
      $forceRestart = [bool]$body.force
      $deskflowTask = $RelayConfig.DeskflowTaskName
      $existing = Get-InteractiveDeskflowCore
      $alreadyRunning = ($existing.Count -gt 0) -and (-not $forceRestart)
      if (-not $alreadyRunning) {
        if ($existing.Count -gt 0) {
          $existing | Stop-Process -Force -ErrorAction SilentlyContinue
          Stop-ScheduledTask -TaskName $deskflowTask -ErrorAction SilentlyContinue
          $stoppedOld = $false
          for ($i = 0; $i -lt 8; $i++) {
            Start-Sleep -Milliseconds 80
            if ((Get-InteractiveDeskflowCore).Count -eq 0) {
              $stoppedOld = $true
              break
            }
          }
          if (-not $stoppedOld) {
            $snap = Get-KvmSnapshot
            $snap.ok = $false
            $snap.action = "start"
            $snap.error = "process_restart_failed_check_runlevel"
            Write-Json $resp 500 $snap
            return
          }
        }
        $dfTaskObj = Get-ScheduledTask -TaskName $deskflowTask -ErrorAction SilentlyContinue
        if (-not $dfTaskObj) {
          $snap = Get-KvmSnapshot
          $snap.ok = $false
          $snap.action = "start"
          $snap.error = "deskflow_task_not_found"
          Write-Json $resp 500 $snap
          return
        }
        Start-ScheduledTask -TaskName $deskflowTask
        for ($i = 0; $i -lt 12; $i++) {
          Start-Sleep -Milliseconds 100
          if ((Get-InteractiveDeskflowCore).Count -gt 0) { break }
        }
      }
      $snap = Get-KvmSnapshot
      $snap.action = "start"
      $snap.alreadyRunning = $alreadyRunning
      $snap.restarted = [bool]($forceRestart -and $existing.Count -gt 0)
      if (-not $snap.running) {
        $snap.ok = $false
        $snap.error = "deskflow_failed_to_start"
        Write-Json $resp 500 $snap
      } else {
        Write-Json $resp 200 $snap
      }
      return
    }

    if ($method -eq "POST" -and $path -eq "/kvm/stop") {
      $deskflowTask = $RelayConfig.DeskflowTaskName
      $existing = Get-InteractiveDeskflowCore
      $alreadyStopped = ($existing.Count -eq 0)
      if (-not $alreadyStopped) {
        $existing | Stop-Process -Force -ErrorAction SilentlyContinue
      }
      Stop-ScheduledTask -TaskName $deskflowTask -ErrorAction SilentlyContinue
      if (-not $alreadyStopped) {
        for ($i = 0; $i -lt 8; $i++) {
          Start-Sleep -Milliseconds 80
          if ((Get-InteractiveDeskflowCore).Count -eq 0) { break }
        }
      }
      $snap = Get-KvmSnapshot
      $snap.action = "stop"
      $snap.alreadyStopped = $alreadyStopped
      if ($snap.running) {
        $snap.ok = $false
        $snap.error = "process_stop_failed_check_runlevel"
        Write-Json $resp 500 $snap
      } else {
        Write-Json $resp 200 $snap
      }
      return
    }

    # ── 48 kHz AUDIO SENDER & COREAUDIO ROUTING ──────────────────────────────
    if ($method -eq "GET" -and $path -eq "/audio/status") {
      Write-Json $resp 200 (Get-AudioSnapshot)
      return
    }

    if ($method -eq "POST" -and $path -eq "/audio/start") {
      $body = Read-JsonBody $req
      $forceRestart = [bool]$body.force
      $direction = if ($body.direction -and "$($body.direction)".Trim() -eq "mac-to-win") { "mac-to-win" } else { "win-to-mac" }
      $targetDevice = if ($body.targetDevice) { "$($body.targetDevice)".Trim() } else { "" }
      $winUdpPort = 10996
      $rawPort = if ($null -ne $body.windowsUdpPort) { $body.windowsUdpPort } elseif ($null -ne $body.udpPort) { $body.udpPort } else { $null }
      if ($null -ne $rawPort -and "$rawPort".Trim() -ne "") {
        $parsedPort = Parse-Num $rawPort
        if ($null -eq $parsedPort -or $parsedPort -lt 1024 -or $parsedPort -gt 65535) {
          Write-Json $resp 400 @{ ok = $false; error = "invalid_udp_port" }
          return
        }
        $winUdpPort = $parsedPort
      }
      $srvHost = if ($body.serverHost) { "$($body.serverHost)".Trim() } else { "" }
      $srvPort = 10999
      if ($null -ne $body.serverPort) {
        $parsedSrvPort = Parse-Num $body.serverPort
        if ($null -ne $parsedSrvPort -and $parsedSrvPort -ge 1 -and $parsedSrvPort -le 65535) {
          $srvPort = $parsedSrvPort
        }
      }
      $grpName = if ($body.groupName) { "$($body.groupName)".Trim() } else { "panedeck-lan-audio" }
      $grpPass = if ($body.groupPassword) { "$($body.groupPassword)" } else { "" }
      $usrName = if ($body.userName) { "$($body.userName)".Trim() } else { $env:COMPUTERNAME }

      $prevRole = Get-AudioRole
      if ($prevRole -and $prevRole -ne $direction) {
        $forceRestart = $true
      }
      $senderTasks = @($RelayConfig.AudioTaskName, "SonoBus-Audio-Sender") | Select-Object -Unique
      $receiverTasks = @($RelayConfig.AudioReceiverTaskName, "PaneDeck-Audio-Receiver") | Select-Object -Unique
      $roleFile = $RelayConfig.AudioRoleFile

      if ($direction -eq "mac-to-win") {
        # Wait briefly for USB-migrated audio interface (matching targetDevice or USB Audio DAC) to enumerate
        $chosen = $null
        for ($i = 0; $i -lt 6; $i++) {
          $cand = Find-PreferredPlaybackRender -TargetHint $targetDevice
          if ($cand -and ($cand.friendlyName -like "*USB Audio*" -or $cand.friendlyName -like "*USB DAC*" -or ($targetDevice -and $cand.friendlyName.IndexOf($targetDevice, [System.StringComparison]::OrdinalIgnoreCase) -ge 0))) {
            $chosen = $cand
            break
          }
          $chosen = $cand
          if ($i -lt 5) { Start-Sleep -Milliseconds 250 }
        }
        $outFriendly = ""
        if ($chosen) {
          if ([PaneDeckWinNative]::GetDefaultRenderId() -ne $chosen.id) {
            [PaneDeckWinNative]::SetDefaultAudio($chosen.id)
          }
          [PaneDeckWinNative]::SetUnmutedOnly($chosen.id)
          $outFriendly = $chosen.friendlyName
        }
        Ensure-WindowsReceiverPreset -OutputFriendlyName $outFriendly -UdpPort $winUdpPort -ServerHost $srvHost -ServerPort $srvPort -GroupName $grpName -GroupPassword $grpPass -UserName $usrName | Out-Null
        [System.IO.File]::WriteAllText($roleFile, "mac-to-win`n", $utf8NoBom)

        $existing = @(Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 })
        $alreadyRunning = ($existing.Count -gt 0) -and (-not $forceRestart)
        if (-not $alreadyRunning) {
          if ($existing.Count -gt 0) {
            $existing | Stop-Process -Force -ErrorAction SilentlyContinue
            Stop-AudioTasks ($senderTasks + $receiverTasks)
            $stoppedOld = $false
            for ($i = 0; $i -lt 8; $i++) {
              Start-Sleep -Milliseconds 80
              if (@(Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 }).Count -eq 0) {
                $stoppedOld = $true
                break
              }
            }
            if (-not $stoppedOld) {
              $snap = Get-AudioSnapshot
              $snap.ok = $false
              $snap.action = "start"
              $snap.direction = "mac-to-win"
              $snap.error = "process_restart_failed_check_runlevel"
              Write-Json $resp 500 $snap
              return
            }
          } else {
            Stop-AudioTasks $senderTasks
          }
          [void](Start-AudioTaskOrVbs -TaskNames $receiverTasks -VbsFileName "run-sonobus-receiver.vbs")
          for ($i = 0; $i -lt 12; $i++) {
            Start-Sleep -Milliseconds 100
            if (@(Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 }).Count -gt 0) { break }
          }
        }
        $snap = Get-AudioSnapshot
        $snap.action = "start"
        $snap.direction = "mac-to-win"
        $snap.outputDeviceName = $outFriendly
        $snap.alreadyRunning = $alreadyRunning
        if (-not $snap.running) {
          $snap.ok = $false
          $snap.error = "sonobus_failed_to_start"
          Write-Json $resp 500 $snap
        } else {
          Write-Json $resp 200 $snap
        }
        return
      }

      # Default direction: win-to-mac (Windows captures CABLE Output -> sends 48 kHz PCM to Mac)
      $cableIn = Find-RenderId -DescMatch "CABLE Input" -NameMatch "VB-Audio Virtual Cable"
      $cableOut = Find-CaptureId -DescMatch "CABLE Output" -NameMatch "VB-Audio Virtual Cable"
      if ($cableIn) {
        if ([PaneDeckWinNative]::GetDefaultRenderId() -ne $cableIn) {
          [PaneDeckWinNative]::SetDefaultAudio($cableIn)
        }
        [PaneDeckWinNative]::SetUnityUnmuted($cableIn)
      }
      if ($cableOut) {
        [PaneDeckWinNative]::SetUnityUnmuted($cableOut)
      }
      # Heal accidental stray inner single quotes in run-sonobus-sender.cmd (-p "'secret'" -> -p "secret")
      $senderCmdPath = Join-Path $RelayConfig.RootDir "run-sonobus-sender.cmd"
      if (Test-Path $senderCmdPath) {
        $rawSender = Get-Content -Raw -Path $senderCmdPath
        $cleanSender = Normalize-SonoBusCmdPassword -Raw $rawSender
        if ($cleanSender -ne $rawSender) {
          [System.IO.File]::WriteAllText($senderCmdPath, $cleanSender, $utf8NoBom)
          $forceRestart = $true
        }
      }
      [System.IO.File]::WriteAllText($roleFile, "win-to-mac`n", $utf8NoBom)
      $existing = @(Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 })
      $alreadyRunning = ($existing.Count -gt 0) -and (-not $forceRestart)
      if (-not $alreadyRunning) {
        if ($existing.Count -gt 0) {
          $existing | Stop-Process -Force -ErrorAction SilentlyContinue
          Stop-AudioTasks ($senderTasks + $receiverTasks)
          $stoppedOld = $false
          for ($i = 0; $i -lt 8; $i++) {
            Start-Sleep -Milliseconds 80
            if (@(Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 }).Count -eq 0) {
              $stoppedOld = $true
              break
            }
          }
          if (-not $stoppedOld) {
            $snap = Get-AudioSnapshot
            $snap.ok = $false
            $snap.action = "start"
            $snap.direction = "win-to-mac"
            $snap.error = "process_restart_failed_check_runlevel"
            Write-Json $resp 500 $snap
            return
          }
        } else {
          Stop-AudioTasks $receiverTasks
        }
        [void](Start-AudioTaskOrVbs -TaskNames $senderTasks -VbsFileName "run-sonobus-sender.vbs")
        for ($i = 0; $i -lt 12; $i++) {
          Start-Sleep -Milliseconds 100
          if (@(Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 }).Count -gt 0) { break }
        }
      }
      $snap = Get-AudioSnapshot
      $snap.action = "start"
      $snap.direction = "win-to-mac"
      $snap.alreadyRunning = $alreadyRunning
      if (-not $snap.running) {
        $snap.ok = $false
        $snap.error = "sonobus_failed_to_start"
        Write-Json $resp 500 $snap
      } else {
        Write-Json $resp 200 $snap
      }
      return
    }

    if ($method -eq "POST" -and $path -eq "/audio/stop") {
      $body = Read-JsonBody $req
      $keepCable = [bool]$body.keepCable
      $targetDevice = if ($body.targetDevice) { "$($body.targetDevice)".Trim() } else { "" }
      $senderTasks = @($RelayConfig.AudioTaskName, "SonoBus-Audio-Sender") | Select-Object -Unique
      $receiverTasks = @($RelayConfig.AudioReceiverTaskName, "PaneDeck-Audio-Receiver") | Select-Object -Unique
      $roleFile = $RelayConfig.AudioRoleFile

      $existing = @(Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 })
      $alreadyStopped = ($existing.Count -eq 0)
      if (-not $alreadyStopped) {
        $existing | Stop-Process -Force -ErrorAction SilentlyContinue
      }
      Stop-AudioTasks ($senderTasks + $receiverTasks)
      if (-not $alreadyStopped) {
        for ($i = 0; $i -lt 8; $i++) {
          Start-Sleep -Milliseconds 80
          if (@(Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 }).Count -eq 0) { break }
        }
      }
      if (Test-Path $roleFile) {
        Remove-Item -Path $roleFile -Force -ErrorAction SilentlyContinue
      }
      $restoredMonitor = $false
      $restoredDeviceName = ""
      if (-not $keepCable) {
        $pref = Find-PreferredPlaybackRender -TargetHint $targetDevice
        if ($pref) {
          [PaneDeckWinNative]::SetDefaultAudio($pref.id)
          [PaneDeckWinNative]::SetUnmutedOnly($pref.id)
          $restoredMonitor = $true
          $restoredDeviceName = $pref.friendlyName
        }
      }
      $snap = Get-AudioSnapshot
      $snap.action = "stop"
      $snap.restoredMonitor = $restoredMonitor
      $snap.restoredDeviceName = $restoredDeviceName
      if ($snap.running) {
        $snap.ok = $false
        $snap.error = "process_stop_failed_check_runlevel"
        Write-Json $resp 500 $snap
      } else {
        Write-Json $resp 200 $snap
      }
      return
    }

    Write-Json $resp 404 @{ ok = $false; error = "not_found" }
  } catch {
    $msg = $_.Exception.Message
    if ($msg -eq "body_too_large") {
      Write-Json $resp 413 @{ ok = $false; error = "payload_too_large" }
    } elseif ($msg -match 'JSON|primitive|UTF8|Invalid JSON') {
      Write-Json $resp 400 @{ ok = $false; error = "invalid_json" }
    } else {
      try {
        Write-Json $resp 500 @{ ok = $false; error = "internal_relay_error" }
      } catch {
        try { $resp.Abort() } catch {}
      }
    }
  }
}

$workerIss = [System.Management.Automation.Runspaces.InitialSessionState]::CreateDefault()
$workerIss.Variables.Add((New-Object System.Management.Automation.Runspaces.SessionStateVariableEntry("RelayConfig", $RelayConfig, "Shared relay configuration")))
foreach ($fnName in @(
  "Parse-Num",
  "Read-JsonBody",
  "Write-Json",
  "Get-ActiveRenderDevices",
  "Find-RenderId",
  "Find-PreferredPlaybackRender",
  "Normalize-SonoBusCmdPassword",
  "Write-SafeSonoBusLauncherCmd",
  "Ensure-WindowsReceiverPreset",
  "Find-CaptureId",
  "Get-InteractiveDeskflowCore",
  "Get-KvmSnapshot",
  "Get-AudioRole",
  "Get-AudioSnapshot",
  "Start-AudioTaskOrVbs",
  "Stop-AudioTasks",
  "Normalize-ValidWolMac",
  "Normalize-ValidBroadcastIpv4",
  "Send-MagicPacketBurst",
  "Stop-ActiveVideoProcess",
  "Invoke-VideoStreamRoute",
  "Invoke-SlowRelayRoute"
)) {
  $fnDef = (Get-Item "Function:$fnName").Definition
  $workerIss.Commands.Add((New-Object System.Management.Automation.Runspaces.SessionStateFunctionEntry($fnName, $fnDef)))
}

$workerPool = [System.Management.Automation.Runspaces.RunspaceFactory]::CreateRunspacePool(1, 8, $workerIss, $Host)
$workerPool.ApartmentState = [System.Threading.ApartmentState]::MTA
$workerPool.Open()
$videoPool = [System.Management.Automation.Runspaces.RunspaceFactory]::CreateRunspacePool(1, 2, $workerIss, $Host)
$videoPool.ApartmentState = [System.Threading.ApartmentState]::MTA
$videoPool.Open()
$inFlightJobs = New-Object System.Collections.Generic.List[object]
$authFailures = @{}

function Reap-CompletedRelayJobs($jobs) {
  for ($i = $jobs.Count - 1; $i -ge 0; $i--) {
    $j = $jobs[$i]
    if ($j.Async.IsCompleted) {
      try { [void]$j.Ps.EndInvoke($j.Async) } catch { }
      try { $j.Ps.Dispose() } catch { }
      $jobs.RemoveAt($i)
    }
  }
}

$listener = New-Object System.Net.HttpListener
$prefix = "http://+:$Port/"
try {
  $listener.Prefixes.Add($prefix)
  $listener.Start()
} catch {
  Write-Warning "Could not bind $prefix (run setup-peer-relay.ps1 as Admin to grant URL ACL). Falling back to localhost."
  $listener = New-Object System.Net.HttpListener
  $listener.Prefixes.Add("http://localhost:$Port/")
  $listener.Start()
}

Write-Host "PaneDeck Peer Relay v3.5.1 listening on port $Port (Async RunspacePool + Serialized DXVA2 + KVM + Audio; token enforced: $([bool]$resolvedToken))"

$ctxTask = $null
try {
  while ($listener.IsListening) {
    Reap-CompletedRelayJobs $inFlightJobs
    try {
      if ($null -eq $ctxTask) {
        $ctxTask = $listener.GetContextAsync()
      }
      if (-not $ctxTask.Wait(250)) {
        continue
      }
      $ctx = $ctxTask.Result
      $ctxTask = $null
    } catch [System.AggregateException] {
      $ctxTask = $null
      if (-not $listener.IsListening) { break }
      continue
    } catch {
      $ctxTask = $null
      if (-not $listener.IsListening) { break }
      continue
    }

    $req = $ctx.Request
    $resp = $ctx.Response

    try {
      $remoteIp = $req.RemoteEndPoint.Address
      if (-not (Test-PrivateClientIp $remoteIp)) {
        Write-Json $resp 403 @{ ok = $false; error = "forbidden_client_ip" }
        continue
      }

      if ($resolvedToken) {
        $ipKey = if ($remoteIp) { $remoteIp.ToString() } else { "unknown" }
        $nowUtc = [DateTime]::UtcNow
        $bucket = $authFailures[$ipKey]
        if ($bucket -and (($nowUtc - $bucket.Start).TotalSeconds -ge 60)) {
          $authFailures.Remove($ipKey)
          $bucket = $null
        }
        if ($bucket -and $bucket.Count -ge 20) {
          Write-Json $resp 429 @{ ok = $false; error = "rate_limited" }
          continue
        }
        $provided = $req.Headers["X-Relay-Token"]
        if (-not [PaneDeckWinNative]::ConstantTimeTokenEquals($provided, $resolvedToken)) {
          if (-not $bucket) {
            $bucket = @{ Start = $nowUtc; Count = 1 }
            $authFailures[$ipKey] = $bucket
          } else {
            $bucket.Count = $bucket.Count + 1
          }
          if ($authFailures.Count -gt 256) {
            foreach ($k in @($authFailures.Keys)) {
              if ((($nowUtc - $authFailures[$k].Start).TotalSeconds) -ge 60) { $authFailures.Remove($k) }
            }
          }
          $statusErr = if ($bucket.Count -ge 20) { 429 } else { 401 }
          $errCode = if ($bucket.Count -ge 20) { "rate_limited" } else { "unauthorized" }
          Write-Json $resp $statusErr @{ ok = $false; error = $errCode }
          continue
        }
        if ($bucket) { $authFailures.Remove($ipKey) }
      }

      $method = $req.HttpMethod
      $path = $req.Url.AbsolutePath

      if ($method -eq "GET" -and $path -eq "/health") {
        $caps = @("vcp", "vcp-batch", "kvm", "game-state", "audio", "audio-bidirectional", "wol", "remote-health")
        if ($AllowPower) { $caps += "power" }
        if ($AllowInput) { $caps += "input" }
        $videoEnabled = [bool]($RelayConfig.AllowVideo -and $RelayConfig.FfmpegPath)
        if ($videoEnabled) { $caps += "video" }
        Write-Json $resp 200 @{
          ok           = $true
          host         = $env:COMPUTERNAME
          os           = "windows"
          version      = "3.5.1"
          capabilities = $caps
        }
        continue
      }

      if ($method -eq "GET" -and $path -eq "/kvm/game-state") {
        $gs = [PaneDeckWinGameState]::Inspect()
        Write-Json $resp 200 @{
          ok             = $true
          shouldLock     = [bool]$gs.shouldLock
          reason         = [string]$gs.reason
          processName    = [string]$gs.processName
          cursorHidden   = [bool]$gs.cursorHidden
          cursorClipped  = [bool]$gs.cursorClipped
          d3dFullscreen  = [bool]$gs.d3dFullscreen
          borderlessGame = [bool]$gs.borderlessGame
          quns           = [int]$gs.quns
          coversMonitor  = [bool]$gs.coversMonitor
          borderless     = [bool]$gs.borderless
        }
        continue
      }

      if ($method -eq "GET" -and $path -eq "/remote/health") {
        $caps = @("vcp", "vcp-batch", "kvm", "game-state", "audio", "audio-bidirectional", "wol", "remote-health")
        $powerCaps = @()
        if ($AllowPower) {
          $caps += "power"
          $powerCaps = @("lock", "sleep", "reboot", "shutdown")
        }
        if ($AllowInput) {
          $caps += "input"
        }
        $videoEnabled = [bool]($RelayConfig.AllowVideo -and $RelayConfig.FfmpegPath)
        if ($videoEnabled) {
          $caps += "video"
        }
        $openPorts = @(Get-OpenRemotePorts)
        $streamUp = ($openPorts.Count -gt 0) -or [bool]$AllowInput -or $videoEnabled
        $logonUi = Get-Process -Name "LogonUI" -ErrorAction SilentlyContinue | Select-Object -First 1
        $healthPayload = @{
          ok                = $true
          host              = $env:COMPUTERNAME
          os                = "windows"
          version           = "3.5.1"
          capabilities      = $caps
          macAddresses      = @(Get-LocalMacInventory)
          powerCapabilities = $powerCaps
          inputEnabled      = [bool]$AllowInput
          videoEnabled      = $videoEnabled
          openRemotePorts   = $openPorts
          remoteReady       = [bool]$streamUp
          lockScreenActive  = ($null -ne $logonUi)
        }
        $monRc = New-Object PaneDeckWinNative+RECT
        if ([PaneDeckWinNative]::TryGetMonitorRect(0, [ref]$monRc)) {
          $dispW = $monRc.right - $monRc.left
          $dispH = $monRc.bottom - $monRc.top
          if ($dispW -gt 0 -and $dispH -gt 0) {
            $ratioVal = [double]$dispW / [double]$dispH
            $aspect = if ($ratioVal -ge 3.1) { "32:9" } elseif ($ratioVal -ge 2.1) { "21:9" } elseif ($ratioVal -ge 1.55) { "16:9" } else { "16:10" }
            $healthPayload.activeDisplay = @{
              width       = $dispW
              height      = $dispH
              aspectRatio = $aspect
            }
          }
        }
        Write-Json $resp 200 $healthPayload
        continue
      }

      if ($path -eq "/input/stream") {
        if (-not $AllowInput) {
          Write-Json $resp 403 @{ ok = $false; error = "input_disabled" }
          continue
        }
        if (-not $req.IsWebSocketRequest) {
          Write-Json $resp 400 @{ ok = $false; error = "websocket_required" }
          continue
        }
        [PaneDeckWinInput]::AcceptAsync($ctx)
        continue
      }

      Reap-CompletedRelayJobs $inFlightJobs
      if ($inFlightJobs.Count -ge 64) {
        Write-Json $resp 503 @{ ok = $false; error = "relay_overloaded" }
        continue
      }

      $ps = [PowerShell]::Create()
      if ($method -eq "GET" -and $path -eq "/video/stream") {
        $ps.RunspacePool = $videoPool
      } else {
        $ps.RunspacePool = $workerPool
      }
      [void]$ps.AddCommand("Invoke-SlowRelayRoute").AddArgument($ctx)
      $async = $ps.BeginInvoke()
      [void]$inFlightJobs.Add([PSCustomObject]@{ Ps = $ps; Async = $async })
    } catch {
      try {
        Write-Json $resp 500 @{ ok = $false; error = "internal_relay_error" }
      } catch {
        try { $resp.Abort() } catch {}
      }
    }
  }
} finally {
  Stop-ActiveVideoProcess
  foreach ($j in $inFlightJobs) {
    try { $j.Ps.Stop() } catch { }
    try { $j.Ps.Dispose() } catch { }
  }
  $inFlightJobs.Clear()
  try { $workerPool.Close() } catch { }
  try { $workerPool.Dispose() } catch { }
  try { $videoPool.Close() } catch { }
  try { $videoPool.Dispose() } catch { }
  try { if ($listener.IsListening) { $listener.Stop() } } catch { }
}
