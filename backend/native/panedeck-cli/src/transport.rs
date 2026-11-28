use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::Duration;

use crate::http::{self, HttpResponse};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum TransportMode {
    Daemon { base_url: String },
    Direct,
    Sim,
}

impl TransportMode {
    pub fn label(&self) -> &'static str {
        match self {
            TransportMode::Daemon { .. } => "daemon",
            TransportMode::Direct => "direct",
            TransportMode::Sim => "sim",
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VcpReading {
    pub current: u16,
    pub max: u16,
    #[serde(rename = "type")]
    pub vcp_type: u16,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DisplayInfo {
    pub id: String,
    pub fingerprint: Option<String>,
    pub index: usize,
    pub service_index: Option<usize>,
    pub name: String,
    pub connector: Option<String>,
    pub vendor_hex: Option<String>,
    pub model_hex: Option<String>,
    pub edid_pnp: Option<String>,
    pub pixel_width: Option<u32>,
    pub pixel_height: Option<u32>,
    pub refresh_hz: Option<u32>,
    pub aspect_ratio: String,
    pub builtin: bool,
    pub is_main: bool,
    pub asleep: bool,
    pub mirrored: bool,
    pub ddc_supported: bool,
    pub transport: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DisplaySummary {
    pub name: String,
    pub resolution: String,
    pub refresh_hz: Option<u32>,
    pub asleep: bool,
    pub pixel_width: Option<u32>,
    pub pixel_height: Option<u32>,
    pub physical_count: usize,
    pub mirrored: bool,
    pub ghost_extended_risk: bool,
    pub pbp_detected: bool,
    pub edid_pnp: Option<String>,
    pub edid_product_code: Option<String>,
    pub aspect_ratio: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UsbHubInfo {
    pub hub_attached_to_mac: bool,
    pub webcam_detected: bool,
    pub monitor_lan_detected: bool,
    pub peripherals: Vec<String>,
    pub matched_vid_pid: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct KvmInfo {
    pub deskflow_installed: bool,
    pub server_running: bool,
    pub port_listening: bool,
    pub windows_reachable: bool,
    pub windows_client_connected: bool,
    pub windows_host: String,
    pub deskflow_port: u16,
    pub layout: String,
    pub provider: Option<String>,
    pub watcher_state: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AudioInfo {
    pub installed: bool,
    pub aoo_server_running: bool,
    pub mac_receiver_running: bool,
    pub windows_peer_connected: bool,
    pub active: bool,
    pub state: String,
    pub direction: Option<String>,
    pub output_device: String,
    pub provider: Option<String>,
    pub sample_rate_hz: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PeerHealthInfo {
    pub configured: bool,
    pub reachable: bool,
    pub url: Option<String>,
    pub version: Option<String>,
    pub latency_ms: Option<u64>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DdcState {
    pub ok: bool,
    pub service_index: Option<usize>,
    pub responsive: Option<bool>,
    pub transport: Option<String>,
    pub via: Option<String>,
    pub values: BTreeMap<String, VcpReading>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProfileBrief {
    pub id: String,
    pub display_name: String,
    pub vendor: String,
    pub edid_pnp: String,
    pub aspect_ratio: String,
    pub verified: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MatchedProfileInfo {
    pub tier: u8,
    pub confidence: u32,
    pub match_reason: String,
    pub profile: Option<ProfileBrief>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StateTimings {
    pub total_ms: u64,
    pub ddc_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StateSnapshot {
    pub ok: bool,
    pub timestamp: String,
    pub host: String,
    pub transport_mode: String,
    pub active_mode: Option<String>,
    pub matched_profile: Option<MatchedProfileInfo>,
    pub peer_health: PeerHealthInfo,
    pub display: DisplaySummary,
    pub displays: Vec<DisplayInfo>,
    pub selected_service_index: Option<usize>,
    pub usb_hub: UsbHubInfo,
    pub kvm: KvmInfo,
    pub audio: AudioInfo,
    pub ddc: DdcState,
    pub timings: StateTimings,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LogEntry {
    pub id: String,
    pub ts: String,
    pub level: String,
    pub category: String,
    pub action: String,
    pub ok: bool,
    pub duration_ms: Option<u64>,
    pub message: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PeerDiscovery {
    pub name: String,
    pub host: String,
    pub port: u16,
    pub url: String,
    pub os: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionItem {
    pub sid: String,
    pub current: bool,
    pub device_label: String,
    pub auth_method: String,
    pub last_ip: String,
    pub last_seen_at: String,
    pub step_up_active: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProfileInputBrief {
    pub id: String,
    pub label: String,
    pub hex: String,
    pub value: u16,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProfileRecord {
    pub id: String,
    pub display_name: String,
    pub vendor: String,
    pub edid_pnp: String,
    pub aspect_ratio: String,
    pub native_width: u32,
    pub native_height: u32,
    pub verified: bool,
    pub pbp_vcp: String,
    pub inputs: Vec<ProfileInputBrief>,
}

#[derive(Debug, Deserialize)]
struct HwDisplaysEnvelope {
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    displays: Vec<DisplayInfo>,
}

pub struct PaneDeckClient {
    mode: TransportMode,
    token: Option<String>,
    sim_bus: Option<Mutex<panedeck_hw::SimBus>>,
}

impl PaneDeckClient {
    pub fn connect(
        base_url: String,
        token: Option<String>,
        force_direct: bool,
        sim: bool,
    ) -> Self {
        if sim {
            return Self {
                mode: TransportMode::Sim,
                token,
                sim_bus: Some(Mutex::new(panedeck_hw::SimBus::new())),
            };
        }
        if force_direct {
            return Self {
                mode: TransportMode::Direct,
                token,
                sim_bus: None,
            };
        }
        let alive = http::get_json(&base_url, "/api/health", token.as_deref(), Duration::from_millis(300))
            .map(|res| res.status == 200)
            .unwrap_or(false);
        if alive {
            Self {
                mode: TransportMode::Daemon { base_url },
                token,
                sim_bus: None,
            }
        } else {
            Self {
                mode: TransportMode::Direct,
                token,
                sim_bus: None,
            }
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

    pub fn token(&self) -> Option<&str> {
        self.token.as_deref()
    }

    fn dispatch_hw(&self, args: &[String]) -> Value {
        let raw = if let Some(bus_lock) = &self.sim_bus {
            let mut guard = bus_lock.lock().unwrap_or_else(|e| e.into_inner());
            guard.dispatch(args)
        } else {
            panedeck_hw::dispatch_native(args)
        };
        serde_json::from_str(&raw).unwrap_or_else(|_| json!({ "ok": false, "raw": raw }))
    }

    fn decode_api_json(&self, res: HttpResponse) -> Result<Value, String> {
        let val: Value = serde_json::from_str(&res.body)
            .unwrap_or_else(|_| json!({ "ok": res.status < 400, "raw": res.body }));
        if res.status >= 400 {
            let err = val
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("api_error");
            let msg = val.get("message").and_then(|v| v.as_str()).unwrap_or("");
            if msg.is_empty() {
                return Err(format!("HTTP {}: {err}", res.status));
            }
            return Err(format!("HTTP {}: {err} ({msg})", res.status));
        }
        Ok(val)
    }

    fn daemon_get(&self, path: &str, timeout: Duration) -> Result<Value, String> {
        let base_url = self
            .base_url()
            .ok_or_else(|| "daemon_not_running".to_string())?;
        let res = http::get_json(base_url, path, self.token(), timeout)?;
        self.decode_api_json(res)
    }

    fn daemon_post(&self, path: &str, body: Option<&Value>, timeout: Duration) -> Result<Value, String> {
        let base_url = self
            .base_url()
            .ok_or_else(|| "daemon_not_running".to_string())?;
        let body_str = body.map(|v| v.to_string());
        let res = http::post_json(base_url, path, self.token(), body_str.as_deref(), timeout)?;
        self.decode_api_json(res)
    }

    fn daemon_put(&self, path: &str, body: &Value, timeout: Duration) -> Result<Value, String> {
        let base_url = self
            .base_url()
            .ok_or_else(|| "daemon_not_running".to_string())?;
        let res = http::put_json(base_url, path, self.token(), &body.to_string(), timeout)?;
        self.decode_api_json(res)
    }

    fn daemon_delete(&self, path: &str, timeout: Duration) -> Result<Value, String> {
        let base_url = self
            .base_url()
            .ok_or_else(|| "daemon_not_running".to_string())?;
        let res = http::delete_json(base_url, path, self.token(), timeout)?;
        self.decode_api_json(res)
    }

    pub fn fetch_state(&self, full: bool, service_idx: Option<usize>) -> Result<StateSnapshot, String> {
        if let TransportMode::Daemon { .. } = &self.mode {
            let mut path = format!("/api/state?full={}", if full { "1" } else { "0" });
            if let Some(svc) = service_idx {
                path.push_str(&format!("&service={svc}"));
            }
            let val = self.daemon_get(&path, Duration::from_secs(5))?;
            let mut snap: StateSnapshot =
                serde_json::from_value(val).map_err(|e| format!("state_decode_failed: {e}"))?;
            snap.transport_mode = "daemon".to_string();
            return Ok(snap);
        }

        let disps = self.list_displays()?;
        let disp_val = self.dispatch_hw(&["display".to_string()]);
        let display: DisplaySummary = serde_json::from_value(disp_val).unwrap_or_default();

        let mut ddc_args = vec![if full {
            "status".to_string()
        } else {
            "status".to_string()
        }];
        if !full {
            ddc_args.push("--fast".to_string());
        }
        if let Some(svc) = service_idx {
            ddc_args.push("--service".to_string());
            ddc_args.push(svc.to_string());
        }
        let ddc_val = self.dispatch_hw(&ddc_args);
        let ddc: DdcState = serde_json::from_value(ddc_val).unwrap_or_default();

        let active_mode = infer_direct_mode(&ddc.values);
        let target_svc = service_idx.or_else(|| disps.first().and_then(|d| d.service_index));

        Ok(StateSnapshot {
            ok: true,
            timestamp: String::new(),
            host: std::env::consts::OS.to_string(),
            transport_mode: self.mode.label().to_string(),
            active_mode,
            matched_profile: None,
            peer_health: PeerHealthInfo::default(),
            display,
            displays: disps,
            selected_service_index: target_svc,
            usb_hub: UsbHubInfo::default(),
            kvm: KvmInfo::default(),
            audio: AudioInfo::default(),
            ddc,
            timings: StateTimings::default(),
        })
    }

    pub fn list_displays(&self) -> Result<Vec<DisplayInfo>, String> {
        if let TransportMode::Daemon { .. } = &self.mode {
            let val = self.daemon_get("/api/displays", Duration::from_secs(4))?;
            let env: HwDisplaysEnvelope =
                serde_json::from_value(val).map_err(|e| format!("displays_decode: {e}"))?;
            return Ok(env.displays);
        }
        let val = self.dispatch_hw(&["displays".to_string()]);
        let env: HwDisplaysEnvelope = serde_json::from_value(val).unwrap_or(HwDisplaysEnvelope {
            ok: false,
            displays: Vec::new(),
        });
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
            return self.daemon_get(&path, Duration::from_secs(3));
        }
        let mut args = vec!["get".to_string(), hex];
        if let Some(s) = service_idx {
            args.push("--service".to_string());
            args.push(s.to_string());
        }
        let val = self.dispatch_hw(&args);
        if val.get("ok").and_then(|v| v.as_bool()) == Some(false) {
            let err = val.get("error").and_then(|v| v.as_str()).unwrap_or("ddc_read_failed");
            return Err(err.to_string());
        }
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
            return self.daemon_post("/api/vcp", Some(&payload), Duration::from_secs(5));
        }
        let mut args = vec!["set".to_string(), hex, value.to_string()];
        if let Some(s) = service_idx {
            args.push("--service".to_string());
            args.push(s.to_string());
        }
        let val = self.dispatch_hw(&args);
        if val.get("ok").and_then(|v| v.as_bool()) == Some(false) {
            let err = val.get("error").and_then(|v| v.as_str()).unwrap_or("ddc_write_failed");
            return Err(err.to_string());
        }
        Ok(val)
    }

    pub fn vcp_snapshot(&self, service_idx: Option<usize>) -> Result<BTreeMap<String, VcpReading>, String> {
        if let TransportMode::Daemon { .. } = &self.mode {
            let path = match service_idx {
                Some(s) => format!("/api/inspector/snapshot?service={s}"),
                None => "/api/inspector/snapshot".to_string(),
            };
            let val = self.daemon_post(&path, None, Duration::from_secs(10))?;
            let map_val = val.get("values").cloned().unwrap_or_else(|| json!({}));
            return serde_json::from_value(map_val).map_err(|e| format!("snapshot_decode: {e}"));
        }
        let mut args = vec!["safe-snapshot".to_string()];
        if let Some(s) = service_idx {
            args.push("--service".to_string());
            args.push(s.to_string());
        }
        let val = self.dispatch_hw(&args);
        let map_val = val.get("values").cloned().unwrap_or_else(|| json!({}));
        Ok(serde_json::from_value(map_val).unwrap_or_default())
    }

    pub fn vcp_caps(&self, service_idx: Option<usize>) -> Result<String, String> {
        if let TransportMode::Daemon { .. } = &self.mode {
            let path = match service_idx {
                Some(s) => format!("/api/capabilities?service={s}&refresh=1"),
                None => "/api/capabilities?refresh=1".to_string(),
            };
            let val = self.daemon_get(&path, Duration::from_secs(8))?;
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
        let val = self.dispatch_hw(&args);
        Ok(val
            .get("capabilities")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string())
    }

    pub fn set_gamma(&self, brightness: u8, display_id: Option<&str>) -> Result<Value, String> {
        let clamped = brightness.min(100);
        if let TransportMode::Daemon { .. } = &self.mode {
            let mut payload = json!({ "brightness": clamped });
            if let Some(did) = display_id {
                payload["displayId"] = json!(did);
            }
            return self.daemon_post("/api/display/gamma", Some(&payload), Duration::from_secs(3));
        }
        let mut args = vec!["gamma-set".to_string(), clamped.to_string()];
        if let Some(did) = display_id {
            args.push("--display".to_string());
            args.push(did.to_string());
        }
        let val = self.dispatch_hw(&args);
        if val.get("ok").and_then(|v| v.as_bool()) == Some(false) {
            return Err(val
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("gamma_set_failed")
                .to_string());
        }
        Ok(val)
    }

    pub fn mirror_repair(&self) -> Result<Value, String> {
        if let TransportMode::Daemon { .. } = &self.mode {
            return self.daemon_post("/api/display/mirror", None, Duration::from_secs(6));
        }
        let val = self.dispatch_hw(&["mirror".to_string()]);
        if val.get("ok").and_then(|v| v.as_bool()) == Some(false) {
            return Err(val
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("mirror_failed")
                .to_string());
        }
        Ok(val)
    }

    pub fn switch_mode(&self, mode: &str, sync: Option<bool>) -> Result<Value, String> {
        let canonical = normalize_mode_id(mode)?;
        if let TransportMode::Daemon { .. } = &self.mode {
            let path = format!("/api/mode/{canonical}");
            let body = sync.map(|s| json!({ "sync": s }));
            return self.daemon_post(&path, body.as_ref(), Duration::from_secs(8));
        }
        if matches!(self.mode, TransportMode::Sim) {
            match canonical {
                "mac" => {
                    self.dispatch_hw(&["set".into(), "0xA5".into(), "0".into()]);
                    self.dispatch_hw(&["set".into(), "0x60".into(), "15".into()]);
                }
                "windows" => {
                    self.dispatch_hw(&["set".into(), "0xA5".into(), "0".into()]);
                    self.dispatch_hw(&["set".into(), "0x60".into(), "17".into()]);
                }
                "split" => {
                    self.dispatch_hw(&["set".into(), "0xA5".into(), "512".into()]);
                }
                _ => {}
            }
            return Ok(json!({
                "ok": true,
                "mode": canonical,
                "transport": "sim"
            }));
        }
        Err("Mode orchestration requires the PaneDeck daemon; start it or use `panedeck input` / `panedeck vcp` for raw direct writes.".to_string())
    }

    pub fn route_usb(&self, target: &str) -> Result<Value, String> {
        let canonical = match target.trim().to_ascii_lowercase().as_str() {
            "primary" | "mac" => "mac",
            "secondary" | "peer" | "win" | "windows" => "windows",
            other => return Err(format!("invalid_usb_target: {other}")),
        };
        self.daemon_post(
            "/api/usb-route",
            Some(&json!({ "target": canonical })),
            Duration::from_secs(8),
        )
    }

    pub fn kvm_action(&self, action: &str) -> Result<Value, String> {
        match action {
            "status" => self.daemon_get("/api/kvm/status", Duration::from_secs(4)),
            "start" => self.daemon_post("/api/kvm/start", None, Duration::from_secs(10)),
            "stop" => self.daemon_post("/api/kvm/stop", None, Duration::from_secs(10)),
            "swap" => self.daemon_post("/api/kvm/swap-layout", None, Duration::from_secs(10)),
            other => Err(format!("unknown_kvm_action: {other}")),
        }
    }

    pub fn audio_action(&self, action: &str, device: Option<&str>, persist: bool) -> Result<Value, String> {
        match action {
            "status" => self.daemon_get("/api/audio/status", Duration::from_secs(4)),
            "start" => self.daemon_post("/api/audio/start", None, Duration::from_secs(10)),
            "stop" => self.daemon_post("/api/audio/stop", None, Duration::from_secs(10)),
            "devices" => self.daemon_get("/api/audio/devices", Duration::from_secs(4)),
            "output" => {
                let dev = device.ok_or_else(|| "missing_audio_device".to_string())?;
                self.daemon_post(
                    "/api/audio/output",
                    Some(&json!({ "device": dev, "persist": persist })),
                    Duration::from_secs(4),
                )
            }
            other => Err(format!("unknown_audio_action: {other}")),
        }
    }

    pub fn wake(&self, mac: Option<&str>, broadcast: &str) -> Result<Value, String> {
        if let Some(m) = mac {
            panedeck_hw::send_wol(m, broadcast)?;
            return Ok(json!({
                "ok": true,
                "via": "panedeck-hw-wol",
                "mac": m,
                "broadcast": broadcast,
            }));
        }
        if let TransportMode::Daemon { .. } = &self.mode {
            return self.daemon_post("/api/windows/wake", None, Duration::from_secs(5));
        }
        Err("Missing --mac for direct Wake-on-LAN (or start the PaneDeck daemon).".to_string())
    }

    pub fn discover_peers(&self, timeout_ms: u64) -> Result<Vec<PeerDiscovery>, String> {
        if let TransportMode::Daemon { .. } = &self.mode {
            if let Ok(val) = self.daemon_get("/api/peers/discover", Duration::from_millis(timeout_ms + 1500)) {
                if let Some(arr) = val.get("peers").cloned() {
                    if let Ok(peers) = serde_json::from_value::<Vec<PeerDiscovery>>(arr) {
                        return Ok(peers);
                    }
                }
            }
        }
        let raw = panedeck_hw::relay::run_discover_cli(&[
            "--timeout-ms".to_string(),
            timeout_ms.to_string(),
        ]);
        let val: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({ "peers": [] }));
        let arr = val.get("peers").cloned().unwrap_or_else(|| json!([]));
        Ok(serde_json::from_value(arr).unwrap_or_default())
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
            qs.push(format!("level={l}"));
        }
        if let Some(c) = category.filter(|s| !s.is_empty()) {
            qs.push(format!("category={c}"));
        }
        if let Some(q) = query.filter(|s| !s.is_empty()) {
            let encoded = percent_encode_component(q);
            qs.push(format!("q={encoded}"));
        }
        let path = format!("/api/logs?{}", qs.join("&"));
        let val = self.daemon_get(&path, Duration::from_secs(4))?;
        let entries: Vec<LogEntry> =
            serde_json::from_value(val.get("entries").cloned().unwrap_or_else(|| json!([])))
                .unwrap_or_default();
        let stats = val.get("stats").cloned().unwrap_or_else(|| json!({}));
        Ok((entries, stats))
    }

    pub fn fetch_profiles(&self) -> Result<(Vec<ProfileRecord>, Option<MatchedProfileInfo>), String> {
        if let TransportMode::Daemon { .. } = &self.mode {
            let val = self.daemon_get("/api/profiles", Duration::from_secs(4))?;
            let profiles: Vec<ProfileRecord> =
                serde_json::from_value(val.get("profiles").cloned().unwrap_or_else(|| json!([])))
                    .unwrap_or_default();
            let matched: Option<MatchedProfileInfo> = val
                .get("matched")
                .cloned()
                .and_then(|m| serde_json::from_value(m).ok());
            return Ok((profiles, matched));
        }
        Err("Reading profiles inventory requires the PaneDeck daemon or a workspace checkout.".to_string())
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
        Ok(
            serde_json::from_value(val.get("sessions").cloned().unwrap_or_else(|| json!([])))
                .unwrap_or_default(),
        )
    }

    pub fn revoke_all_sessions(&self) -> Result<Value, String> {
        self.daemon_post("/api/auth/logout-all", None, Duration::from_secs(4))
    }

    pub fn rotate_token(&self) -> Result<Value, String> {
        self.daemon_post("/api/auth/token/rotate", None, Duration::from_secs(4))
    }

    pub fn get_config(&self) -> Result<Value, String> {
        if let TransportMode::Daemon { .. } = &self.mode {
            return self.daemon_get("/api/config", Duration::from_secs(4));
        }
        let path = crate::config::resolve_config_path();
        let raw = std::fs::read_to_string(&path)
            .map_err(|e| format!("unable_to_read_{}: {e}", path.display()))?;
        serde_json::from_str(&raw).map_err(|e| format!("invalid_config_json: {e}"))
    }

    pub fn clear_logs(&self) -> Result<Value, String> {
        self.daemon_delete("/api/logs", Duration::from_secs(4))
    }
}

pub fn normalize_mode_id(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "primary" | "mac" | "host1" | "1" => Ok("mac"),
        "split" | "pbp" | "dual" | "2" => Ok("split"),
        "secondary" | "peer" | "win" | "windows" | "host2" | "3" => Ok("windows"),
        other => Err(format!("unknown_mode: {other} (expected: primary|split|secondary)")),
    }
}

fn infer_direct_mode(values: &BTreeMap<String, VcpReading>) -> Option<String> {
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

fn percent_encode_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn sim_bus_roundtrip_and_factory_reset_block() {
        let client = PaneDeckClient::connect(
            "http://127.0.0.1:0".to_string(),
            None,
            false,
            true,
        );
        assert_eq!(client.mode(), &TransportMode::Sim);

        let initial = client.fetch_state(true, Some(0)).unwrap();
        assert_eq!(initial.displays.len(), 2);
        assert_eq!(initial.displays[0].name, "PHL 499P9");
        assert_eq!(initial.ddc.values.get("0x10").map(|v| v.current), Some(72));

        client.set_vcp(0x10, 88, Some(0), false).unwrap();
        let after = client.get_vcp(0x10, Some(0)).unwrap();
        assert_eq!(after.get("current").and_then(|v| v.as_u64()), Some(88));

        for &blocked in panedeck_hw::HARD_BLOCKED_VCP {
            let err = client.set_vcp(blocked, 1, Some(0), false).unwrap_err();
            assert!(err.contains("blocked_factory_reset_vcp"));
        }
    }

    #[test]
    fn auto_detects_daemon_versus_direct() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            for mut stream in listener.incoming().flatten().take(2) {
                let mut buf = [0u8; 1024];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let (status, payload) = if req.contains("/api/health") {
                    ("200 OK", r#"{"ok":true,"service":"panedeck"}"#)
                } else {
                    ("200 OK", r#"{"ok":true,"code":"0x10","current":72,"max":100}"#)
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                    payload.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let client = PaneDeckClient::connect(
            format!("http://127.0.0.1:{port}"),
            Some("tok".to_string()),
            false,
            false,
        );
        assert!(matches!(client.mode(), TransportMode::Daemon { .. }));
        // Client-side hard blocklist stops factory-reset writes before hitting HTTP.
        assert!(client
            .set_vcp(0x04, 1, None, false)
            .unwrap_err()
            .contains("blocked_factory_reset_vcp"));
        let vcp = client.get_vcp(0x10, None).unwrap();
        assert_eq!(vcp.get("current").and_then(|v| v.as_u64()), Some(72));

        let direct = PaneDeckClient::connect(
            format!("http://127.0.0.1:{port}"),
            None,
            true,
            false,
        );
        assert_eq!(direct.mode(), &TransportMode::Direct);
        let _ = handle.join();
    }
}
