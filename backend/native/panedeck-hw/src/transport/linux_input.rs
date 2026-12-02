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
        let pct = if max > 0.0 {
            ((cur / max) * 100.0).round() as i32
        } else {
            100
        };
        return format!(
            "{{\"ok\":true,\"displayId\":{},\"brightness\":{},\"transport\":\"linux-backlight\"}}",
            json_escape(id_str),
            pct.clamp(0, 100)
        );
    }
    let pct = gamma_map()
        .lock()
        .ok()
        .and_then(|m| m.iter().find(|(k, _)| k == id_str).map(|(_, v)| *v))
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
        let raw = ((clamped as f64 / 100.0) * max_val)
            .round()
            .max(1.0)
            .min(max_val) as u32;
        if fs::write(bl_dir.join("brightness"), raw.to_string()).is_ok() {
            return format!(
                "{{\"ok\":true,\"displayId\":{},\"brightness\":{},\"transport\":\"linux-backlight\"}}",
                json_escape(&id_str),
                clamped
            );
        }
    }

    let scale = 0.15 + 0.85 * (clamped as f64 / 100.0);
    if let Some(conn) = target.map(|d| d.connector.as_str()) {
        for cand in drm_to_xrandr_candidates(conn) {
            if Command::new("xrandr")
                .args(["--output", &cand, "--brightness", &format!("{scale:.2}")])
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

    #[test]
    fn maps_drm_connectors_to_xrandr_candidates() {
        assert_eq!(
            drm_to_xrandr_candidates("HDMI-A-1"),
            vec!["HDMI-A-1", "HDMI-1", "HDMI-A1"]
        );
        assert!(drm_to_xrandr_candidates("eDP-1").contains(&"eDP1".to_string()));
    }
}
