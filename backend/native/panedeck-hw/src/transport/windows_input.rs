use std::ffi::c_void;
use std::ptr;
use std::sync::{Mutex, OnceLock};

use super::parse_str_flag;
use super::windows::{enumerate_windows_monitors, to_wide, Hdc};
use crate::input::{parse_input_args, InputCommand};
use crate::json_escape;

#[repr(C)]
#[derive(Clone, Copy)]
struct WinMouseInput {
    dx: i32,
    dy: i32,
    mouse_data: u32,
    dw_flags: u32,
    time: u32,
    dw_extra_info: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct WinKeybdInput {
    w_vk: u16,
    w_scan: u16,
    dw_flags: u32,
    time: u32,
    dw_extra_info: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
union WinInputUnion {
    mi: WinMouseInput,
    ki: WinKeybdInput,
    _pad: [u8; 32],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct WinInput {
    r#type: u32,
    u: WinInputUnion,
}

#[link(name = "user32")]
extern "system" {
    fn SendInput(c_inputs: u32, p_inputs: *const WinInput, cb_size: i32) -> u32;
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
    fn GetDeviceGammaRamp(hdc: Hdc, lp_ramp: *mut u16) -> i32;
    fn SetDeviceGammaRamp(hdc: Hdc, lp_ramp: *const u16) -> i32;
}

const INPUT_MOUSE: u32 = 0;
const INPUT_KEYBOARD: u32 = 1;
const MOUSEEVENTF_MOVE: u32 = 0x0001;
const MOUSEEVENTF_LEFTDOWN: u32 = 0x0002;
const MOUSEEVENTF_LEFTUP: u32 = 0x0004;
const MOUSEEVENTF_RIGHTDOWN: u32 = 0x0008;
const MOUSEEVENTF_RIGHTUP: u32 = 0x0010;
const MOUSEEVENTF_MIDDLEDOWN: u32 = 0x0020;
const MOUSEEVENTF_MIDDLEUP: u32 = 0x0040;
const MOUSEEVENTF_XDOWN: u32 = 0x0080;
const MOUSEEVENTF_XUP: u32 = 0x0100;
const MOUSEEVENTF_WHEEL: u32 = 0x0800;
const MOUSEEVENTF_HWHEEL: u32 = 0x01000;
const MOUSEEVENTF_VIRTUALDESK: u32 = 0x4000;
const MOUSEEVENTF_ABSOLUTE: u32 = 0x8000;
const XBUTTON1: u32 = 0x0001;
const XBUTTON2: u32 = 0x0002;
const KEYEVENTF_EXTENDEDKEY: u32 = 0x0001;
const KEYEVENTF_KEYUP: u32 = 0x0002;
const KEYEVENTF_UNICODE: u32 = 0x0004;

fn gamma_map() -> &'static Mutex<Vec<(String, i32)>> {
    static MAP: OnceLock<Mutex<Vec<(String, i32)>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(Vec::new()))
}

fn hid_to_win_vk(hid: u16) -> Option<u16> {
    match hid {
        0x04..=0x1D => Some(0x41 + (hid - 0x04)),
        0x1E..=0x26 => Some(0x31 + (hid - 0x1E)),
        0x27 => Some(0x30),
        0x28 => Some(0x0D),
        0x29 => Some(0x1B),
        0x2A => Some(0x08),
        0x2B => Some(0x09),
        0x2C => Some(0x20),
        0x2D => Some(0xBD), // -
        0x2E => Some(0xBB), // =
        0x2F => Some(0xDB), // [
        0x30 => Some(0xDD), // ]
        0x31 => Some(0xDC), // \
        0x32 => Some(0xE2), // non-US #/~
        0x33 => Some(0xBA), // ;
        0x34 => Some(0xDE), // '
        0x35 => Some(0xC0), // `
        0x36 => Some(0xBC), // ,
        0x37 => Some(0xBE), // .
        0x38 => Some(0xBF), // /
        0x39 => Some(0x14), // CapsLock
        0x3A..=0x45 => Some(0x70 + (hid - 0x3A)),
        0x46 => Some(0x2C), // PrintScreen
        0x47 => Some(0x91), // ScrollLock
        0x48 => Some(0x13), // Pause
        0x49 => Some(0x2D), // Insert
        0x4A => Some(0x24), // Home
        0x4B => Some(0x21), // PageUp
        0x4C => Some(0x2E), // Delete
        0x4D => Some(0x23), // End
        0x4E => Some(0x22), // PageDown
        0x4F => Some(0x27), // Right
        0x50 => Some(0x25), // Left
        0x51 => Some(0x28), // Down
        0x52 => Some(0x26), // Up
        0xE0 => Some(0xA2),
        0xE1 => Some(0xA0),
        0xE2 => Some(0xA4),
        0xE3 => Some(0x5B),
        0xE4 => Some(0xA3),
        0xE5 => Some(0xA1),
        0xE6 => Some(0xA5),
        0xE7 => Some(0x5C),
        _ => None,
    }
}

fn is_extended_hid(hid: u16) -> bool {
    matches!(hid, 0x49..=0x52 | 0xE3 | 0xE4 | 0xE6 | 0xE7)
}

fn send_win_inputs(inputs: &[WinInput]) -> bool {
    if inputs.is_empty() {
        return true;
    }
    let sent = unsafe {
        SendInput(
            inputs.len() as u32,
            inputs.as_ptr(),
            std::mem::size_of::<WinInput>() as i32,
        )
    };
    sent == inputs.len() as u32
}

fn make_mouse(dx: i32, dy: i32, mouse_data: u32, dw_flags: u32) -> WinInput {
    WinInput {
        r#type: INPUT_MOUSE,
        u: WinInputUnion {
            mi: WinMouseInput { dx, dy, mouse_data, dw_flags, time: 0, dw_extra_info: 0 },
        },
    }
}

fn make_key(w_vk: u16, w_scan: u16, dw_flags: u32) -> WinInput {
    WinInput {
        r#type: INPUT_KEYBOARD,
        u: WinInputUnion {
            ki: WinKeybdInput { w_vk, w_scan, dw_flags, time: 0, dw_extra_info: 0 },
        },
    }
}

pub(crate) fn handle_input(args: &[String]) -> String {
    let parsed = match parse_input_args(args) {
        Ok(c) => c,
        Err(e) => return format!("{{\"ok\":false,\"error\":{}}}", json_escape(e)),
    };
    match parsed {
        InputCommand::MouseRel { dx, dy } => {
            if !send_win_inputs(&[make_mouse(dx as i32, dy as i32, 0, MOUSEEVENTF_MOVE)]) {
                return "{\"ok\":false,\"error\":\"sendinput_blocked\"}".to_string();
            }
            "{\"ok\":true,\"via\":\"windows-sendinput\",\"action\":\"mouse-rel\"}".to_string()
        }
        InputCommand::MouseAbs { x, y } => {
            if !send_win_inputs(&[make_mouse(
                x as i32,
                y as i32,
                0,
                MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
            )]) {
                return "{\"ok\":false,\"error\":\"sendinput_blocked\"}".to_string();
            }
            "{\"ok\":true,\"via\":\"windows-sendinput\",\"action\":\"mouse-abs\"}".to_string()
        }
        InputCommand::Wheel { dx, dy } => {
            let mut list = Vec::new();
            if dy != 0 {
                list.push(make_mouse(0, 0, (dy as i32) as u32, MOUSEEVENTF_WHEEL));
            }
            if dx != 0 {
                list.push(make_mouse(0, 0, (dx as i32) as u32, MOUSEEVENTF_HWHEEL));
            }
            if !send_win_inputs(&list) {
                return "{\"ok\":false,\"error\":\"sendinput_blocked\"}".to_string();
            }
            "{\"ok\":true,\"via\":\"windows-sendinput\",\"action\":\"wheel\"}".to_string()
        }
        InputCommand::MouseBtn { button, down } => {
            let (flag, data) = match (button, down) {
                (1, true) => (MOUSEEVENTF_LEFTDOWN, 0),
                (1, false) => (MOUSEEVENTF_LEFTUP, 0),
                (2, true) => (MOUSEEVENTF_RIGHTDOWN, 0),
                (2, false) => (MOUSEEVENTF_RIGHTUP, 0),
                (3, true) => (MOUSEEVENTF_MIDDLEDOWN, 0),
                (3, false) => (MOUSEEVENTF_MIDDLEUP, 0),
                (4, true) => (MOUSEEVENTF_XDOWN, XBUTTON1),
                (4, false) => (MOUSEEVENTF_XUP, XBUTTON1),
                (5, true) => (MOUSEEVENTF_XDOWN, XBUTTON2),
                (5, false) => (MOUSEEVENTF_XUP, XBUTTON2),
                _ => return "{\"ok\":false,\"error\":\"unsupported_mouse_button\"}".to_string(),
            };
            if !send_win_inputs(&[make_mouse(0, 0, data, flag)]) {
                return "{\"ok\":false,\"error\":\"sendinput_blocked\"}".to_string();
            }
            "{\"ok\":true,\"via\":\"windows-sendinput\",\"action\":\"mouse-btn\"}".to_string()
        }
        InputCommand::Key { hid, mods, down } => {
            let Some(vk) = hid_to_win_vk(hid) else {
                return "{\"ok\":false,\"error\":\"unmapped_hid_code\"}".to_string();
            };
            let ext = if is_extended_hid(hid) { KEYEVENTF_EXTENDEDKEY } else { 0 };
            let mut list = Vec::new();
            let is_mod_key = (0xE0..=0xE7).contains(&hid);
            if down && !is_mod_key && mods != 0 {
                if (mods & 0x11) != 0 {
                    list.push(make_key(0xA2, 0, 0));
                }
                if (mods & 0x22) != 0 {
                    list.push(make_key(0xA0, 0, 0));
                }
                if (mods & 0x44) != 0 {
                    list.push(make_key(0xA4, 0, 0));
                }
                if (mods & 0x88) != 0 {
                    list.push(make_key(0x5B, 0, KEYEVENTF_EXTENDEDKEY));
                }
            }
            list.push(make_key(vk, 0, ext | if down { 0 } else { KEYEVENTF_KEYUP }));
            if !down && !is_mod_key && mods != 0 {
                if (mods & 0x88) != 0 {
                    list.push(make_key(0x5B, 0, KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP));
                }
                if (mods & 0x44) != 0 {
                    list.push(make_key(0xA4, 0, KEYEVENTF_KEYUP));
                }
                if (mods & 0x22) != 0 {
                    list.push(make_key(0xA0, 0, KEYEVENTF_KEYUP));
                }
                if (mods & 0x11) != 0 {
                    list.push(make_key(0xA2, 0, KEYEVENTF_KEYUP));
                }
            }
            if !send_win_inputs(&list) {
                return "{\"ok\":false,\"error\":\"sendinput_blocked\"}".to_string();
            }
            "{\"ok\":true,\"via\":\"windows-sendinput\",\"action\":\"key\"}".to_string()
        }
        InputCommand::TextUtf8(text) => {
            let mut list = Vec::new();
            for unit in text.encode_utf16() {
                list.push(make_key(0, unit, KEYEVENTF_UNICODE));
                list.push(make_key(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
            }
            if !send_win_inputs(&list) {
                return "{\"ok\":false,\"error\":\"sendinput_blocked\"}".to_string();
            }
            "{\"ok\":true,\"via\":\"windows-sendinput\",\"action\":\"text-utf8\"}".to_string()
        }
        InputCommand::ReleaseAll => {
            let mut list = vec![
                make_mouse(0, 0, 0, MOUSEEVENTF_LEFTUP),
                make_mouse(0, 0, 0, MOUSEEVENTF_RIGHTUP),
                make_mouse(0, 0, 0, MOUSEEVENTF_MIDDLEUP),
                make_mouse(0, 0, XBUTTON1, MOUSEEVENTF_XUP),
                make_mouse(0, 0, XBUTTON2, MOUSEEVENTF_XUP),
            ];
            for (vk, ext) in [
                (0xA0u16, 0u32),
                (0xA1, 0),
                (0xA2, 0),
                (0xA3, KEYEVENTF_EXTENDEDKEY),
                (0xA4, 0),
                (0xA5, KEYEVENTF_EXTENDEDKEY),
                (0x5B, KEYEVENTF_EXTENDEDKEY),
                (0x5C, KEYEVENTF_EXTENDEDKEY),
            ] {
                list.push(make_key(vk, 0, ext | KEYEVENTF_KEYUP));
            }
            let _ = send_win_inputs(&list);
            "{\"ok\":true,\"via\":\"windows-sendinput\",\"action\":\"release-all\"}".to_string()
        }
    }
}

fn read_live_gdi_gamma_pct(dev_name: &str) -> Option<i32> {
    let driver_w = to_wide("DISPLAY");
    let dev_w = to_wide(dev_name);
    let hdc = unsafe { CreateDCW(driver_w.as_ptr(), dev_w.as_ptr(), ptr::null(), ptr::null()) };
    if hdc.is_null() {
        return None;
    }
    let mut ramp = [0u16; 256 * 3];
    let ok = unsafe { GetDeviceGammaRamp(hdc, ramp.as_mut_ptr()) } != 0;
    unsafe { DeleteDC(hdc) };
    if !ok {
        return None;
    }
    let avg_top = ((ramp[255] as f64) + (ramp[511] as f64) + (ramp[767] as f64)) / 3.0;
    let scale = avg_top / 65535.0;
    let pct = (((scale - 0.15) / 0.85) * 100.0).round() as i32;
    Some(pct.clamp(0, 100))
}

pub(crate) fn handle_gamma(args: &[String]) -> String {
    let monitors = enumerate_windows_monitors();
    let target_idx = if let Some(req) = parse_str_flag(args, "--display") {
        let Some(idx) = req.strip_prefix("win-").and_then(|n| n.parse::<usize>().ok()) else {
            return "{\"ok\":false,\"error\":\"display_not_found\"}".to_string();
        };
        if !monitors.iter().any(|m| m.index == idx) {
            return "{\"ok\":false,\"error\":\"display_not_found\"}".to_string();
        }
        idx
    } else {
        monitors.iter().find(|m| m.is_main).map(|m| m.index).unwrap_or(0)
    };
    let dev_name = monitors
        .iter()
        .find(|m| m.index == target_idx)
        .map(|m| m.device_name.as_str())
        .unwrap_or("\\\\.\\DISPLAY1");
    let id_str = format!("win-{target_idx}");

    if args.first().map(|s| s.as_str()) == Some("gamma-get") {
        let pct = read_live_gdi_gamma_pct(dev_name)
            .or_else(|| {
                gamma_map()
                    .lock()
                    .ok()
                    .and_then(|m| m.iter().find(|(k, _)| k == &id_str).map(|(_, v)| *v))
            })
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
