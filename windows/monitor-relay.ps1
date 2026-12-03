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
  [string]$DeskflowTaskName = "Deskflow-Client-Interactive",
  [string]$AudioTaskName = "SonoBus-Audio-Sender",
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

    private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, IntPtr lprcMonitor, IntPtr dwData);

    [DllImport("user32.dll")]
    private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool LockWorkStation();

    [DllImport("powrprof.dll", SetLastError = true)]
    public static extern bool SetSuspendState(bool hibernate, bool forceCritical, bool disableWakeEvent);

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

    public static bool SetVcpAll(byte code, uint value, out int count, out string error) {
        var handles = new List<IntPtr>();
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (hMon, hdc, rect, data) => {
            handles.Add(hMon);
            return true;
        }, IntPtr.Zero);

        count = 0;
        error = "";
        foreach (var hMon in handles) {
            uint num = 0;
            if (!GetNumberOfPhysicalMonitorsFromHMONITOR(hMon, out num) || num == 0) continue;
            var arr = new PHYSICAL_MONITOR[num];
            if (!GetPhysicalMonitorsFromHMONITOR(hMon, num, arr)) continue;
            try {
                foreach (var pm in arr) {
                    if (SetVCPFeature(pm.hPhysicalMonitor, code, value)) {
                        count++;
                    }
                }
            } finally {
                DestroyPhysicalMonitors(num, arr);
            }
        }
        if (count == 0) {
            error = "no_ddc_monitor_accepted_command";
            return false;
        }
        return true;
    }

    public static bool GetVcpFirst(byte code, out uint current, out uint maxVal, out string error) {
        current = 0;
        maxVal = 0;
        error = "no_ddc_monitor_responded";
        var handles = new List<IntPtr>();
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (hMon, hdc, rect, data) => {
            handles.Add(hMon);
            return true;
        }, IntPtr.Zero);

        foreach (var hMon in handles) {
            uint num = 0;
            if (!GetNumberOfPhysicalMonitorsFromHMONITOR(hMon, out num) || num == 0) continue;
            var arr = new PHYSICAL_MONITOR[num];
            if (!GetPhysicalMonitorsFromHMONITOR(hMon, num, arr)) continue;
            try {
                foreach (var pm in arr) {
                    uint vct = 0;
                    if (GetVCPFeatureAndVCPFeatureReply(pm.hPhysicalMonitor, code, out vct, out current, out maxVal)) {
                        error = "";
                        return true;
                    }
                }
            } finally {
                DestroyPhysicalMonitors(num, arr);
            }
        }
        return false;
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
    private const int DEADMAN_MS = 2000;
    private const int MAX_FRAME_BYTES = 4096;
    private const int MAX_FRAMES_PER_SEC = 240;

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

    private static readonly object _stateLock = new object();
    private static readonly HashSet<byte> _heldButtons = new HashSet<byte>();
    private static readonly HashSet<ushort> _heldHids = new HashSet<ushort>();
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

    private static void SendInputs(List<INPUT> list) {
        if (list == null || list.Count == 0) return;
        INPUT[] arr = list.ToArray();
        SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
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
        return (hid >= 0x49 && hid <= 0x52) || hid == 0xE3 || hid == 0xE4 || hid == 0xE6 || hid == 0xE7;
    }

    private static bool TryMakeButtonInput(byte btn, bool down, out INPUT inp) {
        uint flags = 0;
        uint data = 0;
        switch (btn) {
            case 1: flags = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP; break;
            case 2: flags = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP; break;
            case 3: flags = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP; break;
            case 4: flags = down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP; data = XBUTTON1; break;
            case 5: flags = down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP; data = XBUTTON2; break;
            default:
                inp = new INPUT();
                return false;
        }
        inp = MakeMouse(0, 0, data, flags);
        return true;
    }

    private static void ClearDeadmanLocked() {
        if (_deadmanTimer != null) {
            try { _deadmanTimer.Dispose(); } catch { }
            _deadmanTimer = null;
        }
    }

    private static void ArmDeadmanLocked() {
        ClearDeadmanLocked();
        if (_heldButtons.Count == 0 && _heldHids.Count == 0) return;
        _deadmanTimer = new Timer(delegate(object state) {
            ReleaseAll();
        }, null, DEADMAN_MS, Timeout.Infinite);
    }

    public static void ReleaseAll() {
        List<INPUT> list = new List<INPUT>();
        lock (_stateLock) {
            ClearDeadmanLocked();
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
        }
        SendInputs(list);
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

    private static void DispatchBinaryFrame(byte[] data, int len) {
        if (len <= 0 || len > MAX_FRAME_BYTES) return;
        byte op = data[0];
        if (op == 0x14 && len == 1) {
            ReleaseAll();
            return;
        }
        if (op == 0x30) {
            lock (_stateLock) { ArmDeadmanLocked(); }
            return;
        }
        if (op == 0x01 && len == 9) {
            int dx = Clamp(ReadInt16LE(data, 3), -4096, 4096);
            int dy = Clamp(ReadInt16LE(data, 5), -4096, 4096);
            List<INPUT> list = new List<INPUT>(1);
            list.Add(MakeMouse(dx, dy, 0, MOUSEEVENTF_MOVE));
            SendInputs(list);
            lock (_stateLock) { ArmDeadmanLocked(); }
            return;
        }
        if (op == 0x02 && len == 11) {
            int x = ReadUInt16LE(data, 3);
            int y = ReadUInt16LE(data, 5);
            List<INPUT> list = new List<INPUT>(1);
            list.Add(MakeMouse(x, y, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK));
            SendInputs(list);
            lock (_stateLock) { ArmDeadmanLocked(); }
            return;
        }
        if (op == 0x03 && len == 9) {
            int dx = Clamp(ReadInt16LE(data, 3), -2048, 2048);
            int dy = Clamp(ReadInt16LE(data, 5), -2048, 2048);
            List<INPUT> list = new List<INPUT>(2);
            if (dy != 0) list.Add(MakeMouse(0, 0, unchecked((uint)dy), MOUSEEVENTF_WHEEL));
            if (dx != 0) list.Add(MakeMouse(0, 0, unchecked((uint)dx), MOUSEEVENTF_HWHEEL));
            SendInputs(list);
            lock (_stateLock) { ArmDeadmanLocked(); }
            return;
        }
        if (op == 0x10 && len == 5) {
            byte btn = data[1];
            byte down = data[2];
            if (btn < 1 || btn > 5 || (down != 0 && down != 1)) return;
            INPUT mi;
            if (!TryMakeButtonInput(btn, down == 1, out mi)) return;
            lock (_stateLock) {
                if (down == 1) _heldButtons.Add(btn);
                else _heldButtons.Remove(btn);
                ArmDeadmanLocked();
            }
            List<INPUT> list = new List<INPUT>(1);
            list.Add(mi);
            SendInputs(list);
            return;
        }
        if (op == 0x11 && len == 7) {
            ushort hid = ReadUInt16LE(data, 1);
            byte down = data[3];
            if (hid < 0x04 || hid > 0xE7 || (down != 0 && down != 1)) return;
            ushort vk = HidToWinVk(hid);
            if (vk == 0) return;
            uint flags = (IsExtendedHid(hid) ? KEYEVENTF_EXTENDEDKEY : 0u) | (down == 0 ? KEYEVENTF_KEYUP : 0u);
            lock (_stateLock) {
                if (down == 1) _heldHids.Add(hid);
                else _heldHids.Remove(hid);
                ArmDeadmanLocked();
            }
            List<INPUT> list = new List<INPUT>(1);
            list.Add(MakeKey(vk, 0, flags));
            SendInputs(list);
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
            for (int i = 0; i < text.Length; i++) {
                char c = text[i];
                if (c == 0x7f || (c < 0x20 && c != '\t' && c != '\n' && c != '\r')) return;
            }
            List<INPUT> list = new List<INPUT>(text.Length * 2);
            for (int i = 0; i < text.Length; i++) {
                ushort code = (ushort)text[i];
                list.Add(MakeKey(0, code, KEYEVENTF_UNICODE));
                list.Add(MakeKey(0, code, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
            }
            SendInputs(list);
            lock (_stateLock) { ArmDeadmanLocked(); }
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
            List<INPUT> list = new List<INPUT>(count * 2);
            for (int i = 0; i < hids.Count; i++) {
                ushort vk = HidToWinVk(hids[i]);
                if (vk != 0) list.Add(MakeKey(vk, 0, IsExtendedHid(hids[i]) ? KEYEVENTF_EXTENDEDKEY : 0u));
            }
            for (int i = hids.Count - 1; i >= 0; i--) {
                ushort vk = HidToWinVk(hids[i]);
                if (vk != 0) list.Add(MakeKey(vk, 0, KEYEVENTF_KEYUP | (IsExtendedHid(hids[i]) ? KEYEVENTF_EXTENDEDKEY : 0u)));
            }
            SendInputs(list);
            lock (_stateLock) { ArmDeadmanLocked(); }
        }
    }

    public static void AcceptAsync(HttpListenerContext ctx) {
        CancellationTokenSource myCts = new CancellationTokenSource();
        CancellationTokenSource prior = null;
        lock (_stateLock) {
            prior = _activeCts;
            _activeCts = myCts;
        }
        if (prior != null) {
            try { prior.Cancel(); } catch { }
        }
        ReleaseAll();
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
                    do {
                        res = await ws.ReceiveAsync(new ArraySegment<byte>(chunk), myCts.Token);
                        if (res.MessageType == WebSocketMessageType.Close) {
                            break;
                        }
                        if (ms.Length + res.Count > MAX_FRAME_BYTES) {
                            overflow = true;
                        } else if (res.Count > 0) {
                            ms.Write(chunk, 0, res.Count);
                        }
                    } while (!res.EndOfMessage);

                    if (res == null || res.MessageType == WebSocketMessageType.Close) break;
                    if (overflow) continue;

                    byte[] payload = ms.ToArray();
                    if (res.MessageType == WebSocketMessageType.Text) {
                        string txt = Encoding.UTF8.GetString(payload);
                        if (txt.IndexOf("release_all", StringComparison.OrdinalIgnoreCase) >= 0) {
                            ReleaseAll();
                        } else if (txt.IndexOf("ping", StringComparison.OrdinalIgnoreCase) >= 0) {
                            lock (_stateLock) { ArmDeadmanLocked(); }
                        }
                        continue;
                    }

                    bool isReleaseAll = (payload.Length == 1 && payload[0] == 0x14);
                    int nowTick = Environment.TickCount;
                    if (unchecked(nowTick - windowStart) >= 1000) {
                        windowStart = nowTick;
                        windowFrames = 0;
                    }
                    if (!isReleaseAll && windowFrames >= MAX_FRAMES_PER_SEC) {
                        continue;
                    }
                    windowFrames++;
                    DispatchBinaryFrame(payload, payload.Length);
                }
            }
        } catch {
            // Client disconnected or session replaced
        } finally {
            ReleaseAll();
            if (ws != null) {
                try {
                    if (ws.State == WebSocketState.Open || ws.State == WebSocketState.CloseReceived) {
                        ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "closed", CancellationToken.None).Wait(400);
                    }
                } catch { }
                try { ws.Dispose(); } catch { }
            }
            lock (_stateLock) {
                if (_activeCts == myCts) _activeCts = null;
            }
            try { myCts.Dispose(); } catch { }
        }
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

function Parse-Num([object]$raw) {
  if ($null -eq $raw) { return $null }
  $s = "$raw".Trim()
  if ($s -match '^0[xX][0-9a-fA-F]+$') { return [Convert]::ToInt32($s, 16) }
  if ($s -match '^\d+$') { return [int]$s }
  return $null
}

function Read-JsonBody($req) {
  if (-not $req.HasEntityBody) { return @{} }
  $reader = New-Object System.IO.StreamReader($req.InputStream, $req.ContentEncoding)
  $text = $reader.ReadToEnd()
  if (-not $text -or -not $text.Trim()) { return @{} }
  return ($text | ConvertFrom-Json)
}

function Write-Json($resp, [int]$status, $obj) {
  try {
    $resp.StatusCode = $status
    $resp.ContentType = "application/json; charset=utf-8"
    $resp.Headers["Cache-Control"] = "no-store"
    $resp.Headers["X-Content-Type-Options"] = "nosniff"
    $bytes = [System.Text.Encoding]::UTF8.GetBytes(($obj | ConvertTo-Json -Compress))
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
  if ($TargetHint) {
    $tokens = @($TargetHint -split '\s+' | Where-Object { $_.Length -ge 3 })
    foreach ($dev in $physical) {
      if ($dev.friendlyName -like "*$TargetHint*" -or $dev.name -like "*$TargetHint*" -or $dev.desc -like "*$TargetHint*") {
        return $dev
      }
    }
    foreach ($tok in $tokens) {
      foreach ($dev in $physical) {
        if ($dev.friendlyName -like "*$tok*") {
          return $dev
        }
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

function Ensure-WindowsReceiverPreset {
  param([string]$OutputFriendlyName = "")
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
  $safeUser = [System.Security.SecurityElement]::Escape($env:COMPUTERNAME)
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
  <ExtraState UseUdpPort="10996" ChangeQualForAll="1" ChangeRecvQualForAll="1" reconnServLoss="1" lastUsername="$safeUser"/>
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
  [System.IO.File]::WriteAllText($presetPath, $setupXml, (New-Object System.Text.UTF8Encoding($false)))

  # Ensure receiver cmd/vbs helper exists based on existing sender cmd (reusing exact server/group/password)
  $senderCmd = Join-Path $PSScriptRoot "run-sonobus-sender.cmd"
  $receiverCmd = Join-Path $PSScriptRoot "run-sonobus-receiver.cmd"
  $receiverVbs = Join-Path $PSScriptRoot "run-sonobus-receiver.vbs"
  if (Test-Path $senderCmd) {
    $raw = Get-Content -Raw -Path $senderCmd
    $cleanRaw = Normalize-SonoBusCmdPassword -Raw $raw
    if ($cleanRaw -ne $raw) {
      [System.IO.File]::WriteAllText($senderCmd, $cleanRaw, (New-Object System.Text.UTF8Encoding($false)))
    }
    $recvRaw = $cleanRaw.Replace("display-audio-sender.sonobus", "display-audio-receiver.sonobus").Replace("sonobus-sender.log", "sonobus-receiver.log")
    [System.IO.File]::WriteAllText($receiverCmd, $recvRaw, (New-Object System.Text.UTF8Encoding($false)))
    $vbs = "Set sh = CreateObject(""WScript.Shell"")`r`nsh.Run """"""$receiverCmd"""""", 0, False`r`n"
    [System.IO.File]::WriteAllText($receiverVbs, $vbs, (New-Object System.Text.UTF8Encoding($false)))
  }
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

function Get-KvmSnapshot {
  $proc = Get-Process -Name "deskflow-core" -ErrorAction SilentlyContinue | Select-Object -First 1
  return @{
    ok        = $true
    running   = ($null -ne $proc)
    pid       = if ($proc) { $proc.Id } else { $null }
    sessionId = if ($proc) { $proc.SessionId } else { $null }
  }
}

$audioRoleFile = Join-Path $PSScriptRoot "audio-role.txt"

function Get-AudioRole {
  if (Test-Path $audioRoleFile) {
    $r = (Get-Content -Raw -Path $audioRoleFile -ErrorAction SilentlyContinue).Trim()
    if ($r -eq "win-to-mac" -or $r -eq "mac-to-win") { return $r }
  }
  return $null
}

function Get-AudioSnapshot {
  $proc = Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue | Select-Object -First 1
  $defId = [PaneDeckWinNative]::GetDefaultRenderId()
  $cableCheck = Find-RenderId -DescMatch "CABLE Input" -NameMatch "VB-Audio Virtual Cable"
  $activeDevs = Get-ActiveRenderDevices
  $defDev = $activeDevs | Where-Object { $_.id -eq $defId } | Select-Object -First 1
  return @{
    ok               = $true
    running          = ($null -ne $proc)
    pid              = if ($proc) { $proc.Id } else { $null }
    sessionId        = if ($proc) { $proc.SessionId } else { $null }
    defaultRenderId  = $defId
    defaultRenderName = if ($defDev) { $defDev.friendlyName } else { "" }
    usingCableInput  = ([bool]$cableCheck -and $defId -eq $cableCheck)
    direction        = if ($proc) { Get-AudioRole } else { $null }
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

$script:cachedMacInventory = $null
$script:cachedMacInventoryAt = [DateTime]::MinValue

function Get-LocalMacInventory([switch]$Force) {
  $now = [DateTime]::UtcNow
  if (-not $Force -and $null -ne $script:cachedMacInventory -and (($now - $script:cachedMacInventoryAt).TotalSeconds -lt 60)) {
    return $script:cachedMacInventory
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
    $script:cachedMacInventory = $list
    $script:cachedMacInventoryAt = $now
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

$blockedCodes = @(4, 5, 6, 8, 10, 176)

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

Write-Host "PaneDeck Peer Relay v3.3.0 listening on port $Port (DDC + Batch VCP + KVM + Audio; token enforced: $([bool]$resolvedToken))"

while ($listener.IsListening) {
  try {
    $ctx = $listener.GetContext()
  } catch [System.Net.HttpListenerException] {
    if (-not $listener.IsListening) { break }
    continue
  } catch {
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
      $provided = $req.Headers["X-Relay-Token"]
      if (-not [PaneDeckWinNative]::ConstantTimeTokenEquals($provided, $resolvedToken)) {
        Write-Json $resp 401 @{ ok = $false; error = "unauthorized" }
        continue
      }
    }

    $method = $req.HttpMethod
    $path = $req.Url.AbsolutePath

    if ($method -eq "GET" -and $path -eq "/health") {
      $caps = @("vcp", "vcp-batch", "kvm", "audio", "audio-bidirectional", "wol", "remote-health")
      if ($AllowPower) { $caps += "power" }
      if ($AllowInput) { $caps += "input" }
      Write-Json $resp 200 @{
        ok           = $true
        host         = $env:COMPUTERNAME
        os           = "windows"
        version      = "3.5.0"
        capabilities = $caps
      }
      continue
    }

    if ($method -eq "GET" -and $path -eq "/remote/health") {
      $caps = @("vcp", "vcp-batch", "kvm", "audio", "audio-bidirectional", "wol", "remote-health")
      $powerCaps = @()
      if ($AllowPower) {
        $caps += "power"
        $powerCaps = @("lock", "sleep", "reboot", "shutdown")
      }
      if ($AllowInput) {
        $caps += "input"
      }
      $openPorts = @(Get-OpenRemotePorts)
      $streamUp = ($openPorts.Count -gt 0) -or [bool]$AllowInput
      $logonUi = Get-Process -Name "LogonUI" -ErrorAction SilentlyContinue | Select-Object -First 1
      Write-Json $resp 200 @{
        ok                = $true
        host              = $env:COMPUTERNAME
        os                = "windows"
        version           = "3.5.0"
        capabilities      = $caps
        macAddresses      = @(Get-LocalMacInventory)
        powerCapabilities = $powerCaps
        inputEnabled      = [bool]$AllowInput
        openRemotePorts   = $openPorts
        remoteReady       = [bool]$streamUp
        lockScreenActive  = ($null -ne $logonUi)
      }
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

    if ($method -eq "POST" -and $path -eq "/wol") {
      $body = Read-JsonBody $req
      $mac = Normalize-ValidWolMac "$($body.mac)"
      if (-not $mac) {
        Write-Json $resp 400 @{ ok = $false; error = "invalid_mac" }
        continue
      }
      $bcast = Normalize-ValidBroadcastIpv4 "$($body.broadcast)"
      if (-not $bcast) {
        Write-Json $resp 400 @{ ok = $false; error = "invalid_broadcast_ip" }
        continue
      }
      $wolPort = if ($null -ne $body.port) { [int]$body.port } else { 9 }
      if ($wolPort -ne 7 -and $wolPort -ne 9) {
        Write-Json $resp 400 @{ ok = $false; error = "invalid_wol_port" }
        continue
      }
      $burst = if ($null -ne $body.burst) { [Math]::Max(1, [Math]::Min(5, [int]$body.burst)) } else { 3 }
      Send-MagicPacketBurst -Mac $mac -BroadcastIp $bcast -WolPort $wolPort -Burst $burst
      Write-Json $resp 200 @{ ok = $true; via = "windows-relay-wol"; mac = $mac; broadcast = $bcast; port = $wolPort; burst = $burst }
      continue
    }

    if ($method -eq "POST" -and $path -eq "/power") {
      if (-not $AllowPower) {
        Write-Json $resp 403 @{ ok = $false; error = "power_disabled" }
        continue
      }
      $body = Read-JsonBody $req
      $act = "$($body.action)".Trim().ToLowerInvariant()
      if ($act -notin @("lock", "sleep", "reboot", "shutdown")) {
        Write-Json $resp 400 @{ ok = $false; error = "invalid_power_action" }
        continue
      }
      $delaySec = if ($null -ne $body.delaySec) { [Math]::Max(0, [Math]::Min(30, [int]$body.delaySec)) } else { 1 }
      Write-Json $resp 200 @{ ok = $true; action = $act; delaySec = $delaySec; scheduled = $true }
      if ($act -eq "lock") {
        if ($delaySec -gt 0) { Start-Sleep -Milliseconds ([Math]::Min(150, $delaySec * 1000)) }
        [void][PaneDeckWinNative]::LockWorkStation()
      } elseif ($act -eq "sleep") {
        Start-Sleep -Milliseconds ([Math]::Max(250, $delaySec * 1000))
        [void][PaneDeckWinNative]::SetSuspendState($false, $false, $false)
      } elseif ($act -eq "reboot") {
        Start-Process -FilePath "shutdown.exe" -ArgumentList @("/r", "/t", "$delaySec") -WindowStyle Hidden
      } elseif ($act -eq "shutdown") {
        Start-Process -FilePath "shutdown.exe" -ArgumentList @("/s", "/t", "$delaySec") -WindowStyle Hidden
      }
      continue
    }

    # ── DDC / VCP ────────────────────────────────────────────────────────────
    if ($method -eq "GET" -and $path -eq "/vcp") {
      $code = Parse-Num $req.QueryString["code"]
      if ($null -eq $code -or $code -lt 0 -or $code -gt 255) {
        Write-Json $resp 400 @{ ok = $false; error = "invalid_code" }
        continue
      }
      [uint32]$cur = 0
      [uint32]$maxv = 0
      [string]$err = ""
      $ok = [PaneDeckWinNative]::GetVcpFirst([byte]$code, [ref]$cur, [ref]$maxv, [ref]$err)
      if ($ok) {
        Write-Json $resp 200 @{ ok = $true; code = $code; current = $cur; max = $maxv }
      } else {
        Write-Json $resp 502 @{ ok = $false; error = $err }
      }
      continue
    }

    if ($method -eq "GET" -and $path -eq "/vcp/batch") {
      $codesRaw = $req.QueryString["codes"]
      if (-not $codesRaw) {
        Write-Json $resp 400 @{ ok = $false; error = "missing_codes" }
        continue
      }
      $tokens = @($codesRaw -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_.Length -gt 0 })
      if ($tokens.Count -eq 0 -or $tokens.Count -gt 16) {
        Write-Json $resp 400 @{ ok = $false; error = "invalid_codes" }
        continue
      }
      $values = @{}
      $seen = @{}
      $okCount = 0
      $lastErr = ""
      foreach ($tok in $tokens) {
        $code = Parse-Num $tok
        if ($null -eq $code -or $code -lt 0 -or $code -gt 255) { continue }
        $hexKey = "0x" + ([int]$code).ToString("X2")
        if ($seen.ContainsKey($hexKey)) { continue }
        $seen[$hexKey] = $true
        [uint32]$cur = 0
        [uint32]$maxv = 0
        [string]$err = ""
        $ok = [PaneDeckWinNative]::GetVcpFirst([byte]$code, [ref]$cur, [ref]$maxv, [ref]$err)
        if ($ok) {
          $values[$hexKey] = @{ ok = $true; code = $code; current = $cur; max = $maxv }
          $okCount++
        } else {
          $lastErr = $err
        }
      }
      if ($seen.Count -eq 0) {
        Write-Json $resp 400 @{ ok = $false; error = "invalid_codes" }
      } elseif ($okCount -gt 0) {
        Write-Json $resp 200 @{ ok = $true; count = $okCount; values = $values }
      } else {
        Write-Json $resp 502 @{ ok = $false; count = 0; values = $values; error = $(if ($lastErr) { $lastErr } else { "vcp_batch_failed" }) }
      }
      continue
    }

    if ($method -eq "POST" -and $path -eq "/vcp") {
      $body = Read-JsonBody $req
      $code = Parse-Num $body.code
      $val = Parse-Num $body.value
      if ($null -eq $code -or $code -lt 0 -or $code -gt 255 -or $null -eq $val -or $val -lt 0 -or $val -gt 65535) {
        Write-Json $resp 400 @{ ok = $false; error = "invalid_code_or_value" }
        continue
      }
      if ($blockedCodes -contains $code) {
        Write-Json $resp 400 @{ ok = $false; error = "blocked_reset_vcp" }
        continue
      }
      [int]$cnt = 0
      [string]$err = ""
      $ok = [PaneDeckWinNative]::SetVcpAll([byte]$code, [uint32]$val, [ref]$cnt, [ref]$err)
      if ($ok) {
        Write-Json $resp 200 @{ ok = $true; code = $code; written = $val; monitors = $cnt }
      } else {
        Write-Json $resp 502 @{ ok = $false; error = $err }
      }
      continue
    }

    # ── DESKFLOW KVM CLIENT CONTROL ──────────────────────────────────────────
    if ($method -eq "GET" -and $path -eq "/kvm/status") {
      Write-Json $resp 200 (Get-KvmSnapshot)
      continue
    }

    if ($method -eq "POST" -and $path -eq "/kvm/start") {
      $body = Read-JsonBody $req
      $forceRestart = [bool]$body.force
      $existing = Get-Process -Name "deskflow-core" -ErrorAction SilentlyContinue | Select-Object -First 1
      $alreadyRunning = ($null -ne $existing) -and (-not $forceRestart)
      if (-not $alreadyRunning) {
        if ($existing) {
          Get-Process -Name "deskflow-core" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
          Stop-ScheduledTask -TaskName $DeskflowTaskName -ErrorAction SilentlyContinue
          $stoppedOld = $false
          for ($i = 0; $i -lt 8; $i++) {
            Start-Sleep -Milliseconds 80
            if (-not (Get-Process -Name "deskflow-core" -ErrorAction SilentlyContinue)) {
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
            continue
          }
        }
        Start-ScheduledTask -TaskName $DeskflowTaskName
        for ($i = 0; $i -lt 12; $i++) {
          Start-Sleep -Milliseconds 100
          if (Get-Process -Name "deskflow-core" -ErrorAction SilentlyContinue) { break }
        }
      }
      $snap = Get-KvmSnapshot
      $snap.action = "start"
      $snap.alreadyRunning = $alreadyRunning
      $snap.restarted = [bool]($forceRestart -and $null -ne $existing)
      Write-Json $resp 200 $snap
      continue
    }

    if ($method -eq "POST" -and $path -eq "/kvm/stop") {
      $existing = Get-Process -Name "deskflow-core" -ErrorAction SilentlyContinue
      $alreadyStopped = ($null -eq $existing)
      if (-not $alreadyStopped) {
        $existing | Stop-Process -Force -ErrorAction SilentlyContinue
      }
      Stop-ScheduledTask -TaskName $DeskflowTaskName -ErrorAction SilentlyContinue
      if (-not $alreadyStopped) {
        for ($i = 0; $i -lt 8; $i++) {
          Start-Sleep -Milliseconds 80
          if (-not (Get-Process -Name "deskflow-core" -ErrorAction SilentlyContinue)) { break }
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
      continue
    }

    # ── 48 kHz AUDIO SENDER & COREAUDIO ROUTING ──────────────────────────────
    if ($method -eq "GET" -and $path -eq "/audio/status") {
      Write-Json $resp 200 (Get-AudioSnapshot)
      continue
    }

    if ($method -eq "POST" -and $path -eq "/audio/start") {
      $body = Read-JsonBody $req
      $forceRestart = [bool]$body.force
      $direction = if ($body.direction -and "$($body.direction)".Trim() -eq "mac-to-win") { "mac-to-win" } else { "win-to-mac" }
      $targetDevice = if ($body.targetDevice) { "$($body.targetDevice)".Trim() } else { "" }
      $prevRole = Get-AudioRole
      if ($prevRole -and $prevRole -ne $direction) {
        $forceRestart = $true
      }

      if ($direction -eq "mac-to-win") {
        # Wait briefly for USB-migrated audio interface (matching targetDevice or USB Audio DAC) to enumerate
        $chosen = $null
        for ($i = 0; $i -lt 6; $i++) {
          $cand = Find-PreferredPlaybackRender -TargetHint $targetDevice
          if ($cand -and ($cand.friendlyName -like "*USB Audio*" -or $cand.friendlyName -like "*USB DAC*" -or ($targetDevice -and $cand.friendlyName -like "*$targetDevice*"))) {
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
        Ensure-WindowsReceiverPreset -OutputFriendlyName $outFriendly | Out-Null
        [System.IO.File]::WriteAllText($audioRoleFile, "mac-to-win`n", (New-Object System.Text.UTF8Encoding($false)))

        $existing = Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue
        $alreadyRunning = ($null -ne $existing) -and (-not $forceRestart)
        if (-not $alreadyRunning) {
          if ($existing) {
            $existing | Stop-Process -Force -ErrorAction SilentlyContinue
            Stop-ScheduledTask -TaskName $AudioTaskName -ErrorAction SilentlyContinue
            Stop-ScheduledTask -TaskName $AudioReceiverTaskName -ErrorAction SilentlyContinue
            $stoppedOld = $false
            for ($i = 0; $i -lt 8; $i++) {
              Start-Sleep -Milliseconds 80
              if (-not (Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue)) {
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
              continue
            }
          } else {
            Stop-ScheduledTask -TaskName $AudioTaskName -ErrorAction SilentlyContinue
          }
          $recvTask = Get-ScheduledTask -TaskName $AudioReceiverTaskName -ErrorAction SilentlyContinue
          if ($recvTask) {
            Start-ScheduledTask -TaskName $AudioReceiverTaskName
          } else {
            $recvVbs = Join-Path $PSScriptRoot "run-sonobus-receiver.vbs"
            if (Test-Path $recvVbs) {
              Start-Process -FilePath "wscript.exe" -ArgumentList "`"$recvVbs`"" -WindowStyle Hidden
            }
          }
          for ($i = 0; $i -lt 12; $i++) {
            Start-Sleep -Milliseconds 100
            if (Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue) { break }
          }
        }
        $snap = Get-AudioSnapshot
        $snap.action = "start"
        $snap.direction = "mac-to-win"
        $snap.outputDeviceName = $outFriendly
        $snap.alreadyRunning = $alreadyRunning
        Write-Json $resp 200 $snap
        continue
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
      $senderCmdPath = Join-Path $PSScriptRoot "run-sonobus-sender.cmd"
      if (Test-Path $senderCmdPath) {
        $rawSender = Get-Content -Raw -Path $senderCmdPath
        $cleanSender = Normalize-SonoBusCmdPassword -Raw $rawSender
        if ($cleanSender -ne $rawSender) {
          [System.IO.File]::WriteAllText($senderCmdPath, $cleanSender, (New-Object System.Text.UTF8Encoding($false)))
          $forceRestart = $true
        }
      }
      [System.IO.File]::WriteAllText($audioRoleFile, "win-to-mac`n", (New-Object System.Text.UTF8Encoding($false)))
      $existing = Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue
      $alreadyRunning = ($null -ne $existing) -and (-not $forceRestart)
      if (-not $alreadyRunning) {
        if ($existing) {
          $existing | Stop-Process -Force -ErrorAction SilentlyContinue
          Stop-ScheduledTask -TaskName $AudioTaskName -ErrorAction SilentlyContinue
          Stop-ScheduledTask -TaskName $AudioReceiverTaskName -ErrorAction SilentlyContinue
          $stoppedOld = $false
          for ($i = 0; $i -lt 8; $i++) {
            Start-Sleep -Milliseconds 80
            if (-not (Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue)) {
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
            continue
          }
        } else {
          Stop-ScheduledTask -TaskName $AudioReceiverTaskName -ErrorAction SilentlyContinue
        }
        Start-ScheduledTask -TaskName $AudioTaskName
        for ($i = 0; $i -lt 12; $i++) {
          Start-Sleep -Milliseconds 100
          if (Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue) { break }
        }
      }
      $snap = Get-AudioSnapshot
      $snap.action = "start"
      $snap.direction = "win-to-mac"
      $snap.alreadyRunning = $alreadyRunning
      Write-Json $resp 200 $snap
      continue
    }

    if ($method -eq "POST" -and $path -eq "/audio/stop") {
      $body = Read-JsonBody $req
      $keepCable = [bool]$body.keepCable
      $targetDevice = if ($body.targetDevice) { "$($body.targetDevice)".Trim() } else { "" }
      $existing = Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue
      $alreadyStopped = ($null -eq $existing)
      if (-not $alreadyStopped) {
        $existing | Stop-Process -Force -ErrorAction SilentlyContinue
      }
      Stop-ScheduledTask -TaskName $AudioTaskName -ErrorAction SilentlyContinue
      Stop-ScheduledTask -TaskName $AudioReceiverTaskName -ErrorAction SilentlyContinue
      if (-not $alreadyStopped) {
        for ($i = 0; $i -lt 8; $i++) {
          Start-Sleep -Milliseconds 80
          if (-not (Get-Process -Name "SonoBus" -ErrorAction SilentlyContinue)) { break }
        }
      }
      if (Test-Path $audioRoleFile) {
        Remove-Item -Path $audioRoleFile -Force -ErrorAction SilentlyContinue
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
      continue
    }

    Write-Json $resp 404 @{ ok = $false; error = "not_found" }
  } catch {
    try {
      Write-Json $resp 500 @{ ok = $false; error = $_.Exception.Message }
    } catch {
      try { $resp.Abort() } catch {}
    }
  }
}
