//! Cross-platform hardware display transport router.

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
mod windows_ddc;
#[cfg(target_os = "windows")]
mod windows_input;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
mod linux_i2c;
#[cfg(target_os = "linux")]
mod linux_input;

#[cfg(any(target_os = "windows", target_os = "linux"))]
pub const SAFE_SNAPSHOT_VCP: &[u8] = &[
    0x10, 0x12, 0x14, 0x60, 0x62, 0x8D, 0xA5, 0xD6, 0xDC,
    0xE0, 0xE1, 0xE2, 0xE3, 0xE4, 0xE5, 0xE6, 0xE7, 0xE8,
    0xE9, 0xEB, 0xF0, 0xF1, 0xF4, 0xF5, 0xF6,
];

#[cfg(any(target_os = "windows", target_os = "linux"))]
pub const STATUS_FAST_VCP: &[u8] = &[0x10, 0x12, 0x14, 0x60, 0x62, 0x8D, 0xA5, 0xD6, 0xDC];

#[cfg(any(target_os = "windows", target_os = "linux"))]
pub const STATUS_FULL_VCP: &[u8] = &[
    0x10, 0x12, 0x14, 0x60, 0x62, 0x86, 0x87, 0x8D,
    0xA5, 0xAC, 0xAE, 0xD6, 0xDC, 0xDF, 0xE0, 0xE6, 0xE9, 0xEB, 0xF0,
];

#[allow(dead_code)]
pub fn parse_service_flag(args: &[String]) -> Option<usize> {
    let mut i = 0;
    while i + 1 < args.len() {
        if args[i] == "--service" {
            return args[i + 1].parse::<usize>().ok();
        }
        i += 1;
    }
    None
}

#[allow(dead_code)]
pub fn parse_str_flag<'a>(args: &'a [String], flag: &str) -> Option<&'a str> {
    let mut i = 0;
    while i + 1 < args.len() {
        if args[i] == flag {
            return Some(args[i + 1].as_str());
        }
        i += 1;
    }
    None
}

pub fn dispatch(args: &[String]) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        return Some(macos::dispatch(args));
    }
    #[cfg(target_os = "windows")]
    {
        return Some(windows::dispatch(args));
    }
    #[cfg(target_os = "linux")]
    {
        return Some(linux::dispatch(args));
    }
    #[allow(unreachable_code)]
    None
}
