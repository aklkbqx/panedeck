use clap::CommandFactory;
use clap_complete::{generate, Shell};
use serde_json::json;
use std::fs;
#[cfg(target_os = "macos")]
use std::io::Write;
use std::io;
use std::path::PathBuf;
use std::process::Command;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::process::Stdio;

use crate::cli::{Cli, ConfigAction, PinAction, ServiceAction};
use crate::commands::console::encode_uri_component;
use crate::commands::emit_json;
#[cfg(not(target_os = "windows"))]
use crate::config::resolve_home_dir;
use crate::config::{
    find_workspace_root, resolve_base_url, resolve_config_dir, resolve_config_path,
    resolve_public_url, resolve_token_path,
};
use crate::transport::{PaneDeckClient, TransportMode};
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
    let public_url = resolve_public_url(&base_url);
    let formatted = res
        .get("formatted")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "missing_pair_code".to_string())?;
    let ttl = res.get("ttlSeconds").and_then(|v| v.as_u64()).unwrap_or(180);
    let expires_at = res.get("expiresAt").and_then(|v| v.as_str()).unwrap_or("");
    let url = format!("{public_url}/#pair={}", encode_uri_component(formatted));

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
    let public_url = resolve_public_url(&base_url);
    let ticket = res
        .get("ticket")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "missing_ticket".to_string())?;
    let url = format!("{public_url}/?ticket={}", encode_uri_component(ticket));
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
        println!("{} Updated 6-8 digit PaneDeck fallback PIN.", palette.emerald("✓"));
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
        println!("{} All PaneDeck web sessions revoked.", palette.emerald("✓"));
    }
    Ok(())
}

pub fn cmd_rotate_token(
    client: &PaneDeckClient,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let res = client.rotate_token()?;
    if json_out {
        emit_json(&res);
    } else {
        println!(
            "{} Rotated 256-bit PaneDeck web.token successfully.",
            palette.emerald("✓")
        );
    }
    Ok(())
}

pub fn cmd_doctor(
    client: &PaneDeckClient,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let cfg_path = resolve_config_path();
    let tok_path = resolve_token_path();
    let root = find_workspace_root();
    let profile_count = root
        .as_ref()
        .map(|r| count_yaml_profiles(&r.join("profiles")))
        .unwrap_or(0);
    let daemon_online = matches!(client.mode(), TransportMode::Daemon { .. });
    let info_raw = panedeck_hw::dispatch_once(&["info".to_string()], false);
    let hw_ok = info_raw.contains("\"ok\":true");

    #[cfg(target_os = "linux")]
    let linux_i2c_hint: Option<&str> =
        Some("Run `panedeck udev` for /dev/i2c-* and /dev/hidraw* permissions");
    #[cfg(not(target_os = "linux"))]
    let linux_i2c_hint: Option<&str> = None;

    if json_out {
        emit_json(&json!({
            "ok": true,
            "version": env!("CARGO_PKG_VERSION"),
            "platform": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "transportMode": client.mode().label(),
            "daemonOnline": daemon_online,
            "hwWorkerEmbedded": hw_ok,
            "configPath": cfg_path,
            "configExists": cfg_path.exists(),
            "tokenPath": tok_path,
            "tokenExists": tok_path.exists(),
            "workspaceRoot": root,
            "profilesCount": profile_count,
            "linuxI2cHint": linux_i2c_hint,
        }));
        return Ok(());
    }

    println!(
        "\n  {}\n",
        palette.bold_amber(&format!("PaneDeck Doctor (v{})", env!("CARGO_PKG_VERSION")))
    );
    let mut tbl = Table::new(&["Check", "Status", "Detail"]);
    tbl.add_row(vec![
        "Platform".into(),
        palette.emerald("OK"),
        format!("{} ({})", std::env::consts::OS, std::env::consts::ARCH),
    ]);
    tbl.add_row(vec![
        "Embedded panedeck-hw".into(),
        status_pill(hw_ok, "OK", "ERR", palette),
        format!("v{} · VCP 0x04-0x0A,0xB0 blocked", env!("CARGO_PKG_VERSION")),
    ]);
    tbl.add_row(vec![
        "Daemon HTTP/SSE".into(),
        status_pill(daemon_online, "ONLINE", "OFFLINE (Direct Fallback)", palette),
        client
            .base_url()
            .map(ToString::to_string)
            .unwrap_or_else(|| resolve_base_url(None)),
    ]);
    tbl.add_row(vec![
        "User Config".into(),
        status_pill(cfg_path.exists(), "FOUND", "DEFAULT", palette),
        cfg_path.display().to_string(),
    ]);
    tbl.add_row(vec![
        "Web Token".into(),
        status_pill(tok_path.exists(), "FOUND", "MISSING", palette),
        tok_path.display().to_string(),
    ]);
    tbl.add_row(vec![
        "CC0 Monitor Profiles".into(),
        status_pill(profile_count > 0, "LOADED", "NOT IN PATH", palette),
        format!("{profile_count} profile(s)"),
    ]);
    println!("{}", tbl.render(palette));
    if let Some(hint) = linux_i2c_hint {
        println!("\n  {} {hint}", palette.muted("Hint:"));
    }
    println!();
    Ok(())
}

fn count_yaml_profiles(dir: &std::path::Path) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|e| {
            let p = e.path();
            p.is_file()
                && matches!(
                    p.extension().and_then(|s| s.to_str()),
                    Some("yaml" | "yml")
                )
        })
        .count()
}

struct ServiceTemplate {
    manager: &'static str,
    target_path: String,
    content: String,
}

fn build_service_template() -> ServiceTemplate {
    #[cfg(not(target_os = "windows"))]
    let home = resolve_home_dir();
    let root = find_workspace_root().unwrap_or_else(|| PathBuf::from("."));
    let backend_dir = root.join("backend");
    let entry = backend_dir.join("src").join("index.ts");

    #[cfg(target_os = "macos")]
    {
        let port = std::env::var("PORT")
            .ok()
            .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
            .unwrap_or_else(|| "3190".to_string());
        let label = "dev.panedeck.server";
        let plist = home
            .join("Library")
            .join("LaunchAgents")
            .join(format!("{label}.plist"));
        let content = [
            r#"<?xml version="1.0" encoding="UTF-8"?>"#.to_string(),
            r#"<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">"#.to_string(),
            r#"<plist version="1.0">"#.to_string(),
            r#"<dict>"#.to_string(),
            format!("  <key>Label</key><string>{label}</string>"),
            r#"  <key>ProgramArguments</key>"#.to_string(),
            r#"  <array>"#.to_string(),
            r#"    <string>bun</string>"#.to_string(),
            r#"    <string>run</string>"#.to_string(),
            format!("    <string>{}</string>", entry.display()),
            r#"  </array>"#.to_string(),
            format!("  <key>WorkingDirectory</key><string>{}</string>", backend_dir.display()),
            format!("  <key>EnvironmentVariables</key><dict><key>HOST</key><string>127.0.0.1</key><key>PORT</key><string>{port}</string></dict>"),
            r#"  <key>RunAtLoad</key><true/>"#.to_string(),
            r#"  <key>KeepAlive</key><true/>"#.to_string(),
            r#"</dict>"#.to_string(),
            r#"</plist>"#.to_string(),
        ]
        .join("\n");
        ServiceTemplate {
            manager: "launchd",
            target_path: plist.display().to_string(),
            content,
        }
    }
    #[cfg(target_os = "windows")]
    {
        let cmd = format!(
            "schtasks.exe /Create /F /TN PaneDeck-Server /SC ONLOGON /TR \"bun run {}\"",
            entry.display()
        );
        ServiceTemplate {
            manager: "schtasks",
            target_path: "PaneDeck-Server".to_string(),
            content: cmd,
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let service_path = home
            .join(".config")
            .join("systemd")
            .join("user")
            .join("panedeck.service");
        let content = [
            "[Unit]".to_string(),
            "Description=PaneDeck Universal Display & KVM Console".to_string(),
            "After=network-online.target".to_string(),
            String::new(),
            "[Service]".to_string(),
            "Type=simple".to_string(),
            format!("WorkingDirectory={}", backend_dir.display()),
            format!("ExecStart=bun run {}", entry.display()),
            "Restart=on-failure".to_string(),
            String::new(),
            "[Install]".to_string(),
            "WantedBy=default.target".to_string(),
        ]
        .join("\n");
        ServiceTemplate {
            manager: "systemd-user",
            target_path: service_path.display().to_string(),
            content,
        }
    }
}

pub fn cmd_service(
    action: Option<ServiceAction>,
    dry_run: bool,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let sub = action.unwrap_or(ServiceAction::Status);
    let act_name = match sub {
        ServiceAction::Status => "status",
        ServiceAction::Install => "install",
        ServiceAction::Uninstall => "uninstall",
    };
    let tpl = build_service_template();

    if dry_run {
        let out = json!({
            "ok": true,
            "dryRun": true,
            "action": act_name,
            "platform": std::env::consts::OS,
            "manager": tpl.manager,
            "target": tpl.target_path,
            "preview": tpl.content,
        });
        if json_out {
            emit_json(&out);
        } else {
            println!("Manager: {} ({})\n\n{}", tpl.manager, tpl.target_path, tpl.content);
        }
        return Ok(());
    }

    match sub {
        ServiceAction::Status => {
            #[cfg(target_os = "windows")]
            let installed = Command::new("schtasks.exe")
                .args(["/Query", "/TN", "PaneDeck-Server"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            #[cfg(not(target_os = "windows"))]
            let installed = std::path::Path::new(&tpl.target_path).exists();

            if json_out {
                emit_json(&json!({
                    "ok": true,
                    "platform": std::env::consts::OS,
                    "manager": tpl.manager,
                    "target": tpl.target_path,
                    "installed": installed,
                }));
            } else {
                println!(
                    "  {} {} ({})",
                    palette.muted("Service:"),
                    status_pill(installed, "INSTALLED", "NOT INSTALLED", palette),
                    tpl.target_path
                );
            }
            Ok(())
        }
        ServiceAction::Install => {
            #[cfg(target_os = "windows")]
            {
                let root = find_workspace_root().unwrap_or_else(|| PathBuf::from("."));
                let entry = root.join("backend").join("src").join("index.ts");
                let status = Command::new("schtasks.exe")
                    .args([
                        "/Create",
                        "/F",
                        "/TN",
                        "PaneDeck-Server",
                        "/SC",
                        "ONLOGON",
                        "/TR",
                        &format!("\"bun\" run \"{}\"", entry.display()),
                    ])
                    .status()
                    .map_err(|e| format!("schtasks_failed: {e}"))?;
                if !status.success() {
                    return Err("failed_to_install_scheduled_task".to_string());
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                let path = std::path::Path::new(&tpl.target_path);
                if let Some(parent) = path.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                fs::write(path, format!("{}\n", tpl.content)).map_err(|e| e.to_string())?;
                #[cfg(target_os = "macos")]
                {
                    let uid = macos_uid();
                    let _ = Command::new("launchctl")
                        .args(["bootstrap", &format!("gui/{uid}"), &tpl.target_path])
                        .status();
                }
                #[cfg(target_os = "linux")]
                {
                    let _ = Command::new("systemctl")
                        .args(["--user", "daemon-reload"])
                        .status();
                    let _ = Command::new("systemctl")
                        .args(["--user", "enable", "--now", "panedeck.service"])
                        .status();
                }
            }
            if json_out {
                emit_json(&json!({ "ok": true, "installed": true, "target": tpl.target_path }));
            } else {
                println!(
                    "{} Installed PaneDeck user service ({}): {}",
                    palette.emerald("✓"),
                    tpl.manager,
                    tpl.target_path
                );
            }
            Ok(())
        }
        ServiceAction::Uninstall => {
            #[cfg(target_os = "windows")]
            {
                let _ = Command::new("schtasks.exe")
                    .args(["/Delete", "/F", "/TN", "PaneDeck-Server"])
                    .status();
            }
            #[cfg(not(target_os = "windows"))]
            {
                #[cfg(target_os = "macos")]
                {
                    let uid = macos_uid();
                    let _ = Command::new("launchctl")
                        .args(["bootout", &format!("gui/{uid}"), &tpl.target_path])
                        .status();
                }
                #[cfg(target_os = "linux")]
                {
                    let _ = Command::new("systemctl")
                        .args(["--user", "disable", "--now", "panedeck.service"])
                        .status();
                }
                let _ = fs::remove_file(&tpl.target_path);
            }
            if json_out {
                emit_json(&json!({ "ok": true, "removed": true, "target": tpl.target_path }));
            } else {
                println!("{} Removed PaneDeck user service.", palette.emerald("✓"));
            }
            Ok(())
        }
    }
}

#[cfg(target_os = "macos")]
fn macos_uid() -> u32 {
    if let Ok(out) = Command::new("id").arg("-u").output() {
        if let Ok(s) = String::from_utf8(out.stdout) {
            if let Ok(u) = s.trim().parse::<u32>() {
                return u;
            }
        }
    }
    501
}

pub fn cmd_udev(json_out: bool) -> Result<(), String> {
    if json_out {
        emit_json(&json!({
            "ok": true,
            "commands": [
                "sudo cp packaging/linux/99-panedeck-ddc.rules /etc/udev/rules.d/99-panedeck-ddc.rules",
                "sudo usermod -aG i2c \"$USER\"",
                "sudo udevadm control --reload-rules && sudo udevadm trigger"
            ]
        }));
        return Ok(());
    }
    println!("\n  Linux DDC/CI & HID Udev Setup\n");
    println!("  sudo cp packaging/linux/99-panedeck-ddc.rules /etc/udev/rules.d/99-panedeck-ddc.rules");
    println!("  sudo usermod -aG i2c \"$USER\"");
    println!("  sudo udevadm control --reload-rules && sudo udevadm trigger\n");
    Ok(())
}

pub fn cmd_completion(shell: Shell) -> Result<(), String> {
    let mut cmd = Cli::command();
    generate(shell, &mut cmd, "panedeck", &mut io::stdout());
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
