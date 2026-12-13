use std::env;
use std::io::{self, BufRead, Write};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub mod edid;
pub mod input;
pub mod relay;
pub mod rpc_json;
pub mod sim;
pub mod transport;
pub mod vcp;
pub mod wol;

pub use rpc_json::parse_rpc_line;
pub use sim::SimBus;
pub use vcp::{
    hex_byte, is_hard_blocked, json_escape, parse_mccs_vcp_list, parse_vcp_code, parse_vcp_u16,
    HARD_BLOCKED_VCP, SAFE_SNAPSHOT_CODES,
};
pub use wol::{build_wol_packet, send_wol, send_wol_opts, validate_wol_broadcast};

fn native_dispatch_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn dispatch_native_wol(args: &[String]) -> String {
    let Some(mac) = args.get(1) else {
        return "{\"ok\":false,\"error\":\"missing_mac\"}".to_string();
    };
    let bcast = args.get(2).map(|s| s.as_str()).unwrap_or("255.255.255.255");
    let port = match args.get(3) {
        Some(raw) => match raw.parse::<u16>() {
            Ok(p) => p,
            Err(_) => return "{\"ok\":false,\"error\":\"invalid_wol_port\"}".to_string(),
        },
        None => 9,
    };
    let burst = match args.get(4) {
        Some(raw) => match raw.parse::<u8>() {
            Ok(b) if (1..=5).contains(&b) => b,
            _ => return "{\"ok\":false,\"error\":\"invalid_wol_burst\"}".to_string(),
        },
        None => 1,
    };
    match send_wol_opts(mac, bcast, port, burst) {
        Ok(()) => format!(
            "{{\"ok\":true,\"via\":\"panedeck-hw-wol\",\"mac\":{},\"broadcast\":{},\"port\":{}}}",
            json_escape(mac),
            json_escape(bcast),
            port
        ),
        Err(e) => format!("{{\"ok\":false,\"error\":{}}}", json_escape(&e)),
    }
}

pub fn dispatch_native(args: &[String]) -> String {
    let cmd = args.first().map(|s| s.as_str()).unwrap_or("");
    if cmd == "raw" {
        return "{\"ok\":false,\"error\":\"raw_vcp_disabled\"}".to_string();
    }
    if cmd == "info" {
        return format!(
            "{{\"ok\":true,\"worker\":\"panedeck-hw\",\"version\":{},\"platform\":{},\"arch\":{},\"blocklist\":[\"0x04\",\"0x05\",\"0x06\",\"0x08\",\"0x0A\",\"0xB0\"]}}",
            json_escape(env!("CARGO_PKG_VERSION")),
            json_escape(env::consts::OS),
            json_escape(env::consts::ARCH)
        );
    }
    if cmd == "wol" {
        return dispatch_native_wol(args);
    }
    if cmd == "input" && args.get(1).map(|s| s.as_str()) == Some("ping") {
        if let Ok(mut guard) = input::global_deadman().lock() {
            if guard.has_held() {
                guard.last_activity = Some(Instant::now());
            }
        }
        return "{\"ok\":true,\"via\":\"deadman-keepalive\",\"action\":\"ping\"}".to_string();
    }
    let parsed_input = if cmd == "input" {
        match input::parse_input_args(args) {
            Ok(parsed) => Some(parsed),
            Err(err) => return format!("{{\"ok\":false,\"error\":{}}}", json_escape(err)),
        }
    } else {
        None
    };
    if cmd == "get" && args.get(1).and_then(|s| parse_vcp_code(s)).is_none() {
        return "{\"ok\":false,\"error\":\"invalid_vcp_code\"}".to_string();
    }
    // Kernel/IPC-enforced VCP factory-reset blocklist & value validation BEFORE touching any bus driver
    if cmd == "set" {
        let Some(code) = args.get(1).and_then(|s| parse_vcp_code(s)) else {
            return "{\"ok\":false,\"error\":\"invalid_vcp_code\"}".to_string();
        };
        if is_hard_blocked(code) {
            return format!(
                "{{\"ok\":false,\"error\":\"blocked_factory_reset_vcp\",\"code\":{}}}",
                json_escape(&hex_byte(code))
            );
        }
        if args.get(2).and_then(|s| parse_vcp_u16(s)).is_none() {
            return "{\"ok\":false,\"error\":\"invalid_vcp_value\"}".to_string();
        }
    }
    let is_release_all = matches!(parsed_input, Some(input::InputCommand::ReleaseAll));
    let output = {
        let _guard = native_dispatch_lock().lock().unwrap_or_else(|e| e.into_inner());
        if is_release_all {
            dispatch_release_all_with(transport::dispatch)
        } else {
            transport::dispatch(args)
        }
    };
    if let Some(output) = output {
        if let Some(parsed) = parsed_input {
            if output.contains("\"ok\":true") {
                if let Ok(mut guard) = input::global_deadman().lock() {
                    guard.record(&parsed, Instant::now());
                }
            }
        }
        return output;
    }
    "{\"ok\":false,\"error\":\"ddc_transport_unavailable\"}".to_string()
}

pub fn dispatch_once(args: &[String], sim: bool) -> String {
    if sim {
        let mut bus = SimBus::new();
        bus.dispatch(args)
    } else {
        dispatch_native(args)
    }
}

fn release_deadman_inputs_with<F>(keys: &[u16], buttons: &[u8], mut run_cmd: F) -> Option<String>
where
    F: FnMut(&[String]) -> Option<String>,
{
    for &hid in keys {
        let _ = run_cmd(&[
            "input".into(),
            "key".into(),
            hid.to_string(),
            "0".into(),
            "0".into(),
        ]);
    }
    for &btn in buttons {
        let _ = run_cmd(&[
            "input".into(),
            "mouse-btn".into(),
            btn.to_string(),
            "0".into(),
        ]);
    }
    run_cmd(&["input".into(), "release-all".into()])
}

fn dispatch_release_all_with<F>(run_cmd: F) -> Option<String>
where
    F: FnMut(&[String]) -> Option<String>,
{
    let (keys, buttons) = input::global_deadman()
        .lock()
        .ok()
        .map(|mut st| st.take_release_all())
        .unwrap_or_default();
    release_deadman_inputs_with(&keys, &buttons, run_cmd)
}

fn release_expired_deadman_inputs(keys: &[u16], buttons: &[u8]) {
    let _guard = native_dispatch_lock().lock().unwrap_or_else(|e| e.into_inner());
    let _ = release_deadman_inputs_with(keys, buttons, transport::dispatch);
}

pub fn run_stdio_daemon(sim: bool) {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    let mut sim_bus = SimBus::new();

    if !sim {
        std::thread::spawn(|| loop {
            std::thread::sleep(Duration::from_millis(250));
            let expired = input::global_deadman()
                .lock()
                .ok()
                .and_then(|mut st| {
                    if st.is_expired(Instant::now()) {
                        Some(st.take_release_all())
                    } else {
                        None
                    }
                });
            if let Some((keys, buttons)) = expired {
                release_expired_deadman_inputs(&keys, &buttons);
            }
        });
    }

    for line_res in stdin.lock().lines() {
        let Ok(line) = line_res else {
            break;
        };
        let Some((id, args)) = parse_rpc_line(&line) else {
            continue;
        };
        let payload = if sim {
            sim_bus.dispatch(&args)
        } else {
            dispatch_native(&args)
        };
        let _ = writeln!(out, "{{\"id\":{},\"result\":{}}}", id, payload);
        let _ = out.flush();
    }

    if !sim {
        let _guard = native_dispatch_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _ = dispatch_release_all_with(|args| transport::dispatch(args));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_stdio_rpc_line() {
        let parsed = parse_rpc_line(r#"{"id":42,"args":["set","0x10","70"]}"#).unwrap();
        assert_eq!(parsed.0, 42);
        assert_eq!(parsed.1, vec!["set", "0x10", "70"]);

        let brackets =
            parse_rpc_line(r#"{"id":7,"args":["note","foo]bar\"baz[0]","done"]}"#).unwrap();
        assert_eq!(brackets.0, 7);
        assert_eq!(brackets.1, vec!["note", r#"foo]bar"baz[0]"#, "done"]);

        let escaped =
            parse_rpc_line(r#"{"args":["input","text-utf8","a\nb\tc"],"id":9}"#).unwrap();
        assert_eq!(escaped.0, 9);
        assert_eq!(escaped.1, vec!["input", "text-utf8", "a\nb\tc"]);
    }

    #[test]
    fn raw_vcp_command_is_unconditionally_rejected() {
        let mut bus = SimBus::new();
        assert!(bus.dispatch(&["raw".into()]).contains("raw_vcp_disabled"));
        assert!(dispatch_native(&["raw".into()]).contains("raw_vcp_disabled"));
    }

    #[test]
    fn set_and_get_validate_code_and_value_before_os_dispatch() {
        assert!(dispatch_native(&["set".into(), "0x10".into(), "abc".into()]).contains("invalid_vcp_value"));
        assert!(dispatch_native(&["set".into(), "0x10".into(), "70000".into()]).contains("invalid_vcp_value"));
        assert!(dispatch_native(&["get".into(), "abc".into()]).contains("invalid_vcp_code"));
        assert!(dispatch_native(&["wol".into(), "02:11:22:33:44:55".into(), "192.168.1.255".into(), "9".into(), "99".into()]).contains("invalid_wol_burst"));
    }

    #[test]
    fn input_ping_refreshes_held_deadman_timestamp() {
        let past = Instant::now() - Duration::from_millis(1900);
        {
            let mut guard = input::global_deadman().lock().unwrap();
            guard.record(&input::InputCommand::MouseBtn { button: 1, down: true }, past);
        }
        let resp = dispatch_native(&["input".into(), "ping".into()]);
        assert!(resp.contains("\"ok\":true") && resp.contains("\"ping\""), "{resp}");
        {
            let mut guard = input::global_deadman().lock().unwrap();
            assert!(!guard.is_expired(Instant::now() + Duration::from_millis(200)));
            let _ = guard.take_release_all();
        }
    }

    #[test]
    fn explicit_release_all_flushes_held_non_modifier_keys_and_buttons() {
        {
            let mut guard = input::global_deadman().lock().unwrap();
            let _ = guard.take_release_all();
            let now = Instant::now();
            guard.record(&input::InputCommand::Key { hid: 0x1A, mods: 0, down: true }, now);
            guard.record(&input::InputCommand::Key { hid: 0xE1, mods: 0, down: true }, now);
            guard.record(&input::InputCommand::MouseBtn { button: 1, down: true }, now);
        }
        let mut recorded: Vec<Vec<String>> = Vec::new();
        let res = dispatch_release_all_with(|cmd| {
            recorded.push(cmd.to_vec());
            Some("{\"ok\":true}".to_string())
        });
        assert!(res.as_deref() == Some("{\"ok\":true}"));
        assert_eq!(
            recorded,
            vec![
                vec!["input".to_string(), "key".to_string(), "26".to_string(), "0".to_string(), "0".to_string()],
                vec!["input".to_string(), "key".to_string(), "225".to_string(), "0".to_string(), "0".to_string()],
                vec!["input".to_string(), "mouse-btn".to_string(), "1".to_string(), "0".to_string()],
                vec!["input".to_string(), "release-all".to_string()],
            ]
        );
        let guard = input::global_deadman().lock().unwrap();
        assert!(!guard.has_held());
    }
}
