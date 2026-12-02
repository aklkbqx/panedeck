use serde::de::{self, Deserializer, Visitor};
use serde_json::Value;
use std::fmt;
use std::fs;

use crate::config::resolve_config_path;

/// Tolerant deserializer for `Option<u32>` fields (e.g. `refreshHz`) that may arrive as JSON
/// integers (`70`), floats (`70.00`, `59.94`), `0`, `0.00`, or `null` across macOS/Linux/Windows/Daemon.
pub fn deserialize_opt_u32_lenient<'de, D>(deserializer: D) -> Result<Option<u32>, D::Error>
where
    D: Deserializer<'de>,
{
    struct OptU32Visitor;

    impl<'de> Visitor<'de> for OptU32Visitor {
        type Value = Option<u32>;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("null, an integer, or a finite number")
        }

        fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_some<D2: Deserializer<'de>>(self, d: D2) -> Result<Self::Value, D2::Error> {
            d.deserialize_any(self)
        }

        fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
            if v == 0 || v > u32::MAX as u64 {
                Ok(None)
            } else {
                Ok(Some(v as u32))
            }
        }

        fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> {
            if v <= 0 || v > u32::MAX as i64 {
                Ok(None)
            } else {
                Ok(Some(v as u32))
            }
        }

        fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> {
            if !v.is_finite() || v <= 0.0 {
                return Ok(None);
            }
            let rounded = v.round();
            if rounded < 1.0 || rounded > u32::MAX as f64 {
                Ok(None)
            } else {
                Ok(Some(rounded as u32))
            }
        }
    }

    deserializer.deserialize_option(OptU32Visitor)
}

/// Lenient boolean deserializer that maps JSON `null` to `false` (for `--no-ddc-probe` payloads).
pub fn deserialize_bool_lenient<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: Deserializer<'de>,
{
    struct BoolVisitor;
    impl<'de> Visitor<'de> for BoolVisitor {
        type Value = bool;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a boolean or null")
        }

        fn visit_bool<E: de::Error>(self, v: bool) -> Result<Self::Value, E> {
            Ok(v)
        }

        fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(false)
        }

        fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(false)
        }

        fn visit_some<D2: Deserializer<'de>>(self, d: D2) -> Result<Self::Value, D2::Error> {
            d.deserialize_any(self)
        }
    }
    deserializer.deserialize_option(BoolVisitor)
}

/// Validates a `panedeck-hw` JSON payload and surfaces any explicit `{"ok":false,"error":"..."}`.
pub fn check_hw_ok(val: &Value, fallback_err: &str) -> Result<(), String> {
    let ok = val.get("ok").and_then(|v| v.as_bool());
    if ok == Some(false) || (ok.is_none() && val.get("error").is_some()) {
        let err = val
            .get("error")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback_err);
        let detail = val
            .get("detail")
            .or_else(|| val.get("message"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if detail.is_empty() {
            return Err(err.to_string());
        }
        return Err(format!("{err}: {detail}"));
    }
    Ok(())
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    let matches_secret = lower.contains("token")
        || lower.contains("secret")
        || lower.contains("password")
        || lower.contains("privatekey")
        || lower.contains("private_key")
        || lower.contains("credential")
        || lower.contains("passphrase");
    if !matches_secret {
        return false;
    }
    let harmless_meta = lower.ends_with("path")
        || lower.ends_with("exists")
        || lower.ends_with("configured")
        || lower.ends_with("allowed")
        || lower.ends_with("at")
        || lower.ends_with("count")
        || lower.starts_with("has");
    !harmless_meta
}

/// Recursively redacts secret string fields in Direct-mode `config.json` output (matches backend `redactConfig`).
pub fn redact_config_json(val: &mut Value) {
    match val {
        Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                if is_sensitive_key(k) {
                    if let Value::String(s) = v {
                        if !s.is_empty() {
                            *s = "[REDACTED]".to_string();
                        }
                    } else {
                        redact_config_json(v);
                    }
                } else {
                    redact_config_json(v);
                }
            }
        }
        Value::Array(items) => {
            for item in items.iter_mut() {
                redact_config_json(item);
            }
        }
        _ => {}
    }
}

/// Resolves `(wolMac, broadcastIp, wolPort)` for a configured `host_id` from local `config.json`
/// when running `panedeck wake <HOST_ID>` offline without the Hub daemon.
pub fn resolve_local_host_wol(host_id: &str) -> Result<(String, String, u16), String> {
    let path = resolve_config_path();
    let raw = fs::read_to_string(&path).map_err(|_| {
        format!(
            "daemon_not_running and local config {} not found; pass --mac <MAC> for direct Wake-on-LAN",
            path.display()
        )
    })?;
    let val: Value =
        serde_json::from_str(&raw).map_err(|e| format!("invalid_local_config_json: {e}"))?;
    let hosts = val
        .get("hosts")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "no_hosts_configured_in_local_config".to_string())?;
    let host = hosts
        .iter()
        .find(|h| h.get("id").and_then(|v| v.as_str()) == Some(host_id))
        .ok_or_else(|| format!("host_not_found_in_local_config: {host_id}"))?;
    let mac = host
        .get("wolMac")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("wol_mac_not_configured_for_host: {host_id}"))?
        .to_string();
    let bcast = host
        .get("broadcastIp")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("255.255.255.255")
        .to_string();
    let port = host
        .get("wolPort")
        .and_then(|v| v.as_u64())
        .filter(|&p| p == 7 || p == 9)
        .unwrap_or(9) as u16;
    Ok((mac, bcast, port))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectModeConfig {
    pub pbp_on_vcp: u8,
    pub pbp_on_value: u16,
    pub pbp_off_vcp: u8,
    pub pbp_off_value: u16,
    pub input_vcp: Option<u16>,
}

fn parse_vcp_field(val: Option<&Value>, default_code: u8) -> u8 {
    match val {
        Some(Value::String(s)) => panedeck_hw::parse_vcp_code(s).unwrap_or(default_code),
        Some(Value::Number(n)) => n
            .as_u64()
            .filter(|&v| v <= 0xFF)
            .map(|v| v as u8)
            .unwrap_or(default_code),
        _ => default_code,
    }
}

fn parse_u16_field(val: Option<&Value>) -> Option<u16> {
    match val {
        Some(Value::Number(n)) => n.as_u64().filter(|&v| v <= u16::MAX as u64).map(|v| v as u16),
        Some(Value::String(s)) => panedeck_hw::parse_vcp_u16(s),
        _ => None,
    }
}

/// Resolves Direct-mode PBP and input VCP settings for `mode_id` from optional config JSON.
pub fn resolve_direct_mode_from_json(mode_id: &str, cfg: Option<&Value>) -> DirectModeConfig {
    let split = cfg.and_then(|c| c.get("split"));
    let pbp_on_vcp = parse_vcp_field(split.and_then(|s| s.get("pbpOnVcp")), 0xA5);
    let pbp_on_value = parse_u16_field(split.and_then(|s| s.get("pbpOnValue"))).unwrap_or(512);
    let pbp_off_vcp = parse_vcp_field(split.and_then(|s| s.get("pbpOffVcp")), 0xA5);
    let pbp_off_value = parse_u16_field(split.and_then(|s| s.get("pbpOffValue"))).unwrap_or(0);

    let from_modes = cfg
        .and_then(|c| c.get("modes"))
        .and_then(|m| m.get(mode_id))
        .and_then(|entry| parse_u16_field(entry.get("inputVcp")));

    let from_hosts = cfg
        .and_then(|c| c.get("hosts"))
        .and_then(|h| h.as_array())
        .and_then(|arr| {
            arr.iter()
                .find(|h| h.get("id").and_then(|v| v.as_str()) == Some(mode_id))
                .or_else(|| {
                    let role = match mode_id {
                        "mac" => Some("primary"),
                        "windows" => Some("peer"),
                        _ => None,
                    }?;
                    arr.iter()
                        .find(|h| h.get("role").and_then(|v| v.as_str()) == Some(role))
                })
        })
        .and_then(|h| parse_u16_field(h.get("inputVcp")));

    let fallback = match mode_id {
        "mac" => Some(16),
        "windows" => Some(17),
        _ => None,
    };

    DirectModeConfig {
        pbp_on_vcp,
        pbp_on_value,
        pbp_off_vcp,
        pbp_off_value,
        input_vcp: from_modes.or(from_hosts).or(fallback),
    }
}

pub fn resolve_direct_mode_config(mode_id: &str) -> DirectModeConfig {
    let cfg = fs::read_to_string(resolve_config_path())
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    resolve_direct_mode_from_json(mode_id, cfg.as_ref())
}
