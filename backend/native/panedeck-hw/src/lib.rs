use std::collections::BTreeMap;
use std::env;
use std::io::{self, BufRead, Write};
use std::net::UdpSocket;

pub mod edid;
pub mod relay;
pub mod transport;

/// Kernel/IPC-enforced hard blocklist for factory-reset & NVRAM-destructive VCP codes.
/// Writes to these codes are unconditionally rejected by panedeck-hw.
pub const HARD_BLOCKED_VCP: &[u8] = &[
    0x04, // Restore Factory Defaults
    0x05, // Restore Factory Luminance/Contrast
    0x06, // Restore Factory Geometry
    0x08, // Restore Factory Color Defaults
    0x0A, // Restore Factory TV Defaults
    0xB0, // Store/Restore Settings
];

/// Safe read-only codes for Tier-1 "Teach Your Monitor" snapshots.
pub const SAFE_SNAPSHOT_CODES: &[u8] = &[
    0x10, 0x12, 0x14, 0x60, 0x62, 0x8D, 0xA5, 0xD6, 0xDC, 0xE0, 0xE1, 0xE2, 0xE3, 0xE4, 0xE5,
    0xE6, 0xE7, 0xE8, 0xE9, 0xEB, 0xF0, 0xF1, 0xF4, 0xF5, 0xF6,
];

pub fn is_hard_blocked(code: u8) -> bool {
    HARD_BLOCKED_VCP.contains(&code)
}

pub fn parse_vcp_u16(raw: &str) -> Option<u16> {
    let s = raw.trim();
    if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        u16::from_str_radix(hex, 16).ok()
    } else {
        s.parse::<u16>().ok()
    }
}

pub fn parse_vcp_code(raw: &str) -> Option<u8> {
    let v = parse_vcp_u16(raw)?;
    if v <= 0xFF {
        Some(v as u8)
    } else {
        None
    }
}

pub fn hex_byte(code: u8) -> String {
    format!("0x{:02X}", code)
}

/// Extract safe 2-digit hex VCP codes from an MCCS 0xF3 capabilities string.
pub fn parse_mccs_vcp_list(caps: &str) -> Vec<u8> {
    let lower = caps.to_ascii_lowercase();
    let Some(idx) = lower.find("vcp(") else {
        return Vec::new();
    };
    let bytes = caps.as_bytes();
    let mut depth = 0i32;
    let mut body = String::new();
    for &b in &bytes[idx + 4..] {
        let ch = b as char;
        if ch == '(' {
            depth += 1;
            continue;
        }
        if ch == ')' {
            if depth == 0 {
                break;
            }
            depth -= 1;
            continue;
        }
        if depth == 0 {
            body.push(ch);
        }
    }
    let mut out = Vec::new();
    for tok in body.split_whitespace() {
        if tok.len() == 2 {
            if let Ok(code) = u8::from_str_radix(tok, 16) {
                if !is_hard_blocked(code) && !out.contains(&code) {
                    out.push(code);
                }
            }
        }
    }
    out
}

/// Build a standard 102-byte Wake-on-LAN magic packet from a MAC address string.
pub fn build_wol_packet(mac_str: &str) -> Result<[u8; 102], String> {
    let clean: String = mac_str
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .collect();
    if clean.len() != 12 {
        return Err("invalid_mac_address".to_string());
    }
    let mut mac = [0u8; 6];
    for i in 0..6 {
        mac[i] = u8::from_str_radix(&clean[i * 2..i * 2 + 2], 16)
            .map_err(|_| "invalid_mac_hex".to_string())?;
    }
    let mut pkt = [0u8; 102];
    for b in &mut pkt[0..6] {
        *b = 0xFF;
    }
    for i in 0..16 {
        let start = 6 + i * 6;
        pkt[start..start + 6].copy_from_slice(&mac);
    }
    Ok(pkt)
}

pub fn send_wol(mac_str: &str, broadcast: &str) -> Result<(), String> {
    let pkt = build_wol_packet(mac_str)?;
    let sock = UdpSocket::bind("0.0.0.0:0").map_err(|e| format!("wol_bind_failed: {e}"))?;
    sock.set_broadcast(true)
        .map_err(|e| format!("wol_broadcast_failed: {e}"))?;
    let target = if broadcast.contains(':') {
        broadcast.to_string()
    } else {
        format!("{broadcast}:9")
    };
    sock.send_to(&pkt, &target)
        .map_err(|e| format!("wol_send_failed: {e}"))?;
    Ok(())
}

pub fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

struct SimMonitor {
    id: &'static str,
    name: &'static str,
    edid_pnp: &'static str,
    model_hex: &'static str,
    width: u32,
    height: u32,
    refresh_hz: u32,
    gamma: i32,
    values: BTreeMap<u8, (u16, u16)>,
}

/// Multi-monitor simulated bus for deterministic cross-OS tests (`PANEDECK_HW_SIM=1`).
pub struct SimBus {
    monitors: Vec<SimMonitor>,
}

impl Default for SimBus {
    fn default() -> Self {
        Self::new()
    }
}

impl SimBus {
    pub fn new() -> Self {
        let mut m0 = BTreeMap::new();
        m0.insert(0x10, (72, 100)); // Brightness
        m0.insert(0x12, (50, 100)); // Contrast
        m0.insert(0x14, (5, 11));   // Color temp 6500K
        m0.insert(0x60, (15, 255)); // DisplayPort
        m0.insert(0x62, (40, 100)); // Volume
        m0.insert(0x8D, (2, 2));    // Unmuted
        m0.insert(0xA5, (0, 65535));// PBP off
        m0.insert(0xD6, (1, 5));    // Power on
        m0.insert(0xDC, (11, 255)); // SmartImage off

        let mut m1 = BTreeMap::new();
        m1.insert(0x10, (55, 100));
        m1.insert(0x12, (75, 100));
        m1.insert(0x14, (5, 11));
        m1.insert(0x60, (17, 255)); // HDMI 1
        m1.insert(0x62, (0, 100));
        m1.insert(0x8D, (1, 2));
        m1.insert(0xD6, (1, 5));

        Self {
            monitors: vec![
                SimMonitor {
                    id: "sim-0",
                    name: "PHL 499P9",
                    edid_pnp: "PHL",
                    model_hex: "0xC16F",
                    width: 5120,
                    height: 1440,
                    refresh_hz: 70,
                    gamma: 100,
                    values: m0,
                },
                SimMonitor {
                    id: "sim-1",
                    name: "DELL U2723QE",
                    edid_pnp: "DEL",
                    model_hex: "0x4238",
                    width: 3840,
                    height: 2160,
                    refresh_hz: 60,
                    gamma: 100,
                    values: m1,
                },
            ],
        }
    }

    pub fn dispatch(&mut self, args: &[String]) -> String {
        let cmd = args.first().map(|s| s.as_str()).unwrap_or("");
        if cmd == "displays" {
            let mut items = Vec::new();
            for (idx, m) in self.monitors.iter().enumerate() {
                items.push(format!(
                    "{{\"id\":{},\"index\":{},\"serviceIndex\":{},\"name\":{},\"edidPnp\":{},\"modelHex\":{},\"pixelWidth\":{},\"pixelHeight\":{},\"refreshHz\":{},\"aspectRatio\":{},\"builtin\":false,\"isMain\":{},\"asleep\":false,\"mirrored\":false,\"ddcSupported\":true,\"transport\":\"sim-ddc\"}}",
                    json_escape(m.id),
                    idx,
                    idx,
                    json_escape(m.name),
                    json_escape(m.edid_pnp),
                    json_escape(m.model_hex),
                    m.width,
                    m.height,
                    m.refresh_hz,
                    json_escape(edid::derive_aspect_ratio(m.width, m.height)),
                    idx == 0
                ));
            }
            return format!("{{\"ok\":true,\"displays\":[{}]}}", items.join(","));
        }
        if cmd == "display" {
            let m = &self.monitors[0];
            return format!(
                "{{\"ok\":true,\"name\":{},\"pixelWidth\":{},\"pixelHeight\":{},\"refreshHz\":{},\"asleep\":false,\"physicalCount\":{},\"mirrored\":false,\"ghostExtendedRisk\":false,\"edidPnp\":{},\"modelHex\":{}}}",
                json_escape(m.name),
                m.width,
                m.height,
                m.refresh_hz,
                self.monitors.len(),
                json_escape(m.edid_pnp),
                json_escape(m.model_hex)
            );
        }
        if cmd == "gamma-get" || cmd == "gamma-set" {
            let target_id = transport::parse_str_flag(args, "--display").unwrap_or("sim-0");
            let target_idx = self
                .monitors
                .iter()
                .position(|d| d.id == target_id)
                .unwrap_or(0);
            let m = &mut self.monitors[target_idx];
            if cmd == "gamma-set" {
                let Some(val) = args.get(1).and_then(|s| s.parse::<i32>().ok()) else {
                    return "{\"ok\":false,\"error\":\"missing_brightness\"}".to_string();
                };
                m.gamma = val.clamp(0, 100);
            }
            return format!(
                "{{\"ok\":true,\"displayId\":{},\"brightness\":{},\"transport\":\"software-gamma\"}}",
                json_escape(m.id),
                m.gamma
            );
        }
        if cmd == "list" {
            let eps: Vec<String> = self
                .monitors
                .iter()
                .enumerate()
                .map(|(idx, m)| {
                    format!(
                        "{{\"index\":{},\"location\":{},\"responsive\":true,\"brightness\":{},\"input\":{}}}",
                        idx,
                        json_escape(m.name),
                        m.values.get(&0x10).map(|v| v.0).unwrap_or(0),
                        m.values.get(&0x60).map(|v| v.0).unwrap_or(0)
                    )
                })
                .collect();
            return format!("{{\"ok\":true,\"endpoints\":[{}]}}", eps.join(","));
        }

        let svc_idx = transport::parse_service_flag(args)
            .filter(|&i| i < self.monitors.len())
            .unwrap_or(0);

        match cmd {
            "status" | "safe-snapshot" => {
                let m = &self.monitors[svc_idx];
                let mut entries = Vec::new();
                for (&code, &(cur, max)) in &m.values {
                    entries.push(format!(
                        "{}:{{\"code\":{},\"current\":{},\"max\":{},\"type\":0}}",
                        json_escape(&hex_byte(code)),
                        code,
                        cur,
                        max
                    ));
                }
                format!(
                    "{{\"ok\":true,\"serviceIndex\":{},\"transport\":\"sim-ddc\",\"responsive\":true,\"values\":{{{}}}}}",
                    svc_idx,
                    entries.join(",")
                )
            }
            "get" => {
                let Some(code) = args.get(1).and_then(|s| parse_vcp_code(s)) else {
                    return "{\"ok\":false,\"error\":\"invalid_vcp_code\"}".to_string();
                };
                let (cur, max) = self.monitors[svc_idx]
                    .values
                    .get(&code)
                    .copied()
                    .unwrap_or((0, 100));
                format!(
                    "{{\"ok\":true,\"serviceIndex\":{},\"code\":{},\"current\":{},\"max\":{},\"type\":0}}",
                    svc_idx, code, cur, max
                )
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
                let mon = &mut self.monitors[svc_idx];
                let max = mon.values.get(&code).map(|v| v.1).unwrap_or(100);
                let stored = if code == 0xA5 && val == 512 { 256 } else { val };
                mon.values.insert(code, (stored, max));
                format!(
                    "{{\"ok\":true,\"serviceIndex\":{},\"code\":{},\"value\":{},\"transport\":\"sim-ddc\"}}",
                    svc_idx, code, val
                )
            }
            "caps" => {
                "{\"ok\":true,\"capabilities\":\"(prot(monitor)type(lcd)model(499P9)vcp(10 12 14 60(0F 10 11 12) 62 8D A5 D6 DC F6)mccs_ver(2.2))\"}"
                    .to_string()
            }
            "mirror" => "{\"ok\":true,\"mirrored\":true}".to_string(),
            "wake" => "{\"ok\":true}".to_string(),
            "retrain-display" => "{\"ok\":true,\"retrained\":true,\"sleepMs\":2400}".to_string(),
            "raw" => "{\"ok\":false,\"error\":\"raw_vcp_disabled\"}".to_string(),
            "info" => format!(
                "{{\"ok\":true,\"worker\":\"panedeck-hw\",\"version\":{},\"blocklist\":[\"0x04\",\"0x05\",\"0x06\",\"0x08\",\"0x0A\",\"0xB0\"]}}",
                json_escape(env!("CARGO_PKG_VERSION"))
            ),
            _ => "{\"ok\":false,\"error\":\"unknown_command\"}".to_string(),
        }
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
        let Some(mac) = args.get(1) else {
            return "{\"ok\":false,\"error\":\"missing_mac\"}".to_string();
        };
        let bcast = args.get(2).map(|s| s.as_str()).unwrap_or("255.255.255.255");
        return match send_wol(mac, bcast) {
            Ok(()) => format!(
                "{{\"ok\":true,\"via\":\"panedeck-hw-wol\",\"mac\":{},\"broadcast\":{}}}",
                json_escape(mac),
                json_escape(bcast)
            ),
            Err(e) => format!("{{\"ok\":false,\"error\":{}}}", json_escape(&e)),
        };
    }

    // Kernel/IPC-enforced VCP factory-reset blocklist BEFORE touching any bus driver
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
    }

    if let Some(output) = transport::dispatch(args) {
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

/// Extract string array from a flat RPC line `{"id":1,"args":["status"]}`.
pub fn parse_rpc_line(line: &str) -> Option<(u64, Vec<String>)> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let id = trimmed
        .find("\"id\"")
        .and_then(|pos| {
            let rest = &trimmed[pos + 4..];
            let colon = rest.find(':')?;
            let digits: String = rest[colon + 1..]
                .trim_start()
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            digits.parse::<u64>().ok()
        })
        .unwrap_or(0);

    let args_pos = trimmed.find("\"args\"")?;
    let after = &trimmed[args_pos + 6..];
    let lb = after.find('[')?;
    let arr_str = &after[lb..];
    let mut rb_rel: Option<usize> = None;
    let mut depth = 0usize;
    let mut scan_str = false;
    let mut scan_esc = false;
    for (idx, ch) in arr_str.char_indices() {
        if scan_str {
            if scan_esc {
                scan_esc = false;
            } else if ch == '\\' {
                scan_esc = true;
            } else if ch == '"' {
                scan_str = false;
            }
            continue;
        }
        match ch {
            '"' => scan_str = true,
            '[' => depth += 1,
            ']' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    rb_rel = Some(idx);
                    break;
                }
            }
            _ => {}
        }
    }
    let rb = rb_rel?;
    let slice = &arr_str[1..rb];

    let mut args = Vec::new();
    let mut in_str = false;
    let mut esc = false;
    let mut cur = String::new();
    for ch in slice.chars() {
        if !in_str {
            if ch == '"' {
                in_str = true;
                cur.clear();
            }
            continue;
        }
        if esc {
            cur.push(ch);
            esc = false;
            continue;
        }
        if ch == '\\' {
            esc = true;
            continue;
        }
        if ch == '"' {
            in_str = false;
            args.push(cur.clone());
            continue;
        }
        cur.push(ch);
    }
    Some((id, args))
}

pub fn run_stdio_daemon(sim: bool) {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    let mut sim_bus = SimBus::new();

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
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hard_blocklist_rejects_all_factory_reset_codes() {
        let mut bus = SimBus::new();
        for &code in HARD_BLOCKED_VCP {
            let res = bus.dispatch(&["set".into(), hex_byte(code), "1".into()]);
            assert!(
                res.contains("blocked_factory_reset_vcp"),
                "expected block for {}: {}",
                hex_byte(code),
                res
            );
        }
    }

    #[test]
    fn sim_bus_reads_and_writes_safe_codes() {
        let mut bus = SimBus::new();
        let set_res = bus.dispatch(&["set".into(), "0x10".into(), "65".into()]);
        assert!(set_res.contains("\"ok\":true"));
        let get_res = bus.dispatch(&["get".into(), "0x10".into()]);
        assert!(get_res.contains("\"current\":65"));

        let pbp_res = bus.dispatch(&["set".into(), "0xA5".into(), "512".into()]);
        assert!(pbp_res.contains("\"ok\":true"));
        let pbp_get = bus.dispatch(&["get".into(), "0xA5".into()]);
        assert!(pbp_get.contains("\"current\":256"));
    }

    #[test]
    fn sim_bus_supports_multi_monitor_isolation_and_gamma() {
        let mut bus = SimBus::new();
        let disps = bus.dispatch(&["displays".into()]);
        assert!(disps.contains("PHL 499P9"));
        assert!(disps.contains("DELL U2723QE"));

        let s1 = bus.dispatch(&[
            "set".into(),
            "0x10".into(),
            "82".into(),
            "--service".into(),
            "1".into(),
        ]);
        assert!(s1.contains("\"serviceIndex\":1"));

        let g0 = bus.dispatch(&["get".into(), "0x10".into(), "--service".into(), "0".into()]);
        let g1 = bus.dispatch(&["get".into(), "0x10".into(), "--service".into(), "1".into()]);
        assert!(g0.contains("\"current\":72"));
        assert!(g1.contains("\"current\":82"));

        let gm = bus.dispatch(&[
            "gamma-set".into(),
            "150".into(),
            "--display".into(),
            "sim-1".into(),
        ]);
        assert!(gm.contains("\"brightness\":100"));
        assert!(gm.contains("\"displayId\":\"sim-1\""));
    }

    #[test]
    fn parses_mccs_capabilities_and_filters_blocklist() {
        let caps = "(prot(monitor)vcp(04 06 10 12 60(0F 10 11) A5 B0 F6))";
        let codes = parse_mccs_vcp_list(caps);
        assert!(!codes.contains(&0x04));
        assert!(!codes.contains(&0x06));
        assert!(!codes.contains(&0xB0));
        assert!(codes.contains(&0x10));
        assert!(codes.contains(&0x60));
        assert!(codes.contains(&0xA5));
        assert!(codes.contains(&0xF6));
    }

    #[test]
    fn builds_valid_102_byte_wol_magic_packet() {
        let pkt = build_wol_packet("aa:bb:cc:dd:ee:ff").expect("valid mac");
        assert_eq!(&pkt[0..6], &[0xFF; 6]);
        for i in 0..16 {
            let start = 6 + i * 6;
            assert_eq!(&pkt[start..start + 6], &[0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF]);
        }
        assert!(build_wol_packet("invalid").is_err());
    }

    #[test]
    fn parses_stdio_rpc_line() {
        let parsed = parse_rpc_line(r#"{"id":42,"args":["set","0x10","70"]}"#).unwrap();
        assert_eq!(parsed.0, 42);
        assert_eq!(parsed.1, vec!["set", "0x10", "70"]);

        let brackets =
            parse_rpc_line(r#"{"id":7,"args":["note","foo]bar\"baz[0]","done"]}"#).unwrap();
        assert_eq!(brackets.0, 7);
        assert_eq!(brackets.1, vec!["note", r#"foo]bar"baz[0]"#, "done"]);
    }

    #[test]
    fn raw_vcp_command_is_unconditionally_rejected() {
        let mut bus = SimBus::new();
        assert!(bus.dispatch(&["raw".into()]).contains("raw_vcp_disabled"));
        assert!(dispatch_native(&["raw".into()]).contains("raw_vcp_disabled"));
    }

    #[test]
    fn safe_snapshot_codes_never_overlap_hard_blocklist() {
        for &c in SAFE_SNAPSHOT_CODES {
            assert!(!is_hard_blocked(c));
        }
    }
}
