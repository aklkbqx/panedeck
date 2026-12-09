use std::process::Command;
use std::time::Duration;

use crate::rpc_json::{extract_json_scalar, JsonScalar};
use crate::{
    build_wol_packet, hex_byte, is_hard_blocked, json_escape, parse_vcp_code,
    validate_wol_broadcast,
};

const MAX_BATCH_CODES: usize = 32;

#[derive(Debug, Clone, Copy, Default)]
pub struct RelayPolicy {
    pub wol_only: bool,
    pub allow_power: bool,
}

fn parse_u32_auto(raw: &str) -> Option<u32> {
    let s = raw.trim();
    if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        u32::from_str_radix(hex, 16).ok()
    } else {
        s.parse::<u32>().ok()
    }
}

pub(crate) fn extract_json_field(body: &str, key: &str) -> Option<String> {
    match extract_json_scalar(body, key)? {
        JsonScalar::String(s) | JsonScalar::Number(s) => Some(s),
        JsonScalar::Bool(b) => Some(b.to_string()),
        JsonScalar::Null => None,
    }
}

pub(crate) fn parse_query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return Some(v);
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn run_macos_lock_screen() {
    use std::ffi::c_void;
    extern "C" {
        fn dlopen(filename: *const i8, flag: i32) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const i8) -> *mut c_void;
        fn dlclose(handle: *mut c_void) -> i32;
    }
    const RTLD_LAZY: i32 = 1;
    let path = b"/System/Library/PrivateFrameworks/login.framework/Versions/Current/login\0";
    let sym = b"SACLockScreenImmediate\0";
    unsafe {
        let handle = dlopen(path.as_ptr() as *const i8, RTLD_LAZY);
        if !handle.is_null() {
            let func_ptr = dlsym(handle, sym.as_ptr() as *const i8);
            if !func_ptr.is_null() {
                let lock_fn: extern "C" fn() = std::mem::transmute(func_ptr);
                lock_fn();
                dlclose(handle);
                return;
            }
            dlclose(handle);
        }
    }
    let _ = Command::new("/usr/bin/pmset").arg("displaysleepnow").status();
}

#[cfg(target_os = "windows")]
fn run_windows_sleep() {
    #[link(name = "powrprof")]
    extern "system" {
        fn SetSuspendState(hibernate: u8, force_critical: u8, disable_wake_event: u8) -> u8;
    }
    unsafe {
        let _ = SetSuspendState(0, 0, 0);
    }
}

fn spawn_os_power_command(action: &str, delay_sec: u64) -> Result<(), &'static str> {
    if !matches!(action, "lock" | "sleep" | "reboot" | "shutdown") {
        return Err("unsupported_power_action");
    }
    let wait = Duration::from_secs(delay_sec.min(30));
    let sleep_dur = if action == "lock" {
        wait.min(Duration::from_millis(150))
    } else {
        wait.max(Duration::from_millis(200))
    };
    let act_owned = action.to_string();
    std::thread::spawn(move || {
        if !sleep_dur.is_zero() {
            std::thread::sleep(sleep_dur);
        }
        #[cfg(target_os = "macos")]
        {
            match act_owned.as_str() {
                "lock" => run_macos_lock_screen(),
                "sleep" => {
                    let _ = Command::new("/usr/bin/pmset").arg("sleepnow").status();
                }
                "reboot" => {
                    let _ = Command::new("/usr/bin/osascript")
                        .args(["-e", "tell application \"System Events\" to restart"])
                        .status();
                }
                "shutdown" => {
                    let _ = Command::new("/usr/bin/osascript")
                        .args(["-e", "tell application \"System Events\" to shut down"])
                        .status();
                }
                _ => {}
            }
        }
        #[cfg(target_os = "windows")]
        {
            match act_owned.as_str() {
                "lock" => {
                    let _ = Command::new("rundll32.exe")
                        .arg("user32.dll,LockWorkStation")
                        .status();
                }
                "sleep" => run_windows_sleep(),
                "reboot" => {
                    let _ = Command::new("shutdown.exe").args(["/r", "/t", "0"]).status();
                }
                "shutdown" => {
                    let _ = Command::new("shutdown.exe").args(["/s", "/t", "0"]).status();
                }
                _ => {}
            }
        }
        #[cfg(target_os = "linux")]
        {
            let (bin, args): (&str, &[&str]) = match act_owned.as_str() {
                "lock" => ("loginctl", &["lock-sessions"]),
                "sleep" => ("systemctl", &["suspend"]),
                "reboot" => ("systemctl", &["reboot"]),
                "shutdown" => ("systemctl", &["poweroff"]),
                _ => return,
            };
            let _ = Command::new(bin).args(args).status();
        }
    });
    Ok(())
}

pub(crate) fn format_capabilities_json(policy: RelayPolicy) -> String {
    if policy.wol_only {
        return r#"["wol"]"#.to_string();
    }
    let mut caps = vec!["vcp", "vcp-batch", "displays", "wol", "remote-health"];
    if policy.allow_power {
        caps.push("power");
    }
    let quoted: Vec<String> = caps.into_iter().map(json_escape).collect();
    format!("[{}]", quoted.join(","))
}

fn handle_wol_route<F: FnMut(&[String]) -> String>(body: &str, dispatch: &mut F) -> (u16, String) {
    let Some(mac_str) = extract_json_field(body, "mac") else {
        return (400, r#"{"ok":false,"error":"missing_mac"}"#.to_string());
    };
    if build_wol_packet(&mac_str).is_err() {
        return (400, r#"{"ok":false,"error":"invalid_mac"}"#.to_string());
    }
    let bcast_str = extract_json_field(body, "broadcast")
        .unwrap_or_else(|| "255.255.255.255".to_string());
    if validate_wol_broadcast(&bcast_str).is_err() {
        return (400, r#"{"ok":false,"error":"invalid_broadcast_ip"}"#.to_string());
    }
    let port_val: u16 = match extract_json_field(body, "port") {
        Some(raw) => match raw.parse::<u16>() {
            Ok(p) if p == 7 || p == 9 => p,
            _ => return (400, r#"{"ok":false,"error":"invalid_wol_port"}"#.to_string()),
        },
        None => 9,
    };
    let burst_val: u8 = extract_json_field(body, "burst")
        .and_then(|s| s.parse::<u8>().ok())
        .unwrap_or(3)
        .clamp(1, 5);
    let out = dispatch(&[
        "wol".into(),
        mac_str,
        bcast_str,
        port_val.to_string(),
        burst_val.to_string(),
    ]);
    (200, out)
}

fn handle_power_route(body: &str, policy: RelayPolicy) -> (u16, String) {
    if !policy.allow_power {
        return (403, r#"{"ok":false,"error":"power_disabled"}"#.to_string());
    }
    let Some(action) = extract_json_field(body, "action") else {
        return (400, r#"{"ok":false,"error":"missing_action"}"#.to_string());
    };
    let act_lc = action.trim().to_ascii_lowercase();
    if !matches!(act_lc.as_str(), "lock" | "sleep" | "reboot" | "shutdown") {
        return (400, r#"{"ok":false,"error":"invalid_power_action"}"#.to_string());
    }
    let delay_sec: u64 = extract_json_field(body, "delaySec")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(1)
        .min(30);
    if cfg!(test) {
        return (
            200,
            format!(
                r#"{{"ok":true,"action":{},"delaySec":{},"scheduled":true}}"#,
                json_escape(&act_lc),
                delay_sec
            ),
        );
    }
    match spawn_os_power_command(&act_lc, delay_sec) {
        Ok(()) => (
            200,
            format!(
                r#"{{"ok":true,"action":{},"delaySec":{},"scheduled":true}}"#,
                json_escape(&act_lc),
                delay_sec
            ),
        ),
        Err(err) => (501, format!(r#"{{"ok":false,"error":{}}}"#, json_escape(err))),
    }
}

fn append_service_arg(args: &mut Vec<String>, raw_service: Option<&str>) {
    if let Some(raw) = raw_service {
        if let Ok(idx) = raw.trim().parse::<u8>() {
            if idx <= 11 {
                args.push("--service".into());
                args.push(idx.to_string());
            }
        }
    }
}

fn handle_post_vcp<F: FnMut(&[String]) -> String>(body: &str, dispatch: &mut F) -> (u16, String) {
    let Some(code_str) = extract_json_field(body, "code") else {
        return (400, r#"{"ok":false,"error":"missing_code"}"#.to_string());
    };
    let Some(val_str) = extract_json_field(body, "value") else {
        return (400, r#"{"ok":false,"error":"missing_value"}"#.to_string());
    };
    if let Some(code_u32) = parse_u32_auto(&code_str) {
        if code_u32 <= 255 && is_hard_blocked(code_u32 as u8) {
            return (403, r#"{"ok":false,"error":"blocked_factory_reset_vcp"}"#.to_string());
        }
    }
    let mut cmd = vec!["set".into(), code_str, val_str];
    let svc = extract_json_field(body, "serviceIndex");
    append_service_arg(&mut cmd, svc.as_deref());
    (200, dispatch(&cmd))
}

fn extract_active_display_json<F: FnMut(&[String]) -> String>(
    policy: RelayPolicy,
    dispatch: &mut F,
) -> Option<String> {
    if policy.wol_only {
        return None;
    }
    let raw = dispatch(&["display".into()]);
    let w = extract_json_field(&raw, "pixelWidth").and_then(|s| s.parse::<u32>().ok())?;
    let h = extract_json_field(&raw, "pixelHeight").and_then(|s| s.parse::<u32>().ok())?;
    if w == 0 || h == 0 {
        return None;
    }
    let ratio = extract_json_field(&raw, "aspectRatio")
        .unwrap_or_else(|| crate::edid::derive_aspect_ratio(w, h).to_string());
    Some(format!(
        r#"{{"width":{},"height":{},"aspectRatio":{}}}"#,
        w,
        h,
        json_escape(&ratio)
    ))
}

pub(crate) fn dispatch_authorized_route<F: FnMut(&[String]) -> String>(
    method: &str,
    path: &str,
    query: &str,
    body: &str,
    policy: RelayPolicy,
    dispatch: &mut F,
) -> (u16, String) {
    match (method, path) {
        ("GET", "/remote/health") => {
            let power_caps = if policy.allow_power {
                r#"["lock","sleep","reboot","shutdown"]"#
            } else {
                "[]"
            };
            let active_display_field = extract_active_display_json(policy, dispatch)
                .map(|v| format!(r#","activeDisplay":{v}"#))
                .unwrap_or_default();
            (
                200,
                format!(
                    r#"{{"ok":true,"service":"panedeck-peer-relay","version":{},"os":{},"capabilities":{},"powerCapabilities":{},"remoteReady":false,"macAddresses":[]{}}}"#,
                    json_escape(env!("CARGO_PKG_VERSION")),
                    json_escape(std::env::consts::OS),
                    format_capabilities_json(policy),
                    power_caps,
                    active_display_field,
                ),
            )
        }
        ("POST", "/wol") => handle_wol_route(body, dispatch),
        ("POST", "/power") => handle_power_route(body, policy),
        ("GET", "/vcp") => {
            let Some(code) = parse_query_param(query, "code") else {
                return (400, r#"{"ok":false,"error":"missing_code"}"#.to_string());
            };
            if parse_vcp_code(code).is_none() {
                return (400, r#"{"ok":false,"error":"invalid_vcp_code"}"#.to_string());
            }
            let mut cmd = vec!["get".into(), code.to_string()];
            append_service_arg(&mut cmd, parse_query_param(query, "service"));
            (200, dispatch(&cmd))
        }
        ("GET", "/vcp/batch") => {
            let codes_raw = parse_query_param(query, "codes").unwrap_or("");
            let svc_param = parse_query_param(query, "service");
            let decoded_list = codes_raw.replace("%2C", ",").replace("%2c", ",");
            let mut seen = Vec::new();
            let mut entries = Vec::new();
            for raw_code in decoded_list.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                let Some(code_u8) = parse_vcp_code(raw_code) else {
                    continue;
                };
                if seen.contains(&code_u8) {
                    continue;
                }
                seen.push(code_u8);
                if seen.len() > MAX_BATCH_CODES {
                    break;
                }
                let norm_hex = hex_byte(code_u8);
                let mut cmd = vec!["get".into(), norm_hex.clone()];
                append_service_arg(&mut cmd, svc_param);
                let out = dispatch(&cmd);
                let is_err = matches!(
                    extract_json_scalar(&out, "ok"),
                    Some(JsonScalar::Bool(false))
                ) || extract_json_scalar(&out, "error").is_some();
                if !is_err {
                    entries.push(format!("{}:{}", json_escape(&norm_hex), out));
                }
            }
            (200, format!(r#"{{"ok":true,"values":{{{}}}}}"#, entries.join(",")))
        }
        ("POST", "/vcp") => handle_post_vcp(body, dispatch),
        ("GET", "/displays") => {
            let skip_probe = parse_query_param(query, "skipDdcProbe") == Some("1");
            let args: Vec<String> = if skip_probe {
                vec!["displays".into(), "--no-ddc-probe".into()]
            } else {
                vec!["displays".into()]
            };
            (200, dispatch(&args))
        }
        ("GET", "/usb")
        | ("POST", "/kvm/start")
        | ("POST", "/kvm/stop")
        | ("POST", "/audio/start")
        | ("POST", "/audio/stop") => (
            501,
            r#"{"ok":false,"error":"not_implemented_in_rust_relay"}"#.to_string(),
        ),
        _ => (404, r#"{"ok":false,"error":"not_found"}"#.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_displays_honors_skip_probe_and_batch_normalizes_and_filters() {
        let mut seen_args: Vec<Vec<String>> = Vec::new();
        let mut disp = |args: &[String]| -> String {
            seen_args.push(args.to_vec());
            if args.first().map(|s| s.as_str()) == Some("get") {
                match args.get(1).map(|s| s.as_str()) {
                    Some("0x10") => r#"{"ok":true,"code":16,"current":70,"max":100}"#.to_string(),
                    Some("0x60") => r#"{"ok":false,"error":"no_response"}"#.to_string(),
                    _ => r#"{"ok":true,"code":18,"current":50,"max":100}"#.to_string(),
                }
            } else if args.first().map(|s| s.as_str()) == Some("display") {
                r#"{"ok":true,"pixelWidth":5120,"pixelHeight":1440,"aspectRatio":"32:9"}"#.to_string()
            } else {
                r#"{"ok":true,"displays":[]}"#.to_string()
            }
        };

        let (st, _) = dispatch_authorized_route("GET", "/displays", "skipDdcProbe=1", "", RelayPolicy::default(), &mut disp);
        assert_eq!(st, 200);

        let (st_b, body_b) = dispatch_authorized_route("GET", "/vcp/batch", "codes=16%2C0x60%2C0x12", "", RelayPolicy::default(), &mut disp);
        assert_eq!(st_b, 200);
        assert!(body_b.contains("\"0x10\":"), "{body_b}");
        assert!(body_b.contains("\"0x12\":"), "{body_b}");
        assert!(!body_b.contains("\"0x60\":"), "failed VCP read must be omitted: {body_b}");

        let (st_h, body_h) = dispatch_authorized_route("GET", "/remote/health", "", "", RelayPolicy::default(), &mut disp);
        assert_eq!(st_h, 200);
        assert!(body_h.contains("\"activeDisplay\":{\"width\":5120,\"height\":1440,\"aspectRatio\":\"32:9\"}"), "{body_h}");
        assert_eq!(seen_args[0], vec!["displays", "--no-ddc-probe"]);
    }

    #[test]
    fn remote_health_derives_aspect_ratio_when_display_omits_it() {
        let cases = [
            (5120u32, 1440u32, "32:9"),
            (3440u32, 1440u32, "21:9"),
            (1600u32, 1200u32, "16:10"),
            (3840u32, 2160u32, "16:9"),
        ];
        for (w, h, expected_ratio) in cases {
            let mut disp = |args: &[String]| -> String {
                if args.first().map(|s| s.as_str()) == Some("display") {
                    format!(r#"{{"ok":true,"pixelWidth":{w},"pixelHeight":{h}}}"#)
                } else {
                    r#"{"ok":true}"#.to_string()
                }
            };
            let (status, body) = dispatch_authorized_route(
                "GET",
                "/remote/health",
                "",
                "",
                RelayPolicy::default(),
                &mut disp,
            );
            assert_eq!(status, 200);
            assert!(
                body.contains(&format!(
                    "\"activeDisplay\":{{\"width\":{w},\"height\":{h},\"aspectRatio\":\"{expected_ratio}\"}}"
                )),
                "{body}"
            );
        }
    }
}
