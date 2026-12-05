use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::config::{candidate_auto_probes, AutoCandidate};
use crate::http::{self, HttpResponse};

use super::decode::check_hw_ok;
use super::models::{
    AudioInfo, DdcState, DisplayInfo, DisplaySummary, KvmInfo, PeerHealthInfo, StateSnapshot,
    StateTimings, TransportMode, UsbHubInfo, VcpReading,
};
use super::probe::{
    effective_probe_token, hydrate_display_summary, infer_direct_mode, probe_daemon_candidate,
    select_target_display, ProbeOutcome,
};

#[derive(Debug, Deserialize)]
struct HwDisplaysEnvelope {
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    displays: Vec<DisplayInfo>,
}

#[derive(Clone)]
pub struct PaneDeckClient {
    pub(super) mode: TransportMode,
    pub(super) configured_url: String,
    pub(super) explicit_url: bool,
    pub(super) daemon_reachable: bool,
    pub(super) auth_error: Option<String>,
    token: Option<String>,
    sim_bus: Option<Arc<Mutex<panedeck_hw::SimBus>>>,
}

impl PaneDeckClient {
    #[allow(dead_code)]
    pub fn connect(
        base_url: String,
        token: Option<String>,
        force_direct: bool,
        sim: bool,
    ) -> Self {
        Self::connect_with_options(base_url, false, token, force_direct, sim)
    }

    pub fn connect_with_options(
        base_url: String,
        explicit_url: bool,
        token: Option<String>,
        force_direct: bool,
        sim: bool,
    ) -> Self {
        let clean_url = base_url.trim_end_matches('/').to_string();
        let candidates = if explicit_url {
            vec![AutoCandidate {
                url: clean_url.clone(),
                is_public_host_fallback: false,
            }]
        } else {
            candidate_auto_probes(&clean_url)
        };
        Self::connect_with_candidates(clean_url, explicit_url, candidates, token, force_direct, sim)
    }

    pub(crate) fn connect_with_candidates(
        clean_url: String,
        explicit_url: bool,
        candidates: Vec<AutoCandidate>,
        token: Option<String>,
        force_direct: bool,
        sim: bool,
    ) -> Self {
        if sim {
            return Self {
                mode: TransportMode::Sim,
                configured_url: clean_url,
                explicit_url,
                daemon_reachable: false,
                auth_error: None,
                token,
                sim_bus: Some(Arc::new(Mutex::new(panedeck_hw::SimBus::new()))),
            };
        }
        if force_direct {
            return Self {
                mode: TransportMode::Direct,
                configured_url: clean_url,
                explicit_url,
                daemon_reachable: false,
                auth_error: None,
                token,
                sim_bus: None,
            };
        }
        let mut first_auth_err: Option<(String, String)> = None;
        for cand in candidates {
            let probe_tok =
                effective_probe_token(&cand.url, cand.is_public_host_fallback, token.as_deref());
            match probe_daemon_candidate(&cand.url, probe_tok) {
                ProbeOutcome::Authenticated => {
                    return Self {
                        mode: TransportMode::Daemon {
                            base_url: cand.url.clone(),
                        },
                        configured_url: cand.url,
                        explicit_url,
                        daemon_reachable: true,
                        auth_error: None,
                        token: probe_tok.map(ToString::to_string),
                        sim_bus: None,
                    };
                }
                ProbeOutcome::AuthError(err) => {
                    // Never let a `publicHost` auto-discovery auth failure abort Direct hardware
                    // fallback when no local daemon is running.
                    if !cand.is_public_host_fallback && first_auth_err.is_none() {
                        first_auth_err = Some((cand.url, err));
                    }
                }
                ProbeOutcome::Unreachable => {}
            }
        }
        if let Some((cand, err)) = first_auth_err {
            return Self {
                mode: TransportMode::Daemon {
                    base_url: cand.clone(),
                },
                configured_url: cand,
                explicit_url,
                daemon_reachable: true,
                auth_error: Some(err),
                token,
                sim_bus: None,
            };
        }
        if explicit_url {
            return Self {
                mode: TransportMode::Daemon {
                    base_url: clean_url.clone(),
                },
                configured_url: clean_url,
                explicit_url: true,
                daemon_reachable: false,
                auth_error: None,
                token,
                sim_bus: None,
            };
        }
        Self {
            mode: TransportMode::Direct,
            configured_url: clean_url,
            explicit_url: false,
            daemon_reachable: false,
            auth_error: None,
            token,
            sim_bus: None,
        }
    }

    pub fn mode(&self) -> &TransportMode {
        &self.mode
    }

    pub fn base_url(&self) -> Option<&str> {
        match &self.mode {
            TransportMode::Daemon { base_url } => Some(base_url.as_str()),
            _ => None,
        }
    }

    pub fn configured_url(&self) -> &str {
        &self.configured_url
    }

    pub fn token(&self) -> Option<&str> {
        self.token.as_deref()
    }

    pub fn auth_error(&self) -> Option<&str> {
        self.auth_error.as_deref()
    }

    pub fn is_daemon_reachable(&self) -> bool {
        self.daemon_reachable
    }

    pub fn is_explicit_url(&self) -> bool {
        self.explicit_url
    }

    pub(super) fn dispatch_hw(&self, args: &[String]) -> Result<Value, String> {
        let raw = if let Some(bus_lock) = &self.sim_bus {
            let mut guard = bus_lock.lock().unwrap_or_else(|e| e.into_inner());
            guard.dispatch(args)
        } else {
            panedeck_hw::dispatch_native(args)
        };
        serde_json::from_str(&raw).map_err(|e| format!("hw_json_decode_failed: {e}"))
    }

    fn decode_api_json(&self, res: HttpResponse) -> Result<Value, String> {
        let val: Value = serde_json::from_str(&res.body).map_err(|e| {
            if res.status >= 400 {
                format!("HTTP {}: non-JSON error response ({e})", res.status)
            } else {
                format!("api_json_decode_failed (HTTP {}): {e}", res.status)
            }
        })?;
        if res.status >= 400 {
            let err = val
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("api_error");
            let msg = val.get("message").and_then(|v| v.as_str()).unwrap_or("");
            if res.status == 401 {
                return Err(format!(
                    "HTTP 401: {err} (check web.token or pass --token / PANEDECK_WEB_TOKEN)"
                ));
            }
            if msg.is_empty() {
                return Err(format!("HTTP {}: {err}", res.status));
            }
            return Err(format!("HTTP {}: {err} ({msg})", res.status));
        }
        Ok(val)
    }

    fn map_http_err(&self, base_url: &str, err: String) -> String {
        if self.explicit_url && err.starts_with("connect_failed:") {
            format!(
                "daemon_unreachable ({base_url}): {err} — verify daemon is running or pass --direct for local hardware"
            )
        } else {
            err
        }
    }

    pub(super) fn daemon_get(&self, path: &str, timeout: Duration) -> Result<Value, String> {
        let base_url = self
            .base_url()
            .ok_or_else(|| "daemon_not_running".to_string())?;
        let res = http::get_json(base_url, path, self.token(), timeout)
            .map_err(|e| self.map_http_err(base_url, e))?;
        self.decode_api_json(res)
    }

    pub(super) fn daemon_post(
        &self,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> Result<Value, String> {
        let base_url = self
            .base_url()
            .ok_or_else(|| "daemon_not_running".to_string())?;
        let body_str = body.map(|v| v.to_string());
        let res = http::post_json(base_url, path, self.token(), body_str.as_deref(), timeout)
            .map_err(|e| self.map_http_err(base_url, e))?;
        self.decode_api_json(res)
    }

    pub(super) fn daemon_put(
        &self,
        path: &str,
        body: &Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let base_url = self
            .base_url()
            .ok_or_else(|| "daemon_not_running".to_string())?;
        let res = http::put_json(base_url, path, self.token(), &body.to_string(), timeout)
            .map_err(|e| self.map_http_err(base_url, e))?;
        self.decode_api_json(res)
    }

    pub(super) fn daemon_delete(&self, path: &str, timeout: Duration) -> Result<Value, String> {
        let base_url = self
            .base_url()
            .ok_or_else(|| "daemon_not_running".to_string())?;
        let res = http::delete_json(base_url, path, self.token(), timeout)
            .map_err(|e| self.map_http_err(base_url, e))?;
        self.decode_api_json(res)
    }

    pub fn fetch_state(&self, full: bool, service_idx: Option<usize>) -> Result<StateSnapshot, String> {
        if let TransportMode::Daemon { .. } = &self.mode {
            let mut path = format!("/api/state?full={}", if full { "1" } else { "0" });
            if let Some(svc) = service_idx {
                path.push_str(&format!("&service={svc}"));
            }
            let timeout = Duration::from_secs(if full { 12 } else { 8 });
            let val = self.daemon_get(&path, timeout)?;
            let mut snap: StateSnapshot =
                serde_json::from_value(val).map_err(|e| format!("state_decode_failed: {e}"))?;
            if snap.transport_mode.is_empty() {
                snap.transport_mode = "daemon".to_string();
            }
            return Ok(snap);
        }

        let disps = self.list_displays()?;
        let disp_val = self.dispatch_hw(&["display".to_string()])?;
        check_hw_ok(&disp_val, "display_probe_failed")?;
        let mut display: DisplaySummary =
            serde_json::from_value(disp_val).map_err(|e| format!("display_summary_decode: {e}"))?;

        let selected_disp = select_target_display(&disps, service_idx);
        hydrate_display_summary(&mut display, selected_disp);

        let skip_ddc_poll = matches!(self.mode, TransportMode::Direct)
            && selected_disp
                .map(|d| !d.ddc_supported && d.ddc_probed != Some(false))
                .unwrap_or(false);

        let target_svc = service_idx.or_else(|| selected_disp.and_then(|d| d.service_index));
        let mut ddc = if skip_ddc_poll {
            DdcState {
                ok: false,
                service_index: target_svc,
                responsive: Some(false),
                transport: selected_disp.map(|d| d.transport.clone()),
                via: Some("local".to_string()),
                values: BTreeMap::new(),
                error: Some("ddc_not_supported_use_software_gamma".to_string()),
            }
        } else {
            let mut ddc_args = vec!["status".to_string()];
            if !full {
                ddc_args.push("--fast".to_string());
            }
            if let Some(svc) = target_svc {
                ddc_args.push("--service".to_string());
                ddc_args.push(svc.to_string());
            }
            let ddc_val = self.dispatch_hw(&ddc_args)?;
            serde_json::from_value(ddc_val).map_err(|e| format!("ddc_state_decode: {e}"))?
        };

        // Ensure Input (0x60) is populated on DDC-capable monitors even if `status --fast` omitted it.
        if selected_disp.map(|d| d.ddc_supported).unwrap_or(false)
            && ddc.ok
            && !ddc.values.contains_key("0x60")
        {
            if let Ok(v60) = self.get_vcp(0x60, target_svc) {
                if let Some(cur) = v60.get("current").and_then(|v| v.as_u64()) {
                    ddc.values.insert(
                        "0x60".to_string(),
                        VcpReading {
                            current: cur as u16,
                            max: v60.get("max").and_then(|v| v.as_u64()).unwrap_or(255) as u16,
                            vcp_type: v60.get("type").and_then(|v| v.as_u64()).unwrap_or(0) as u16,
                        },
                    );
                }
            }
        }

        let active_mode = infer_direct_mode(&ddc.values);

        Ok(StateSnapshot {
            ok: true,
            timestamp: String::new(),
            host: std::env::consts::OS.to_string(),
            transport_mode: self.mode.label().to_string(),
            urls: None,
            active_mode,
            sync_state: None,
            matched_profile: None,
            peer_health: PeerHealthInfo::default(),
            primary_health: None,
            display,
            displays: disps,
            selected_service_index: target_svc,
            usb_hub: UsbHubInfo::default(),
            kvm: KvmInfo::default(),
            audio: AudioInfo::default(),
            ddc,
            hosts_status: BTreeMap::new(),
            timings: StateTimings::default(),
            config: None,
        })
    }

    pub fn list_displays(&self) -> Result<Vec<DisplayInfo>, String> {
        if let TransportMode::Daemon { .. } = &self.mode {
            let val = self.daemon_get("/api/displays", Duration::from_secs(6))?;
            let env: HwDisplaysEnvelope =
                serde_json::from_value(val).map_err(|e| format!("displays_decode: {e}"))?;
            return Ok(env.displays);
        }
        let val = self.dispatch_hw(&["displays".to_string()])?;
        check_hw_ok(&val, "unable_to_enumerate_displays")?;
        let env: HwDisplaysEnvelope =
            serde_json::from_value(val).map_err(|e| format!("displays_decode: {e}"))?;
        if !env.ok && env.displays.is_empty() {
            return Err("unable_to_enumerate_displays".to_string());
        }
        Ok(env.displays)
    }

    pub fn get_vcp(&self, code: u8, service_idx: Option<usize>) -> Result<Value, String> {
        let hex = panedeck_hw::hex_byte(code);
        if let TransportMode::Daemon { .. } = &self.mode {
            let path = match service_idx {
                Some(s) => format!("/api/vcp/{hex}?service={s}"),
                None => format!("/api/vcp/{hex}"),
            };
            return self.daemon_get(&path, Duration::from_secs(5));
        }
        let mut args = vec!["get".to_string(), hex];
        if let Some(s) = service_idx {
            args.push("--service".to_string());
            args.push(s.to_string());
        }
        let val = self.dispatch_hw(&args)?;
        check_hw_ok(&val, "ddc_read_failed")?;
        Ok(val)
    }

    pub fn set_vcp(
        &self,
        code: u8,
        value: u16,
        service_idx: Option<usize>,
        sync_all_displays: bool,
    ) -> Result<Value, String> {
        if panedeck_hw::is_hard_blocked(code) {
            return Err(format!(
                "blocked_factory_reset_vcp: {} is unconditionally blocked",
                panedeck_hw::hex_byte(code)
            ));
        }
        let hex = panedeck_hw::hex_byte(code);
        if let TransportMode::Daemon { .. } = &self.mode {
            let mut payload = json!({
                "code": hex,
                "value": value,
                "syncAllDisplays": sync_all_displays,
            });
            if let Some(s) = service_idx {
                payload["serviceIndex"] = json!(s);
            }
            return self.daemon_post("/api/vcp", Some(&payload), Duration::from_secs(8));
        }
        let mut args = vec!["set".to_string(), hex, value.to_string()];
        if let Some(s) = service_idx {
            args.push("--service".to_string());
            args.push(s.to_string());
        }
        let val = self.dispatch_hw(&args)?;
        check_hw_ok(&val, "ddc_write_failed")?;
        Ok(val)
    }

    pub fn vcp_snapshot(
        &self,
        service_idx: Option<usize>,
    ) -> Result<BTreeMap<String, VcpReading>, String> {
        if let TransportMode::Daemon { .. } = &self.mode {
            let path = match service_idx {
                Some(s) => format!("/api/inspector/snapshot?service={s}"),
                None => "/api/inspector/snapshot".to_string(),
            };
            let val = self.daemon_post(&path, None, Duration::from_secs(25))?;
            let map_val = val.get("values").cloned().unwrap_or_else(|| json!({}));
            return serde_json::from_value(map_val).map_err(|e| format!("snapshot_decode: {e}"));
        }
        let mut args = vec!["safe-snapshot".to_string()];
        if let Some(s) = service_idx {
            args.push("--service".to_string());
            args.push(s.to_string());
        }
        let val = self.dispatch_hw(&args)?;
        check_hw_ok(&val, "vcp_snapshot_failed")?;
        let map_val = val.get("values").cloned().unwrap_or_else(|| json!({}));
        serde_json::from_value(map_val).map_err(|e| format!("snapshot_decode: {e}"))
    }

    pub fn vcp_caps(&self, service_idx: Option<usize>) -> Result<String, String> {
        if let TransportMode::Daemon { .. } = &self.mode {
            let path = match service_idx {
                Some(s) => format!("/api/capabilities?service={s}&refresh=1"),
                None => "/api/capabilities?refresh=1".to_string(),
            };
            let val = self.daemon_get(&path, Duration::from_secs(25))?;
            check_hw_ok(&val, "vcp_caps_failed")?;
            return Ok(val
                .get("capabilities")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string());
        }
        let mut args = vec!["caps".to_string()];
        if let Some(s) = service_idx {
            args.push("--service".to_string());
            args.push(s.to_string());
        }
        let val = self.dispatch_hw(&args)?;
        check_hw_ok(&val, "vcp_caps_failed")?;
        Ok(val
            .get("capabilities")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string())
    }
}
