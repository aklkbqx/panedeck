use serde_json::json;
use std::process::Command;

use crate::commands::emit_json;
use crate::config::{
    find_standalone_server_bin, find_workspace_root, resolve_base_url, resolve_public_url_for,
};
use crate::http;
use crate::transport::decode::resolve_direct_mode_config;
use crate::transport::{normalize_mode_id, PaneDeckClient, TransportMode};
use crate::ui::table::{gauge, status_pill, Table};
use crate::ui::theme::{format_input_value, StylePalette};

pub fn cmd_status(
    client: &PaneDeckClient,
    service: Option<usize>,
    full: bool,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let snap = client.fetch_state(full, service)?;
    if json_out {
        emit_json(&serde_json::to_value(&snap).map_err(|e| e.to_string())?);
        return Ok(());
    }

    let mode_label = snap.active_mode.as_deref().unwrap_or("unknown").to_ascii_uppercase();
    let transport_tag = match client.mode() {
        TransportMode::Daemon { base_url } => format!("daemon · {base_url}"),
        TransportMode::Direct => "direct hardware · panedeck-hw".to_string(),
        TransportMode::Sim => "simulated workspace".to_string(),
    };

    println!(
        "\n  {}  {}  {}",
        palette.bold_amber("◫ PANEDECK"),
        status_pill(true, &mode_label, "UNKNOWN", palette),
        palette.muted(&format!("·  {transport_tag}"))
    );
    println!("  {}", palette.rule(66));

    if !snap.display.name.is_empty() || !snap.displays.is_empty() {
        let name = if snap.display.name.is_empty() {
            snap.displays
                .first()
                .map(|d| d.name.as_str())
                .unwrap_or("Monitor")
        } else {
            snap.display.name.as_str()
        };
        let res = if !snap.display.resolution.is_empty() {
            snap.display.resolution.clone()
        } else if let Some(d) = snap.displays.first() {
            match (d.pixel_width, d.pixel_height) {
                (Some(w), Some(h)) => format!("{w} × {h}"),
                _ => "-".to_string(),
            }
        } else {
            "-".to_string()
        };
        let hz = snap
            .display
            .refresh_hz
            .map(|h| format!(" @ {h}Hz"))
            .unwrap_or_default();
        let ddc_ok = snap.ddc.ok && snap.ddc.responsive.unwrap_or(true);
        let software_gamma = !ddc_ok
            && snap
                .displays
                .first()
                .map(|d| !d.ddc_supported && d.transport == "software-gamma")
                .unwrap_or(false);
        let ddc_pill = if ddc_ok {
            palette.emerald("DDC Online")
        } else if software_gamma {
            palette.amber("Software Gamma")
        } else {
            palette.muted("DDC Silent")
        };
        println!(
            "  {}  {}  ({})  {}",
            palette.muted("Monitor   "),
            palette.bold(name),
            palette.muted(&format!("{res}{hz}")),
            ddc_pill
        );
    }

    if let Some(bri) = snap.ddc.values.get("0x10") {
        println!(
            "  {}  {}",
            palette.muted("Brightness"),
            gauge(bri.current, bri.max.max(100), 20, palette)
        );
    }
    if let Some(con) = snap.ddc.values.get("0x12") {
        println!(
            "  {}  {}",
            palette.muted("Contrast  "),
            gauge(con.current, con.max.max(100), 20, palette)
        );
    }
    if let Some(inp) = snap.ddc.values.get("0x60") {
        println!(
            "  {}  {}",
            palette.muted("Input     "),
            palette.sky(&format_input_value(inp.current))
        );
    }

    if !snap.displays.is_empty() {
        println!();
        let mut tbl = Table::new(&["Idx", "Monitor", "Resolution", "Aspect", "DDC", "Transport"]);
        for d in &snap.displays {
            let res = match (d.pixel_width, d.pixel_height, d.refresh_hz) {
                (Some(w), Some(h), Some(hz)) => format!("{w}×{h}@{hz}"),
                (Some(w), Some(h), None) => format!("{w}×{h}"),
                _ => "-".to_string(),
            };
            let idx_label = d
                .service_index
                .map(|s| s.to_string())
                .unwrap_or_else(|| "-".to_string());
            tbl.add_row(vec![
                idx_label,
                d.name.clone(),
                res,
                if d.aspect_ratio.is_empty() {
                    "-".to_string()
                } else {
                    d.aspect_ratio.clone()
                },
                status_pill(d.ddc_supported && !d.asleep, "OK", "OFF", palette),
                d.transport.clone(),
            ]);
        }
        println!("{}", tbl.render(palette));
    }

    if matches!(client.mode(), TransportMode::Daemon { .. }) {
        println!();
        let mut bridges = Table::new(&["Bridge", "Status", "Detail"]);
        bridges.add_row(vec![
            "USB Hub".into(),
            status_pill(snap.usb_hub.hub_attached_to_mac, "PRIMARY", "PEER/NONE", palette),
            format!("{} peripheral(s)", snap.usb_hub.peripherals.len()),
        ]);
        bridges.add_row(vec![
            "KVM".into(),
            status_pill(snap.kvm.server_running, "RUNNING", "STOPPED", palette),
            format!(
                "{} · peer {}",
                if snap.kvm.layout.is_empty() {
                    "-"
                } else {
                    snap.kvm.layout.as_str()
                },
                if snap.kvm.windows_client_connected {
                    "connected"
                } else {
                    "idle"
                }
            ),
        ]);
        bridges.add_row(vec![
            "Audio".into(),
            status_pill(snap.audio.active, "ACTIVE", "IDLE", palette),
            if snap.audio.output_device.is_empty() {
                "-".into()
            } else {
                snap.audio.output_device.clone()
            },
        ]);
        bridges.add_row(vec![
            "Peer Relay".into(),
            status_pill(
                snap.peer_health.reachable,
                "ONLINE",
                if snap.peer_health.configured {
                    "OFFLINE"
                } else {
                    "UNCONFIGURED"
                },
                palette,
            ),
            snap.peer_health
                .url
                .clone()
                .unwrap_or_else(|| "-".to_string()),
        ]);
        println!("{}", bridges.render(palette));
    }
    println!();
    Ok(())
}

pub fn cmd_mode(
    client: &PaneDeckClient,
    target: Option<&str>,
    sync: Option<bool>,
    dry_run: bool,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let Some(raw) = target else {
        let snap = client.fetch_state(false, None)?;
        if json_out {
            emit_json(&json!({
                "ok": true,
                "activeMode": snap.active_mode,
                "transport": snap.transport_mode,
            }));
        } else {
            println!(
                "Active mode: {} (switch with: panedeck mode <primary|split|secondary>)",
                palette.bold_amber(snap.active_mode.as_deref().unwrap_or("unknown"))
            );
        }
        return Ok(());
    };
    let canonical = match normalize_mode_id(raw) {
        Ok(id) => id.to_string(),
        Err(err) => {
            if !matches!(client.mode(), TransportMode::Daemon { .. })
                && resolve_direct_mode_config(raw.trim()).input_vcp.is_some()
            {
                raw.trim().to_string()
            } else {
                return Err(err);
            }
        }
    };
    if dry_run {
        let preview = json!({
            "ok": true,
            "dryRun": true,
            "mode": canonical,
            "sync": sync,
            "transport": client.mode().label(),
        });
        if json_out {
            emit_json(&preview);
        } else {
            println!("[dry-run] Would switch mode to {canonical} (sync={sync:?})");
        }
        return Ok(());
    }
    let res = client.switch_mode(&canonical, sync)?;
    if json_out {
        emit_json(&res);
    } else if let Some(msg) = res.get("message").and_then(|v| v.as_str()) {
        println!("{} {msg}", palette.emerald("✓"));
    } else {
        println!(
            "{} Mode switched to {}",
            palette.emerald("✓"),
            palette.bold_amber(&canonical)
        );
    }
    Ok(())
}

pub fn cmd_open(client: &PaneDeckClient, json_out: bool) -> Result<(), String> {
    let base_url = client
        .base_url()
        .map(ToString::to_string)
        .unwrap_or_else(|| resolve_base_url(None));
    let public_url = resolve_public_url_for(&base_url, client.is_explicit_url());
    let pair = client.create_pair_code()?;
    let formatted = pair
        .get("formatted")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "missing_pair_code_in_response".to_string())?;
    let ttl = pair.get("ttlSeconds").and_then(|v| v.as_u64()).unwrap_or(180);
    let url = format!("{public_url}/#pair={}", http::percent_encode(formatted));

    if json_out {
        emit_json(&json!({
            "ok": true,
            "url": url,
            "formatted": formatted,
            "ttlSeconds": ttl,
        }));
        return Ok(());
    }

    println!("Opening {public_url} with a single-use pairing session ({ttl}s)...");
    open_url_in_browser(&url)?;
    Ok(())
}

pub fn cmd_demo(extra: &[String]) -> Result<(), String> {
    let root = find_workspace_root().ok_or_else(|| {
        "Unable to locate PaneDeck backend workspace or standalone bundle for `panedeck demo`; set PANEDECK_ROOT.".to_string()
    })?;
    let status = if let Some(server_bin) = find_standalone_server_bin(&root) {
        Command::new(server_bin)
            .arg("--demo")
            .args(extra)
            .current_dir(&root)
            .status()
            .map_err(|e| format!("failed_to_launch_standalone_demo: {e}"))?
    } else {
        let entry = root.join("backend").join("src").join("index.ts");
        Command::new("bun")
            .arg("run")
            .arg(entry)
            .arg("--demo")
            .args(extra)
            .current_dir(&root)
            .status()
            .map_err(|e| format!("failed_to_launch_bun_demo: {e}"))?
    };
    if status.success() {
        Ok(())
    } else {
        Err(format!("demo_exited_with_{:?}", status.code()))
    }
}

pub fn validate_browser_url(url: &str) -> Result<(), String> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err("browser_url_must_use_http_or_https".to_string());
    }
    let bytes = trimmed.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b <= 0x20
            || b == 0x7F
            || matches!(b, b'&' | b'|' | b'^' | b'<' | b'>' | b'"' | b'\'' | b'`' | b';')
        {
            return Err("browser_url_contains_disallowed_characters".to_string());
        }
        // Allow RFC 3986 `%XX` percent escapes, reject bare `%` / `%VAR%` Windows cmd expansion.
        if b == b'%'
            && !(i + 2 < bytes.len()
                && bytes[i + 1].is_ascii_hexdigit()
                && bytes[i + 2].is_ascii_hexdigit())
        {
            return Err("browser_url_contains_disallowed_characters".to_string());
        }
    }
    Ok(())
}

fn open_url_in_browser(url: &str) -> Result<(), String> {
    validate_browser_url(url)?;
    #[cfg(target_os = "macos")]
    let ok = Command::new("open").arg(url).status().map(|s| s.success()).unwrap_or(false);
    #[cfg(target_os = "linux")]
    let ok = Command::new("xdg-open").arg(url).status().map(|s| s.success()).unwrap_or(false);
    #[cfg(target_os = "windows")]
    let ok = Command::new("cmd.exe")
        .args(["/c", "start", "", &url.replace('%', "^%")])
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    let ok = false;
    if !ok {
        println!("Open: {url}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_browser_urls_against_shell_metacharacters() {
        assert!(validate_browser_url("http://127.0.0.1:3190/#pair=ABCD-EFGH-JKLM").is_ok());
        assert!(validate_browser_url("https://panedeck.example/path%20ok/#pair=AB%2DCD").is_ok());
        assert!(validate_browser_url("javascript:alert(1)").is_err());
        assert!(validate_browser_url("http://127.0.0.1:3190/#pair=A&calc.exe").is_err());
        assert!(validate_browser_url("http://127.0.0.1:3190/#pair=A%PATH%").is_err());
        assert!(validate_browser_url("http://127.0.0.1:3190/\r\nfoo").is_err());
    }
}
