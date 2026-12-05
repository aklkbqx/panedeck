use serde_json::Value;
use std::collections::BTreeMap;
use std::time::Duration;

use crate::http;

use super::models::{DisplayInfo, DisplaySummary, VcpReading};

pub(super) enum ProbeOutcome {
    Authenticated,
    AuthError(String),
    Unreachable,
}

fn probe_timeout_for(base_url: &str) -> Duration {
    match http::parse_http_url(base_url) {
        Ok(p) if !p.is_https && (p.host.eq_ignore_ascii_case("localhost") || p.host == "127.0.0.1" || p.host == "::1") => {
            Duration::from_millis(300)
        }
        Ok(p) if p.is_https => Duration::from_millis(1800),
        _ => Duration::from_millis(900),
    }
}

fn is_panedeck_healthz(body: &str) -> bool {
    let Ok(val) = serde_json::from_str::<Value>(body) else {
        return false;
    };
    val.get("service").and_then(|v| v.as_str()) == Some("panedeck")
        && val.get("ok").and_then(|v| v.as_bool()) == Some(true)
}

fn is_ok_health_body(body: &str) -> bool {
    let Ok(val) = serde_json::from_str::<Value>(body) else {
        return false;
    };
    val.get("ok").and_then(|v| v.as_bool()) == Some(true)
}

/// Never auto-send local `web.token` to a non-private `publicHost` during auto-discovery.
pub(super) fn effective_probe_token<'a>(
    cand_url: &str,
    is_public_host_fallback: bool,
    token: Option<&'a str>,
) -> Option<&'a str> {
    if is_public_host_fallback {
        let is_private = http::parse_http_url(cand_url)
            .map(|p| http::is_private_or_loopback_host(&p.host))
            .unwrap_or(false);
        if !is_private {
            return None;
        }
    }
    token
}

/// 1-RTT daemon probe: checks `/api/health` first (only falls back to `/healthz` on 401/403
/// to verify the listener is PaneDeck rather than an unrelated service). Never masks errors as Authenticated.
pub(super) fn probe_daemon_candidate(base_url: &str, token: Option<&str>) -> ProbeOutcome {
    let timeout = probe_timeout_for(base_url);
    match http::get_json(base_url, "/api/health", token, timeout) {
        Ok(res) if res.status == 200 && is_ok_health_body(&res.body) => ProbeOutcome::Authenticated,
        Ok(res) if res.status == 401 || res.status == 403 => {
            let is_pd = http::get_json(base_url, "/healthz", None, timeout)
                .map(|hz| hz.status == 200 && is_panedeck_healthz(&hz.body))
                .unwrap_or(false);
            if is_pd
                || res.body.contains("unauthorized")
                || res.body.contains("bearer_blocked")
                || res.body.contains("panedeck")
            {
                let detail = serde_json::from_str::<Value>(&res.body)
                    .ok()
                    .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(ToString::to_string));
                let msg = match detail {
                    Some(err) => {
                        format!("HTTP {}: {err} (check web.token or pass --token)", res.status)
                    }
                    None => format!(
                        "HTTP {}: unauthorized (check web.token or pass --token)",
                        res.status
                    ),
                };
                ProbeOutcome::AuthError(msg)
            } else {
                ProbeOutcome::Unreachable
            }
        }
        Err(e)
            if e.contains("refused_plaintext_bearer") || e.contains("invalid_bearer_token") =>
        {
            ProbeOutcome::AuthError(e)
        }
        _ => ProbeOutcome::Unreachable,
    }
}

pub(super) fn select_target_display(
    displays: &[DisplayInfo],
    service_idx: Option<usize>,
) -> Option<&DisplayInfo> {
    if let Some(svc) = service_idx {
        displays
            .iter()
            .find(|d| d.service_index == Some(svc) || d.index == svc)
    } else {
        displays
            .iter()
            .find(|d| !d.builtin && d.is_main)
            .or_else(|| displays.iter().find(|d| !d.builtin))
            .or_else(|| displays.first())
    }
}

pub(super) fn hydrate_display_summary(summary: &mut DisplaySummary, selected: Option<&DisplayInfo>) {
    let Some(d) = selected else {
        return;
    };
    if summary.name.is_empty() && !d.name.is_empty() {
        summary.name = d.name.clone();
    }
    if summary.pixel_width.is_none() {
        summary.pixel_width = d.pixel_width;
    }
    if summary.pixel_height.is_none() {
        summary.pixel_height = d.pixel_height;
    }
    if summary.refresh_hz.is_none() {
        summary.refresh_hz = d.refresh_hz;
    }
    if summary.resolution.is_empty() {
        if let (Some(w), Some(h)) = (summary.pixel_width, summary.pixel_height) {
            summary.resolution = format!("{w} × {h}");
        }
    }
    if summary.aspect_ratio.is_none() && !d.aspect_ratio.is_empty() {
        summary.aspect_ratio = Some(d.aspect_ratio.clone());
    }
    if summary.edid_pnp.is_none() {
        summary.edid_pnp = d.edid_pnp.clone();
    }
    if summary.edid_product_code.is_none() {
        summary.edid_product_code = d.model_hex.clone();
    }
}

pub(super) fn infer_direct_mode(values: &BTreeMap<String, VcpReading>) -> Option<String> {
    if let Some(pbp) = values.get("0xA5") {
        if pbp.current > 0 {
            return Some("split".to_string());
        }
    }
    match values.get("0x60").map(|v| v.current) {
        Some(15 | 16) => Some("mac".to_string()),
        Some(17 | 18) => Some("windows".to_string()),
        _ => None,
    }
}
