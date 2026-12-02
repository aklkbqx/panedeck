//! Native Windows display transport: Registry EDID, monitor enumeration, and dispatch to dxva2/GDI/SendInput.

use std::ffi::c_void;
use std::ptr;

use super::parse_service_flag;
use super::windows_ddc::{dispatch_vcp_cmd, open_target_physical, read_vcp, PhysicalGuard};
use super::windows_input::{handle_gamma, handle_input};
use crate::edid::{derive_aspect_ratio, parse_edid, EdidInfo};
use crate::json_escape;

pub(crate) type Handle = *mut c_void;
pub(crate) type Hmonitor = *mut c_void;
pub(crate) type Hdc = *mut c_void;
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
const ERROR_MORE_DATA: i32 = 234;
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

pub(crate) fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn from_wide(slice: &[u16]) -> String {
    let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
    String::from_utf16_lossy(&slice[..end]).trim().to_string()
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
        let inst = if parts.len() >= 4 { parts[2..].join("\\") } else { parts[2].to_string() };
        return Some((parts[1].to_string(), inst));
    }
    None
}

fn read_edid_from_device_id(device_id: &str) -> Option<EdidInfo> {
    let (model, inst) = parse_windows_display_interface_id(device_id)?;
    let key_path = format!("SYSTEM\\CurrentControlSet\\Enum\\DISPLAY\\{model}\\{inst}\\Device Parameters");
    let key_w = to_wide(&key_path);
    let mut hkey: Hkey = ptr::null_mut();
    if unsafe { RegOpenKeyExW(HKEY_LOCAL_MACHINE, key_w.as_ptr(), 0, KEY_READ, &mut hkey) } != ERROR_SUCCESS
        || hkey.is_null()
    {
        return None;
    }
    let val_w = to_wide("EDID");
    let mut reg_type = REG_BINARY;
    let mut buf = vec![0u8; 512];
    let mut len = buf.len() as u32;
    let mut rc = unsafe {
        RegQueryValueExW(hkey, val_w.as_ptr(), ptr::null_mut(), &mut reg_type, buf.as_mut_ptr(), &mut len)
    };
    if rc == ERROR_MORE_DATA && len > 0 && len <= 4096 {
        buf.resize(len as usize, 0);
        rc = unsafe {
            RegQueryValueExW(hkey, val_w.as_ptr(), ptr::null_mut(), &mut reg_type, buf.as_mut_ptr(), &mut len)
        };
    }
    unsafe { RegCloseKey(hkey) };
    if rc == ERROR_SUCCESS && len >= 128 && (len as usize) <= buf.len() {
        parse_edid(&buf[..len as usize])
    } else {
        None
    }
}

pub(crate) struct WinMonitorEntry {
    pub index: usize,
    pub device_name: String,
    pub friendly_name: String,
    pub is_main: bool,
    pub width: u32,
    pub height: u32,
    pub refresh_hz: u32,
    pub edid: Option<EdidInfo>,
    pub hmonitor: Hmonitor,
}

extern "system" fn collect_hmon_cb(hmon: Hmonitor, _hdc: Hdc, _rect: *mut Rect, data: isize) -> i32 {
    let list = unsafe { &mut *(data as *mut Vec<Hmonitor>) };
    list.push(hmon);
    1
}

fn resolve_edid_and_name(sz_device: *const u16, idx: usize) -> (Option<EdidInfo>, String) {
    let mut edid = None;
    let mut friendly_name = String::new();
    for flags in [EDD_GET_DEVICE_INTERFACE_NAME, 0u32] {
        if edid.is_some() && !friendly_name.is_empty() {
            break;
        }
        let mut dd: DisplayDeviceW = unsafe { std::mem::zeroed() };
        dd.cb = std::mem::size_of::<DisplayDeviceW>() as u32;
        if unsafe { EnumDisplayDevicesW(sz_device, 0, &mut dd, flags) } != 0 {
            if edid.is_none() {
                edid = read_edid_from_device_id(&from_wide(&dd.DeviceID));
            }
            if friendly_name.is_empty() {
                friendly_name = edid
                    .as_ref()
                    .and_then(|e| e.name.clone())
                    .unwrap_or_else(|| from_wide(&dd.DeviceString));
            }
        }
    }
    if friendly_name.is_empty() || friendly_name == "Generic PnP Monitor" {
        friendly_name = edid
            .as_ref()
            .map(|e| e.name.clone().unwrap_or_else(|| format!("{} {:04X}", e.pnp_id, e.product_code)))
            .unwrap_or_else(|| format!("Display {}", idx + 1));
    }
    (edid, friendly_name)
}

pub(crate) fn enumerate_windows_monitors() -> Vec<WinMonitorEntry> {
    let mut hmons: Vec<Hmonitor> = Vec::new();
    unsafe { EnumDisplayMonitors(ptr::null_mut(), ptr::null(), collect_hmon_cb, &mut hmons as *mut Vec<Hmonitor> as isize) };

    let mut out = Vec::new();
    for hmon in hmons {
        let mut mi: MonitorInfoExW = unsafe { std::mem::zeroed() };
        mi.cbSize = std::mem::size_of::<MonitorInfoExW>() as u32;
        if unsafe { GetMonitorInfoW(hmon, &mut mi) } == 0 {
            continue;
        }
        let idx = out.len();
        let mut dm: DevModeW = unsafe { std::mem::zeroed() };
        dm.dmSize = std::mem::size_of::<DevModeW>() as u16;
        let (width, height, refresh_hz) =
            if unsafe { EnumDisplaySettingsW(mi.szDevice.as_ptr(), ENUM_CURRENT_SETTINGS, &mut dm) } != 0 {
                (dm.dmPelsWidth, dm.dmPelsHeight, dm.dmDisplayFrequency)
            } else {
                (
                    (mi.rcMonitor.right - mi.rcMonitor.left).max(0) as u32,
                    (mi.rcMonitor.bottom - mi.rcMonitor.top).max(0) as u32,
                    60,
                )
            };
        let (edid, friendly_name) = resolve_edid_and_name(mi.szDevice.as_ptr(), idx);
        out.push(WinMonitorEntry {
            index: idx,
            device_name: from_wide(&mi.szDevice),
            friendly_name,
            is_main: (mi.dwFlags & MONITORINFOF_PRIMARY) != 0,
            width,
            height,
            refresh_hz,
            edid,
            hmonitor: hmon,
        });
    }
    out
}

fn format_displays_json(monitors: &[WinMonitorEntry], no_ddc_probe: bool) -> String {
    let items: Vec<String> = monitors
        .iter()
        .map(|m| {
            let pnp = m.edid.as_ref().map(|e| e.pnp_id.clone()).unwrap_or_default();
            let model_hex = m.edid.as_ref().map(|e| format!("0x{:04X}", e.product_code)).unwrap_or_else(|| "0x0000".to_string());
            let ddc_probed = !no_ddc_probe;
            let mut ddc_ok = false;
            if ddc_probed {
                if let Some(g) = PhysicalGuard::open_for_hmonitor(m.hmonitor) {
                    for pm in &g.0 {
                        if read_vcp(pm.hPhysicalMonitor, 0x10).is_some()
                            || read_vcp(pm.hPhysicalMonitor, 0x60).is_some()
                        {
                            ddc_ok = true;
                            break;
                        }
                    }
                }
            }
            let ddc_supported_json = if ddc_probed {
                if ddc_ok { "true" } else { "false" }
            } else {
                "null"
            };
            let transport_str = if !ddc_probed {
                "ddc-unprobed"
            } else if ddc_ok {
                "windows-dxva2"
            } else {
                "software-gamma"
            };
            let id = format!("win-{}", m.index);
            format!(
                "{{\"id\":{},\"index\":{},\"serviceIndex\":{},\"name\":{},\"edidPnp\":{},\"modelHex\":{},\"pixelWidth\":{},\"pixelHeight\":{},\"refreshHz\":{},\"aspectRatio\":{},\"builtin\":false,\"isMain\":{},\"asleep\":false,\"mirrored\":false,\"ddcProbed\":{},\"ddcSupported\":{},\"transport\":{}}}",
                json_escape(&id), m.index, m.index, json_escape(&m.friendly_name), json_escape(&pnp),
                json_escape(&model_hex), m.width, m.height, m.refresh_hz,
                json_escape(derive_aspect_ratio(m.width, m.height)), m.is_main, ddc_probed, ddc_supported_json,
                json_escape(transport_str)
            )
        })
        .collect();
    format!("{{\"ok\":true,\"displays\":[{}]}}", items.join(","))
}

fn format_primary_display_json(monitors: &[WinMonitorEntry]) -> String {
    let primary = monitors.iter().find(|m| m.is_main).or_else(|| monitors.first());
    let Some(m) = primary else {
        return "{\"ok\":true,\"asleep\":true,\"physicalCount\":0,\"mirrored\":false,\"ghostExtendedRisk\":false}".to_string();
    };
    let pnp = m.edid.as_ref().map(|e| e.pnp_id.as_str()).unwrap_or("");
    let model_hex = m.edid.as_ref().map(|e| format!("0x{:04X}", e.product_code)).unwrap_or_else(|| "0x0000".to_string());
    format!(
        "{{\"ok\":true,\"name\":{},\"pixelWidth\":{},\"pixelHeight\":{},\"refreshHz\":{},\"asleep\":false,\"physicalCount\":{},\"mirrored\":false,\"ghostExtendedRisk\":false,\"edidPnp\":{},\"modelHex\":{}}}",
        json_escape(&m.friendly_name), m.width, m.height, m.refresh_hz, monitors.len(), json_escape(pnp), json_escape(&model_hex)
    )
}

fn format_endpoints_list_json(monitors: &[WinMonitorEntry]) -> String {
    let eps: Vec<String> = monitors
        .iter()
        .map(|m| {
            let (mut responsive, mut bright, mut input_val) = (false, 0u32, 0u32);
            if let Some(g) = PhysicalGuard::open_for_hmonitor(m.hmonitor) {
                for pm in &g.0 {
                    if let Some((b, _, _)) = read_vcp(pm.hPhysicalMonitor, 0x10) {
                        responsive = true;
                        bright = b;
                        if let Some((iv, _, _)) = read_vcp(pm.hPhysicalMonitor, 0x60) {
                            input_val = iv;
                        }
                        break;
                    }
                }
            }
            format!(
                "{{\"index\":{},\"location\":{},\"responsive\":{},\"brightness\":{},\"input\":{}}}",
                m.index, json_escape(&m.friendly_name), responsive, bright, input_val
            )
        })
        .collect();
    format!("{{\"ok\":true,\"endpoints\":[{}]}}", eps.join(","))
}

pub fn dispatch(args: &[String]) -> String {
    let cmd = args.first().map(|s| s.as_str()).unwrap_or("");
    let no_ddc_probe = args.iter().any(|a| a == "--no-ddc-probe" || a == "--fast");
    match cmd {
        "wake" => {
            unsafe { SetThreadExecutionState(ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED) };
            return "{\"ok\":true,\"via\":\"windows-exec-state\"}".to_string();
        }
        "gamma-set" | "gamma-get" => return handle_gamma(args),
        "input" => return handle_input(args),
        "mirror" => return "{\"ok\":true,\"mirrored\":false,\"reason\":\"not_applicable_windows\"}".to_string(),
        "retrain-display" => return "{\"ok\":false,\"error\":\"retrain_not_supported_windows\"}".to_string(),
        _ => {}
    }

    let monitors = enumerate_windows_monitors();
    match cmd {
        "displays" => return format_displays_json(&monitors, no_ddc_probe),
        "display" => return format_primary_display_json(&monitors),
        "list" => return format_endpoints_list_json(&monitors),
        _ => {}
    }

    let Some((resolved_idx, guard, pm_idx)) = open_target_physical(&monitors, parse_service_flag(args)) else {
        return "{\"ok\":false,\"error\":\"No responsive external DDC endpoint available\"}".to_string();
    };
    dispatch_vcp_cmd(cmd, args, resolved_idx, guard.0[pm_idx].hPhysicalMonitor)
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
