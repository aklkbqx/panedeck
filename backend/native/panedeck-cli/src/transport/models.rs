use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

use super::decode::{deserialize_bool_lenient, deserialize_opt_u32_lenient};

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
    #[serde(default, deserialize_with = "deserialize_opt_u32_lenient")]
    pub refresh_hz: Option<u32>,
    pub aspect_ratio: String,
    pub builtin: bool,
    pub is_main: bool,
    pub asleep: bool,
    pub mirrored: bool,
    pub edid_missing: bool,
    #[serde(default, deserialize_with = "deserialize_bool_lenient")]
    pub ddc_supported: bool,
    pub ddc_probed: Option<bool>,
    pub transport: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DisplaySummary {
    pub name: String,
    pub resolution: String,
    #[serde(default, deserialize_with = "deserialize_opt_u32_lenient")]
    pub refresh_hz: Option<u32>,
    pub asleep: bool,
    pub pixel_width: Option<u32>,
    pub pixel_height: Option<u32>,
    pub physical_count: usize,
    pub mirrored: bool,
    pub ghost_extended_risk: bool,
    pub edid_missing: bool,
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
    pub display_ms: u64,
    pub usb_ms: u64,
    pub kvm_ms: u64,
    pub audio_ms: u64,
    pub peer_ms: u64,
    pub hosts_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StateUrls {
    pub public_host: Option<String>,
    pub lan: Vec<String>,
    pub zerotier: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SyncTargetsInfo {
    pub usb: bool,
    pub kvm: bool,
    pub audio: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SyncStateInfo {
    pub active: bool,
    pub sync_id: u64,
    pub mode: Option<String>,
    pub phase: Option<String>,
    pub started_at: Option<String>,
    pub targets: SyncTargetsInfo,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HostDetectedDisplay {
    pub width: u32,
    pub height: u32,
    pub aspect_ratio: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HostRuntimeStatus {
    pub host_id: String,
    pub power_state: String,
    pub wake_stage: String,
    pub wake_id: Option<String>,
    pub wake_attempt: Option<u32>,
    pub wake_elapsed_ms: Option<u64>,
    pub wake_error: Option<String>,
    pub wake_recovery_hint: Option<String>,
    pub network_reachable: bool,
    pub agent_reachable: bool,
    pub remote_ready: bool,
    pub touchpad_ready: Option<bool>,
    pub open_remote_ports: Option<Vec<u16>>,
    pub remote_provider: String,
    pub lock_screen_active: Option<bool>,
    pub capabilities: Vec<String>,
    pub detected_display: Option<HostDetectedDisplay>,
    pub latency_ms: Option<u64>,
    pub checked_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteSessionItem {
    pub id: String,
    pub host_id: String,
    pub host_label: String,
    pub provider: String,
    pub transport: String,
    pub state: String,
    pub started_at: String,
    pub last_activity_at: String,
    pub hard_expires_at: String,
    pub client_ip: Option<String>,
    pub device_label: Option<String>,
    pub current: bool,
    pub resumes: u32,
    pub lock_on_disconnect: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StateSnapshot {
    pub ok: bool,
    pub timestamp: String,
    pub host: String,
    #[serde(alias = "runtimeMode")]
    pub transport_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub urls: Option<StateUrls>,
    pub active_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sync_state: Option<SyncStateInfo>,
    pub matched_profile: Option<MatchedProfileInfo>,
    pub peer_health: PeerHealthInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_health: Option<PeerHealthInfo>,
    pub display: DisplaySummary,
    pub displays: Vec<DisplayInfo>,
    pub selected_service_index: Option<usize>,
    pub usb_hub: UsbHubInfo,
    pub kvm: KvmInfo,
    pub audio: AudioInfo,
    pub ddc: DdcState,
    pub hosts_status: BTreeMap<String, HostRuntimeStatus>,
    pub timings: StateTimings,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<serde_json::Value>,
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
    pub mac: Option<String>,
    pub broadcast_ip: Option<String>,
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

#[derive(Debug, Clone)]
pub struct WakeRequest<'a> {
    pub host_id: Option<&'a str>,
    pub mac: Option<&'a str>,
    pub broadcast: &'a str,
    pub broadcast_explicit: bool,
    pub port: u16,
    pub port_explicit: bool,
    pub burst: u8,
    pub wait: bool,
    pub await_remote: bool,
    pub timeout_ms: u64,
    pub cancel: bool,
}

/// Diagnostics snapshot reused by both `panedeck doctor` CLI and the TUI `[D] Doctor` view.
/// Never includes raw bearer tokens or secret values.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub version: String,
    pub platform: String,
    pub arch: String,
    pub transport_mode: String,
    pub base_url: String,
    pub daemon_reachable: bool,
    pub daemon_auth_ok: bool,
    pub auth_error: Option<String>,
    pub hw_worker_embedded: bool,
    pub config_path: String,
    pub config_exists: bool,
    pub token_path: String,
    pub token_exists: bool,
    pub token_permissions_warning: Option<String>,
    pub workspace_root: Option<String>,
    pub profiles_count: usize,
    pub display_count: usize,
    pub primary_display_name: Option<String>,
    pub primary_display_transport: Option<String>,
    pub primary_ddc_supported: Option<bool>,
    pub display_probe_error: Option<String>,
    pub remote_gateway_configured: bool,
    pub remote_active_sessions: usize,
    pub remote_max_sessions: usize,
    pub hosts_total: usize,
    pub hosts_online: usize,
    pub hosts_remote_ready: usize,
    pub daemon_telemetry_error: Option<String>,
    pub os_remote_hint: String,
    pub hints: Vec<String>,
}
