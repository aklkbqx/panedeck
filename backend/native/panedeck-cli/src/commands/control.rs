use serde_json::json;
#[cfg(target_os = "macos")]
use std::io::Write;
#[cfg(target_os = "macos")]
use std::process::{Command, Stdio};

use crate::cli::{ConfigAction, PinAction};
use crate::commands::emit_json;
use crate::config::{
    find_workspace_root, is_loopback_http_url, resolve_base_url, resolve_config_dir,
    resolve_config_path, resolve_public_url_for, resolve_token_path,
};
use crate::http::percent_encode;
use crate::transport::PaneDeckClient;
use crate::ui::qr::render_terminal_qr;
use crate::ui::table::{status_pill, Table};
use crate::ui::theme::StylePalette;

pub fn cmd_pair(
    client: &PaneDeckClient,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let res = client.create_pair_code()?;
    let base_url = client
        .base_url()
        .map(ToString::to_string)
        .unwrap_or_else(|| resolve_base_url(None));
    let public_url = resolve_public_url_for(&base_url, client.is_explicit_url());
    let formatted = res
        .get("formatted")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "missing_pair_code".to_string())?;
    let ttl = res.get("ttlSeconds").and_then(|v| v.as_u64()).unwrap_or(180);
    let expires_at = res.get("expiresAt").and_then(|v| v.as_str()).unwrap_or("");
    let url = format!("{public_url}/#pair={}", percent_encode(formatted));

    if json_out {
        emit_json(&json!({
            "ok": true,
            "formatted": formatted,
            "url": url,
            "expiresAt": expires_at,
            "ttlSeconds": ttl,
        }));
        return Ok(());
    }

    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut copied_note = "";
    #[cfg(target_os = "macos")]
    {
        if let Ok(mut child) = Command::new("pbcopy").stdin(Stdio::piped()).spawn() {
            if let Some(mut stdin) = child.stdin.take() {
                if stdin.write_all(formatted.as_bytes()).is_ok() {
                    drop(stdin);
                    if child.wait().map(|s| s.success()).unwrap_or(false) {
                        copied_note = " (copied to clipboard)";
                    }
                }
            }
        }
    }

    println!(
        "\n  {}\n",
        palette.bold("PaneDeck One-Time Device Pairing (60-bit, single-use · 3 min)")
    );
    if let Ok(qr) = render_terminal_qr(&url) {
        println!("{qr}\n");
    }
    println!("  • Code:    {}{}", palette.bold_amber(formatted), copied_note);
    println!("  • Link:    {}", palette.sky(&url));
    println!("  • Expires: {expires_at} ({ttl}s)\n");
    Ok(())
}

pub fn cmd_ticket(client: &PaneDeckClient, json_out: bool) -> Result<(), String> {
    let res = client.create_launch_ticket()?;
    let base_url = client
        .base_url()
        .map(ToString::to_string)
        .unwrap_or_else(|| resolve_base_url(None));
    let public_url = resolve_public_url_for(&base_url, client.is_explicit_url());
    let ticket = res
        .get("ticket")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "missing_ticket".to_string())?;
    let url = format!("{public_url}/?ticket={}", percent_encode(ticket));
    if json_out {
        emit_json(&json!({ "ok": true, "url": url, "ticket": ticket }));
    } else {
        println!("{url}");
    }
    Ok(())
}

pub fn cmd_pin(
    client: &PaneDeckClient,
    action: PinAction,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let PinAction::Set { pin } = action;
    let trimmed = pin.trim();
    if !(6..=8).contains(&trimmed.len()) || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err("Usage: panedeck pin set <6-8 digits>".to_string());
    }
    let res = client.set_pin(trimmed)?;
    if json_out {
        emit_json(&res);
    } else {
        println!(
            "{} Updated 6-8 digit PaneDeck fallback PIN.",
            palette.emerald("✓")
        );
    }
    Ok(())
}

pub fn cmd_sessions(
    client: &PaneDeckClient,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let sessions = client.list_sessions()?;
    if json_out {
        emit_json(&json!({ "ok": true, "sessions": sessions }));
        return Ok(());
    }
    if sessions.is_empty() {
        println!("No active web sessions.");
        return Ok(());
    }
    let mut tbl = Table::new(&["SID", "Device", "Method", "Last IP", "Last Seen", "StepUp"]);
    for s in &sessions {
        let short_sid: String = s.sid.chars().take(10).collect();
        tbl.add_row(vec![
            short_sid,
            s.device_label.clone(),
            s.auth_method.clone(),
            s.last_ip.clone(),
            s.last_seen_at.clone(),
            status_pill(s.step_up_active, "ACTIVE", "IDLE", palette),
        ]);
    }
    println!("\n{}\n", tbl.render(palette));
    Ok(())
}

pub fn cmd_revoke_all(
    client: &PaneDeckClient,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let res = client.revoke_all_sessions()?;
    if json_out {
        emit_json(&res);
    } else {
        println!(
            "{} All PaneDeck web sessions revoked.",
            palette.emerald("✓")
        );
    }
    Ok(())
}

pub fn cmd_rotate_token(
    client: &PaneDeckClient,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let res = client.rotate_token()?;
    let env_override = res
        .get("envOverrideWarning")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let remote_hub = client
        .base_url()
        .is_some_and(|u| !is_loopback_http_url(u));
    if json_out {
        emit_json(&res);
    } else {
        println!(
            "{} Rotated 256-bit PaneDeck web.token successfully.",
            palette.emerald("✓")
        );
        if env_override {
            eprintln!(
                "{} Warning: PANEDECK_WEB_TOKEN env override is active on the server; update env or restart for rotation to take effect.",
                palette.orange("!")
            );
        }
        if remote_hub {
            eprintln!(
                "{} Remote Hub rotated its server-side web.token without returning the new secret. Sync {} from the Hub before running further CLI commands.",
                palette.orange("!"),
                resolve_token_path().display()
            );
        }
    }
    Ok(())
}

pub fn cmd_config(
    client: &PaneDeckClient,
    action: Option<ConfigAction>,
    json_out: bool,
) -> Result<(), String> {
    match action.unwrap_or(ConfigAction::Show) {
        ConfigAction::Path => {
            let paths = json!({
                "ok": true,
                "configDir": resolve_config_dir(),
                "configPath": resolve_config_path(),
                "tokenPath": resolve_token_path(),
                "workspaceRoot": find_workspace_root(),
            });
            if json_out {
                emit_json(&paths);
            } else {
                println!("configDir:     {}", resolve_config_dir().display());
                println!("configPath:    {}", resolve_config_path().display());
                println!("tokenPath:     {}", resolve_token_path().display());
                if let Some(root) = find_workspace_root() {
                    println!("workspaceRoot: {}", root.display());
                }
            }
            Ok(())
        }
        ConfigAction::Show => {
            let cfg = client.get_config()?;
            emit_json(&cfg);
            Ok(())
        }
    }
}
