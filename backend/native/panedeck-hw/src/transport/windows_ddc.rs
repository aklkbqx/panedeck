use super::windows::{Handle, Hmonitor, WinMonitorEntry};
use super::{SAFE_SNAPSHOT_VCP, STATUS_FAST_VCP, STATUS_FULL_VCP};
use crate::{hex_byte, is_hard_blocked, json_escape, parse_vcp_code, parse_vcp_u16};

#[repr(C)]
#[derive(Clone, Copy)]
#[allow(non_snake_case)]
pub(crate) struct PhysicalMonitor {
    pub hPhysicalMonitor: Handle,
    pub szPhysicalMonitorDescription: [u16; 128],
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

pub(crate) struct PhysicalGuard(pub Vec<PhysicalMonitor>);

impl PhysicalGuard {
    pub(crate) fn open_for_hmonitor(hmon: Hmonitor) -> Option<Self> {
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

pub(crate) fn read_vcp(handle: Handle, code: u8) -> Option<(u32, u32, u32)> {
    let mut vtype: u32 = 0;
    let mut cur: u32 = 0;
    let mut maxv: u32 = 0;
    if unsafe { GetVCPFeatureAndVCPFeatureReply(handle, code, &mut vtype, &mut cur, &mut maxv) } != 0 {
        Some((cur, maxv, vtype))
    } else {
        None
    }
}

pub(crate) fn open_target_physical(
    monitors: &[WinMonitorEntry],
    req_service: Option<usize>,
) -> Option<(usize, PhysicalGuard, usize)> {
    if let Some(idx) = req_service {
        let m = monitors.iter().find(|entry| entry.index == idx).or_else(|| monitors.get(idx))?;
        let g = PhysicalGuard::open_for_hmonitor(m.hmonitor)?;
        if g.0.is_empty() {
            return None;
        }
        let pm_idx = g
            .0
            .iter()
            .position(|pm| read_vcp(pm.hPhysicalMonitor, 0x60).is_some() || read_vcp(pm.hPhysicalMonitor, 0x10).is_some())
            .unwrap_or(0);
        return Some((m.index, g, pm_idx));
    }
    for m in monitors {
        if let Some(g) = PhysicalGuard::open_for_hmonitor(m.hmonitor) {
            for (pm_idx, pm) in g.0.iter().enumerate() {
                if read_vcp(pm.hPhysicalMonitor, 0x60).is_some()
                    || read_vcp(pm.hPhysicalMonitor, 0x10).is_some()
                {
                    return Some((m.index, g, pm_idx));
                }
            }
        }
    }
    for m in monitors {
        if let Some(g) = PhysicalGuard::open_for_hmonitor(m.hmonitor) {
            if !g.0.is_empty() {
                return Some((m.index, g, 0));
            }
        }
    }
    None
}

fn read_vcp_batch(handle: Handle, codes: &[u8]) -> Vec<String> {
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
    entries
}

fn dispatch_set_vcp(handle: Handle, resolved_idx: usize, args: &[String]) -> String {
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

fn dispatch_caps(handle: Handle, resolved_idx: usize) -> String {
    let mut len: u32 = 0;
    if unsafe { GetCapabilitiesStringLength(handle, &mut len) } == 0 || len == 0 {
        return format!("{{\"ok\":false,\"serviceIndex\":{},\"length\":0,\"capabilities\":\"\"}}", resolved_idx);
    }
    let mut buf = vec![0u8; len as usize + 1];
    if unsafe { CapabilitiesRequestAndCapabilitiesReply(handle, buf.as_mut_ptr(), len) } == 0 {
        return format!("{{\"ok\":false,\"serviceIndex\":{},\"length\":0,\"capabilities\":\"\"}}", resolved_idx);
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

pub(crate) fn dispatch_vcp_cmd(cmd: &str, args: &[String], resolved_idx: usize, handle: Handle) -> String {
    match cmd {
        "status" | "safe-snapshot" => {
            let codes = if cmd == "safe-snapshot" {
                SAFE_SNAPSHOT_VCP
            } else if args.iter().any(|a| a == "--fast") {
                STATUS_FAST_VCP
            } else {
                STATUS_FULL_VCP
            };
            let entries = read_vcp_batch(handle, codes);
            format!(
                "{{\"ok\":true,\"serviceIndex\":{},\"transport\":\"windows-dxva2\",\"responsive\":{},\"values\":{{{}}}}}",
                resolved_idx,
                !entries.is_empty(),
                entries.join(",")
            )
        }
        "get" => {
            let Some(code) = args.get(1).and_then(|s| parse_vcp_code(s)) else {
                return "{\"ok\":false,\"error\":\"invalid_vcp_code\"}".to_string();
            };
            match read_vcp(handle, code) {
                Some((cur, maxv, vtype)) => format!(
                    "{{\"ok\":true,\"serviceIndex\":{},\"vcp\":{},\"code\":{},\"current\":{},\"max\":{},\"type\":{}}}",
                    resolved_idx, json_escape(&hex_byte(code)), code, cur, maxv, vtype
                ),
                None => format!(
                    "{{\"ok\":false,\"serviceIndex\":{},\"vcp\":{},\"error\":\"no_response\"}}",
                    resolved_idx, json_escape(&hex_byte(code))
                ),
            }
        }
        "set" => dispatch_set_vcp(handle, resolved_idx, args),
        "caps" => dispatch_caps(handle, resolved_idx),
        "scan" => {
            let all_codes: Vec<u8> = (0u8..=255u8).collect();
            let entries = read_vcp_batch(handle, &all_codes);
            format!("{{\"ok\":true,\"serviceIndex\":{},\"values\":{{{}}}}}", resolved_idx, entries.join(","))
        }
        "mirror" => "{\"ok\":true,\"mirrored\":false,\"reason\":\"not_applicable_windows\"}".to_string(),
        _ => "{\"ok\":false,\"error\":\"invalid_arguments\"}".to_string(),
    }
}
