use serde_json::json;

use crate::commands::emit_json;
use crate::transport::PaneDeckClient;
use crate::ui::table::{status_pill, Table};
use crate::ui::theme::StylePalette;

pub fn cmd_doctor(
    client: &PaneDeckClient,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let rep = client.fetch_doctor();
    if json_out {
        let mut val = serde_json::to_value(&rep).map_err(|e| e.to_string())?;
        if let Some(obj) = val.as_object_mut() {
            obj.insert("ok".to_string(), json!(true));
        }
        emit_json(&val);
        return Ok(());
    }

    println!(
        "\n  {}\n",
        palette.bold_amber(&format!("PaneDeck Doctor (v{})", rep.version))
    );
    let mut tbl = Table::new(&["Check", "Status", "Detail"]);
    tbl.add_row(vec![
        "Platform".into(),
        palette.emerald("OK"),
        format!("{} ({})", rep.platform, rep.arch),
    ]);
    tbl.add_row(vec![
        "Embedded panedeck-hw".into(),
        status_pill(rep.hw_worker_embedded, "OK", "ERR", palette),
        format!("v{} · VCP 0x04-0x0A,0xB0 blocked", rep.version),
    ]);

    let (disp_status, disp_detail) = if let Some(ref err) = rep.display_probe_error {
        (palette.crimson("ERR"), err.clone())
    } else if rep.display_count == 0 {
        (
            palette.muted("NONE"),
            if rep.auth_error.is_some() {
                "skipped (daemon auth error)".to_string()
            } else {
                "0 displays detected".to_string()
            },
        )
    } else {
        let primary = rep.primary_display_name.as_deref().unwrap_or("Monitor");
        let transport = rep
            .primary_display_transport
            .as_deref()
            .unwrap_or("unknown");
        let pill = match rep.primary_ddc_supported {
            Some(true) => palette.emerald("DDC/CI"),
            Some(false) => palette.amber("GAMMA"),
            None => palette.emerald("OK"),
        };
        (
            pill,
            format!("{} display(s) · {primary} ({transport})", rep.display_count),
        )
    };
    tbl.add_row(vec!["Displays".into(), disp_status, disp_detail]);

    let (daemon_pill, daemon_detail) = if rep.daemon_auth_ok {
        (palette.emerald("ONLINE"), rep.base_url.clone())
    } else if let Some(ref err) = rep.auth_error {
        (
            palette.crimson("AUTH ERR"),
            format!("{} ({err})", rep.base_url),
        )
    } else {
        (
            palette.muted("OFFLINE"),
            format!("{} ({} mode)", rep.base_url, rep.transport_mode),
        )
    };
    tbl.add_row(vec!["Daemon HTTP/SSE".into(), daemon_pill, daemon_detail]);

    tbl.add_row(vec![
        "User Config".into(),
        status_pill(rep.config_exists, "FOUND", "DEFAULT", palette),
        rep.config_path.clone(),
    ]);

    let (tok_pill, tok_detail) = if let Some(ref perm) = rep.token_permissions_warning {
        (
            palette.orange("INSECURE"),
            format!("{} ({perm})", rep.token_path),
        )
    } else {
        (
            status_pill(rep.token_exists, "FOUND", "MISSING", palette),
            rep.token_path.clone(),
        )
    };
    tbl.add_row(vec!["Web Token".into(), tok_pill, tok_detail]);

    tbl.add_row(vec![
        "CC0 Monitor Profiles".into(),
        status_pill(rep.profiles_count > 0, "LOADED", "NOT IN PATH", palette),
        format!("{} profile(s)", rep.profiles_count),
    ]);

    if rep.daemon_auth_ok {
        tbl.add_row(vec![
            "Remote Gateway".into(),
            status_pill(
                rep.remote_gateway_configured,
                "CONFIGURED",
                "UNCONFIGURED",
                palette,
            ),
            "PANEDECK_REMOTE_GATEWAY_URL (loopback/UDS)".into(),
        ]);
        tbl.add_row(vec![
            "Hosts & WoL".into(),
            status_pill(rep.hosts_online > 0, "READY", "IDLE", palette),
            format!(
                "{}/{} online · {} remote-ready",
                rep.hosts_online, rep.hosts_total, rep.hosts_remote_ready
            ),
        ]);
        let sess_pill = if rep.remote_active_sessions > 0 {
            palette.amber("ACTIVE")
        } else {
            palette.muted("IDLE")
        };
        tbl.add_row(vec![
            "Remote Sessions".into(),
            sess_pill,
            format!(
                "{}/{} active",
                rep.remote_active_sessions, rep.remote_max_sessions
            ),
        ]);
        if let Some(ref err) = rep.daemon_telemetry_error {
            tbl.add_row(vec![
                "Daemon Telemetry".into(),
                palette.orange("WARN"),
                err.clone(),
            ]);
        }
    }

    println!("{}", tbl.render(palette));
    for hint in &rep.hints {
        println!("  {} {hint}", palette.amber("!"));
    }
    println!("\n  {} {}\n", palette.muted("OS Remote Hint:"), rep.os_remote_hint);
    Ok(())
}
