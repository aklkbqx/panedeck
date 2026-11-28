//! Native Windows display transport: dxva2.dll VCP, Registry EDID, GDI gamma ramp, and wake assertion.

use std::ffi::c_void;
use std::ptr;
use std::sync::{Mutex, OnceLock};

use super::{parse_service_flag, parse_str_flag, SAFE_SNAPSHOT_VCP, STATUS_FAST_VCP, STATUS_FULL_VCP};
use crate::edid::{derive_aspect_ratio, parse_edid, EdidInfo};
use crate::{hex_byte, is_hard_blocked, json_escape, parse_vcp_code, parse_vcp_u16};

type Handle = *mut c_void;
type Hmonitor = *mut c_void;
type Hdc = *mut c_void;
type Hkey = *mut c_void;

const MONITORINFOF_PRIMARY: u32 = 1;
const CCHDEVICENAME: usize = 32;
const ENUM_CURRENT_SETTINGS: u32 = 0xFFFF_FFFF;
const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;
const ES_DISPLAY_REQUIRED: u32 = 0x0000_0002;
const HKEY_LOCAL_MACHINE: Hkey = (-2147483646i32) as isize as Hkey;
const KEY_READ: u32 = 0x20019;
const REG_BINARY: u32 = 3;
const ERROR_SUCCESS: i32 = 0;
const EDD_GET_DEVICE_INTERFACE_NAME: u32 = 0x0000_0001;

#[repr(C)]
#[allow(non_snake_case)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[repr(C)]
#[allow(non_snake_case)]
struct MonitorInfoExW {
    cbSize: u32,
    rcMonitor: Rect,
    rcWork: Rect,
    dwFlags: u32,
    szDevice: [u16; CCHDEVICENAME],
}

#[repr(C)]
#[derive(Clone, Copy)]
#[allow(non_snake_case)]
struct PhysicalMonitor {
    hPhysicalMonitor: Handle,
    szPhysicalMonitorDescription: [u16; 128],
}

#[repr(C)]
#[allow(non_snake_case)]
struct DisplayDeviceW {
    cb: u32,
    DeviceName: [u16; 32],
    DeviceString: [u16; 128],
    StateFlags: u32,
    DeviceID: [u16; 128],
    DeviceKey: [u16; 128],
}

#[repr(C)]
#[allow(non_snake_case)]
struct DevModeW {
    dmDeviceName: [u16; 32],
    dmSpecVersion: u16,
    dmDriverVersion: u16,
    dmSize: u16,
    dmDriverExtra: u16,
    dmFields: u32,
    _union: [u8; 16],
    dmColor: i16,
    dmDuplex: i16,
    dmYResolution: i16,
    dmTTOption: i16,
    dmCollate: i16,
    dmFormName: [u16; 32],
    dmLogPixels: u16,
    dmBitsPerPel: u32,
    dmPelsWidth: u32,
    dmPelsHeight: u32,
    dmDisplayFlags: u32,
    dmDisplayFrequency: u32,
    _tail: [u32; 8],
}

#[link(name = "user32")]
extern "system" {
    fn EnumDisplayMonitors(
        hdc: Hdc,
        lprc_clip: *const Rect,
        lpfn_enum: extern "system" fn(Hmonitor, Hdc, *mut Rect, isize) -> i32,
        dw_data: isize,
    ) -> i32;
    fn GetMonitorInfoW(h_monitor: Hmonitor, lpmi: *mut MonitorInfoExW) -> i32;
    fn EnumDisplayDevicesW(
        lp_device: *const u16,
        i_dev_num: u32,
        lp_display_device: *mut DisplayDeviceW,
        dw_flags: u32,
    ) -> i32;
    fn EnumDisplaySettingsW(
        lpsz_device_name: *const u16,
        i_mode_num: u32,
        lp_dev_mode: *mut DevModeW,
    ) -> i32;
}

#[link(name = "dxva2")]
extern "system" {
    fn GetNumberOfPhysicalMonitorsFromHMONITOR(h_monitor: Hmonitor, count: *mut u32) -> i32;
    fn GetPhysicalMonitorsFromHMONITOR(
        h_monitor: Hmonitor,
        array_size: u32,
        array: *mut PhysicalMonitor,
    ) -> i32;
    fn DestroyPhysicalMonitors(array_size: u32, array: *const PhysicalMonitor) -> i32;
    fn GetVCPFeatureAndVCPFeatureReply(
        h_monitor: Handle,
        b_vcp_code: u8,
        pvct: *mut u32,
        pdw_current: *mut u32,
        pdw_max: *mut u32,
    ) -> i32;
    fn SetVCPFeature(h_monitor: Handle, b_vcp_code: u8, dw_new_value: u32) -> i32;
    fn GetCapabilitiesStringLength(h_monitor: Handle, pdw_len: *mut u32) -> i32;
    fn CapabilitiesRequestAndCapabilitiesReply(
        h_monitor: Handle,
        psz_ascii_caps: *mut u8,
        dw_string_length: u32,
    ) -> i32;
}

#[link(name = "gdi32")]
extern "system" {
    fn CreateDCW(
        pwsz_driver: *const u16,
        pwsz_device: *const u16,
        psz_port: *const u16,
        pdm: *const c_void,
    ) -> Hdc;
    fn DeleteDC(hdc: Hdc) -> i32;
    fn SetDeviceGammaRamp(hdc: Hdc, lp_ramp: *const u16) -> i32;
}

#[link(name = "advapi32")]
extern "system" {
    fn RegOpenKeyExW(
        h_key: Hkey,
        lp_sub_key: *const u16,
        ul_options: u32,
        sam_desired: u32,
        phk_result: *mut Hkey,
    ) -> i32;
    fn RegQueryValueExW(
        h_key: Hkey,
        lp_value_name: *const u16,
        lp_reserved: *mut u32,
        lp_type: *mut u32,
        lp_data: *mut u8,
        lpcb_data: *mut u32,
    ) -> i32;
    fn RegCloseKey(h_key: Hkey) -> i32;
}

#[link(name = "kernel32")]
extern "system" {
    fn SetThreadExecutionState(es_flags: u32) -> u32;
}

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn from_wide(slice: &[u16]) -> String {
    let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
    String::from_utf16_lossy(&slice[..end]).trim().to_string()
}

fn gamma_map() -> &'static Mutex<Vec<(String, i32)>> {
    static MAP: OnceLock<Mutex<Vec<(String, i32)>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(Vec::new()))
}

pub fn parse_windows_display_interface_id(device_id: &str) -> Option<(String, String)> {
    let trimmed = device_id.trim();
    if trimmed.contains('#') {
        let parts: Vec<&str> = trimmed.split('#').collect();
        if parts.len() >= 3 && !parts[1].is_empty() && !parts[2].is_empty() {
            return Some((parts[1].to_string(), parts[2].to_string()));
        }
    }
    let parts: Vec<&str> = trimmed.split('\\').collect();
    if parts.len() >= 3 && !parts[1].is_empty() && !parts[2].is_empty() {
        let inst = if parts.len() >= 4 {
            parts[2..].join("\\")
        } else {
            parts[2].to_string()
        };
        return Some((parts[1].to_string(), inst));
    }
    None
}

fn read_edid_from_device_id(device_id: &str) -> Option<EdidInfo> {
    let (model, inst) = parse_windows_display_interface_id(device_id)?;
    let key_path = format!(
        "SYSTEM\\CurrentControlSet\\Enum\\DISPLAY\\{model}\\{inst}\\Device Parameters"
    );
    let key_w = to_wide(&key_path);
    let mut hkey: Hkey = ptr::null_mut();
    if unsafe { RegOpenKeyExW(HKEY_LOCAL_MACHINE, key_w.as_ptr(), 0, KEY_READ, &mut hkey) }
        != ERROR_SUCCESS
        || hkey.is_null()
    {
        return None;
    }
    let val_w = to_wide("EDID");
    let mut reg_type = REG_BINARY;
    let mut buf = [0u8; 256];
    let mut len = buf.len() as u32;
    let rc = unsafe {
        RegQueryValueExW(
            hkey,
            val_w.as_ptr(),
            ptr::null_mut(),
            &mut reg_type,
            buf.as_mut_ptr(),
            &mut len,
        )
    };
    unsafe { RegCloseKey(hkey) };
    if rc == ERROR_SUCCESS && len >= 128 {
        parse_edid(&buf[..len as usize])
    } else {
        None
    }
}

struct WinMonitorEntry {
    index: usize,
    device_name: String,
    friendly_name: String,
    is_main: bool,
    width: u32,
    height: u32,
    refresh_hz: u32,
    edid: Option<EdidInfo>,
    hmonitor: Hmonitor,
}

extern "system" fn collect_hmon_cb(
    hmon: Hmonitor,
    _hdc: Hdc,
    _rect: *mut Rect,
    data: isize,
) -> i32 {
    let list = unsafe { &mut *(data as *mut Vec<Hmonitor>) };
    list.push(hmon);
    1
}

fn enumerate_windows_monitors() -> Vec<WinMonitorEntry> {
    let mut hmons: Vec<Hmonitor> = Vec::new();
    unsafe {
        EnumDisplayMonitors(
            ptr::null_mut(),
            ptr::null(),
            collect_hmon_cb,
            &mut hmons as *mut Vec<Hmonitor> as isize,
        );
    }

    let mut out = Vec::new();
    for (idx, hmon) in hmons.into_iter().enumerate() {
        let mut mi: MonitorInfoExW = unsafe { std::mem::zeroed() };
        mi.cbSize = std::mem::size_of::<MonitorInfoExW>() as u32;
        if unsafe { GetMonitorInfoW(hmon, &mut mi) } == 0 {
            continue;
        }
        let dev_name = from_wide(&mi.szDevice);
        let is_main = (mi.dwFlags & MONITORINFOF_PRIMARY) != 0;

        let mut dm: DevModeW = unsafe { std::mem::zeroed() };
        dm.dmSize = std::mem::size_of::<DevModeW>() as u16;
        let (width, height, refresh_hz) = if unsafe {
            EnumDisplaySettingsW(mi.szDevice.as_ptr(), ENUM_CURRENT_SETTINGS, &mut dm)
        } != 0
        {
            (dm.dmPelsWidth, dm.dmPelsHeight, dm.dmDisplayFrequency)
        } else {
            (
                (mi.rcMonitor.right - mi.rcMonitor.left).max(0) as u32,
                (mi.rcMonitor.bottom - mi.rcMonitor.top).max(0) as u32,
                60,
            )
        };

        let mut dd: DisplayDeviceW = unsafe { std::mem::zeroed() };
        dd.cb = std::mem::size_of::<DisplayDeviceW>() as u32;
        let mut edid = None;
        let mut friendly_name = String::new();
        if unsafe {
            EnumDisplayDevicesW(
                mi.szDevice.as_ptr(),
                0,
                &mut dd,
                EDD_GET_DEVICE_INTERFACE_NAME,
            )
        } != 0
        {
            let dev_id = from_wide(&dd.DeviceID);
            edid = read_edid_from_device_id(&dev_id);
            friendly_name = edid
                .as_ref()
                .and_then(|e| e.name.clone())
                .unwrap_or_else(|| from_wide(&dd.DeviceString));
        }
        if edid.is_none() || friendly_name.is_empty() {
            let mut dd_legacy: DisplayDeviceW = unsafe { std::mem::zeroed() };
            dd_legacy.cb = std::mem::size_of::<DisplayDeviceW>() as u32;
            if unsafe { EnumDisplayDevicesW(mi.szDevice.as_ptr(), 0, &mut dd_legacy, 0) } != 0 {
                if edid.is_none() {
                    let legacy_id = from_wide(&dd_legacy.DeviceID);
                    edid = read_edid_from_device_id(&legacy_id);
                }
                if friendly_name.is_empty() {
                    friendly_name = edid
                        .as_ref()
                        .and_then(|e| e.name.clone())
                        .unwrap_or_else(|| from_wide(&dd_legacy.DeviceString));
                }
            }
        }

        if friendly_name.is_empty() || friendly_name == "Generic PnP Monitor" {
            if let Some(ref e) = edid {
                friendly_name = e
                    .name
                    .clone()
                    .unwrap_or_else(|| format!("{} {:04X}", e.pnp_id, e.product_code));
            } else {
                friendly_name = format!("Display {}", idx + 1);
            }
        }

        out.push(WinMonitorEntry {
            index: idx,
            device_name: dev_name,
            friendly_name,
            is_main,
            width,
            height,
            refresh_hz,
            edid,
            hmonitor: hmon,
        });
    }
    out
}

struct PhysicalGuard(Vec<PhysicalMonitor>);

impl PhysicalGuard {
    fn open_for_hmonitor(hmon: Hmonitor) -> Option<Self> {
        let mut count: u32 = 0;
        if unsafe { GetNumberOfPhysicalMonitorsFromHMONITOR(hmon, &mut count) } == 0 || count == 0 {
            return None;
        }
        let mut vec = vec![unsafe { std::mem::zeroed::<PhysicalMonitor>() }; count as usize];
        if unsafe { GetPhysicalMonitorsFromHMONITOR(hmon, count, vec.as_mut_ptr()) } == 0 {
            return None;
        }
        Some(Self(vec))
    }
}

impl Drop for PhysicalGuard {
    fn drop(&mut self) {
        if !self.0.is_empty() {
            unsafe {
                DestroyPhysicalMonitors(self.0.len() as u32, self.0.as_ptr());
            }
        }
    }
}

fn read_vcp(handle: Handle, code: u8) -> Option<(u32, u32, u32)> {
    let mut vtype: u32 = 0;
    let mut cur: u32 = 0;
    let mut maxv: u32 = 0;
    if unsafe { GetVCPFeatureAndVCPFeatureReply(handle, code, &mut vtype, &mut cur, &mut maxv) }
        != 0
    {
        Some((cur, maxv, vtype))
    } else {
        None
    }
}

fn open_target_physical(
    monitors: &[WinMonitorEntry],
    req_service: Option<usize>,
) -> Option<(usize, PhysicalGuard)> {
    if let Some(idx) = req_service {
        let m = monitors.get(idx)?;
        let g = PhysicalGuard::open_for_hmonitor(m.hmonitor)?;
        if !g.0.is_empty() {
            return Some((idx, g));
        }
        return None;
    }
    for (idx, m) in monitors.iter().enumerate() {
        if let Some(g) = PhysicalGuard::open_for_hmonitor(m.hmonitor) {
            if let Some(pm) = g.0.first() {
                if read_vcp(pm.hPhysicalMonitor, 0x60).is_some()
                    || read_vcp(pm.hPhysicalMonitor, 0x10).is_some()
                {
                    return Some((idx, g));
                }
            }
        }
    }
    for (idx, m) in monitors.iter().enumerate() {
        if let Some(g) = PhysicalGuard::open_for_hmonitor(m.hmonitor) {
            if !g.0.is_empty() {
                return Some((idx, g));
            }
        }
    }
    None
}

fn handle_gamma(args: &[String]) -> String {
    let monitors = enumerate_windows_monitors();
    let display_arg = parse_str_flag(args, "--display");
    let target_idx = display_arg
        .and_then(|s| s.strip_prefix("win-"))
        .and_then(|n| n.parse::<usize>().ok())
        .or_else(|| monitors.iter().position(|m| m.is_main))
        .unwrap_or(0);
    let dev_name = monitors
        .get(target_idx)
        .map(|m| m.device_name.as_str())
        .unwrap_or("\\\\.\\DISPLAY1");
    let id_str = format!("win-{target_idx}");

    if args.first().map(|s| s.as_str()) == Some("gamma-get") {
        let pct = gamma_map()
            .lock()
            .ok()
            .and_then(|m| m.iter().find(|(k, _)| k == &id_str).map(|(_, v)| *v))
            .unwrap_or(100);
        return format!(
            "{{\"ok\":true,\"displayId\":{},\"brightness\":{},\"transport\":\"software-gamma\"}}",
            json_escape(&id_str),
            pct
        );
    }

    let Some(pct) = args.get(1).and_then(|s| s.parse::<i32>().ok()) else {
        return "{\"ok\":false,\"error\":\"missing_brightness\"}".to_string();
    };
    let clamped = pct.clamp(0, 100);
    let scale = 0.15f64 + 0.85f64 * (clamped as f64 / 100.0);
    let mut ramp = [0u16; 256 * 3];
    for i in 0..256 {
        let val = ((i as f64 / 255.0) * 65535.0 * scale).round().clamp(0.0, 65535.0) as u16;
        ramp[i] = val;
        ramp[256 + i] = val;
        ramp[512 + i] = val;
    }

    let driver_w = to_wide("DISPLAY");
    let dev_w = to_wide(dev_name);
    let hdc = unsafe { CreateDCW(driver_w.as_ptr(), dev_w.as_ptr(), ptr::null(), ptr::null()) };
    if hdc.is_null() {
        return "{\"ok\":false,\"error\":\"gdi_createdc_failed\"}".to_string();
    }
    let ok = unsafe { SetDeviceGammaRamp(hdc, ramp.as_ptr()) } != 0;
    unsafe { DeleteDC(hdc) };
    if !ok {
        return "{\"ok\":false,\"error\":\"gdi_gamma_failed\"}".to_string();
    }
    if let Ok(mut map) = gamma_map().lock() {
        if let Some(entry) = map.iter_mut().find(|(k, _)| k == &id_str) {
            entry.1 = clamped;
        } else {
            map.push((id_str.clone(), clamped));
        }
    }
    format!(
        "{{\"ok\":true,\"displayId\":{},\"brightness\":{},\"transport\":\"software-gamma\"}}",
        json_escape(&id_str),
        clamped
    )
}

pub fn dispatch(args: &[String]) -> String {
    let cmd = args.first().map(|s| s.as_str()).unwrap_or("");
    let no_ddc_probe = args.iter().any(|a| a == "--no-ddc-probe" || a == "--fast");
    if cmd == "wake" {
        unsafe { SetThreadExecutionState(ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED) };
        return "{\"ok\":true,\"via\":\"windows-exec-state\"}".to_string();
    }
    if cmd == "gamma-set" || cmd == "gamma-get" {
        return handle_gamma(args);
    }

    let monitors = enumerate_windows_monitors();

    if cmd == "displays" {
        let mut items = Vec::new();
        for m in &monitors {
            let pnp = m.edid.as_ref().map(|e| e.pnp_id.clone()).unwrap_or_default();
            let model_hex = m
                .edid
                .as_ref()
                .map(|e| format!("0x{:04X}", e.product_code))
                .unwrap_or_else(|| "0x0000".to_string());
            let mut ddc_ok = false;
            if !no_ddc_probe {
                if let Some(g) = PhysicalGuard::open_for_hmonitor(m.hmonitor) {
                    if let Some(pm) = g.0.first() {
                        ddc_ok = read_vcp(pm.hPhysicalMonitor, 0x10).is_some()
                            || read_vcp(pm.hPhysicalMonitor, 0x60).is_some();
                    }
                }
            }
            let aspect = derive_aspect_ratio(m.width, m.height);
            let id = format!("win-{}", m.index);
            items.push(format!(
                "{{\"id\":{},\"index\":{},\"serviceIndex\":{},\"name\":{},\"edidPnp\":{},\"modelHex\":{},\"pixelWidth\":{},\"pixelHeight\":{},\"refreshHz\":{},\"aspectRatio\":{},\"builtin\":false,\"isMain\":{},\"asleep\":false,\"mirrored\":false,\"ddcSupported\":{},\"transport\":{}}}",
                json_escape(&id),
                m.index,
                m.index,
                json_escape(&m.friendly_name),
                json_escape(&pnp),
                json_escape(&model_hex),
                m.width,
                m.height,
                m.refresh_hz,
                json_escape(aspect),
                m.is_main,
                ddc_ok,
                json_escape(if ddc_ok { "windows-dxva2" } else { "software-gamma" })
            ));
        }
        return format!("{{\"ok\":true,\"displays\":[{}]}}", items.join(","));
    }

    if cmd == "display" {
        let primary = monitors
            .iter()
            .find(|m| m.is_main)
            .or_else(|| monitors.first());
        let Some(m) = primary else {
            return "{\"ok\":true,\"asleep\":true,\"physicalCount\":0,\"mirrored\":false,\"ghostExtendedRisk\":false}".to_string();
        };
        let pnp = m.edid.as_ref().map(|e| e.pnp_id.as_str()).unwrap_or("");
        let model_hex = m
            .edid
            .as_ref()
            .map(|e| format!("0x{:04X}", e.product_code))
            .unwrap_or_else(|| "0x0000".to_string());
        return format!(
            "{{\"ok\":true,\"name\":{},\"pixelWidth\":{},\"pixelHeight\":{},\"refreshHz\":{},\"asleep\":false,\"physicalCount\":{},\"mirrored\":false,\"ghostExtendedRisk\":false,\"edidPnp\":{},\"modelHex\":{}}}",
            json_escape(&m.friendly_name),
            m.width,
            m.height,
            m.refresh_hz,
            monitors.len(),
            json_escape(pnp),
            json_escape(&model_hex)
        );
    }

    if cmd == "list" {
        let mut eps = Vec::new();
        for m in &monitors {
            let mut responsive = false;
            let mut bright = 0u32;
            let mut input_val = 0u32;
            if let Some(g) = PhysicalGuard::open_for_hmonitor(m.hmonitor) {
                if let Some(pm) = g.0.first() {
                    if let Some((b, _, _)) = read_vcp(pm.hPhysicalMonitor, 0x10) {
                        responsive = true;
                        bright = b;
                        if let Some((iv, _, _)) = read_vcp(pm.hPhysicalMonitor, 0x60) {
                            input_val = iv;
                        }
                    }
                }
            }
            eps.push(format!(
                "{{\"index\":{},\"location\":{},\"responsive\":{},\"brightness\":{},\"input\":{}}}",
                m.index,
                json_escape(&m.friendly_name),
                responsive,
                bright,
                input_val
            ));
        }
        return format!("{{\"ok\":true,\"endpoints\":[{}]}}", eps.join(","));
    }

    let req_idx = parse_service_flag(args);
    let Some((resolved_idx, guard)) = open_target_physical(&monitors, req_idx) else {
        return "{\"ok\":false,\"error\":\"No responsive external DDC endpoint available\"}"
            .to_string();
    };
    let handle = guard.0[0].hPhysicalMonitor;

    match cmd {
        "status" | "safe-snapshot" => {
            let codes = if cmd == "safe-snapshot" {
                SAFE_SNAPSHOT_VCP
            } else if args.iter().any(|a| a == "--fast") {
                STATUS_FAST_VCP
            } else {
                STATUS_FULL_VCP
            };
            let mut entries = Vec::new();
            for &c in codes {
                if is_hard_blocked(c) {
                    continue;
                }
                if let Some((cur, maxv, vtype)) = read_vcp(handle, c) {
                    entries.push(format!(
                        "{}:{{\"code\":{},\"current\":{},\"max\":{},\"type\":{}}}",
                        json_escape(&hex_byte(c)),
                        c,
                        cur,
                        maxv,
                        vtype
                    ));
                }
            }
            let responsive = !entries.is_empty();
            format!(
                "{{\"ok\":true,\"serviceIndex\":{},\"transport\":\"windows-dxva2\",\"responsive\":{},\"values\":{{{}}}}}",
                resolved_idx,
                responsive,
                entries.join(",")
            )
        }
        "get" => {
            let Some(code) = args.get(1).and_then(|s| parse_vcp_code(s)) else {
                return "{\"ok\":false,\"error\":\"invalid_vcp_code\"}".to_string();
            };
            if let Some((cur, maxv, vtype)) = read_vcp(handle, code) {
                format!(
                    "{{\"ok\":true,\"serviceIndex\":{},\"vcp\":{},\"code\":{},\"current\":{},\"max\":{},\"type\":{}}}",
                    resolved_idx,
                    json_escape(&hex_byte(code)),
                    code,
                    cur,
                    maxv,
                    vtype
                )
            } else {
                format!(
                    "{{\"ok\":false,\"serviceIndex\":{},\"vcp\":{},\"error\":\"no_response\"}}",
                    resolved_idx,
                    json_escape(&hex_byte(code))
                )
            }
        }
        "set" => {
            let Some(code) = args.get(1).and_then(|s| parse_vcp_code(s)) else {
                return "{\"ok\":false,\"error\":\"invalid_vcp_code\"}".to_string();
            };
            if is_hard_blocked(code) {
                return format!(
                    "{{\"ok\":false,\"error\":\"blocked_factory_reset_vcp\",\"code\":{}}}",
                    json_escape(&hex_byte(code))
                );
            }
            let Some(val) = args.get(2).and_then(|s| parse_vcp_u16(s)) else {
                return "{\"ok\":false,\"error\":\"invalid_vcp_value\"}".to_string();
            };
            if unsafe { SetVCPFeature(handle, code, val as u32) } == 0 {
                return format!(
                    "{{\"ok\":false,\"serviceIndex\":{},\"vcp\":{},\"error\":\"write_failed\"}}",
                    resolved_idx,
                    json_escape(&hex_byte(code))
                );
            }
            let (verified, cur, maxv) = if code != 0xD6 && code != 0x60 {
                std::thread::sleep(std::time::Duration::from_millis(40));
                read_vcp(handle, code)
                    .map(|(c, m, _)| (true, c, m))
                    .unwrap_or((false, val as u32, 0))
            } else {
                (false, val as u32, 0)
            };
            format!(
                "{{\"ok\":true,\"serviceIndex\":{},\"vcp\":{},\"written\":{},\"verified\":{},\"current\":{},\"max\":{}}}",
                resolved_idx,
                json_escape(&hex_byte(code)),
                val,
                verified,
                cur,
                maxv
            )
        }
        "caps" => {
            let mut len: u32 = 0;
            if unsafe { GetCapabilitiesStringLength(handle, &mut len) } == 0 || len == 0 {
                return format!(
                    "{{\"ok\":false,\"serviceIndex\":{},\"length\":0,\"capabilities\":\"\"}}",
                    resolved_idx
                );
            }
            let mut buf = vec![0u8; len as usize + 1];
            if unsafe { CapabilitiesRequestAndCapabilitiesReply(handle, buf.as_mut_ptr(), len) } == 0
            {
                return format!(
                    "{{\"ok\":false,\"serviceIndex\":{},\"length\":0,\"capabilities\":\"\"}}",
                    resolved_idx
                );
            }
            let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            let caps = String::from_utf8_lossy(&buf[..end]).to_string();
            format!(
                "{{\"ok\":true,\"serviceIndex\":{},\"length\":{},\"capabilities\":{}}}",
                resolved_idx,
                caps.len(),
                json_escape(&caps)
            )
        }
        "scan" => {
            let mut entries = Vec::new();
            for code in 0u8..=255u8 {
                if is_hard_blocked(code) {
                    continue;
                }
                if let Some((cur, maxv, vtype)) = read_vcp(handle, code) {
                    entries.push(format!(
                        "{}:{{\"code\":{},\"current\":{},\"max\":{},\"type\":{}}}",
                        json_escape(&hex_byte(code)),
                        code,
                        cur,
                        maxv,
                        vtype
                    ));
                }
            }
            format!(
                "{{\"ok\":true,\"serviceIndex\":{},\"values\":{{{}}}}}",
                resolved_idx,
                entries.join(",")
            )
        }
        "mirror" => "{\"ok\":true,\"mirrored\":false,\"reason\":\"not_applicable_windows\"}".to_string(),
        _ => "{\"ok\":false,\"error\":\"invalid_arguments\"}".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_edd_device_interface_and_legacy_ids() {
        assert_eq!(
            parse_windows_display_interface_id(
                r"\\?\DISPLAY#PHL08F5#4&1a2b3c4d&0&UID1234#{e6f07b5f-ee97-4a90-b076-33f57bf4eaa7}"
            ),
            Some(("PHL08F5".to_string(), "4&1a2b3c4d&0&UID1234".to_string()))
        );
        assert_eq!(
            parse_windows_display_interface_id(r"MONITOR\DEL4238\4&abc&0&UID256"),
            Some(("DEL4238".to_string(), "4&abc&0&UID256".to_string()))
        );
        assert_eq!(parse_windows_display_interface_id("INVALID"), None);
    }
}
