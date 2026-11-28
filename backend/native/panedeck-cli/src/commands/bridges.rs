use serde_json::json;

use crate::cli::{AudioAction, KvmAction, PeerAction};
use crate::commands::emit_json;
use crate::transport::PaneDeckClient;
use crate::ui::table::{status_pill, Table};
use crate::ui::theme::StylePalette;

pub fn cmd_usb(
    client: &PaneDeckClient,
    target: Option<&str>,
    dry_run: bool,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    if let Some(t) = target {
        if dry_run {
            let preview = json!({ "ok": true, "dryRun": true, "target": t });
            if json_out {
                emit_json(&preview);
            } else {
                println!("[dry-run] Would route USB hub to {t}");
            }
            return Ok(());
        }
        let res = client.route_usb(t)?;
        if json_out {
            emit_json(&res);
        } else {
            let moved = res.get("moved").and_then(|v| v.as_bool()).unwrap_or(false);
            if moved {
                println!("{} USB hub routed to {t}", palette.emerald("✓"));
            } else {
                println!("{} USB route completed (hub unchanged / OSD locked)", palette.orange("!"));
            }
        }
        return Ok(());
    }

    let snap = client.fetch_state(false, None)?;
    if json_out {
        emit_json(&json!({ "ok": true, "usbHub": snap.usb_hub }));
    } else {
        println!(
            "  {} {} ({} peripheral(s))",
            palette.muted("USB Hub:"),
            status_pill(snap.usb_hub.hub_attached_to_mac, "ATTACHED PRIMARY", "PEER / DETACHED", palette),
            snap.usb_hub.peripherals.len()
        );
    }
    Ok(())
}

pub fn cmd_kvm(
    client: &PaneDeckClient,
    action: KvmAction,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let (act, dry_run) = match action {
        KvmAction::Status => ("status", false),
        KvmAction::Start { dry_run } => ("start", dry_run),
        KvmAction::Stop { dry_run } => ("stop", dry_run),
        KvmAction::Swap { dry_run } => ("swap", dry_run),
    };
    if dry_run {
        let preview = json!({ "ok": true, "dryRun": true, "kvmAction": act });
        if json_out {
            emit_json(&preview);
        } else {
            println!("[dry-run] Would execute `kvm {act}`");
        }
        return Ok(());
    }
    let res = client.kvm_action(act)?;
    if json_out {
        emit_json(&res);
    } else {
        let k = res.get("kvm").unwrap_or(&res);
        let running = k.get("serverRunning").and_then(|v| v.as_bool()).unwrap_or(false);
        let layout = k.get("layout").and_then(|v| v.as_str()).unwrap_or("-");
        println!(
            "  {} {} (layout: {})",
            palette.muted("KVM:"),
            status_pill(running, "RUNNING", "STOPPED", palette),
            palette.amber(layout)
        );
    }
    Ok(())
}

pub fn cmd_audio(
    client: &PaneDeckClient,
    action: AudioAction,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    match action {
        AudioAction::Status => {
            let res = client.audio_action("status", None, false)?;
            if json_out {
                emit_json(&res);
            } else {
                let a = res.get("audio").unwrap_or(&res);
                let active = a.get("active").and_then(|v| v.as_bool()).unwrap_or(false);
                let dev = a.get("outputDevice").and_then(|v| v.as_str()).unwrap_or("-");
                println!(
                    "  {} {} (device: {dev})",
                    palette.muted("Audio:"),
                    status_pill(active, "ACTIVE", "IDLE", palette)
                );
            }
            Ok(())
        }
        AudioAction::Start { dry_run } => {
            if dry_run {
                if json_out {
                    emit_json(&json!({ "ok": true, "dryRun": true, "audioAction": "start" }));
                } else {
                    println!("[dry-run] Would start LAN audio bridge");
                }
                return Ok(());
            }
            let res = client.audio_action("start", None, false)?;
            if json_out {
                emit_json(&res);
            } else {
                println!("{} Audio bridge started.", palette.emerald("✓"));
            }
            Ok(())
        }
        AudioAction::Stop { dry_run } => {
            if dry_run {
                if json_out {
                    emit_json(&json!({ "ok": true, "dryRun": true, "audioAction": "stop" }));
                } else {
                    println!("[dry-run] Would stop LAN audio bridge");
                }
                return Ok(());
            }
            let res = client.audio_action("stop", None, false)?;
            if json_out {
                emit_json(&res);
            } else {
                println!("{} Audio bridge stopped.", palette.emerald("✓"));
            }
            Ok(())
        }
        AudioAction::Devices => {
            let res = client.audio_action("devices", None, false)?;
            if json_out {
                emit_json(&res);
            } else {
                let def = res.get("defaultOutput").and_then(|v| v.as_str()).unwrap_or("-");
                println!("  Default output: {}", palette.bold_amber(def));
                if let Some(arr) = res.get("outputs").and_then(|v| v.as_array()) {
                    for item in arr {
                        if let Some(name) = item.as_str() {
                            let marker = if name == def { "*" } else { " " };
                            println!("  {marker} {name}");
                        }
                    }
                }
            }
            Ok(())
        }
        AudioAction::Output {
            device,
            persist,
            dry_run,
        } => {
            if dry_run {
                if json_out {
                    emit_json(&json!({
                        "ok": true,
                        "dryRun": true,
                        "device": device,
                        "persist": persist,
                    }));
                } else {
                    println!("[dry-run] Would switch audio output to {device}");
                }
                return Ok(());
            }
            let res = client.audio_action("output", Some(&device), persist)?;
            if json_out {
                emit_json(&res);
            } else {
                println!("{} Switched OS audio output to {device}", palette.emerald("✓"));
            }
            Ok(())
        }
    }
}

pub fn cmd_wake(
    client: &PaneDeckClient,
    mac: Option<&str>,
    broadcast: &str,
    dry_run: bool,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    if dry_run {
        let preview = json!({
            "ok": true,
            "dryRun": true,
            "mac": mac,
            "broadcast": broadcast,
        });
        if json_out {
            emit_json(&preview);
        } else {
            println!("[dry-run] Would send Wake-on-LAN packet to {mac:?} via {broadcast}");
        }
        return Ok(());
    }
    let res = client.wake(mac, broadcast)?;
    if json_out {
        emit_json(&res);
    } else {
        println!(
            "{} Wake-on-LAN magic packet sent ({})",
            palette.emerald("✓"),
            res.get("via").and_then(|v| v.as_str()).unwrap_or("wol")
        );
    }
    Ok(())
}

pub fn cmd_peers(
    client: &PaneDeckClient,
    action: PeerAction,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    match action {
        PeerAction::Health => {
            let res = client.peer_health()?;
            if json_out {
                emit_json(&res);
            } else {
                let ph = res.get("peerHealth").unwrap_or(&res);
                let ok = ph.get("reachable").and_then(|v| v.as_bool()).unwrap_or(false);
                let url = ph.get("url").and_then(|v| v.as_str()).unwrap_or("-");
                println!(
                    "  {} {} ({url})",
                    palette.muted("Peer Relay:"),
                    status_pill(ok, "REACHABLE", "OFFLINE", palette)
                );
            }
            Ok(())
        }
        PeerAction::Discover { timeout_ms } => {
            let peers = client.discover_peers(timeout_ms)?;
            if json_out {
                emit_json(&json!({ "ok": true, "peers": peers }));
                return Ok(());
            }
            if peers.is_empty() {
                println!("No _panedeck-peer._tcp.local. relays discovered on LAN.");
                return Ok(());
            }
            let mut tbl = Table::new(&["Name", "OS", "Host", "Port", "URL"]);
            for p in &peers {
                tbl.add_row(vec![
                    p.name.clone(),
                    p.os.clone(),
                    p.host.clone(),
                    p.port.to_string(),
                    palette.sky(&p.url),
                ]);
            }
            println!("\n{}\n", tbl.render(palette));
            Ok(())
        }
        PeerAction::Pair {
            url,
            token,
            dry_run,
        } => {
            if dry_run {
                if json_out {
                    emit_json(&json!({ "ok": true, "dryRun": true, "url": url }));
                } else {
                    println!("[dry-run] Would pair peer relay {url}");
                }
                return Ok(());
            }
            let res = client.peer_pair(&url, token.as_deref())?;
            if json_out {
                emit_json(&res);
            } else {
                println!("{} Paired LAN peer relay {url}", palette.emerald("✓"));
            }
            Ok(())
        }
    }
}
