use std::ffi::c_void;
use std::ptr;
use std::sync::{Mutex, OnceLock};

use super::parse_str_flag;
use super::windows::{enumerate_windows_monitors, to_wide, Hdc, Hmonitor};
use crate::input::{modifier_bit_for_hid, parse_input_args, InputCommand};
use crate::json_escape;

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct WinMouseInput {
    dx: i32,
    dy: i32,
    mouse_data: u32,
    dw_flags: u32,
    time: u32,
    dw_extra_info: usize,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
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

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct WinRect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

#[repr(C)]
#[allow(non_snake_case)]
struct WinMonitorInfoW {
    cbSize: u32,
    rcMonitor: WinRect,
    rcWork: WinRect,
    dwFlags: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct MonitorBounds {
    pub rect: WinRect,
    pub is_primary: bool,
}

#[link(name = "user32")]
extern "system" {
    fn SendInput(c_inputs: u32, p_inputs: *const WinInput, cb_size: i32) -> u32;
    // windows.rs declares these with module-private Rect/MonitorInfoExW types.
    #[allow(clashing_extern_declarations)]
    fn EnumDisplayMonitors(
        hdc: Hdc,
        lprc_clip: *const WinRect,
        lpfn_enum: extern "system" fn(Hmonitor, Hdc, *mut WinRect, isize) -> i32,
        dw_data: isize,
    ) -> i32;
    #[allow(clashing_extern_declarations)]
    fn GetMonitorInfoW(h_monitor: Hmonitor, lpmi: *mut WinMonitorInfoW) -> i32;
    fn GetSystemMetrics(n_index: i32) -> i32;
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
const MONITORINFOF_PRIMARY: u32 = 1;
const SM_XVIRTUALSCREEN: i32 = 76;
const SM_YVIRTUALSCREEN: i32 = 77;
const SM_CXVIRTUALSCREEN: i32 = 78;
const SM_CYVIRTUALSCREEN: i32 = 79;
pub(crate) const WHEEL_SCALE: i32 = 5;
pub(crate) const WHEEL_MIN_EMIT: i32 = 30;

const MOD_VK_TABLE: [(u8, u16, u32); 8] = [
    (0x01, 0xA2, 0),                     // LCtrl
    (0x10, 0xA3, KEYEVENTF_EXTENDEDKEY), // RCtrl
    (0x02, 0xA0, 0),                     // LShift
    (0x20, 0xA1, 0),                     // RShift
    (0x04, 0xA4, 0),                     // LAlt
    (0x40, 0xA5, KEYEVENTF_EXTENDEDKEY), // RAlt
    (0x08, 0x5B, KEYEVENTF_EXTENDEDKEY), // LWin
    (0x80, 0x5C, KEYEVENTF_EXTENDEDKEY), // RWin
];

fn gamma_map() -> &'static Mutex<Vec<(String, i32)>> {
    static MAP: OnceLock<Mutex<Vec<(String, i32)>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(Vec::new()))
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct WheelAccumulator {
    pub acc_x: i32,
    pub acc_y: i32,
}

impl WheelAccumulator {
    pub fn push(&mut self, dx: i16, dy: i16, immediate_oneshot: bool) -> (i32, i32) {
        let sx = (dx as i32) * WHEEL_SCALE;
        let sy = (dy as i32) * WHEEL_SCALE;
        if immediate_oneshot {
            return (sx, sy);
        }
        self.acc_x = self.acc_x.saturating_add(sx);
        self.acc_y = self.acc_y.saturating_add(sy);
        let emit_x = Self::drain_axis(&mut self.acc_x);
        let emit_y = Self::drain_axis(&mut self.acc_y);
        (emit_x, emit_y)
    }

    fn drain_axis(acc: &mut i32) -> i32 {
        if acc.abs() >= WHEEL_MIN_EMIT {
            let step = (*acc / WHEEL_MIN_EMIT) * WHEEL_MIN_EMIT;
            *acc -= step;
            step
        } else {
            0
        }
    }
}

#[derive(Debug, Default, Clone)]
pub(crate) struct WinInputState {
    explicit_mods: u8,
    key_synth: Vec<(u16, u8)>,
    btn_synth: Vec<(u8, u8)>,
    wheel: WheelAccumulator,
}

impl WinInputState {
    fn active_synth_mods(&self) -> u8 {
        let mut mask = 0u8;
        for &(_, m) in &self.key_synth {
            mask |= m;
        }
        for &(_, m) in &self.btn_synth {
            mask |= m;
        }
        mask
    }

    fn press_synth_mods(&self, mods: u8, out: &mut Vec<WinInput>) {
        let active = self.active_synth_mods();
        let need = mods & !self.explicit_mods & !active;
        for &(bit, vk, ext) in &MOD_VK_TABLE {
            if (need & bit) != 0 {
                out.push(make_key(vk, 0, ext));
            }
        }
    }

    fn release_mod_mask(mask: u8, out: &mut Vec<WinInput>) {
        for &(bit, vk, ext) in MOD_VK_TABLE.iter().rev() {
            if (mask & bit) != 0 {
                out.push(make_key(vk, 0, ext | KEYEVENTF_KEYUP));
            }
        }
    }

    fn clear_mod_bit_from_synth(&mut self, bit: u8) {
        for (_, m) in &mut self.key_synth {
            *m &= !bit;
        }
        for (_, m) in &mut self.btn_synth {
            *m &= !bit;
        }
    }

    fn upsert_key_synth(&mut self, hid: u16, mods: u8) {
        if let Some(entry) = self.key_synth.iter_mut().find(|(k, _)| *k == hid) {
            entry.1 = mods;
        } else if self.key_synth.len() < 32 {
            self.key_synth.push((hid, mods));
        }
    }

    fn upsert_btn_synth(&mut self, button: u8, mods: u8) {
        if let Some(entry) = self.btn_synth.iter_mut().find(|(b, _)| *b == button) {
            entry.1 = mods;
        } else if self.btn_synth.len() < 8 {
            self.btn_synth.push((button, mods));
        }
    }
}

fn global_win_input_state() -> &'static Mutex<WinInputState> {
    static STATE: OnceLock<Mutex<WinInputState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(WinInputState::default()))
}

fn is_cli_oneshot_process() -> bool {
    !cfg!(test) && std::env::args().nth(1).as_deref() == Some("input")
}

extern "system" fn collect_monitor_rect_cb(
    hmon: Hmonitor,
    _hdc: Hdc,
    _rect: *mut WinRect,
    data: isize,
) -> i32 {
    let list = unsafe { &mut *(data as *mut Vec<MonitorBounds>) };
    let mut mi: WinMonitorInfoW = unsafe { std::mem::zeroed() };
    mi.cbSize = std::mem::size_of::<WinMonitorInfoW>() as u32;
    if unsafe { GetMonitorInfoW(hmon, &mut mi) } != 0 {
        list.push(MonitorBounds {
            rect: mi.rcMonitor,
            is_primary: (mi.dwFlags & MONITORINFOF_PRIMARY) != 0,
        });
    }
    1
}

fn enumerate_monitor_bounds() -> Vec<MonitorBounds> {
    let mut monitors = Vec::new();
    unsafe {
        EnumDisplayMonitors(
            ptr::null_mut(),
            ptr::null(),
            collect_monitor_rect_cb,
            &mut monitors as *mut Vec<MonitorBounds> as isize,
        );
    }
    monitors
}

fn query_virtual_desktop_rect() -> Option<WinRect> {
    let left = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
    let top = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
    let w = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) };
    let h = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) };
    if w > 0 && h > 0 {
        Some(WinRect {
            left,
            top,
            right: left + w,
            bottom: top + h,
        })
    } else {
        None
    }
}

pub(crate) fn map_mouse_abs_to_virtual_desktop(
    x: u16,
    y: u16,
    display_id: u16,
    monitors: &[MonitorBounds],
    virtual_rect: Option<WinRect>,
) -> (i32, i32) {
    if monitors.is_empty() {
        return (x as i32, y as i32);
    }
    let mut ordered: Vec<&MonitorBounds> = Vec::with_capacity(monitors.len());
    for m in monitors {
        if m.is_primary {
            ordered.push(m);
        }
    }
    for m in monitors {
        if !m.is_primary {
            ordered.push(m);
        }
    }
    let target = ordered
        .get(display_id as usize)
        .copied()
        .unwrap_or(ordered[0]);

    let vrect = virtual_rect
        .filter(|r| r.right > r.left && r.bottom > r.top)
        .unwrap_or_else(|| {
            let mut min_x = monitors[0].rect.left;
            let mut min_y = monitors[0].rect.top;
            let mut max_x = monitors[0].rect.right;
            let mut max_y = monitors[0].rect.bottom;
            for m in &monitors[1..] {
                min_x = min_x.min(m.rect.left);
                min_y = min_y.min(m.rect.top);
                max_x = max_x.max(m.rect.right);
                max_y = max_y.max(m.rect.bottom);
            }
            WinRect {
                left: min_x,
                top: min_y,
                right: max_x,
                bottom: max_y,
            }
        });

    let mw = (target.rect.right - target.rect.left - 1).max(0) as f64;
    let mh = (target.rect.bottom - target.rect.top - 1).max(0) as f64;
    let px = target.rect.left as f64 + (x as f64 / 65535.0) * mw;
    let py = target.rect.top as f64 + (y as f64 / 65535.0) * mh;

    let vw = (vrect.right - vrect.left - 1).max(1) as f64;
    let vh = (vrect.bottom - vrect.top - 1).max(1) as f64;
    let vx = (((px - vrect.left as f64) / vw) * 65535.0)
        .round()
        .clamp(0.0, 65535.0) as i32;
    let vy = (((py - vrect.top as f64) / vh) * 65535.0)
        .round()
        .clamp(0.0, 65535.0) as i32;
    (vx, vy)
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
        0x53 => Some(0x90), // NumLock
        0x54 => Some(0x6F), // NumpadDivide
        0x55 => Some(0x6A), // NumpadMultiply
        0x56 => Some(0x6D), // NumpadSubtract
        0x57 => Some(0x6B), // NumpadAdd
        0x58 => Some(0x0D), // NumpadEnter
        0x59..=0x61 => Some(0x61 + (hid - 0x59)), // Numpad1..Numpad9
        0x62 => Some(0x60), // Numpad0
        0x63 => Some(0x6E), // NumpadDecimal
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
    matches!(hid, 0x49..=0x52 | 0x54 | 0x58 | 0xE3 | 0xE4 | 0xE6 | 0xE7)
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

fn map_mouse_button(button: u8, down: bool) -> Option<(u32, u32)> {
    match (button, down) {
        (1, true) => Some((MOUSEEVENTF_LEFTDOWN, 0)),
        (1, false) => Some((MOUSEEVENTF_LEFTUP, 0)),
        (2, true) => Some((MOUSEEVENTF_MIDDLEDOWN, 0)),
        (2, false) => Some((MOUSEEVENTF_MIDDLEUP, 0)),
        (3, true) => Some((MOUSEEVENTF_RIGHTDOWN, 0)),
        (3, false) => Some((MOUSEEVENTF_RIGHTUP, 0)),
        (4, true) => Some((MOUSEEVENTF_XDOWN, XBUTTON1)),
        (4, false) => Some((MOUSEEVENTF_XUP, XBUTTON1)),
        (5, true) => Some((MOUSEEVENTF_XDOWN, XBUTTON2)),
        (5, false) => Some((MOUSEEVENTF_XUP, XBUTTON2)),
        _ => None,
    }
}

fn build_win_inputs_for_cmd(
    state: &mut WinInputState,
    cmd: &InputCommand,
    monitors: &[MonitorBounds],
    virtual_rect: Option<WinRect>,
    immediate_wheel_oneshot: bool,
) -> Result<(&'static str, Vec<WinInput>), &'static str> {
    match *cmd {
        InputCommand::MouseRel { dx, dy } => Ok((
            "mouse-rel",
            vec![make_mouse(dx as i32, dy as i32, 0, MOUSEEVENTF_MOVE)],
        )),
        InputCommand::MouseAbs { x, y, display_id } => {
            let (vx, vy) =
                map_mouse_abs_to_virtual_desktop(x, y, display_id, monitors, virtual_rect);
            Ok((
                "mouse-abs",
                vec![make_mouse(
                    vx,
                    vy,
                    0,
                    MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                )],
            ))
        }
        InputCommand::Wheel { dx, dy } => {
            let (emit_x, emit_y) = state.wheel.push(dx, dy, immediate_wheel_oneshot);
            let mut list = Vec::new();
            if emit_y != 0 {
                list.push(make_mouse(0, 0, emit_y as u32, MOUSEEVENTF_WHEEL));
            }
            if emit_x != 0 {
                list.push(make_mouse(0, 0, emit_x as u32, MOUSEEVENTF_HWHEEL));
            }
            Ok(("wheel", list))
        }
        InputCommand::MouseBtn { button, down } => {
            build_mouse_btn_inputs(state, button, 0, down)
        }
        InputCommand::MouseBtnMods { button, mods, down } => {
            build_mouse_btn_inputs(state, button, mods, down)
        }
        InputCommand::Key { hid, mods, down } => {
            let Some(vk) = hid_to_win_vk(hid) else {
                return Err("unmapped_hid_code");
            };
            let ext = if is_extended_hid(hid) { KEYEVENTF_EXTENDEDKEY } else { 0 };
            let mut list = Vec::new();
            let mod_bit = modifier_bit_for_hid(hid);
            if mod_bit != 0 {
                if down {
                    let other_mods = mods & !mod_bit;
                    state.press_synth_mods(other_mods, &mut list);
                    state.explicit_mods |= mod_bit;
                    state.clear_mod_bit_from_synth(mod_bit);
                    let synth_for_mod = other_mods & !state.explicit_mods;
                    if synth_for_mod != 0 {
                        state.upsert_key_synth(hid, synth_for_mod);
                    } else {
                        state.key_synth.retain(|(k, _)| *k != hid);
                    }
                    list.push(make_key(vk, 0, ext));
                } else {
                    state.explicit_mods &= !mod_bit;
                    state.clear_mod_bit_from_synth(mod_bit);
                    list.push(make_key(vk, 0, ext | KEYEVENTF_KEYUP));
                    let prev_synth = state
                        .key_synth
                        .iter()
                        .position(|(k, _)| *k == hid)
                        .map(|idx| state.key_synth.swap_remove(idx).1)
                        .unwrap_or(0);
                    let still_needed = state.active_synth_mods();
                    let release_mask =
                        (prev_synth | (mods & !mod_bit)) & !still_needed & !state.explicit_mods;
                    WinInputState::release_mod_mask(release_mask, &mut list);
                }
            } else if down {
                state.press_synth_mods(mods, &mut list);
                state.upsert_key_synth(hid, mods & !state.explicit_mods);
                list.push(make_key(vk, 0, ext));
            } else {
                list.push(make_key(vk, 0, ext | KEYEVENTF_KEYUP));
                let prev_synth = state
                    .key_synth
                    .iter()
                    .position(|(k, _)| *k == hid)
                    .map(|idx| state.key_synth.swap_remove(idx).1)
                    .unwrap_or(0);
                let still_needed = state.active_synth_mods();
                let release_mask = (prev_synth | mods) & !still_needed & !state.explicit_mods;
                WinInputState::release_mod_mask(release_mask, &mut list);
            }
            Ok(("key", list))
        }
        InputCommand::TextUtf8(ref text) => {
            let mut list = Vec::new();
            for unit in text.encode_utf16() {
                list.push(make_key(0, unit, KEYEVENTF_UNICODE));
                list.push(make_key(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
            }
            Ok(("text-utf8", list))
        }
        InputCommand::ReleaseAll => {
            let mut list = vec![
                make_mouse(0, 0, 0, MOUSEEVENTF_LEFTUP),
                make_mouse(0, 0, 0, MOUSEEVENTF_MIDDLEUP),
                make_mouse(0, 0, 0, MOUSEEVENTF_RIGHTUP),
                make_mouse(0, 0, XBUTTON1, MOUSEEVENTF_XUP),
                make_mouse(0, 0, XBUTTON2, MOUSEEVENTF_XUP),
            ];
            for &(hid, _) in &state.key_synth {
                if modifier_bit_for_hid(hid) == 0 {
                    if let Some(vk) = hid_to_win_vk(hid) {
                        let ext = if is_extended_hid(hid) { KEYEVENTF_EXTENDEDKEY } else { 0 };
                        list.push(make_key(vk, 0, ext | KEYEVENTF_KEYUP));
                    }
                }
            }
            WinInputState::release_mod_mask(0xFF, &mut list);
            state.explicit_mods = 0;
            state.key_synth.clear();
            state.btn_synth.clear();
            state.wheel = WheelAccumulator::default();
            Ok(("release-all", list))
        }
    }
}

fn build_mouse_btn_inputs(
    state: &mut WinInputState,
    button: u8,
    mods: u8,
    down: bool,
) -> Result<(&'static str, Vec<WinInput>), &'static str> {
    let Some((flag, data)) = map_mouse_button(button, down) else {
        return Err("unsupported_mouse_button");
    };
    let mut list = Vec::new();
    if down {
        state.press_synth_mods(mods, &mut list);
        state.upsert_btn_synth(button, mods & !state.explicit_mods);
        list.push(make_mouse(0, 0, data, flag));
    } else {
        list.push(make_mouse(0, 0, data, flag));
        let prev_synth = state
            .btn_synth
            .iter()
            .position(|(b, _)| *b == button)
            .map(|idx| state.btn_synth.swap_remove(idx).1)
            .unwrap_or(0);
        let still_needed = state.active_synth_mods();
        let release_mask = (prev_synth | mods) & !still_needed & !state.explicit_mods;
        WinInputState::release_mod_mask(release_mask, &mut list);
    }
    Ok(("mouse-btn", list))
}

fn apply_input_with_sender<F>(
    state: &mut WinInputState,
    parsed: &InputCommand,
    monitors: &[MonitorBounds],
    virtual_rect: Option<WinRect>,
    oneshot: bool,
    send_fn: F,
) -> Result<&'static str, &'static str>
where
    F: FnOnce(&[WinInput]) -> bool,
{
    let mut next_state = state.clone();
    let (action, list) = build_win_inputs_for_cmd(
        &mut next_state,
        parsed,
        monitors,
        virtual_rect,
        oneshot,
    )?;
    if !matches!(parsed, InputCommand::ReleaseAll) {
        if !send_fn(&list) {
            return Err("sendinput_blocked");
        }
    } else {
        let _ = send_fn(&list);
    }
    *state = next_state;
    Ok(action)
}

pub(crate) fn handle_input(args: &[String]) -> String {
    let parsed = match parse_input_args(args) {
        Ok(c) => c,
        Err(e) => return format!("{{\"ok\":false,\"error\":{}}}", json_escape(e)),
    };
    let (monitors, virtual_rect) = if matches!(parsed, InputCommand::MouseAbs { .. }) {
        (enumerate_monitor_bounds(), query_virtual_desktop_rect())
    } else {
        (Vec::new(), None)
    };
    let oneshot = is_cli_oneshot_process();
    let Ok(mut state) = global_win_input_state().lock() else {
        return "{\"ok\":false,\"error\":\"input_state_locked\"}".to_string();
    };
    match apply_input_with_sender(
        &mut state,
        &parsed,
        &monitors,
        virtual_rect,
        oneshot,
        send_win_inputs,
    ) {
        Ok(action) => format!("{{\"ok\":true,\"via\":\"windows-sendinput\",\"action\":\"{action}\"}}"),
        Err(err) => format!("{{\"ok\":false,\"error\":{}}}", json_escape(err)),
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

#[cfg(test)]
mod tests {
    use super::*;

    fn as_mouse(inp: &WinInput) -> WinMouseInput {
        assert_eq!(inp.r#type, INPUT_MOUSE);
        unsafe { inp.u.mi }
    }

    fn as_key(inp: &WinInput) -> WinKeybdInput {
        assert_eq!(inp.r#type, INPUT_KEYBOARD);
        unsafe { inp.u.ki }
    }

    #[test]
    fn maps_mouse_buttons_with_wire_left_middle_right_order() {
        let mut st = WinInputState::default();
        let (_, left) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::MouseBtn { button: 1, down: true },
            &[],
            None,
            false,
        )
        .unwrap();
        assert_eq!(as_mouse(&left[0]).dw_flags, MOUSEEVENTF_LEFTDOWN);

        let (_, middle) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::MouseBtn { button: 2, down: true },
            &[],
            None,
            false,
        )
        .unwrap();
        assert_eq!(as_mouse(&middle[0]).dw_flags, MOUSEEVENTF_MIDDLEDOWN);

        let (_, right) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::MouseBtn { button: 3, down: true },
            &[],
            None,
            false,
        )
        .unwrap();
        assert_eq!(as_mouse(&right[0]).dw_flags, MOUSEEVENTF_RIGHTDOWN);

        let (_, right_up) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::MouseBtn { button: 3, down: false },
            &[],
            None,
            false,
        )
        .unwrap();
        assert_eq!(as_mouse(&right_up[0]).dw_flags, MOUSEEVENTF_RIGHTUP);

        let (_, x1) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::MouseBtn { button: 4, down: true },
            &[],
            None,
            false,
        )
        .unwrap();
        assert_eq!(as_mouse(&x1[0]).dw_flags, MOUSEEVENTF_XDOWN);
        assert_eq!(as_mouse(&x1[0]).mouse_data, XBUTTON1);
    }

    #[test]
    fn synthesizes_and_releases_modifiers_around_key_and_mouse_btn() {
        let mut st = WinInputState::default();

        // Key down with synthetic Ctrl (0x01) followed by Key up with mods=0
        let (_, k_down) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Key { hid: 0x06, mods: 0x01, down: true },
            &[],
            None,
            false,
        )
        .unwrap();
        assert_eq!(k_down.len(), 2);
        assert_eq!(as_key(&k_down[0]).w_vk, 0xA2);
        assert_eq!(as_key(&k_down[0]).dw_flags, 0);
        assert_eq!(as_key(&k_down[1]).w_vk, 0x43);
        assert_eq!(as_key(&k_down[1]).dw_flags, 0);

        let (_, k_up) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Key { hid: 0x06, mods: 0, down: false },
            &[],
            None,
            false,
        )
        .unwrap();
        assert_eq!(k_up.len(), 2);
        assert_eq!(as_key(&k_up[0]).w_vk, 0x43);
        assert_eq!(as_key(&k_up[0]).dw_flags, KEYEVENTF_KEYUP);
        assert_eq!(as_key(&k_up[1]).w_vk, 0xA2);
        assert_eq!(as_key(&k_up[1]).dw_flags, KEYEVENTF_KEYUP);
        assert_eq!(st.active_synth_mods(), 0);

        // MouseBtnMods presses Shift (0x02) around Right Click and releases it on up even if mods=0
        let (_, m_down) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::MouseBtnMods { button: 3, mods: 0x02, down: true },
            &[],
            None,
            false,
        )
        .unwrap();
        assert_eq!(m_down.len(), 2);
        assert_eq!(as_key(&m_down[0]).w_vk, 0xA0);
        assert_eq!(as_mouse(&m_down[1]).dw_flags, MOUSEEVENTF_RIGHTDOWN);

        let (_, m_up) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::MouseBtn { button: 3, down: false },
            &[],
            None,
            false,
        )
        .unwrap();
        assert_eq!(m_up.len(), 2);
        assert_eq!(as_mouse(&m_up[0]).dw_flags, MOUSEEVENTF_RIGHTUP);
        assert_eq!(as_key(&m_up[1]).w_vk, 0xA0);
        assert_eq!(as_key(&m_up[1]).dw_flags, KEYEVENTF_KEYUP);

        // Explicit LShift held -> Key(C, mods=2) must not re-press or prematurely release LShift
        let (_, mod_down) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Key { hid: 0xE1, mods: 0, down: true },
            &[],
            None,
            false,
        )
        .unwrap();
        assert_eq!(mod_down.len(), 1);
        let (_, inner_down) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Key { hid: 0x06, mods: 0x02, down: true },
            &[],
            None,
            false,
        )
        .unwrap();
        assert_eq!(inner_down.len(), 1);
        let (_, inner_up) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Key { hid: 0x06, mods: 0x02, down: false },
            &[],
            None,
            false,
        )
        .unwrap();
        assert_eq!(inner_up.len(), 1);
        let (_, mod_up) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Key { hid: 0xE1, mods: 0, down: false },
            &[],
            None,
            false,
        )
        .unwrap();
        assert_eq!(mod_up.len(), 1);
        assert_eq!(as_key(&mod_up[0]).dw_flags, KEYEVENTF_KEYUP);

        // ReleaseAll releases held key + all 5 mouse buttons + all 8 modifier VKs
        let _ = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Key { hid: 0x04, mods: 0x08, down: true },
            &[],
            None,
            false,
        )
        .unwrap();
        let (_, rel_all) =
            build_win_inputs_for_cmd(&mut st, &InputCommand::ReleaseAll, &[], None, false)
                .unwrap();
        assert!(rel_all.iter().any(|i| i.r#type == INPUT_KEYBOARD && as_key(i).w_vk == 0x41 && (as_key(i).dw_flags & KEYEVENTF_KEYUP) != 0));
        assert!(rel_all.iter().any(|i| i.r#type == INPUT_KEYBOARD && as_key(i).w_vk == 0x5B && (as_key(i).dw_flags & KEYEVENTF_KEYUP) != 0));
        assert_eq!(st.active_synth_mods(), 0);
        assert_eq!(st.explicit_mods, 0);
    }

    #[test]
    fn scales_and_accumulates_wheel_deltas_preserving_polarity_and_remainder() {
        let mut st = WinInputState::default();

        // Sub-threshold increments: 2 * 5 = 10, 2 * 5 = 10, 2 * 5 = 10 -> emits 30 on 3rd call
        let (_, w1) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Wheel { dx: 0, dy: 2 },
            &[],
            None,
            false,
        )
        .unwrap();
        assert!(w1.is_empty());
        let (_, w2) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Wheel { dx: 0, dy: 2 },
            &[],
            None,
            false,
        )
        .unwrap();
        assert!(w2.is_empty());
        let (_, w3) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Wheel { dx: 0, dy: 2 },
            &[],
            None,
            false,
        )
        .unwrap();
        assert_eq!(w3.len(), 1);
        assert_eq!(as_mouse(&w3[0]).dw_flags, MOUSEEVENTF_WHEEL);
        assert_eq!(as_mouse(&w3[0]).mouse_data as i32, 30);
        assert_eq!(st.wheel.acc_y, 0);

        // Remainder preserved across calls: 7 * 5 = 35 -> emits 30, keeps 5; + 5 * 5 = 25 -> emits 30
        let (_, w4) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Wheel { dx: 7, dy: 0 },
            &[],
            None,
            false,
        )
        .unwrap();
        assert_eq!(as_mouse(&w4[0]).dw_flags, MOUSEEVENTF_HWHEEL);
        assert_eq!(as_mouse(&w4[0]).mouse_data as i32, 30);
        assert_eq!(st.wheel.acc_x, 5);
        let (_, w5) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Wheel { dx: 5, dy: 0 },
            &[],
            None,
            false,
        )
        .unwrap();
        assert_eq!(as_mouse(&w5[0]).mouse_data as i32, 30);
        assert_eq!(st.wheel.acc_x, 0);

        // 24px swipe -> 120 (WHEEL_DELTA)
        let (_, w6) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Wheel { dx: -24, dy: -24 },
            &[],
            None,
            false,
        )
        .unwrap();
        assert_eq!(w6.len(), 2);
        assert_eq!(as_mouse(&w6[0]).dw_flags, MOUSEEVENTF_WHEEL);
        assert_eq!(as_mouse(&w6[0]).mouse_data as i32, -120);
        assert_eq!(as_mouse(&w6[1]).dw_flags, MOUSEEVENTF_HWHEEL);
        assert_eq!(as_mouse(&w6[1]).mouse_data as i32, -120);

        // CLI one-shot emits scaled delta immediately without dropping <30
        let (_, w_oneshot) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Wheel { dx: 1, dy: -2 },
            &[],
            None,
            true,
        )
        .unwrap();
        assert_eq!(w_oneshot.len(), 2);
        assert_eq!(as_mouse(&w_oneshot[0]).mouse_data as i32, -10);
        assert_eq!(as_mouse(&w_oneshot[1]).mouse_data as i32, 5);
    }

    #[test]
    fn projects_mouse_abs_display_id_onto_selected_monitor_rect() {
        let monitors = vec![
            MonitorBounds {
                rect: WinRect { left: 0, top: 0, right: 1920, bottom: 1080 },
                is_primary: true,
            },
            MonitorBounds {
                rect: WinRect { left: 1920, top: 0, right: 3840, bottom: 1080 },
                is_primary: false,
            },
        ];
        let vrect = Some(WinRect { left: 0, top: 0, right: 3840, bottom: 1080 });

        // Display 0 left/right edges stay strictly on left monitor
        let (x0_l, y0_t) = map_mouse_abs_to_virtual_desktop(0, 0, 0, &monitors, vrect);
        let (x0_r, _) = map_mouse_abs_to_virtual_desktop(65535, 0, 0, &monitors, vrect);
        assert_eq!((x0_l, y0_t), (0, 0));
        assert!(x0_r < 32768, "expected x0_r < 32768, got {x0_r}");

        // Display 1 left/right edges map strictly onto right monitor
        let (x1_l, _) = map_mouse_abs_to_virtual_desktop(0, 0, 1, &monitors, vrect);
        let (x1_r, y1_b) = map_mouse_abs_to_virtual_desktop(65535, 65535, 1, &monitors, vrect);
        assert!(x1_l > 32768, "expected x1_l > 32768, got {x1_l}");
        assert_eq!((x1_r, y1_b), (65535, 65535));

        // Negative-origin secondary monitor on left [-1920, 0, 0, 1080]
        let neg_monitors = vec![
            MonitorBounds {
                rect: WinRect { left: 0, top: 0, right: 1920, bottom: 1080 },
                is_primary: true,
            },
            MonitorBounds {
                rect: WinRect { left: -1920, top: 0, right: 0, bottom: 1080 },
                is_primary: false,
            },
        ];
        let (nx_l, _) = map_mouse_abs_to_virtual_desktop(0, 0, 1, &neg_monitors, None);
        let (nx_p, _) = map_mouse_abs_to_virtual_desktop(65535, 0, 0, &neg_monitors, None);
        assert_eq!(nx_l, 0);
        assert_eq!(nx_p, 65535);

        // Secondary monitor enumerated before primary: display_id=0 still selects primary, display_id=1 selects secondary
        let reordered = vec![
            MonitorBounds {
                rect: WinRect { left: -1920, top: 0, right: 0, bottom: 1080 },
                is_primary: false,
            },
            MonitorBounds {
                rect: WinRect { left: 0, top: 0, right: 1920, bottom: 1080 },
                is_primary: true,
            },
        ];
        let (rx_p, _) = map_mouse_abs_to_virtual_desktop(0, 0, 0, &reordered, None);
        let (rx_s, _) = map_mouse_abs_to_virtual_desktop(0, 0, 1, &reordered, None);
        assert!(rx_p > 32768, "expected primary at rx_p > 32768, got {rx_p}");
        assert_eq!(rx_s, 0);
    }

    #[test]
    fn failed_sendinput_does_not_mutate_win_input_state() {
        let mut st = WinInputState::default();
        let err = apply_input_with_sender(
            &mut st,
            &InputCommand::Key { hid: 0x06, mods: 0x01, down: true },
            &[],
            None,
            false,
            |_| false,
        );
        assert_eq!(err, Err("sendinput_blocked"));
        assert_eq!(st.explicit_mods, 0);
        assert_eq!(st.active_synth_mods(), 0);
        assert!(st.key_synth.is_empty());

        let mod_err = apply_input_with_sender(
            &mut st,
            &InputCommand::Key { hid: 0xE1, mods: 0, down: true },
            &[],
            None,
            false,
            |_| false,
        );
        assert_eq!(mod_err, Err("sendinput_blocked"));
        assert_eq!(st.explicit_mods, 0);
    }

    #[test]
    fn mod_hid_tracks_and_releases_synthetic_other_mods_on_keyup() {
        let mut st = WinInputState::default();

        // Press Right Shift (0xE5, mod_bit=0x20) with synthetic Left Ctrl (mods=0x01)
        let (_, down_rshift) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Key { hid: 0xE5, mods: 0x01, down: true },
            &[],
            None,
            false,
        )
        .unwrap();
        assert!(down_rshift.iter().any(|i| i.r#type == INPUT_KEYBOARD && as_key(i).w_vk == 0xA2 && (as_key(i).dw_flags & KEYEVENTF_KEYUP) == 0));
        assert!(down_rshift.iter().any(|i| i.r#type == INPUT_KEYBOARD && as_key(i).w_vk == 0xA1 && (as_key(i).dw_flags & KEYEVENTF_KEYUP) == 0));
        assert_eq!(st.active_synth_mods(), 0x01);

        // Release Right Shift while no other key needs Ctrl -> releases BOTH Right Shift and synthetic Left Ctrl
        let (_, up_rshift) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Key { hid: 0xE5, mods: 0, down: false },
            &[],
            None,
            false,
        )
        .unwrap();
        assert!(up_rshift.iter().any(|i| i.r#type == INPUT_KEYBOARD && as_key(i).w_vk == 0xA1 && (as_key(i).dw_flags & KEYEVENTF_KEYUP) != 0));
        assert!(up_rshift.iter().any(|i| i.r#type == INPUT_KEYBOARD && as_key(i).w_vk == 0xA2 && (as_key(i).dw_flags & KEYEVENTF_KEYUP) != 0));
        assert_eq!(st.active_synth_mods(), 0);
        assert_eq!(st.explicit_mods, 0);

        // Shared synthetic Left Ctrl across Right Shift (0xE5) and 'A' (0x04): releasing 0xE5 keeps Ctrl held until 'A' releases
        build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Key { hid: 0xE5, mods: 0x01, down: true },
            &[],
            None,
            false,
        )
        .unwrap();
        build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Key { hid: 0x04, mods: 0x01, down: true },
            &[],
            None,
            false,
        )
        .unwrap();
        let (_, up_rshift_shared) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Key { hid: 0xE5, mods: 0x01, down: false },
            &[],
            None,
            false,
        )
        .unwrap();
        assert!(up_rshift_shared.iter().any(|i| i.r#type == INPUT_KEYBOARD && as_key(i).w_vk == 0xA1 && (as_key(i).dw_flags & KEYEVENTF_KEYUP) != 0));
        assert!(!up_rshift_shared.iter().any(|i| i.r#type == INPUT_KEYBOARD && as_key(i).w_vk == 0xA2));
        assert_eq!(st.active_synth_mods(), 0x01);

        let (_, up_a) = build_win_inputs_for_cmd(
            &mut st,
            &InputCommand::Key { hid: 0x04, mods: 0, down: false },
            &[],
            None,
            false,
        )
        .unwrap();
        assert!(up_a.iter().any(|i| i.r#type == INPUT_KEYBOARD && as_key(i).w_vk == 0xA2 && (as_key(i).dw_flags & KEYEVENTF_KEYUP) != 0));
        assert_eq!(st.active_synth_mods(), 0);
    }
}
