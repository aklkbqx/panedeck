use std::collections::BTreeMap;
use std::time::Instant;

use crate::edid;
use crate::input;
use crate::transport;
use crate::vcp::{hex_byte, is_hard_blocked, json_escape, parse_vcp_code, parse_vcp_u16};
use crate::wol::{build_wol_packet, validate_wol_broadcast};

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
    default_audio: String,
    audio_outputs: Vec<String>,
    audio_inputs: Vec<String>,
}

impl Default for SimBus {
    fn default() -> Self {
        Self::new()
    }
}

impl SimBus {
    pub fn new() -> Self {
        let mut m0 = BTreeMap::new();
        m0.insert(0x10, (72, 100));
        m0.insert(0x12, (50, 100));
        m0.insert(0x14, (5, 11));
        m0.insert(0x60, (15, 255));
        m0.insert(0x62, (40, 100));
        m0.insert(0x8D, (2, 2));
        m0.insert(0xA5, (0, 65535));
        m0.insert(0xD6, (1, 5));
        m0.insert(0xDC, (11, 255));

        let mut m1 = BTreeMap::new();
        m1.insert(0x10, (55, 100));
        m1.insert(0x12, (75, 100));
        m1.insert(0x14, (5, 11));
        m1.insert(0x60, (17, 255));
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
            default_audio: "PHL 499P9".to_string(),
            audio_outputs: vec!["PHL 499P9".to_string(), "Mac mini Speakers".to_string()],
            audio_inputs: vec!["Studio Mic".to_string()],
        }
    }

    fn format_displays(&self, no_ddc_probe: bool) -> String {
        let items: Vec<String> = self
            .monitors
            .iter()
            .enumerate()
            .map(|(idx, m)| {
                let ddc_probed = !no_ddc_probe;
                let ddc_supported_json = if no_ddc_probe { "null" } else { "true" };
                let transport = if no_ddc_probe { "ddc-unprobed" } else { "sim-ddc" };
                format!(
                    "{{\"id\":{},\"index\":{},\"serviceIndex\":{},\"name\":{},\"edidPnp\":{},\"modelHex\":{},\"pixelWidth\":{},\"pixelHeight\":{},\"refreshHz\":{},\"aspectRatio\":{},\"builtin\":false,\"isMain\":{},\"asleep\":false,\"mirrored\":false,\"ddcProbed\":{},\"ddcSupported\":{},\"transport\":{}}}",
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
                    idx == 0,
                    ddc_probed,
                    ddc_supported_json,
                    json_escape(transport)
                )
            })
            .collect();
        format!("{{\"ok\":true,\"displays\":[{}]}}", items.join(","))
    }

    fn dispatch_audio(&mut self, cmd: &str, args: &[String]) -> String {
        if cmd == "audio-devices" {
            let outs: Vec<String> = self.audio_outputs.iter().map(|s| json_escape(s)).collect();
            let ins: Vec<String> = self.audio_inputs.iter().map(|s| json_escape(s)).collect();
            return format!(
                "{{\"ok\":true,\"defaultOutput\":{},\"outputs\":[{}],\"inputs\":[{}]}}",
                json_escape(&self.default_audio),
                outs.join(","),
                ins.join(",")
            );
        }
        let Some(query) = args.get(1).map(|s| s.trim()).filter(|s| !s.is_empty()) else {
            return "{\"ok\":false,\"error\":\"missing_device_name\"}".to_string();
        };
        let q_lc = query.to_ascii_lowercase();
        let found = self
            .audio_outputs
            .iter()
            .find(|o| o.to_ascii_lowercase() == q_lc)
            .or_else(|| {
                self.audio_outputs
                    .iter()
                    .find(|o| o.to_ascii_lowercase().contains(&q_lc))
            })
            .cloned();
        let Some(selected) = found else {
            return format!(
                "{{\"ok\":false,\"error\":\"audio_device_not_found\",\"query\":{}}}",
                json_escape(query)
            );
        };
        let previous = std::mem::replace(&mut self.default_audio, selected.clone());
        format!(
            "{{\"ok\":true,\"previous\":{},\"selected\":{}}}",
            json_escape(&previous),
            json_escape(&selected)
        )
    }

    fn dispatch_gamma(&mut self, cmd: &str, args: &[String]) -> String {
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
        format!(
            "{{\"ok\":true,\"displayId\":{},\"brightness\":{},\"transport\":\"software-gamma\"}}",
            json_escape(m.id),
            m.gamma
        )
    }

    fn dispatch_vcp(&mut self, cmd: &str, args: &[String], svc_idx: usize) -> String {
        match cmd {
            "status" | "safe-snapshot" => {
                let m = &self.monitors[svc_idx];
                let entries: Vec<String> = m
                    .values
                    .iter()
                    .map(|(&code, &(cur, max))| {
                        format!(
                            "{}:{{\"code\":{},\"current\":{},\"max\":{},\"type\":0}}",
                            json_escape(&hex_byte(code)),
                            code,
                            cur,
                            max
                        )
                    })
                    .collect();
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
                    "{{\"ok\":true,\"serviceIndex\":{},\"vcp\":{},\"code\":{},\"current\":{},\"max\":{},\"type\":0}}",
                    svc_idx,
                    json_escape(&hex_byte(code)),
                    code,
                    cur,
                    max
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
                    "{{\"ok\":true,\"serviceIndex\":{},\"vcp\":{},\"code\":{},\"written\":{},\"value\":{},\"verified\":true,\"current\":{},\"max\":{},\"transport\":\"sim-ddc\"}}",
                    svc_idx,
                    json_escape(&hex_byte(code)),
                    code,
                    val,
                    val,
                    stored,
                    max
                )
            }
            _ => "{\"ok\":false,\"error\":\"unknown_command\"}".to_string(),
        }
    }

    fn dispatch_wol(args: &[String]) -> String {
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
        if port != 7 && port != 9 {
            return "{\"ok\":false,\"error\":\"invalid_wol_port\"}".to_string();
        }
        if let Some(raw_burst) = args.get(4) {
            match raw_burst.parse::<u8>() {
                Ok(b) if (1..=5).contains(&b) => {}
                _ => return "{\"ok\":false,\"error\":\"invalid_wol_burst\"}".to_string(),
            }
        }
        if let Err(e) = build_wol_packet(mac) {
            return format!("{{\"ok\":false,\"error\":{}}}", json_escape(&e));
        }
        if let Err(e) = validate_wol_broadcast(bcast) {
            return format!("{{\"ok\":false,\"error\":{}}}", json_escape(&e));
        }
        format!(
            "{{\"ok\":true,\"via\":\"sim-wol\",\"mac\":{},\"broadcast\":{},\"port\":{}}}",
            json_escape(mac),
            json_escape(bcast),
            port
        )
    }

    pub fn dispatch(&mut self, args: &[String]) -> String {
        let cmd = args.first().map(|s| s.as_str()).unwrap_or("");
        match cmd {
            "displays" => {
                let no_ddc_probe = args.iter().any(|a| a == "--no-ddc-probe" || a == "--fast");
                self.format_displays(no_ddc_probe)
            }
            "audio-devices" | "audio-set-output" => self.dispatch_audio(cmd, args),
            "discover" => "{\"ok\":true,\"peers\":[{\"name\":\"Sim-Peer-Win\",\"host\":\"192.168.50.20\",\"port\":3850,\"url\":\"http://192.168.50.20:3850\",\"os\":\"windows\",\"mac\":\"02:42:AC:11:00:20\",\"broadcastIp\":\"192.168.50.255\"}]}".to_string(),
            "display" => {
                let m = &self.monitors[0];
                format!(
                    "{{\"ok\":true,\"name\":{},\"pixelWidth\":{},\"pixelHeight\":{},\"refreshHz\":{},\"asleep\":false,\"physicalCount\":{},\"mirrored\":false,\"ghostExtendedRisk\":false,\"edidPnp\":{},\"modelHex\":{}}}",
                    json_escape(m.name),
                    m.width,
                    m.height,
                    m.refresh_hz,
                    self.monitors.len(),
                    json_escape(m.edid_pnp),
                    json_escape(m.model_hex)
                )
            }
            "gamma-get" | "gamma-set" => self.dispatch_gamma(cmd, args),
            "list" => {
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
                format!("{{\"ok\":true,\"endpoints\":[{}]}}", eps.join(","))
            }
            "status" | "safe-snapshot" | "get" | "set" => {
                let svc_idx = transport::parse_service_flag(args)
                    .filter(|&i| i < self.monitors.len())
                    .unwrap_or(0);
                self.dispatch_vcp(cmd, args, svc_idx)
            }
            "caps" => {
                let svc_idx = transport::parse_service_flag(args)
                    .filter(|&i| i < self.monitors.len())
                    .unwrap_or(0);
                let caps = "(prot(monitor)type(lcd)model(499P9)vcp(10 12 14 60(0F 10 11 12) 62 8D A5 D6 DC F6)mccs_ver(2.2))";
                format!(
                    "{{\"ok\":true,\"serviceIndex\":{},\"length\":{},\"capabilities\":{}}}",
                    svc_idx,
                    caps.len(),
                    json_escape(caps)
                )
            }
            "mirror" => "{\"ok\":true,\"mirrored\":true}".to_string(),
            "wake" => "{\"ok\":true}".to_string(),
            "retrain-display" => "{\"ok\":true,\"retrained\":true,\"sleepMs\":2400}".to_string(),
            "wol" => Self::dispatch_wol(args),
            "input" => match input::parse_input_args(args) {
                Ok(parsed) => {
                    if let Ok(mut guard) = input::global_deadman().lock() {
                        guard.record(&parsed, Instant::now());
                    }
                    format!(
                        "{{\"ok\":true,\"via\":\"sim-input\",\"action\":{}}}",
                        json_escape(args.get(1).map(|s| s.as_str()).unwrap_or(""))
                    )
                }
                Err(err) => format!("{{\"ok\":false,\"error\":{}}}", json_escape(err)),
            },
            "raw" => "{\"ok\":false,\"error\":\"raw_vcp_disabled\"}".to_string(),
            "info" => format!(
                "{{\"ok\":true,\"worker\":\"panedeck-hw\",\"version\":{},\"platform\":{},\"arch\":{},\"blocklist\":[\"0x04\",\"0x05\",\"0x06\",\"0x08\",\"0x0A\",\"0xB0\"]}}",
                json_escape(env!("CARGO_PKG_VERSION")),
                json_escape(std::env::consts::OS),
                json_escape(std::env::consts::ARCH)
            ),
            _ => "{\"ok\":false,\"error\":\"unknown_command\"}".to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vcp::HARD_BLOCKED_VCP;

    #[test]
    fn hard_blocklist_rejects_all_factory_reset_codes() {
        let mut bus = SimBus::new();
        for &code in HARD_BLOCKED_VCP {
            let res = bus.dispatch(&["set".into(), hex_byte(code), "1".into()]);
            assert!(res.contains("blocked_factory_reset_vcp"), "expected block for {}: {}", hex_byte(code), res);
        }
    }

    #[test]
    fn sim_bus_reads_and_writes_safe_codes() {
        let mut bus = SimBus::new();
        assert!(bus.dispatch(&["set".into(), "0x10".into(), "65".into()]).contains("\"ok\":true"));
        assert!(bus.dispatch(&["get".into(), "0x10".into()]).contains("\"current\":65"));
        assert!(bus.dispatch(&["set".into(), "0xA5".into(), "512".into()]).contains("\"ok\":true"));
        assert!(bus.dispatch(&["get".into(), "0xA5".into()]).contains("\"current\":256"));
    }

    #[test]
    fn sim_bus_supports_multi_monitor_isolation_and_gamma() {
        let mut bus = SimBus::new();
        let disps = bus.dispatch(&["displays".into()]);
        assert!(disps.contains("PHL 499P9"));
        assert!(disps.contains("DELL U2723QE"));
        let s1 = bus.dispatch(&["set".into(), "0x10".into(), "82".into(), "--service".into(), "1".into()]);
        assert!(s1.contains("\"serviceIndex\":1"));
        assert!(bus.dispatch(&["get".into(), "0x10".into(), "--service".into(), "0".into()]).contains("\"current\":72"));
        assert!(bus.dispatch(&["get".into(), "0x10".into(), "--service".into(), "1".into()]).contains("\"current\":82"));
        let gm = bus.dispatch(&["gamma-set".into(), "150".into(), "--display".into(), "sim-1".into()]);
        assert!(gm.contains("\"brightness\":100"));
        assert!(gm.contains("\"displayId\":\"sim-1\""));
    }

    #[test]
    fn sim_bus_validates_wol_and_input_commands() {
        let mut bus = SimBus::new();
        assert!(bus.dispatch(&["wol".into(), "02:11:22:33:44:55".into(), "192.168.1.255".into(), "9".into()]).contains("\"ok\":true"));
        assert!(bus.dispatch(&["wol".into(), "00:00:00:00:00:00".into()]).contains("invalid_mac_address"));
        assert!(bus.dispatch(&["wol".into(), "02:11:22:33:44:55".into(), "8.8.8.8".into()]).contains("invalid_broadcast_ip"));
        assert!(bus.dispatch(&["input".into(), "mouse-rel".into(), "12".into(), "-8".into()]).contains("\"ok\":true"));
        assert!(bus.dispatch(&["input".into(), "key".into(), "9999".into(), "0".into(), "1".into()]).contains("invalid_hid_code"));
    }

    #[test]
    fn sim_bus_schema_matches_native_contract() {
        let mut bus = SimBus::new();
        let info = bus.dispatch(&["info".into()]);
        assert!(info.contains("\"platform\":") && info.contains("\"arch\":"), "{info}");

        let get = bus.dispatch(&["get".into(), "0x10".into()]);
        assert!(get.contains("\"vcp\":\"0x10\"") && get.contains("\"code\":16"), "{get}");

        let set = bus.dispatch(&["set".into(), "0x10".into(), "68".into()]);
        for key in ["\"vcp\":\"0x10\"", "\"written\":68", "\"verified\":true", "\"current\":68", "\"max\":100", "\"value\":68", "\"transport\":\"sim-ddc\""] {
            assert!(set.contains(key), "missing {key} in {set}");
        }

        let caps = bus.dispatch(&["caps".into(), "--service".into(), "1".into()]);
        assert!(caps.contains("\"serviceIndex\":1") && caps.contains("\"length\":") && caps.contains("\"capabilities\":"), "{caps}");

        let no_probe = bus.dispatch(&["displays".into(), "--no-ddc-probe".into()]);
        assert!(no_probe.contains("\"ddcProbed\":false") && no_probe.contains("\"ddcSupported\":null") && no_probe.contains("\"transport\":\"ddc-unprobed\""), "{no_probe}");

        let audio = bus.dispatch(&["audio-devices".into()]);
        assert!(audio.contains("\"defaultOutput\":\"PHL 499P9\""), "{audio}");
        let audio_set = bus.dispatch(&["audio-set-output".into(), "speakers".into()]);
        assert!(audio_set.contains("\"ok\":true") && audio_set.contains("\"selected\":\"Mac mini Speakers\""), "{audio_set}");
        assert!(bus.dispatch(&["audio-set-output".into(), "nope".into()]).contains("audio_device_not_found"));

        let disc = bus.dispatch(&["discover".into()]);
        assert!(disc.contains("\"ok\":true") && disc.contains("Sim-Peer-Win"), "{disc}");
        assert!(bus.dispatch(&["wol".into(), "02:11:22:33:44:55".into(), "192.168.1.255".into(), "abc".into()]).contains("invalid_wol_port"));
    }
}
