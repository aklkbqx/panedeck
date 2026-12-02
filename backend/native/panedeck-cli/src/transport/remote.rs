use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::time::Duration;

use crate::http;

use super::client::PaneDeckClient;
use super::decode::{check_hw_ok, resolve_local_host_wol};
use super::models::{HostRuntimeStatus, RemoteSessionItem, TransportMode, WakeRequest};

impl PaneDeckClient {
    pub fn wake(&self, mac: Option<&str>, broadcast: &str) -> Result<Value, String> {
        self.wake_with_opts(&WakeRequest {
            host_id: None,
            mac,
            broadcast,
            broadcast_explicit: false,
            port: 9,
            port_explicit: false,
            burst: 3,
            wait: false,
            await_remote: false,
            timeout_ms: 45_000,
            cancel: false,
        })
    }

    fn send_wol_local_or_sim(
        &self,
        mac: &str,
        broadcast: &str,
        port: u16,
        burst: u8,
        host_id: Option<&str>,
    ) -> Result<Value, String> {
        if matches!(self.mode, TransportMode::Sim) {
            let val = self.dispatch_hw(&[
                "wol".to_string(),
                mac.to_string(),
                broadcast.to_string(),
                port.to_string(),
            ])?;
            check_hw_ok(&val, "sim_wol_failed")?;
            return Ok(val);
        }
        let clamped_burst = burst.clamp(1, 5);
        panedeck_hw::send_wol_opts(mac, broadcast, port, clamped_burst)?;
        let via = if host_id.is_some() {
            "panedeck-hw-wol-local-config"
        } else {
            "panedeck-hw-wol"
        };
        let mut out = json!({
            "ok": true,
            "via": via,
            "mac": mac,
            "broadcast": broadcast,
            "port": port,
            "burst": clamped_burst,
        });
        if let Some(id) = host_id {
            out["hostId"] = json!(id);
        }
        Ok(out)
    }

    pub fn wake_with_opts(&self, req: &WakeRequest<'_>) -> Result<Value, String> {
        if let Some(host_id) = req.host_id {
            if matches!(self.mode, TransportMode::Daemon { .. }) {
                let encoded = http::percent_encode(host_id);
                if req.cancel {
                    return self.daemon_delete(
                        &format!("/api/hosts/{encoded}/wake"),
                        Duration::from_secs(8),
                    );
                }
                let timeout_ms = req.timeout_ms.clamp(15_000, 180_000);
                let body = json!({
                    "wait": req.wait || req.await_remote,
                    "awaitRemote": req.await_remote,
                    "timeoutMs": timeout_ms,
                });
                let http_timeout = if req.wait || req.await_remote {
                    Duration::from_millis(timeout_ms.saturating_add(15_000))
                } else {
                    Duration::from_secs(15)
                };
                return self.daemon_post(
                    &format!("/api/hosts/{encoded}/wake"),
                    Some(&body),
                    http_timeout,
                );
            }
            if req.cancel {
                return Err("Cancelling Wake-and-Wait requires the PaneDeck daemon.".to_string());
            }
            if req.wait || req.await_remote {
                return Err(
                    "--wait / --await-remote requires the PaneDeck daemon (not supported in Direct/Sim mode)."
                        .to_string(),
                );
            }
            let (mac, cfg_bcast, cfg_port) = resolve_local_host_wol(host_id)?;
            let eff_bcast = if req.broadcast_explicit {
                req.broadcast
            } else {
                cfg_bcast.as_str()
            };
            let eff_port = if req.port_explicit { req.port } else { cfg_port };
            return self.send_wol_local_or_sim(&mac, eff_bcast, eff_port, req.burst, Some(host_id));
        }

        if let Some(m) = req.mac {
            if req.wait || req.await_remote {
                return Err(
                    "--wait / --await-remote requires a configured <HOST_ID> and running PaneDeck daemon."
                        .to_string(),
                );
            }
            return self.send_wol_local_or_sim(m, req.broadcast, req.port, req.burst, None);
        }

        if let TransportMode::Daemon { .. } = &self.mode {
            return self.daemon_post("/api/windows/wake", None, Duration::from_secs(15));
        }
        Err("Missing <HOST_ID> or --mac for Wake-on-LAN (or start the PaneDeck daemon).".to_string())
    }

    pub fn hosts_status(&self) -> Result<BTreeMap<String, HostRuntimeStatus>, String> {
        let val = self.daemon_get("/api/hosts/status", Duration::from_secs(5))?;
        let map_val = val
            .get("hostsStatus")
            .or_else(|| val.get("hosts"))
            .cloned()
            .unwrap_or_else(|| json!({}));
        serde_json::from_value(map_val).map_err(|e| format!("hosts_status_decode: {e}"))
    }

    pub fn power_host(
        &self,
        host_id: &str,
        action: &str,
        confirm: bool,
        delay_sec: u8,
    ) -> Result<Value, String> {
        let encoded = http::percent_encode(host_id);
        let body = json!({
            "action": action,
            "confirm": confirm,
            "delaySec": delay_sec.min(30),
        });
        self.daemon_post(
            &format!("/api/hosts/{encoded}/power"),
            Some(&body),
            Duration::from_secs(8),
        )
    }

    pub fn remote_sessions_envelope(
        &self,
    ) -> Result<(Vec<RemoteSessionItem>, usize, bool), String> {
        let val = self.daemon_get("/api/remote/sessions", Duration::from_secs(4))?;
        let sessions: Vec<RemoteSessionItem> =
            serde_json::from_value(val.get("sessions").cloned().unwrap_or_else(|| json!([])))
                .map_err(|e| format!("remote_sessions_decode: {e}"))?;
        let max_sessions = val
            .get("maxSessions")
            .and_then(|v| v.as_u64())
            .unwrap_or(2) as usize;
        let gateway_configured = val
            .get("gatewayConfigured")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        Ok((sessions, max_sessions, gateway_configured))
    }

    pub fn remote_kill(&self, session_id: &str, lock: bool) -> Result<Value, String> {
        let encoded = http::percent_encode(session_id);
        let path = if lock {
            format!("/api/remote/sessions/{encoded}?lock=1")
        } else {
            format!("/api/remote/sessions/{encoded}")
        };
        self.daemon_delete(&path, Duration::from_secs(5))
    }

    pub fn remote_kill_all(&self) -> Result<Value, String> {
        self.daemon_post("/api/remote/sessions/kill-all", None, Duration::from_secs(5))
    }

    pub fn detect_host_mac(
        &self,
        host_id: Option<&str>,
        ip: Option<&str>,
    ) -> Result<Value, String> {
        let mut body = json!({});
        if let Some(h) = host_id {
            body["hostId"] = json!(h);
        }
        if let Some(addr) = ip {
            body["host"] = json!(addr);
        }
        self.daemon_post("/api/hosts/detect-mac", Some(&body), Duration::from_secs(6))
    }
}
