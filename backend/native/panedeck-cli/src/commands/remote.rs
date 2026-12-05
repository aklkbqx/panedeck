use serde_json::json;

use crate::cli::{PowerActionArg, RemoteAction};
use crate::commands::emit_json;
use crate::transport::{PaneDeckClient, TransportMode, WakeRequest};
use crate::ui::table::{status_pill, Table};
use crate::ui::theme::StylePalette;

#[allow(clippy::too_many_arguments)]
pub fn cmd_wake(
    client: &PaneDeckClient,
    host_id: Option<&str>,
    mac: Option<&str>,
    broadcast: Option<&str>,
    port: Option<u16>,
    burst: Option<u8>,
    wait: bool,
    await_remote: bool,
    timeout_ms: u64,
    cancel: bool,
    dry_run: bool,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    if host_id.is_some() && mac.is_some() {
        return Err(
            "Do not pass --mac together with <HOST_ID>; Hub WoL uses pre-configured hosts[].wolMac only."
                .to_string(),
        );
    }
    if cancel && host_id.is_none() {
        return Err("Usage: panedeck wake <HOST_ID> --cancel".to_string());
    }
    let broadcast_explicit = broadcast.is_some();
    let port_explicit = port.is_some();
    let burst_explicit = burst.is_some();
    let eff_broadcast = broadcast.unwrap_or("255.255.255.255");
    let eff_port = port.unwrap_or(9);
    let eff_burst = burst.unwrap_or(3);
    let is_daemon = matches!(client.mode(), TransportMode::Daemon { .. });
    let daemon_host_wake = is_daemon && host_id.is_some();

    if daemon_host_wake && !cancel && (broadcast_explicit || port_explicit || burst_explicit) {
        return Err(
            "Do not pass --broadcast, --port, or --burst with <HOST_ID> in daemon mode; Hub WoL uses saved host config only."
                .to_string(),
        );
    }
    if is_daemon && host_id.is_none() && mac.is_none() && !cancel && (broadcast_explicit || port_explicit || burst_explicit) {
        return Err(
            "Pass --mac <MAC> (or --direct) to customize --broadcast, --port, or --burst; legacy daemon wake uses saved config."
                .to_string(),
        );
    }

    if (port_explicit || mac.is_some()) && eff_port != 7 && eff_port != 9 {
        return Err(format!("invalid_wol_port: {eff_port} (expected 7 or 9)"));
    }
    if broadcast_explicit || mac.is_some() {
        panedeck_hw::validate_wol_broadcast(eff_broadcast)?;
    }
    if let Some(m) = mac {
        panedeck_hw::build_wol_packet(m)?;
    }
    if (wait || await_remote)
        && (!is_daemon || host_id.is_none())
    {
        return Err(
            "--wait / --await-remote requires <HOST_ID> with a running PaneDeck daemon."
                .to_string(),
        );
    }

    if dry_run {
        if daemon_host_wake {
            let eff_timeout = timeout_ms.clamp(15_000, 180_000);
            let preview = json!({
                "ok": true,
                "dryRun": true,
                "via": "daemon-host-config",
                "hostId": host_id,
                "wait": wait || await_remote,
                "awaitRemote": await_remote,
                "timeoutMs": eff_timeout,
                "cancel": cancel,
            });
            if json_out {
                emit_json(&preview);
            } else if cancel {
                println!("[dry-run] Would cancel Wake-and-Wait for {:?}", host_id);
            } else {
                println!(
                    "[dry-run] Would dispatch daemon Wake-on-LAN (host={:?}, wait={}, awaitRemote={}, timeoutMs={eff_timeout})",
                    host_id,
                    wait || await_remote,
                    await_remote
                );
            }
            return Ok(());
        }
        if is_daemon && mac.is_none() {
            let preview = json!({
                "ok": true,
                "dryRun": true,
                "via": "daemon-windows-wake",
            });
            if json_out {
                emit_json(&preview);
            } else {
                println!("[dry-run] Would dispatch legacy daemon Wake-on-LAN (/api/windows/wake)");
            }
            return Ok(());
        }
        let preview = json!({
            "ok": true,
            "dryRun": true,
            "via": "direct-wol",
            "hostId": host_id,
            "mac": mac,
            "broadcast": eff_broadcast,
            "port": eff_port,
            "burst": eff_burst.clamp(1, 5),
        });
        if json_out {
            emit_json(&preview);
        } else {
            println!(
                "[dry-run] Would send Wake-on-LAN (host={:?}, mac={:?}, broadcast={eff_broadcast}:{eff_port}, burst={})",
                host_id,
                mac,
                eff_burst.clamp(1, 5)
            );
        }
        return Ok(());
    }

    let req = WakeRequest {
        host_id,
        mac,
        broadcast: eff_broadcast,
        broadcast_explicit,
        port: eff_port,
        port_explicit,
        burst: eff_burst,
        wait,
        await_remote,
        timeout_ms,
        cancel,
    };
    let res = client.wake_with_opts(&req)?;
    if json_out {
        emit_json(&res);
        return Ok(());
    }
    if cancel {
        println!(
            "{} Cancelled Wake-and-Wait for {}",
            palette.emerald("✓"),
            host_id.unwrap_or("host")
        );
        return Ok(());
    }
    let via = res.get("via").and_then(|v| v.as_str()).unwrap_or("wol");
    let stage = res
        .pointer("/status/wakeStage")
        .and_then(|v| v.as_str())
        .unwrap_or("sent");
    println!(
        "{} Wake-on-LAN dispatched ({via}, stage: {})",
        palette.emerald("✓"),
        palette.amber(stage)
    );
    Ok(())
}

pub struct PowerCommandOpts<'a> {
    pub host_id: &'a str,
    pub action: PowerActionArg,
    pub confirm: bool,
    pub delay_sec: u8,
    pub dry_run: bool,
    pub json_out: bool,
    pub palette: &'a StylePalette,
}

pub fn cmd_power(client: &PaneDeckClient, opts: PowerCommandOpts<'_>) -> Result<(), String> {
    let PowerCommandOpts {
        host_id,
        action,
        confirm,
        delay_sec,
        dry_run,
        json_out,
        palette,
    } = opts;
    let act = action.as_str();
    let destructive = matches!(action, PowerActionArg::Reboot | PowerActionArg::Shutdown);
    if destructive && !confirm && !dry_run {
        return Err(format!(
            "Refusing `{act}` on `{host_id}` without `--confirm`. Re-run with: panedeck power {host_id} {act} --confirm"
        ));
    }
    if dry_run {
        let preview = json!({
            "ok": true,
            "dryRun": true,
            "hostId": host_id,
            "action": act,
            "confirm": confirm,
            "delaySec": delay_sec.min(30),
        });
        if json_out {
            emit_json(&preview);
        } else {
            println!(
                "[dry-run] Would send OS power `{act}` to {host_id} (delay={}s, confirm={confirm})",
                delay_sec.min(30)
            );
        }
        return Ok(());
    }

    let res = client.power_host(host_id, act, confirm, delay_sec).map_err(|err| {
        if err.contains("step_up_required") || err.contains("STEP_UP_REQUIRED") {
            format!("{err} — pass a Bearer web token (`--token` / `PANEDECK_WEB_TOKEN`) or confirm in Web UI")
        } else {
            err
        }
    })?;
    if json_out {
        emit_json(&res);
    } else {
        println!(
            "{} Sent `{act}` to {} (delay={}s)",
            palette.emerald("✓"),
            palette.bold(host_id),
            delay_sec.min(30)
        );
    }
    Ok(())
}

pub fn cmd_remote(
    client: &PaneDeckClient,
    action: RemoteAction,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    match action {
        RemoteAction::Status { host } => cmd_remote_status(client, host.as_deref(), json_out, palette),
        RemoteAction::Sessions => cmd_remote_sessions(client, json_out, palette),
        RemoteAction::Kill { session_id, lock } => {
            let res = client.remote_kill(&session_id, lock)?;
            if json_out {
                emit_json(&res);
            } else {
                println!(
                    "{} Disconnected remote session {}{}",
                    palette.emerald("✓"),
                    palette.amber(&session_id),
                    if lock { " (host lock requested)" } else { "" }
                );
            }
            Ok(())
        }
        RemoteAction::KillAll => {
            let res = client.remote_kill_all()?;
            if json_out {
                emit_json(&res);
            } else {
                let killed = res.get("killed").and_then(|v| v.as_u64()).unwrap_or(0);
                let cleared = res.get("ticketsCleared").and_then(|v| v.as_u64()).unwrap_or(0);
                println!(
                    "{} Killed {killed} active remote session(s) and cleared {cleared} pending ticket(s).",
                    palette.emerald("✓")
                );
            }
            Ok(())
        }
        RemoteAction::DetectMac { host, ip } => {
            let res = client.detect_host_mac(host.as_deref(), ip.as_deref())?;
            if json_out {
                emit_json(&res);
            } else {
                let mac = res.get("mac").and_then(|v| v.as_str()).unwrap_or("-");
                let source = res.get("source").and_then(|v| v.as_str()).unwrap_or("lan");
                println!(
                    "{} Detected MAC {} (via {source})",
                    palette.emerald("✓"),
                    palette.bold_amber(mac)
                );
            }
            Ok(())
        }
    }
}

pub(crate) fn format_remote_readiness_cell(
    st: &crate::transport::HostRuntimeStatus,
    palette: &StylePalette,
) -> String {
    if st.remote_ready {
        status_pill(true, "READY", "OFF", palette)
    } else if st.touchpad_ready == Some(true) {
        if palette.color {
            format!("{} {}", palette.sky("◐"), palette.sky("TOUCHPAD"))
        } else {
            "~ TOUCHPAD".to_string()
        }
    } else {
        status_pill(false, "READY", "OFF", palette)
    }
}

pub(crate) fn cmd_remote_status(
    client: &PaneDeckClient,
    host_filter: Option<&str>,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let hosts = client.hosts_status()?;
    let (sessions, max_sessions, gateway_configured) = client.remote_sessions_envelope()?;

    if json_out {
        let filtered: serde_json::Map<String, serde_json::Value> = hosts
            .into_iter()
            .filter(|(id, _)| host_filter.map(|f| f == id).unwrap_or(true))
            .map(|(id, st)| (id, serde_json::to_value(st).unwrap_or_else(|_| json!({}))))
            .collect();
        emit_json(&json!({
            "ok": true,
            "gatewayConfigured": gateway_configured,
            "maxSessions": max_sessions,
            "activeSessions": sessions.len(),
            "hostsStatus": filtered,
            "sessions": sessions,
        }));
        return Ok(());
    }

    println!(
        "\n  {}  {}  ({}/{} active)\n",
        palette.bold_amber("Remote & Host Status"),
        status_pill(gateway_configured, "GATEWAY READY", "GATEWAY UNCONFIGURED", palette),
        sessions.len(),
        max_sessions
    );
    let mut tbl = Table::new(&["Host", "Power", "Provider", "Remote", "Lock", "Wake Stage"]);
    for (id, st) in &hosts {
        if let Some(f) = host_filter {
            if id != f {
                continue;
            }
        }
        let lock_label = match st.lock_screen_active {
            Some(true) => "LOCKED",
            Some(false) => "UNLOCKED",
            None => "-",
        };
        tbl.add_row(vec![
            id.clone(),
            status_pill(st.power_state == "online", "ONLINE", &st.power_state.to_uppercase(), palette),
            st.remote_provider.clone(),
            format_remote_readiness_cell(st, palette),
            lock_label.to_string(),
            st.wake_stage.clone(),
        ]);
    }
    println!("{}\n", tbl.render(palette));
    Ok(())
}

fn cmd_remote_sessions(
    client: &PaneDeckClient,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let (sessions, max_sessions, gateway_configured) = client.remote_sessions_envelope()?;
    if json_out {
        emit_json(&json!({
            "ok": true,
            "maxSessions": max_sessions,
            "gatewayConfigured": gateway_configured,
            "sessions": sessions,
        }));
        return Ok(());
    }
    if sessions.is_empty() {
        println!("No active remote sessions (capacity: 0/{max_sessions}).");
        return Ok(());
    }
    let mut tbl = Table::new(&["ID", "Host", "Provider", "Transport", "State", "Client IP", "Resumes"]);
    for s in &sessions {
        let short_id: String = s.id.chars().take(10).collect();
        tbl.add_row(vec![
            short_id,
            s.host_label.clone(),
            s.provider.clone(),
            s.transport.clone(),
            s.state.clone(),
            s.client_ip.clone().unwrap_or_else(|| "-".to_string()),
            s.resumes.to_string(),
        ]);
    }
    println!("\n{}\n", tbl.render(palette));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::HostRuntimeStatus;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn remote_status_surfaces_sessions_errors_instead_of_masking_gateway() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        use std::time::Duration;

        for (status_line, err_body) in [
            ("403 Forbidden", r#"{"ok":false,"error":"bearer_blocked_in_tunnel"}"#),
            ("503 Service Unavailable", r#"{"ok":false,"error":"gateway_unreachable"}"#),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let port = listener.local_addr().unwrap().port();
            let err_body_owned = err_body.to_string();
            let stop = Arc::new(AtomicBool::new(false));
            let stop_bg = stop.clone();
            let handle = thread::spawn(move || {
                while !stop_bg.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            let _ = stream.set_nonblocking(false);
                            let mut buf = [0u8; 2048];
                            let n = stream.read(&mut buf).unwrap_or(0);
                            let req = String::from_utf8_lossy(&buf[..n]);
                            let (st, body) = if req.starts_with("GET /api/health")
                                || req.starts_with("GET /healthz")
                            {
                                ("200 OK", r#"{"ok":true,"service":"panedeck"}"#.to_string())
                            } else if req.starts_with("GET /api/hosts/status") {
                                ("200 OK", r#"{"ok":true,"hostsStatus":{"win-1":{"hostId":"win-1","powerState":"online","wakeStage":"idle","networkReachable":true,"agentReachable":true,"remoteReady":false,"touchpadReady":true,"remoteProvider":"touchpad-only","capabilities":[],"checkedAt":"2026-12-04T00:00:00Z"}}}"#.to_string())
                            } else {
                                (status_line, err_body_owned.clone())
                            };
                            let resp = format!(
                                "HTTP/1.1 {st}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                body.len()
                            );
                            let _ = stream.write_all(resp.as_bytes());
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => break,
                    }
                }
            });

            let client = PaneDeckClient::connect(
                format!("http://127.0.0.1:{port}"),
                Some("tok".into()),
                false,
                false,
            );
            let err = cmd_remote_status(&client, None, true, &StylePalette { color: false })
                .unwrap_err();
            assert!(
                err.contains("bearer_blocked_in_tunnel") || err.contains("gateway_unreachable"),
                "unexpected error: {err}"
            );
            stop.store(true, Ordering::Relaxed);
            let _ = handle.join();
        }
    }

    #[test]
    fn formats_touchpad_readiness_pill_distinctly() {
        let plain = StylePalette { color: false };
        let ready = HostRuntimeStatus {
            remote_ready: true,
            touchpad_ready: Some(true),
            ..Default::default()
        };
        assert!(format_remote_readiness_cell(&ready, &plain).contains("READY"));

        let touchpad = HostRuntimeStatus {
            remote_ready: false,
            touchpad_ready: Some(true),
            ..Default::default()
        };
        assert!(format_remote_readiness_cell(&touchpad, &plain).contains("TOUCHPAD"));

        let off = HostRuntimeStatus {
            remote_ready: false,
            touchpad_ready: Some(false),
            ..Default::default()
        };
        assert!(format_remote_readiness_cell(&off, &plain).contains("OFF"));
    }

    #[test]
    fn cmd_wake_rejects_direct_only_flags_in_daemon_host_mode() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            if let Some(mut stream) = listener.incoming().flatten().next() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let body = r#"{"ok":true,"service":"panedeck"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        let daemon = PaneDeckClient::connect(
            format!("http://127.0.0.1:{port}"),
            Some("tok".into()),
            false,
            false,
        );
        let _ = handle.join();
        let pal = StylePalette { color: false };

        assert!(cmd_wake(
            &daemon,
            Some("win-1"),
            None,
            Some("192.168.1.255"),
            None,
            None,
            false,
            false,
            45_000,
            false,
            true,
            true,
            &pal
        )
        .unwrap_err()
        .contains("daemon mode"));

        assert!(cmd_wake(
            &daemon,
            Some("win-1"),
            None,
            None,
            Some(7),
            None,
            false,
            false,
            45_000,
            false,
            false,
            false,
            &pal
        )
        .unwrap_err()
        .contains("daemon mode"));

        assert!(cmd_wake(
            &daemon,
            Some("win-1"),
            None,
            None,
            None,
            Some(5),
            false,
            false,
            45_000,
            false,
            false,
            false,
            &pal
        )
        .unwrap_err()
        .contains("daemon mode"));

        // Daemon <HOST_ID> without direct-only flags succeeds in `--dry-run`.
        cmd_wake(
            &daemon,
            Some("win-1"),
            None,
            None,
            None,
            None,
            true,
            false,
            30_000,
            false,
            true,
            true,
            &pal,
        )
        .unwrap();

        // Direct `--mac` mode with `--port 7 --burst 4` works cleanly in `--dry-run`.
        let sim = PaneDeckClient::connect("http://127.0.0.1:0".into(), None, false, true);
        cmd_wake(
            &sim,
            None,
            Some("02:11:22:33:44:55"),
            Some("192.168.1.255"),
            Some(7),
            Some(4),
            false,
            false,
            45_000,
            false,
            true,
            true,
            &pal,
        )
        .unwrap();
    }
}
