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
    burst: u8,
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
    let eff_broadcast = broadcast.unwrap_or("255.255.255.255");
    let eff_port = port.unwrap_or(9);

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
        && (!matches!(client.mode(), TransportMode::Daemon { .. }) || host_id.is_none())
    {
        return Err(
            "--wait / --await-remote requires <HOST_ID> with a running PaneDeck daemon."
                .to_string(),
        );
    }

    if dry_run {
        let preview = json!({
            "ok": true,
            "dryRun": true,
            "hostId": host_id,
            "mac": mac,
            "broadcast": eff_broadcast,
            "port": eff_port,
            "burst": burst,
            "wait": wait || await_remote,
            "awaitRemote": await_remote,
            "cancel": cancel,
        });
        if json_out {
            emit_json(&preview);
        } else if cancel {
            println!("[dry-run] Would cancel Wake-and-Wait for {:?}", host_id);
        } else {
            println!(
                "[dry-run] Would send Wake-on-LAN (host={:?}, mac={:?}, broadcast={eff_broadcast}:{eff_port}, burst={burst}, wait={})",
                host_id,
                mac,
                wait || await_remote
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
        burst,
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

pub fn cmd_power(
    client: &PaneDeckClient,
    host_id: &str,
    action: PowerActionArg,
    confirm: bool,
    delay_sec: u8,
    dry_run: bool,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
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

fn cmd_remote_status(
    client: &PaneDeckClient,
    host_filter: Option<&str>,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let hosts = client.hosts_status()?;
    let (sessions, max_sessions, gateway_configured) = client
        .remote_sessions_envelope()
        .unwrap_or_else(|_| (Vec::new(), 2, false));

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
            status_pill(st.remote_ready, "READY", "OFF", palette),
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
