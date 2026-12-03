use serde_json::{json, Value};
use std::time::Duration;

use crate::http;

use super::client::PaneDeckClient;
use super::decode::{check_hw_ok, redact_config_json, resolve_direct_mode_config};
use super::models::{
    LogEntry, MatchedProfileInfo, PeerDiscovery, ProfileRecord, SessionItem, TransportMode,
};

impl PaneDeckClient {
    pub fn get_gamma(&self, display_id: Option<&str>) -> Result<u16, String> {
        if let TransportMode::Daemon { .. } = &self.mode {
            let path = match display_id.filter(|s| !s.trim().is_empty()) {
                Some(did) => format!("/api/display/gamma?display={}", http::percent_encode(did)),
                None => "/api/display/gamma".to_string(),
            };
            let val = self.daemon_get(&path, Duration::from_secs(5))?;
            check_hw_ok(&val, "gamma_get_failed")?;
            return val
                .get("brightness")
                .and_then(|v| v.as_u64())
                .map(|b| (b as u16).min(100))
                .ok_or_else(|| "gamma_brightness_missing".to_string());
        }
        let mut args = vec!["gamma-get".to_string()];
        if let Some(did) = display_id {
            args.push("--display".to_string());
            args.push(did.to_string());
        }
        let val = self.dispatch_hw(&args)?;
        check_hw_ok(&val, "gamma_get_failed")?;
        val.get("brightness")
            .and_then(|v| v.as_u64())
            .map(|b| (b as u16).min(100))
            .ok_or_else(|| "gamma_brightness_missing".to_string())
    }

    pub fn set_gamma(&self, brightness: u8, display_id: Option<&str>) -> Result<Value, String> {
        let clamped = brightness.min(100);
        if let TransportMode::Daemon { .. } = &self.mode {
            let mut payload = json!({ "brightness": clamped });
            if let Some(did) = display_id {
                payload["displayId"] = json!(did);
            }
            return self.daemon_post("/api/display/gamma", Some(&payload), Duration::from_secs(5));
        }
        let mut args = vec!["gamma-set".to_string(), clamped.to_string()];
        if let Some(did) = display_id {
            args.push("--display".to_string());
            args.push(did.to_string());
        }
        let val = self.dispatch_hw(&args)?;
        check_hw_ok(&val, "gamma_set_failed")?;
        Ok(val)
    }

    /// Reads brightness + monitor max automatically via DDC/CI (`0x10`) or software gamma (`gamma-get`).
    pub fn get_brightness_with_max(
        &self,
        service_idx: Option<usize>,
        display_id: Option<&str>,
        ddc_supported: bool,
    ) -> Result<(u16, u16, &'static str), String> {
        if !ddc_supported {
            let cur = self.get_gamma(display_id)?;
            return Ok((cur, 100, "software-gamma"));
        }
        match self.get_vcp(0x10, service_idx) {
            Ok(val) => {
                let cur = val
                    .get("current")
                    .and_then(|v| v.as_u64())
                    .ok_or_else(|| "ddc_brightness_missing".to_string())?
                    as u16;
                let max_v = val
                    .get("max")
                    .and_then(|v| v.as_u64())
                    .map(|m| (m.min(u16::MAX as u64) as u16).max(1))
                    .unwrap_or(100);
                Ok((cur, max_v, "ddc"))
            }
            Err(ddc_err) => {
                if let Ok(cur) = self.get_gamma(display_id) {
                    Ok((cur, 100, "software-gamma"))
                } else {
                    Err(ddc_err)
                }
            }
        }
    }

    /// Reads brightness automatically via DDC/CI (`0x10`) or software gamma (`gamma-get`).
    #[cfg(test)]
    pub fn get_brightness_auto(
        &self,
        service_idx: Option<usize>,
        display_id: Option<&str>,
        ddc_supported: bool,
    ) -> Result<(u16, &'static str), String> {
        let (cur, _, via) = self.get_brightness_with_max(service_idx, display_id, ddc_supported)?;
        Ok((cur, via))
    }

    /// Writes brightness via DDC/CI (`0x10`) or software gamma (`gamma-set`), honoring `sync_all`
    /// in both Daemon and Direct/Sim modes. DDC writes preserve full monitor range (`0..=65535`);
    /// software gamma clamps to `0..=100`.
    pub fn set_brightness_auto(
        &self,
        value: u16,
        service_idx: Option<usize>,
        display_id: Option<&str>,
        ddc_supported: bool,
        sync_all: bool,
    ) -> Result<&'static str, String> {
        let gamma_val = value.min(100) as u8;
        if sync_all && (!matches!(self.mode, TransportMode::Daemon { .. }) || !ddc_supported) {
            let displays = self.list_displays()?;
            let mut any_ddc = false;
            let mut any_gamma = false;
            let mut last_err: Option<String> = None;
            for d in &displays {
                if d.asleep || d.mirrored {
                    continue;
                }
                if d.ddc_supported && d.service_index.is_some() {
                    match self.set_vcp(0x10, value, d.service_index, false) {
                        Ok(_) => any_ddc = true,
                        Err(e) => match self.set_gamma(gamma_val, Some(&d.id)) {
                            Ok(_) => any_gamma = true,
                            Err(_) => last_err = Some(e),
                        },
                    }
                } else {
                    match self.set_gamma(gamma_val, Some(&d.id)) {
                        Ok(_) => any_gamma = true,
                        Err(e) => last_err = Some(e),
                    }
                }
            }
            if any_ddc {
                return Ok("ddc");
            }
            if any_gamma {
                return Ok("software-gamma");
            }
            return Err(last_err.unwrap_or_else(|| "no_active_displays".to_string()));
        }

        if !ddc_supported {
            self.set_gamma(gamma_val, display_id)?;
            return Ok("software-gamma");
        }
        match self.set_vcp(0x10, value, service_idx, sync_all) {
            Ok(_) => Ok("ddc"),
            Err(ddc_err) => {
                if self.set_gamma(gamma_val, display_id).is_ok() {
                    Ok("software-gamma")
                } else {
                    Err(ddc_err)
                }
            }
        }
    }

    pub fn mirror_repair(&self) -> Result<Value, String> {
        if let TransportMode::Daemon { .. } = &self.mode {
            return self.daemon_post("/api/display/mirror", None, Duration::from_secs(6));
        }
        let val = self.dispatch_hw(&["mirror".to_string()])?;
        check_hw_ok(&val, "mirror_failed")?;
        Ok(val)
    }

    pub fn switch_mode(&self, mode: &str, sync: Option<bool>) -> Result<Value, String> {
        self.switch_mode_on_service(mode, sync, None)
    }

    pub fn switch_mode_on_service(
        &self,
        mode: &str,
        sync: Option<bool>,
        service_idx: Option<usize>,
    ) -> Result<Value, String> {
        let trimmed = mode.trim();
        let canonical = match normalize_mode_id(trimmed) {
            Ok(id) => id.to_string(),
            Err(err) => {
                if matches!(self.mode, TransportMode::Daemon { .. }) {
                    return Err(err);
                }
                let direct_cfg = resolve_direct_mode_config(trimmed);
                if direct_cfg.input_vcp.is_some() {
                    trimmed.to_string()
                } else {
                    return Err(err);
                }
            }
        };
        if let TransportMode::Daemon { .. } = &self.mode {
            let path = format!("/api/mode/{}", http::percent_encode(&canonical));
            let mut body_obj = serde_json::Map::new();
            if let Some(s) = sync {
                body_obj.insert("sync".to_string(), json!(s));
            }
            if let Some(svc) = service_idx {
                body_obj.insert("serviceIndex".to_string(), json!(svc));
            }
            let body_val = (!body_obj.is_empty()).then_some(Value::Object(body_obj));
            let timeout = Duration::from_secs(if sync == Some(true) { 25 } else { 12 });
            return self.daemon_post(&path, body_val.as_ref(), timeout);
        }

        let target_svc = service_idx.or_else(|| {
            self.list_displays()
                .ok()
                .and_then(|disps| super::probe::select_target_display(&disps, None).and_then(|d| d.service_index))
        });
        let cfg = resolve_direct_mode_config(&canonical);
        if canonical == "split" {
            self.set_vcp(cfg.pbp_on_vcp, cfg.pbp_on_value, target_svc, false)?;
        } else {
            let input_val = cfg
                .input_vcp
                .ok_or_else(|| format!("missing_input_vcp_for_mode: {canonical}"))?;
            // Best-effort PBP off; ignore if monitor does not support PBP registers.
            if !panedeck_hw::is_hard_blocked(cfg.pbp_off_vcp) {
                let _ = self.set_vcp(cfg.pbp_off_vcp, cfg.pbp_off_value, target_svc, false);
            }
            self.set_vcp(0x60, input_val, target_svc, false)?;
        }
        Ok(json!({
            "ok": true,
            "mode": canonical,
            "directHwOnly": true,
            "transport": self.mode.label(),
            "message": format!(
                "Switched monitor to {canonical} (Direct HW — start daemon for KVM & Audio)"
            ),
        }))
    }

    pub fn route_usb(&self, target: &str) -> Result<Value, String> {
        let canonical = normalize_usb_target(target)?;
        self.daemon_post(
            "/api/usb-route",
            Some(&json!({ "target": canonical })),
            Duration::from_secs(25),
        )
    }

    pub fn kvm_action(&self, action: &str) -> Result<Value, String> {
        match action {
            "status" => self.daemon_get("/api/kvm/status", Duration::from_secs(6)),
            "start" => self.daemon_post("/api/kvm/start", None, Duration::from_secs(25)),
            "stop" => self.daemon_post("/api/kvm/stop", None, Duration::from_secs(25)),
            "swap" => self.daemon_post("/api/kvm/swap-layout", None, Duration::from_secs(25)),
            other => Err(format!("unknown_kvm_action: {other}")),
        }
    }

    pub fn audio_action(
        &self,
        action: &str,
        device: Option<&str>,
        persist: bool,
    ) -> Result<Value, String> {
        if !matches!(self.mode, TransportMode::Daemon { .. }) {
            match action {
                "devices" => {
                    let val = self.dispatch_hw(&["audio-devices".to_string()])?;
                    check_hw_ok(&val, "audio_devices_failed")?;
                    return Ok(val);
                }
                "output" => {
                    let dev = device.ok_or_else(|| "missing_audio_device".to_string())?;
                    let val =
                        self.dispatch_hw(&["audio-set-output".to_string(), dev.to_string()])?;
                    check_hw_ok(&val, "audio_output_switch_failed")?;
                    return Ok(val);
                }
                _ => {}
            }
        }
        match action {
            "status" => self.daemon_get("/api/audio/status", Duration::from_secs(6)),
            "start" => self.daemon_post("/api/audio/start", None, Duration::from_secs(20)),
            "stop" => self.daemon_post("/api/audio/stop", None, Duration::from_secs(20)),
            "devices" => self.daemon_get("/api/audio/devices", Duration::from_secs(6)),
            "output" => {
                let dev = device.ok_or_else(|| "missing_audio_device".to_string())?;
                self.daemon_post(
                    "/api/audio/output",
                    Some(&json!({ "device": dev, "persist": persist })),
                    Duration::from_secs(8),
                )
            }
            other => Err(format!("unknown_audio_action: {other}")),
        }
    }

    pub fn discover_peers(&self, timeout_ms: u64) -> Result<Vec<PeerDiscovery>, String> {
        let clamped_ms = timeout_ms.clamp(200, 5_000);
        if let TransportMode::Daemon { .. } = &self.mode {
            let val = self.daemon_get(
                &format!("/api/peers/discover?timeoutMs={clamped_ms}"),
                Duration::from_millis(clamped_ms + 2_500),
            )?;
            let arr = val.get("peers").cloned().unwrap_or_else(|| json!([]));
            return serde_json::from_value(arr).map_err(|e| format!("peers_decode: {e}"));
        }
        if matches!(self.mode, TransportMode::Sim) {
            let val = self.dispatch_hw(&[
                "discover".to_string(),
                "--timeout-ms".to_string(),
                clamped_ms.to_string(),
            ])?;
            check_hw_ok(&val, "peer_discover_failed")?;
            let arr = val.get("peers").cloned().unwrap_or_else(|| json!([]));
            return serde_json::from_value(arr).map_err(|e| format!("peers_decode: {e}"));
        }
        let raw = panedeck_hw::relay::run_discover_cli(&[
            "--timeout-ms".to_string(),
            clamped_ms.to_string(),
        ]);
        let val: Value =
            serde_json::from_str(&raw).map_err(|e| format!("peers_json_decode: {e}"))?;
        check_hw_ok(&val, "peer_discover_failed")?;
        let arr = val.get("peers").cloned().unwrap_or_else(|| json!([]));
        serde_json::from_value(arr).map_err(|e| format!("peers_decode: {e}"))
    }

    pub fn peer_health(&self) -> Result<Value, String> {
        self.daemon_get("/api/peer/health", Duration::from_secs(4))
    }

    pub fn peer_pair(&self, url: &str, token: Option<&str>) -> Result<Value, String> {
        let mut body = json!({ "url": url, "enabled": true });
        if let Some(t) = token {
            body["token"] = json!(t);
        }
        self.daemon_post("/api/peers/pair", Some(&body), Duration::from_secs(5))
    }

    pub fn fetch_logs(
        &self,
        level: Option<&str>,
        category: Option<&str>,
        query: Option<&str>,
        limit: usize,
    ) -> Result<(Vec<LogEntry>, Value), String> {
        let mut qs = vec![format!("limit={limit}")];
        if let Some(l) = level.filter(|s| !s.is_empty()) {
            qs.push(format!("level={}", http::percent_encode(l)));
        }
        if let Some(c) = category.filter(|s| !s.is_empty()) {
            qs.push(format!("category={}", http::percent_encode(c)));
        }
        if let Some(q) = query.filter(|s| !s.is_empty()) {
            qs.push(format!("q={}", http::percent_encode(q)));
        }
        let path = format!("/api/logs?{}", qs.join("&"));
        let val = self.daemon_get(&path, Duration::from_secs(4))?;
        let entries: Vec<LogEntry> =
            serde_json::from_value(val.get("entries").cloned().unwrap_or_else(|| json!([])))
                .map_err(|e| format!("logs_decode: {e}"))?;
        let stats = val.get("stats").cloned().unwrap_or_else(|| json!({}));
        Ok((entries, stats))
    }

    pub fn fetch_profiles(&self) -> Result<(Vec<ProfileRecord>, Option<MatchedProfileInfo>), String> {
        if let TransportMode::Daemon { .. } = &self.mode {
            let val = self.daemon_get("/api/profiles", Duration::from_secs(4))?;
            let profiles: Vec<ProfileRecord> =
                serde_json::from_value(val.get("profiles").cloned().unwrap_or_else(|| json!([])))
                    .map_err(|e| format!("profiles_decode: {e}"))?;
            let matched: Option<MatchedProfileInfo> = match val.get("matched") {
                Some(v) if !v.is_null() => Some(
                    serde_json::from_value(v.clone())
                        .map_err(|e| format!("matched_profile_decode: {e}"))?,
                ),
                _ => None,
            };
            return Ok((profiles, matched));
        }
        super::profiles::load_workspace_profiles(self)
    }

    pub fn create_pair_code(&self) -> Result<Value, String> {
        self.daemon_post("/api/auth/pair", None, Duration::from_secs(4))
    }

    pub fn create_launch_ticket(&self) -> Result<Value, String> {
        self.daemon_post("/api/auth/ticket", None, Duration::from_secs(4))
    }

    pub fn set_pin(&self, pin: &str) -> Result<Value, String> {
        self.daemon_put("/api/auth/pin", &json!({ "pin": pin }), Duration::from_secs(4))
    }

    pub fn list_sessions(&self) -> Result<Vec<SessionItem>, String> {
        let val = self.daemon_get("/api/auth/sessions", Duration::from_secs(4))?;
        serde_json::from_value(val.get("sessions").cloned().unwrap_or_else(|| json!([])))
            .map_err(|e| format!("sessions_decode: {e}"))
    }

    pub fn revoke_all_sessions(&self) -> Result<Value, String> {
        self.daemon_post("/api/auth/logout-all", None, Duration::from_secs(4))
    }

    pub fn rotate_token(&self) -> Result<Value, String> {
        self.daemon_post("/api/auth/token/rotate", None, Duration::from_secs(4))
    }

    pub fn get_config(&self) -> Result<Value, String> {
        if let TransportMode::Daemon { .. } = &self.mode {
            return self.daemon_get("/api/config", Duration::from_secs(5));
        }
        let path = crate::config::resolve_config_path();
        let raw = std::fs::read_to_string(&path)
            .map_err(|e| format!("unable_to_read_{}: {e}", path.display()))?;
        let mut parsed: Value =
            serde_json::from_str(&raw).map_err(|e| format!("invalid_config_json: {e}"))?;
        redact_config_json(&mut parsed);
        Ok(json!({ "ok": true, "config": parsed }))
    }

    pub fn clear_logs(&self) -> Result<Value, String> {
        self.daemon_delete("/api/logs", Duration::from_secs(4))
    }
}

pub fn normalize_usb_target(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "primary" | "mac" => Ok("mac"),
        "secondary" | "peer" | "win" | "windows" => Ok("windows"),
        other => Err(format!(
            "invalid_usb_target: {other} (expected: primary|secondary)"
        )),
    }
}

pub fn normalize_mode_id(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "primary" | "mac" | "host1" | "1" => Ok("mac"),
        "split" | "pbp" | "dual" | "2" => Ok("split"),
        "secondary" | "peer" | "win" | "windows" | "host2" | "3" => Ok("windows"),
        other => Err(format!(
            "unknown_mode: {other} (expected: primary|split|secondary)"
        )),
    }
}
