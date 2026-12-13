use clap::CommandFactory;
use clap_complete::{generate, Shell};
use serde_json::json;
#[cfg(not(target_os = "windows"))]
use std::fs;
use std::io;
use std::path::PathBuf;
use std::process::Command;
#[cfg(target_os = "windows")]
use std::process::Stdio;

use crate::cli::{Cli, ServiceAction};
use crate::commands::emit_json;
use crate::config::{find_bun_binary, find_standalone_server_bin, find_workspace_root};
#[cfg(not(target_os = "windows"))]
use crate::config::resolve_home_dir;
use crate::ui::table::status_pill;
use crate::ui::theme::StylePalette;

struct ServiceTemplate {
    manager: &'static str,
    target_path: String,
    #[cfg(not(target_os = "windows"))]
    legacy_path: Option<String>,
    content: String,
    #[cfg(target_os = "windows")]
    task_run_cmd: String,
}

#[cfg(target_os = "macos")]
fn escape_xml(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c => out.push(c),
        }
    }
    out
}

#[cfg(target_os = "macos")]
fn build_macos_plist(
    home: &std::path::Path,
    working_dir: &std::path::Path,
    program_args: &[String],
) -> ServiceTemplate {
    let port = std::env::var("PORT")
        .ok()
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .unwrap_or_else(|| "3190".to_string());
    let label = "com.panedeck.server";
    let launch_agents = home.join("Library").join("LaunchAgents");
    let plist = launch_agents.join(format!("{label}.plist"));
    let legacy = launch_agents.join("dev.panedeck.server.plist");
    let mut lines = vec![
        r#"<?xml version="1.0" encoding="UTF-8"?>"#.to_string(),
        r#"<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">"#.to_string(),
        r#"<plist version="1.0">"#.to_string(),
        r#"<dict>"#.to_string(),
        format!("  <key>Label</key><string>{label}</string>"),
        r#"  <key>ProgramArguments</key>"#.to_string(),
        r#"  <array>"#.to_string(),
    ];
    for arg in program_args {
        lines.push(format!("    <string>{}</string>", escape_xml(arg)));
    }
    lines.extend([
        r#"  </array>"#.to_string(),
        format!(
            "  <key>WorkingDirectory</key><string>{}</string>",
            escape_xml(&working_dir.display().to_string())
        ),
        format!(
            "  <key>EnvironmentVariables</key><dict><key>HOST</key><string>127.0.0.1</string><key>PORT</key><string>{port}</string><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>"
        ),
        r#"  <key>RunAtLoad</key><true/>"#.to_string(),
        r#"  <key>KeepAlive</key><true/>"#.to_string(),
        r#"  <key>ProcessType</key><string>Interactive</string>"#.to_string(),
        r#"  <key>LegacyTimers</key><true/>"#.to_string(),
        r#"</dict>"#.to_string(),
        r#"</plist>"#.to_string(),
    ]);
    ServiceTemplate {
        manager: "launchd",
        target_path: plist.display().to_string(),
        legacy_path: Some(legacy.display().to_string()),
        content: lines.join("\n"),
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn systemd_quote_arg(arg: &str) -> String {
    if arg.is_empty() || arg.chars().any(|c| c.is_whitespace() || c == '"' || c == '\\') {
        format!("\"{}\"", arg.replace('\\', "\\\\").replace('"', "\\\""))
    } else {
        arg.to_string()
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn build_systemd_unit(
    home: &std::path::Path,
    working_dir: &std::path::Path,
    exec_start: &str,
) -> ServiceTemplate {
    let service_path = home
        .join(".config")
        .join("systemd")
        .join("user")
        .join("panedeck.service");
    let wd_str = working_dir.display().to_string();
    let content = [
        "[Unit]".to_string(),
        "Description=PaneDeck Universal Display & KVM Console".to_string(),
        "After=network-online.target".to_string(),
        String::new(),
        "[Service]".to_string(),
        "Type=simple".to_string(),
        format!("WorkingDirectory={}", systemd_quote_arg(&wd_str)),
        format!("ExecStart={exec_start}"),
        "Restart=on-failure".to_string(),
        String::new(),
        "[Install]".to_string(),
        "WantedBy=default.target".to_string(),
    ]
    .join("\n");
    ServiceTemplate {
        manager: "systemd-user",
        target_path: service_path.display().to_string(),
        legacy_path: None,
        content,
    }
}

fn resolve_server_command(root: &std::path::Path) -> (PathBuf, Vec<String>) {
    if let Some(standalone) = find_standalone_server_bin(root) {
        let wd = standalone
            .parent()
            .map(PathBuf::from)
            .unwrap_or_else(|| root.to_path_buf());
        return (wd, vec![standalone.display().to_string()]);
    }
    let backend_dir = root.join("backend");
    let entry = backend_dir.join("src").join("index.ts");
    let bun_bin = find_bun_binary();
    (
        backend_dir,
        vec![bun_bin, "run".to_string(), entry.display().to_string()],
    )
}

fn build_service_template(require_workspace: bool) -> Result<ServiceTemplate, String> {
    #[cfg(not(target_os = "windows"))]
    let home = resolve_home_dir();
    let root = match find_workspace_root() {
        Some(r) => r,
        None if require_workspace => {
            return Err(
                "Unable to locate PaneDeck workspace or standalone bundle; set PANEDECK_ROOT."
                    .to_string(),
            );
        }
        None => std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
    };
    let (working_dir, prog_args) = resolve_server_command(&root);

    #[cfg(target_os = "macos")]
    {
        Ok(build_macos_plist(&home, &working_dir, &prog_args))
    }
    #[cfg(target_os = "windows")]
    {
        let _ = working_dir;
        let run_cmd = prog_args
            .iter()
            .map(|a| if a == "run" { a.clone() } else { format!("\"{a}\"") })
            .collect::<Vec<_>>()
            .join(" ");
        let cmd = format!(
            "schtasks.exe /Create /F /TN PaneDeck-Server /SC ONLOGON /TR \"{}\"",
            run_cmd.replace('"', "\\\"")
        );
        Ok(ServiceTemplate {
            manager: "schtasks",
            target_path: "PaneDeck-Server".to_string(),
            content: cmd,
            task_run_cmd: run_cmd,
        })
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let exec_start = prog_args
            .iter()
            .map(|a| systemd_quote_arg(a))
            .collect::<Vec<_>>()
            .join(" ");
        Ok(build_systemd_unit(&home, &working_dir, &exec_start))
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
    let require_ws = matches!(sub, ServiceAction::Install);
    let tpl = build_service_template(require_ws)?;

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
        ServiceAction::Status => run_service_status(&tpl, json_out, palette),
        ServiceAction::Install => run_service_install(&tpl, json_out, palette),
        ServiceAction::Uninstall => run_service_uninstall(&tpl, json_out, palette),
    }
}

fn run_service_status(
    tpl: &ServiceTemplate,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let installed = Command::new("schtasks.exe")
        .args(["/Query", "/TN", "PaneDeck-Server"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    #[cfg(not(target_os = "windows"))]
    let (installed, active_target) = if std::path::Path::new(&tpl.target_path).exists() {
        (true, tpl.target_path.as_str())
    } else if let Some(ref leg) = tpl.legacy_path {
        if std::path::Path::new(leg).exists() {
            (true, leg.as_str())
        } else {
            (false, tpl.target_path.as_str())
        }
    } else {
        (false, tpl.target_path.as_str())
    };
    #[cfg(target_os = "windows")]
    let active_target = tpl.target_path.as_str();

    if json_out {
        emit_json(&json!({
            "ok": true,
            "platform": std::env::consts::OS,
            "manager": tpl.manager,
            "target": active_target,
            "installed": installed,
        }));
    } else {
        println!(
            "  {} {} ({})",
            palette.muted("Service:"),
            status_pill(installed, "INSTALLED", "NOT INSTALLED", palette),
            active_target
        );
    }
    Ok(())
}

fn run_service_install(
    tpl: &ServiceTemplate,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let status = Command::new("schtasks.exe")
            .args([
                "/Create",
                "/F",
                "/TN",
                "PaneDeck-Server",
                "/SC",
                "ONLOGON",
                "/TR",
                &tpl.task_run_cmd,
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
            let domain = format!("gui/{uid}");
            let _ = Command::new("launchctl")
                .args(["bootout", &domain, &tpl.target_path])
                .status();
            let st = Command::new("launchctl")
                .args(["bootstrap", &domain, &tpl.target_path])
                .status()
                .map_err(|e| format!("launchctl_bootstrap_failed: {e}"))?;
            if !st.success() {
                return Err(format!(
                    "launchctl_bootstrap_exited_with_{:?}",
                    st.code()
                ));
            }
        }
        #[cfg(target_os = "linux")]
        {
            let reload = Command::new("systemctl")
                .args(["--user", "daemon-reload"])
                .status()
                .map_err(|e| format!("systemctl_reload_failed: {e}"))?;
            if !reload.success() {
                return Err("systemctl_daemon_reload_failed".to_string());
            }
            let enable = Command::new("systemctl")
                .args(["--user", "enable", "--now", "panedeck.service"])
                .status()
                .map_err(|e| format!("systemctl_enable_failed: {e}"))?;
            if !enable.success() {
                return Err("systemctl_enable_failed".to_string());
            }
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

fn run_service_uninstall(
    tpl: &ServiceTemplate,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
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
            let domain = format!("gui/{uid}");
            let mut targets = vec![tpl.target_path.as_str()];
            if let Some(ref leg) = tpl.legacy_path {
                targets.push(leg.as_str());
            }
            for p in targets {
                if std::path::Path::new(p).exists() {
                    let _ = Command::new("launchctl")
                        .args(["bootout", &domain, p])
                        .status();
                    let _ = fs::remove_file(p);
                }
            }
        }
        #[cfg(target_os = "linux")]
        {
            let _ = Command::new("systemctl")
                .args(["--user", "disable", "--now", "panedeck.service"])
                .status();
            let _ = fs::remove_file(&tpl.target_path);
        }
    }
    if json_out {
        emit_json(&json!({ "ok": true, "removed": true, "target": tpl.target_path }));
    } else {
        println!("{} Removed PaneDeck user service.", palette.emerald("✓"));
    }
    Ok(())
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
    let commands = [
        "sudo cp packaging/linux/99-panedeck-ddc.rules /etc/udev/rules.d/99-panedeck-ddc.rules",
        r#"echo 'KERNEL=="uinput", MODE="0660", GROUP="input", OPTIONS+="static_node=uinput"' | sudo tee /etc/udev/rules.d/99-panedeck-uinput.rules"#,
        r#"sudo usermod -aG i2c,input "$USER""#,
        "sudo udevadm control --reload-rules && sudo udevadm trigger",
    ];
    if json_out {
        emit_json(&json!({ "ok": true, "commands": commands }));
        return Ok(());
    }
    println!("\n  Linux DDC/CI, HID & Remote /dev/uinput Udev Setup\n");
    for c in commands {
        println!("  {c}");
    }
    println!();
    Ok(())
}

pub fn cmd_completion(shell: Shell) -> Result<(), String> {
    let mut cmd = Cli::command();
    generate(shell, &mut cmd, "panedeck", &mut io::stdout());
    Ok(())
}
