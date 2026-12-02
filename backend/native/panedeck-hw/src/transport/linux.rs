//! Pure-MIT Linux display transport: DRM EDID/mode discovery + routing to I2C DDC, backlight/xrandr, and uinput.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use super::linux_i2c::{
    ddcutil_get, dispatch_ddcutil_fallback, dispatch_i2c, i2c_read_vcp, open_i2c_bus, I2cOpenError,
};
use super::linux_input::{handle_gamma, handle_input};
use super::parse_service_flag;
use crate::edid::{derive_aspect_ratio, make_display_fingerprint, parse_edid, EdidInfo};
use crate::json_escape;

pub(crate) struct LinuxDisplayEntry {
    pub index: usize,
    pub connector: String,
    pub name: String,
    pub builtin: bool,
    pub i2c_bus: Option<u32>,
    pub backlight_dir: Option<PathBuf>,
    pub width: u32,
    pub height: u32,
    pub refresh_hz: u32,
    pub edid: Option<EdidInfo>,
}

fn find_i2c_bus_in_connector(conn_dir: &Path) -> Option<u32> {
    let candidates = [conn_dir.join("ddc").join("i2c-dev"), conn_dir.to_path_buf()];
    for base in candidates {
        if let Ok(rd) = fs::read_dir(&base) {
            for ent in rd.flatten() {
                let name = ent.file_name().to_string_lossy().to_string();
                if let Some(rest) = name.strip_prefix("i2c-") {
                    if let Ok(n) = rest.parse::<u32>() {
                        return Some(n);
                    }
                }
            }
        }
    }
    None
}

fn backlight_priority(name: &str) -> u8 {
    if name.starts_with("intel_backlight") || name.starts_with("amdgpu_bl") {
        0
    } else if name.starts_with("apple") || name.starts_with("gmux") {
        1
    } else if name.starts_with("nvidia") || name.starts_with("nouveau") {
        2
    } else if name.starts_with("acpi_video") {
        4
    } else {
        3
    }
}

fn find_backlight_dir() -> Option<PathBuf> {
    let rd = fs::read_dir("/sys/class/backlight").ok()?;
    let mut dirs: Vec<(u8, String, PathBuf)> = rd
        .flatten()
        .filter_map(|ent| {
            let p = ent.path();
            if p.join("brightness").exists() && p.join("max_brightness").exists() {
                let name = ent.file_name().to_string_lossy().to_string();
                Some((backlight_priority(&name), name, p))
            } else {
                None
            }
        })
        .collect();
    dirs.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    dirs.into_iter().next().map(|(_, _, p)| p)
}

fn parse_drm_mode(raw: &str) -> (u32, u32, u32) {
    let first = raw.lines().next().unwrap_or("").trim();
    let (wh, hz) = first.split_once('@').unwrap_or((first, "60"));
    let (w, h) = wh.split_once('x').unwrap_or(("0", "0"));
    (
        w.parse().unwrap_or(0),
        h.parse().unwrap_or(0),
        hz.parse::<f64>().map(|v| v.round() as u32).unwrap_or(60),
    )
}

fn read_active_xrandr_modes() -> Vec<(String, u32, u32, u32, bool)> {
    let Ok(out) = Command::new("xrandr").arg("--current").output() else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut results = Vec::new();
    let mut cur_name: Option<String> = None;
    let mut cur_primary = false;
    for line in text.lines() {
        if !line.starts_with(' ') && !line.starts_with('\t') {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() >= 2 && parts[1] == "connected" {
                cur_name = Some(parts[0].to_string());
                cur_primary = parts.contains(&"primary");
            } else {
                cur_name = None;
                cur_primary = false;
            }
            continue;
        }
        let Some(ref name) = cur_name else { continue };
        if !line.contains('*') {
            continue;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        let Some(wh) = parts.first() else { continue };
        let Some((w_s, h_s)) = wh.split_once('x') else { continue };
        let (Ok(w), Ok(h)) = (w_s.parse::<u32>(), h_s.parse::<u32>()) else { continue };
        let hz = parts[1..]
            .iter()
            .find(|tok| tok.contains('*'))
            .and_then(|tok| tok.trim_end_matches(['*', '+']).parse::<f64>().ok())
            .map(|v| v.round() as u32)
            .unwrap_or(60);
        results.push((name.clone(), w, h, hz, cur_primary));
        cur_name = None;
    }
    results
}

fn enumerate_drm_displays() -> Vec<LinuxDisplayEntry> {
    let mut out = Vec::new();
    let Ok(rd) = fs::read_dir("/sys/class/drm") else {
        return out;
    };
    let mut dirs: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    dirs.sort();
    let backlight = find_backlight_dir();
    let xrandr_modes = read_active_xrandr_modes();

    for dir in dirs {
        let Some(fname) = dir.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !fname.starts_with("card") || !fname.contains('-') {
            continue;
        }
        if fs::read_to_string(dir.join("status")).unwrap_or_default().trim() != "connected" {
            continue;
        }
        let connector = fname.split_once('-').map(|(_, c)| c).unwrap_or(fname).to_string();
        let builtin = connector.starts_with("eDP") || connector.starts_with("LVDS") || connector.starts_with("DSI");
        let edid = fs::read(dir.join("edid")).ok().and_then(|b| parse_edid(&b));
        let (mw, mh, mhz) = parse_drm_mode(&fs::read_to_string(dir.join("modes")).unwrap_or_default());
        let xrandr_cands = super::linux_input::drm_to_xrandr_candidates(&connector);
        let active = xrandr_modes
            .iter()
            .find(|(xn, _, _, _, _)| xrandr_cands.iter().any(|c| c == xn));
        let (width, height, hz) = if let Some((_, aw, ah, ahz, _)) = active {
            (*aw, *ah, *ahz)
        } else {
            (
                if mw > 0 { mw } else { edid.as_ref().and_then(|e| e.native_width).unwrap_or(0) },
                if mh > 0 { mh } else { edid.as_ref().and_then(|e| e.native_height).unwrap_or(0) },
                mhz,
            )
        };
        let i2c_bus = if builtin { None } else { find_i2c_bus_in_connector(&dir) };
        let name = if builtin {
            edid.as_ref().and_then(|e| e.name.clone()).unwrap_or_else(|| format!("Built-in ({connector})"))
        } else if let Some(ref e) = edid {
            e.name.clone().unwrap_or_else(|| format!("{} {:04X}", e.pnp_id, e.product_code))
        } else {
            connector.clone()
        };
        out.push(LinuxDisplayEntry {
            index: out.len(),
            connector,
            name,
            builtin,
            i2c_bus,
            backlight_dir: if builtin { backlight.clone() } else { None },
            width,
            height,
            refresh_hz: hz,
            edid,
        });
    }
    out
}

fn format_displays_json(displays: &[LinuxDisplayEntry], no_ddc_probe: bool) -> String {
    let items: Vec<String> = displays
        .iter()
        .map(|d| {
            let pnp = d.edid.as_ref().map(|e| e.pnp_id.clone()).unwrap_or_default();
            let model_hex = d.edid.as_ref().map(|e| format!("0x{:04X}", e.product_code)).unwrap_or_else(|| "0x0000".to_string());
            let has_i2c = !d.builtin && d.i2c_bus.is_some();
            let ddc_probed = has_i2c && !no_ddc_probe;
            let mut ddc_ok = false;
            if ddc_probed {
                if let Some(bus) = d.i2c_bus {
                    match open_i2c_bus(bus) {
                        Ok(mut fd) => {
                            ddc_ok = matches!(i2c_read_vcp(&mut fd, 0x10, 1), Ok(Some(_)))
                                || matches!(i2c_read_vcp(&mut fd, 0x60, 1), Ok(Some(_)));
                        }
                        Err(I2cOpenError::PermissionDenied) => ddc_ok = ddcutil_get(bus, 0x10).is_some(),
                        Err(I2cOpenError::Unavailable) => {}
                    }
                }
            }
            let ddc_supported_json = if has_i2c && !ddc_probed {
                "null"
            } else if ddc_ok {
                "true"
            } else {
                "false"
            };
            let transport = if has_i2c && !ddc_probed {
                "ddc-unprobed"
            } else if ddc_ok {
                "linux-i2c"
            } else if d.backlight_dir.is_some() {
                "linux-backlight"
            } else {
                "software-gamma"
            };
            let id = format!("drm-{}", d.index);
            let fp = make_display_fingerprint(&pnp, d.edid.as_ref().map(|e| e.product_code).unwrap_or(0), d.index);
            let svc_idx_json = if d.builtin || d.i2c_bus.is_none() {
                "null".to_string()
            } else {
                d.index.to_string()
            };
            format!(
                "{{\"id\":{},\"fingerprint\":{},\"index\":{},\"serviceIndex\":{},\"name\":{},\"connector\":{},\"edidPnp\":{},\"modelHex\":{},\"pixelWidth\":{},\"pixelHeight\":{},\"refreshHz\":{},\"aspectRatio\":{},\"builtin\":{},\"isMain\":{},\"asleep\":false,\"mirrored\":false,\"ddcProbed\":{},\"ddcSupported\":{},\"transport\":{}}}",
                json_escape(&id), json_escape(&fp), d.index, svc_idx_json, json_escape(&d.name),
                json_escape(&d.connector), json_escape(&pnp), json_escape(&model_hex),
                d.width, d.height, d.refresh_hz, json_escape(derive_aspect_ratio(d.width, d.height)),
                d.builtin, d.index == 0, ddc_probed, ddc_supported_json, json_escape(transport)
            )
        })
        .collect();
    format!("{{\"ok\":true,\"displays\":[{}]}}", items.join(","))
}

fn format_primary_display_json(displays: &[LinuxDisplayEntry]) -> String {
    let primary = displays.iter().find(|d| !d.builtin).or_else(|| displays.first());
    let Some(d) = primary else {
        return "{\"ok\":true,\"asleep\":true,\"physicalCount\":0,\"mirrored\":false,\"ghostExtendedRisk\":false}".to_string();
    };
    let pnp = d.edid.as_ref().map(|e| e.pnp_id.as_str()).unwrap_or("");
    let model_hex = d.edid.as_ref().map(|e| format!("0x{:04X}", e.product_code)).unwrap_or_else(|| "0x0000".to_string());
    format!(
        "{{\"ok\":true,\"name\":{},\"pixelWidth\":{},\"pixelHeight\":{},\"refreshHz\":{},\"asleep\":false,\"physicalCount\":{},\"mirrored\":false,\"ghostExtendedRisk\":false,\"edidPnp\":{},\"modelHex\":{}}}",
        json_escape(&d.name), d.width, d.height, d.refresh_hz, displays.len(), json_escape(pnp), json_escape(&model_hex)
    )
}

fn format_endpoints_list_json(displays: &[LinuxDisplayEntry]) -> String {
    let mut eps = Vec::new();
    for d in displays {
        let Some(bus) = d.i2c_bus else { continue };
        let (mut responsive, mut bright, mut input_val) = (false, 0u16, 0u16);
        if let Ok(mut fd) = open_i2c_bus(bus) {
            if let Ok(Some((b, _, _))) = i2c_read_vcp(&mut fd, 0x10, 2) {
                responsive = true;
                bright = b;
                if let Ok(Some((iv, _, _))) = i2c_read_vcp(&mut fd, 0x60, 2) {
                    input_val = iv;
                }
            }
        }
        eps.push(format!(
            "{{\"index\":{},\"location\":{},\"bus\":{},\"responsive\":{},\"brightness\":{},\"input\":{}}}",
            d.index, json_escape(&d.name), bus, responsive, bright, input_val
        ));
    }
    format!("{{\"ok\":true,\"endpoints\":[{}]}}", eps.join(","))
}

pub fn dispatch(args: &[String]) -> String {
    let cmd = args.first().map(|s| s.as_str()).unwrap_or("");
    if cmd == "input" {
        return handle_input(args);
    }
    let no_ddc_probe = args.iter().any(|a| a == "--no-ddc-probe" || a == "--fast");
    let displays = enumerate_drm_displays();
    match cmd {
        "gamma-set" | "gamma-get" => return handle_gamma(args, &displays),
        "wake" => {
            let _ = Command::new("xset").args(["dpms", "force", "on"]).status();
            return "{\"ok\":true,\"via\":\"linux-dpms\"}".to_string();
        }
        "mirror" => return "{\"ok\":true,\"mirrored\":false,\"reason\":\"not_applicable_linux\"}".to_string(),
        "retrain-display" => return "{\"ok\":false,\"error\":\"retrain_not_supported_linux\"}".to_string(),
        "displays" => return format_displays_json(&displays, no_ddc_probe),
        "display" => return format_primary_display_json(&displays),
        "list" => return format_endpoints_list_json(&displays),
        _ => {}
    }

    if let Some(idx) = parse_service_flag(args) {
        let Some(target_disp) = displays.get(idx) else {
            return "{\"ok\":false,\"error\":\"No responsive external DDC endpoint available\"}".to_string();
        };
        let Some(bus) = target_disp.i2c_bus else {
            return "{\"ok\":false,\"error\":\"display_has_no_i2c_bus\"}".to_string();
        };
        return match open_i2c_bus(bus) {
            Ok(mut fd) => dispatch_i2c(cmd, args, target_disp.index, &mut fd),
            Err(I2cOpenError::PermissionDenied) => dispatch_ddcutil_fallback(cmd, args, target_disp.index, bus),
            Err(I2cOpenError::Unavailable) => "{\"ok\":false,\"error\":\"i2c_device_unavailable\"}".to_string(),
        };
    }

    let mut fallback_perm: Option<(usize, u32)> = None;
    let mut fallback_any: Option<(usize, u32)> = None;
    for d in &displays {
        let Some(bus) = d.i2c_bus else { continue };
        if fallback_any.is_none() {
            fallback_any = Some((d.index, bus));
        }
        match open_i2c_bus(bus) {
            Ok(mut fd) => {
                if matches!(i2c_read_vcp(&mut fd, 0x60, 1), Ok(Some(_)))
                    || matches!(i2c_read_vcp(&mut fd, 0x10, 1), Ok(Some(_)))
                {
                    return dispatch_i2c(cmd, args, d.index, &mut fd);
                }
            }
            Err(I2cOpenError::PermissionDenied) => {
                if fallback_perm.is_none() {
                    fallback_perm = Some((d.index, bus));
                }
            }
            Err(I2cOpenError::Unavailable) => {}
        }
    }
    if let Some((idx, bus)) = fallback_perm {
        return dispatch_ddcutil_fallback(cmd, args, idx, bus);
    }
    if cmd == "set" && args.get(1).and_then(|s| crate::parse_vcp_code(s)) == Some(0xD6) {
        if let Some((idx, bus)) = fallback_any {
            if let Ok(mut fd) = open_i2c_bus(bus) {
                return dispatch_i2c(cmd, args, idx, &mut fd);
            }
        }
    }
    "{\"ok\":false,\"error\":\"No responsive external DDC endpoint available\"}".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emits_null_service_index_for_builtin_and_no_i2c_displays() {
        let displays = vec![
            LinuxDisplayEntry {
                index: 0,
                connector: "eDP-1".to_string(),
                name: "Built-in (eDP-1)".to_string(),
                builtin: true,
                i2c_bus: None,
                backlight_dir: None,
                width: 2560,
                height: 1600,
                refresh_hz: 60,
                edid: None,
            },
            LinuxDisplayEntry {
                index: 1,
                connector: "DP-1".to_string(),
                name: "PHL 499P9".to_string(),
                builtin: false,
                i2c_bus: Some(4),
                backlight_dir: None,
                width: 5120,
                height: 1440,
                refresh_hz: 70,
                edid: None,
            },
        ];
        let json = format_displays_json(&displays, true);
        assert!(json.contains("\"id\":\"drm-0\""), "{json}");
        assert!(json.contains("\"index\":0,\"serviceIndex\":null"), "{json}");
        assert!(json.contains("\"index\":1,\"serviceIndex\":1"), "{json}");
        assert!(json.contains("\"ddcProbed\":false,\"ddcSupported\":null,\"transport\":\"ddc-unprobed\""), "{json}");
        assert!(json.contains("\"refreshHz\":70"), "{json}");
    }
}
