use std::fs;
use std::process::Command;
use std::sync::{Mutex, OnceLock};

use super::linux::LinuxDisplayEntry;
use super::parse_str_flag;
use crate::input::{parse_input_args, InputCommand};
use crate::json_escape;

fn gamma_map() -> &'static Mutex<Vec<(String, i32)>> {
    static MAP: OnceLock<Mutex<Vec<(String, i32)>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(Vec::new()))
}

pub fn drm_to_xrandr_candidates(conn: &str) -> Vec<String> {
    let mut cands = Vec::new();
    let push_uniq = |list: &mut Vec<String>, s: String| {
        if !s.is_empty() && !list.contains(&s) {
            list.push(s);
        }
    };
    push_uniq(&mut cands, conn.to_string());
    if let Some(suffix) = conn.strip_prefix("HDMI-A-") {
        push_uniq(&mut cands, format!("HDMI-{suffix}"));
    } else if let Some(suffix) = conn.strip_prefix("HDMI-B-") {
        push_uniq(&mut cands, format!("HDMI-{suffix}"));
    } else if let Some(suffix) = conn.strip_prefix("DisplayPort-") {
        push_uniq(&mut cands, format!("DP-{suffix}"));
    }
    if let Some((head, num)) = conn.rsplit_once('-') {
        if num.chars().all(|c| c.is_ascii_digit()) {
            push_uniq(&mut cands, format!("{head}{num}"));
        }
    }
    cands
}

pub fn pct_to_gamma_scale(pct: i32) -> f64 {
    0.15 + 0.85 * (pct.clamp(0, 100) as f64 / 100.0)
}

pub fn gamma_scale_to_pct(scale: f64) -> i32 {
    if !scale.is_finite() {
        return 100;
    }
    (((scale - 0.15) / 0.85) * 100.0).round().clamp(0.0, 100.0) as i32
}

pub fn pct_to_backlight_raw(pct: i32, max_val: f64) -> u32 {
    let clamped_max = max_val.max(1.0);
    (pct_to_gamma_scale(pct) * clamped_max)
        .round()
        .max(1.0)
        .min(clamped_max) as u32
}

pub fn backlight_raw_to_pct(cur: f64, max_val: f64) -> i32 {
    if max_val <= 0.0 || !cur.is_finite() {
        return 100;
    }
    gamma_scale_to_pct(cur / max_val)
}

pub fn parse_xrandr_brightness(output: &str, candidates: &[String]) -> Option<f64> {
    let mut in_target = false;
    for line in output.lines() {
        if !line.starts_with(' ') && !line.starts_with('\t') {
            let mut parts = line.split_whitespace();
            let name = parts.next().unwrap_or("");
            let status = parts.next().unwrap_or("");
            in_target = status != "disconnected" && candidates.iter().any(|c| c == name);
            continue;
        }
        if !in_target {
            continue;
        }
        if let Some(rest) = line.trim().strip_prefix("Brightness:") {
            if let Ok(val) = rest.trim().parse::<f64>() {
                if val.is_finite() && val >= 0.0 {
                    return Some(val);
                }
            }
        }
    }
    None
}

fn read_live_xrandr_pct(connector: &str) -> Option<i32> {
    let out = Command::new("xrandr").arg("--verbose").output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let cands = drm_to_xrandr_candidates(connector);
    parse_xrandr_brightness(&text, &cands).map(gamma_scale_to_pct)
}

fn read_gamma(id_str: &str, target: Option<&LinuxDisplayEntry>) -> String {
    if let Some(bl_dir) = target.and_then(|d| d.backlight_dir.as_ref()) {
        let cur: f64 = fs::read_to_string(bl_dir.join("brightness"))
            .ok()
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(0.0);
        let max: f64 = fs::read_to_string(bl_dir.join("max_brightness"))
            .ok()
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(100.0);
        let pct = backlight_raw_to_pct(cur, max);
        return format!(
            "{{\"ok\":true,\"displayId\":{},\"brightness\":{},\"transport\":\"linux-backlight\"}}",
            json_escape(id_str),
            pct.clamp(0, 100)
        );
    }
    let pct = target
        .and_then(|d| read_live_xrandr_pct(&d.connector))
        .or_else(|| {
            gamma_map()
                .lock()
                .ok()
                .and_then(|m| m.iter().find(|(k, _)| k == id_str).map(|(_, v)| *v))
        })
        .unwrap_or(100);
    format!(
        "{{\"ok\":true,\"displayId\":{},\"brightness\":{},\"transport\":\"software-gamma\"}}",
        json_escape(id_str),
        pct
    )
}

pub(crate) fn handle_gamma(args: &[String], displays: &[LinuxDisplayEntry]) -> String {
    let cmd = args.first().map(|s| s.as_str()).unwrap_or("");
    let target = if let Some(req) = parse_str_flag(args, "--display") {
        let Some(found) = displays
            .iter()
            .find(|d| format!("drm-{}", d.index) == req || d.connector == req)
        else {
            return "{\"ok\":false,\"error\":\"display_not_found\"}".to_string();
        };
        Some(found)
    } else {
        displays.first()
    };
    let id_str = target
        .map(|d| format!("drm-{}", d.index))
        .unwrap_or_else(|| "drm-0".to_string());

    if cmd == "gamma-get" {
        return read_gamma(&id_str, target);
    }

    let Some(pct) = args.get(1).and_then(|s| s.parse::<i32>().ok()) else {
        return "{\"ok\":false,\"error\":\"missing_brightness\"}".to_string();
    };
    let clamped = pct.clamp(0, 100);

    if let Some(bl_dir) = target.and_then(|d| d.backlight_dir.as_ref()) {
        let max_val: f64 = fs::read_to_string(bl_dir.join("max_brightness"))
            .ok()
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(100.0);
        let raw = pct_to_backlight_raw(clamped, max_val);
        if fs::write(bl_dir.join("brightness"), raw.to_string()).is_ok() {
            return format!(
                "{{\"ok\":true,\"displayId\":{},\"brightness\":{},\"transport\":\"linux-backlight\"}}",
                json_escape(&id_str),
                clamped
            );
        }
    }

    let scale = pct_to_gamma_scale(clamped);
    if let Some(conn) = target.map(|d| d.connector.as_str()) {
        for cand in drm_to_xrandr_candidates(conn) {
            if Command::new("xrandr")
                .args(["--output", &cand, "--brightness", &format!("{scale:.3}")])
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
            {
                if let Ok(mut map) = gamma_map().lock() {
                    if let Some(entry) = map.iter_mut().find(|(k, _)| k == &id_str) {
                        entry.1 = clamped;
                    } else {
                        map.push((id_str.clone(), clamped));
                    }
                }
                return format!(
                    "{{\"ok\":true,\"displayId\":{},\"brightness\":{},\"transport\":\"software-gamma\"}}",
                    json_escape(&id_str),
                    clamped
                );
            }
        }
    }

    "{\"ok\":false,\"error\":\"linux_dimming_unavailable\"}".to_string()
}

pub(crate) fn handle_input(args: &[String]) -> String {
    let parsed = match parse_input_args(args) {
        Ok(c) => c,
        Err(e) => return format!("{{\"ok\":false,\"error\":{}}}", json_escape(e)),
    };
    if matches!(parsed, InputCommand::ReleaseAll) {
        return "{\"ok\":true,\"via\":\"linux-input\",\"action\":\"release-all\"}".to_string();
    }
    "{\"ok\":false,\"error\":\"linux_uinput_not_implemented\"}".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn maps_drm_connectors_to_xrandr_candidates() {
        assert_eq!(
            drm_to_xrandr_candidates("HDMI-A-1"),
            vec!["HDMI-A-1", "HDMI-1", "HDMI-A1"]
        );
        assert!(drm_to_xrandr_candidates("eDP-1").contains(&"eDP1".to_string()));
    }

    #[test]
    fn parses_live_xrandr_verbose_brightness_across_outputs() {
        let sample = "\
eDP-1 connected primary 2560x1600+0+0 (normal left inverted right x axis y axis) 300mm x 190mm
\tIdentifier: 0x42
\tGamma:      1.0:1.0:1.0
\tBrightness: 0.75
HDMI-1 connected 3840x2160+2560+0 (normal left inverted right x axis y axis) 600mm x 340mm
\tIdentifier: 0x43
\tGamma:      1.0:1.0:1.0
\tBrightness: 0.575
DP-2 disconnected (normal left inverted right x axis y axis)
\tBrightness: 0.20
";
        let hdmi = drm_to_xrandr_candidates("HDMI-A-1");
        let parsed = parse_xrandr_brightness(sample, &hdmi).expect("HDMI-1 brightness");
        assert!((parsed - 0.575).abs() < 1e-6);
        assert_eq!(gamma_scale_to_pct(parsed), 50);

        let dp2 = drm_to_xrandr_candidates("DisplayPort-2");
        assert_eq!(parse_xrandr_brightness(sample, &dp2), None);
    }

    #[test]
    fn aligns_backlight_and_xrandr_gamma_scaling_roundtrip() {
        for pct in [0, 25, 50, 75, 100] {
            let scale = pct_to_gamma_scale(pct);
            assert_eq!(gamma_scale_to_pct(scale), pct);
            let raw = pct_to_backlight_raw(pct, 1000.0);
            assert_eq!(backlight_raw_to_pct(raw as f64, 1000.0), pct);
        }
        assert_eq!(pct_to_backlight_raw(0, 1000.0), 150);
        assert_eq!(pct_to_backlight_raw(100, 1000.0), 1000);

        let uniq = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("panedeck-bl-test-{uniq}"));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("max_brightness"), "1000\n").unwrap();
        fs::write(dir.join("brightness"), "1000\n").unwrap();

        let displays = vec![LinuxDisplayEntry {
            index: 0,
            connector: "eDP-1".to_string(),
            name: "Built-in".to_string(),
            builtin: true,
            i2c_bus: None,
            backlight_dir: Some(dir.clone()),
            width: 2560,
            height: 1600,
            refresh_hz: 60,
            edid: None,
        }];

        let set_res = handle_gamma(&["gamma-set".into(), "40".into()], &displays);
        assert!(set_res.contains("\"brightness\":40"), "{set_res}");
        assert!(set_res.contains("\"transport\":\"linux-backlight\""), "{set_res}");
        let get_res = handle_gamma(&["gamma-get".into()], &displays);
        assert!(get_res.contains("\"brightness\":40"), "{get_res}");

        let _ = fs::remove_dir_all(&dir);
    }
}
