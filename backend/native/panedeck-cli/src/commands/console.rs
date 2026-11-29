use serde_json::{json, Value};
use std::process::Command;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use crate::commands::emit_json;
use crate::config::{find_workspace_root, resolve_base_url, resolve_public_url};
use crate::http::{self, SseMessage};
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
        println!(
            "  {}  {}  ({})  {}",
            palette.muted("Monitor   "),
            palette.bold(name),
            palette.muted(&format!("{res}{hz}")),
            status_pill(ddc_ok, "DDC Online", "DDC Silent", palette)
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
    let canonical = normalize_mode_id(raw)?;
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
    let res = client.switch_mode(canonical, sync)?;
    if json_out {
        emit_json(&res);
    } else {
        println!(
            "{} Mode switched to {}",
            palette.emerald("✓"),
            palette.bold_amber(canonical)
        );
    }
    Ok(())
}

pub fn cmd_open(client: &PaneDeckClient, json_out: bool) -> Result<(), String> {
    let base_url = client
        .base_url()
        .map(ToString::to_string)
        .unwrap_or_else(|| resolve_base_url(None));
    let public_url = resolve_public_url(&base_url);
    let pair = client.create_pair_code()?;
    let formatted = pair
        .get("formatted")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "missing_pair_code_in_response".to_string())?;
    let ttl = pair.get("ttlSeconds").and_then(|v| v.as_u64()).unwrap_or(180);
    let url = format!("{public_url}/#pair={}", encode_uri_component(formatted));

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
    open_url_in_browser(&url);
    Ok(())
}

pub fn cmd_demo(extra: &[String]) -> Result<(), String> {
    let root = find_workspace_root().ok_or_else(|| {
        "Unable to locate PaneDeck backend workspace for `panedeck demo`; run from the repository root or set PANEDECK_ROOT.".to_string()
    })?;
    let entry = root.join("backend").join("src").join("index.ts");
    let status = Command::new("bun")
        .arg("run")
        .arg(entry)
        .arg("--demo")
        .args(extra)
        .current_dir(&root)
        .status()
        .map_err(|e| format!("failed_to_launch_bun_demo: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("demo_exited_with_{:?}", status.code()))
    }
}

#[allow(clippy::too_many_arguments)]
pub fn cmd_logs(
    client: &PaneDeckClient,
    level: Option<&str>,
    category: Option<&str>,
    search: Option<&str>,
    limit: usize,
    follow: bool,
    clear: bool,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    if clear {
        let res = client.clear_logs()?;
        if json_out {
            emit_json(&res);
        } else {
            println!("{} Cleared PaneDeck event logs.", palette.emerald("✓"));
        }
        return Ok(());
    }

    let (entries, stats) = client.fetch_logs(level, category, search, limit)?;
    if json_out && !follow {
        emit_json(&json!({
            "ok": true,
            "entries": entries,
            "stats": stats,
        }));
        return Ok(());
    }

    let print_entry = |e: &crate::transport::LogEntry| {
        if json_out {
            if let Ok(line) = serde_json::to_string(e) {
                println!("{line}");
            }
            return;
        }
        let lvl = match e.level.as_str() {
            "error" => palette.crimson(&format!("{:<5}", e.level)),
            "warn" => palette.orange(&format!("{:<5}", e.level)),
            "debug" => palette.muted(&format!("{:<5}", e.level)),
            _ => palette.emerald(&format!("{:<5}", e.level)),
        };
        let ts_short = e.ts.get(11..19).unwrap_or(e.ts.as_str());
        let dur = e
            .duration_ms
            .map(|ms| format!(" ({ms}ms)"))
            .unwrap_or_default();
        println!(
            "  {}  {}  {:<11}  {}{}",
            palette.muted(ts_short),
            lvl,
            palette.sky(&e.category),
            e.message,
            palette.muted(&dur)
        );
    };

    for e in entries.iter().rev() {
        print_entry(e);
    }

    if !follow {
        return Ok(());
    }

    let base_url = client
        .base_url()
        .ok_or_else(|| "Live SSE log streaming requires a running PaneDeck daemon.".to_string())?
        .to_string();
    let token = client.token().map(ToString::to_string);
    let stop = Arc::new(AtomicBool::new(false));
    let rx = http::spawn_sse_listener(base_url, token, stop);

    while let Ok(msg) = rx.recv() {
        if let SseMessage::Event { event, data } = msg {
            if event == "log_entry" {
                if let Ok(val) = serde_json::from_str::<Value>(&data) {
                    if let Ok(entry) = serde_json::from_value::<crate::transport::LogEntry>(val) {
                        print_entry(&entry);
                        continue;
                    }
                }
            }
            if !json_out && event != "connected" {
                println!("  {} {} {}", palette.muted("sse"), palette.sky(&event), data);
            }
        }
    }
    Ok(())
}

pub fn encode_uri_component(raw: &str) -> String {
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

fn open_url_in_browser(url: &str) {
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(url).status();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = Command::new("xdg-open").arg(url).status();
    }
    #[cfg(target_os = "windows")]
    {
        let ok = Command::new("cmd.exe")
            .args(["/c", "start", "", url])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !ok {
            println!("Open: {url}");
        }
    }
}
