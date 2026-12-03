use serde_json::json;

use crate::cli::VcpAction;
use crate::commands::emit_json;
use crate::transport::{PaneDeckClient, TransportMode};
use crate::ui::table::{gauge, status_pill, Table};
use crate::ui::theme::{format_input_value, StylePalette};

pub fn parse_input_alias(raw: &str) -> Result<u16, String> {
    let lower = raw.trim().to_ascii_lowercase();
    let aliased = match lower.as_str() {
        "vga" | "vga1" => Some(1),
        "dvi" | "dvi1" => Some(3),
        "dp" | "dp1" | "displayport" => Some(15),
        "usbc" | "usb-c" | "minidp" | "dp2" | "thunderbolt" | "tb" => Some(16),
        "hdmi" | "hdmi1" => Some(17),
        "hdmi2" => Some(18),
        _ => None,
    };
    if let Some(code) = aliased {
        return Ok(code);
    }
    panedeck_hw::parse_vcp_u16(raw)
        .ok_or_else(|| format!("invalid_input: {raw} (use dp | usbc | hdmi1 | hdmi2 | 0x0F)"))
}

pub fn resolve_relative_brightness_bounded(
    raw: &str,
    current: u16,
    max_val: u16,
) -> Result<u16, String> {
    let cap = max_val.max(1) as i32;
    let trimmed = raw.trim();
    if let Some(delta_str) = trimmed.strip_prefix('+') {
        let delta = delta_str
            .parse::<i32>()
            .map_err(|_| format!("invalid_brightness_delta: {trimmed}"))?;
        return Ok((current as i32 + delta).clamp(0, cap) as u16);
    }
    if let Some(delta_str) = trimmed.strip_prefix('-') {
        let delta = delta_str
            .parse::<i32>()
            .map_err(|_| format!("invalid_brightness_delta: {trimmed}"))?;
        return Ok((current as i32 - delta).clamp(0, cap) as u16);
    }
    let val = trimmed
        .parse::<i32>()
        .map_err(|_| format!("invalid_brightness: {trimmed}"))?;
    Ok(val.clamp(0, cap) as u16)
}

#[cfg(test)]
pub fn resolve_relative_brightness(raw: &str, current: u16) -> Result<u16, String> {
    resolve_relative_brightness_bounded(raw, current, 100)
}

pub fn cmd_displays(
    client: &PaneDeckClient,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let displays = client.list_displays()?;
    if json_out {
        emit_json(&json!({ "ok": true, "displays": displays }));
        return Ok(());
    }
    if displays.is_empty() {
        println!("No displays detected.");
        return Ok(());
    }
    let mut tbl = Table::new(&["Idx", "ID", "Name", "EDID", "Resolution", "Aspect", "DDC", "Transport"]);
    for d in &displays {
        let res = match (d.pixel_width, d.pixel_height, d.refresh_hz) {
            (Some(w), Some(h), Some(hz)) => format!("{w}×{h}@{hz}Hz"),
            (Some(w), Some(h), None) => format!("{w}×{h}"),
            _ => "-".to_string(),
        };
        let edid = match (&d.edid_pnp, &d.model_hex) {
            (Some(pnp), Some(m)) => format!("{pnp} {m}"),
            (Some(pnp), None) => pnp.clone(),
            _ => "-".to_string(),
        };
        tbl.add_row(vec![
            d.service_index
                .map(|s| s.to_string())
                .unwrap_or_else(|| d.index.to_string()),
            d.id.clone(),
            d.name.clone(),
            edid,
            res,
            if d.aspect_ratio.is_empty() {
                "-".into()
            } else {
                d.aspect_ratio.clone()
            },
            status_pill(d.ddc_supported, "YES", "NO", palette),
            d.transport.clone(),
        ]);
    }
    println!("\n{}\n", tbl.render(palette));
    Ok(())
}

fn resolve_brightness_target(
    client: &PaneDeckClient,
    service: Option<usize>,
    display: Option<&str>,
    software: bool,
) -> (Option<usize>, Option<String>, bool) {
    if software {
        return (service, display.map(ToString::to_string), false);
    }
    let is_daemon = matches!(client.mode(), TransportMode::Daemon { .. });
    if let Ok(disps) = client.list_displays() {
        let matched = if let Some(did) = display {
            disps.iter().find(|d| d.id == did)
        } else if let Some(svc) = service {
            disps
                .iter()
                .find(|d| d.service_index == Some(svc) || d.index == svc)
        } else {
            disps
                .iter()
                .find(|d| !d.builtin && d.is_main)
                .or_else(|| disps.iter().find(|d| !d.builtin))
                .or_else(|| disps.first())
        };
        if let Some(d) = matched {
            // In Daemon mode, primary external display may have working Peer Relay DDC even if
            // local `/api/displays` reports software-gamma; attempt daemon DDC 0x10 with gamma fallback.
            let try_ddc = d.ddc_supported
                || (is_daemon && !d.builtin && display.is_none() && matches!(service, None | Some(0)));
            return (
                service.or(d.service_index),
                display.map(ToString::to_string).or_else(|| Some(d.id.clone())),
                try_ddc,
            );
        }
    }
    (service, display.map(ToString::to_string), true)
}

#[allow(clippy::too_many_arguments)]
pub fn cmd_brightness(
    client: &PaneDeckClient,
    value: Option<&str>,
    service: Option<usize>,
    display: Option<&str>,
    all_displays: bool,
    software: bool,
    dry_run: bool,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let (eff_service, eff_display, ddc_supported) =
        resolve_brightness_target(client, service, display, software);

    if let Some(raw_val) = value {
        let trimmed = raw_val.trim();
        let (target, max_val) = if trimmed.starts_with('+') || trimmed.starts_with('-') {
            let (cur, max_v, _) =
                client.get_brightness_with_max(eff_service, eff_display.as_deref(), ddc_supported)?;
            (resolve_relative_brightness_bounded(raw_val, cur, max_v)?, max_v)
        } else {
            let parsed_raw = trimmed
                .parse::<i32>()
                .map_err(|_| format!("invalid_brightness: {trimmed}"))?;
            let max_v = if ddc_supported && parsed_raw > 100 {
                client
                    .get_brightness_with_max(eff_service, eff_display.as_deref(), true)
                    .map(|(_, m, _)| m)
                    .unwrap_or(u16::MAX)
            } else {
                100
            };
            (resolve_relative_brightness_bounded(raw_val, 50, max_v)?, max_v)
        };

        if dry_run {
            let preview = json!({
                "ok": true, "dryRun": true, "brightness": target, "max": max_val,
                "service": eff_service, "displayId": eff_display,
                "software": software || !ddc_supported, "allDisplays": all_displays,
            });
            if json_out {
                emit_json(&preview);
            } else {
                let via = if software || !ddc_supported { "software-gamma" } else { "ddc" };
                println!("[dry-run] Would set brightness to {target}/{max_val} ({via})");
            }
            return Ok(());
        }

        let via = client.set_brightness_auto(target, eff_service, eff_display.as_deref(), ddc_supported, all_displays)?;
        if json_out {
            emit_json(&json!({
                "ok": true, "brightness": target, "max": max_val, "transport": via,
                "service": eff_service, "displayId": eff_display, "allDisplays": all_displays,
            }));
        } else {
            println!("{} Brightness: {}  {}", palette.emerald("✓"), gauge(target, max_val.max(1), 18, palette), palette.muted(&format!("({via})")));
        }
        return Ok(());
    }

    let (cur, max_val, via) = client.get_brightness_with_max(eff_service, eff_display.as_deref(), ddc_supported)?;
    if json_out {
        emit_json(&json!({ "ok": true, "current": cur, "max": max_val, "transport": via, "displayId": eff_display }));
    } else {
        println!("  {} {}  {}", palette.muted("Brightness:"), gauge(cur, max_val.max(1), 18, palette), palette.muted(&format!("({via})")));
    }
    Ok(())
}

pub fn cmd_input(
    client: &PaneDeckClient,
    target: Option<&str>,
    service: Option<usize>,
    dry_run: bool,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    if let Some(raw) = target {
        let val = parse_input_alias(raw)?;
        if dry_run {
            let preview = json!({
                "ok": true,
                "dryRun": true,
                "code": "0x60",
                "value": val,
                "label": format_input_value(val),
            });
            if json_out {
                emit_json(&preview);
            } else {
                println!("[dry-run] Would switch input (0x60) to {}", format_input_value(val));
            }
            return Ok(());
        }
        let res = client.set_vcp(0x60, val, service, false)?;
        if json_out {
            emit_json(&res);
        } else {
            println!(
                "{} Input switched to {}",
                palette.emerald("✓"),
                palette.sky(&format_input_value(val))
            );
        }
        return Ok(());
    }

    let res = client.get_vcp(0x60, service)?;
    if json_out {
        emit_json(&res);
    } else {
        let cur = res.get("current").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
        println!("  {} {}", palette.muted("Current Input:"), palette.sky(&format_input_value(cur)));
    }
    Ok(())
}

pub fn cmd_vcp(
    client: &PaneDeckClient,
    action: VcpAction,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    match action {
        VcpAction::Blocklist => {
            let codes: Vec<String> = panedeck_hw::HARD_BLOCKED_VCP
                .iter()
                .map(|c| panedeck_hw::hex_byte(*c))
                .collect();
            if json_out {
                emit_json(&json!({ "ok": true, "hardBlocklist": codes }));
            } else {
                println!(
                    "Unconditionally blocked factory-reset VCP codes: {}",
                    palette.crimson(&codes.join(", "))
                );
            }
            Ok(())
        }
        VcpAction::Get { code, service } => {
            let parsed = panedeck_hw::parse_vcp_code(&code)
                .ok_or_else(|| format!("invalid_vcp_code: {code}"))?;
            let res = client.get_vcp(parsed, service)?;
            if json_out {
                emit_json(&res);
            } else {
                let cur = res.get("current").and_then(|v| v.as_u64()).unwrap_or(0);
                let max = res.get("max").and_then(|v| v.as_u64()).unwrap_or(0);
                println!(
                    "  VCP {} = {} (max {})",
                    palette.amber(&panedeck_hw::hex_byte(parsed)),
                    palette.bold(&cur.to_string()),
                    max
                );
            }
            Ok(())
        }
        VcpAction::Set {
            code,
            value,
            service,
            dry_run,
        } => {
            let parsed_code = panedeck_hw::parse_vcp_code(&code)
                .ok_or_else(|| format!("invalid_vcp_code: {code}"))?;
            if panedeck_hw::is_hard_blocked(parsed_code) {
                return Err(format!(
                    "blocked_factory_reset_vcp: {} is unconditionally blocked",
                    panedeck_hw::hex_byte(parsed_code)
                ));
            }
            let parsed_val = panedeck_hw::parse_vcp_u16(&value)
                .ok_or_else(|| format!("invalid_vcp_value: {value}"))?;
            if dry_run {
                let preview = json!({
                    "ok": true,
                    "dryRun": true,
                    "code": panedeck_hw::hex_byte(parsed_code),
                    "value": parsed_val,
                    "service": service,
                });
                if json_out {
                    emit_json(&preview);
                } else {
                    println!(
                        "[dry-run] Would write VCP {} = {parsed_val}",
                        panedeck_hw::hex_byte(parsed_code)
                    );
                }
                return Ok(());
            }
            let res = client.set_vcp(parsed_code, parsed_val, service, false)?;
            if json_out {
                emit_json(&res);
            } else {
                println!(
                    "{} Wrote VCP {} = {parsed_val}",
                    palette.emerald("✓"),
                    palette.amber(&panedeck_hw::hex_byte(parsed_code))
                );
            }
            Ok(())
        }
        VcpAction::Snapshot { service } => {
            let map = client.vcp_snapshot(service)?;
            if json_out {
                emit_json(&json!({ "ok": true, "readOnly": true, "values": map }));
                return Ok(());
            }
            if map.is_empty() {
                println!("No readable VCP registers returned.");
                return Ok(());
            }
            let mut tbl = Table::new(&["Code", "Current", "Max", "Decoded"]);
            for (code, reading) in &map {
                let decoded = if code.eq_ignore_ascii_case("0x60") {
                    format_input_value(reading.current)
                } else {
                    "-".to_string()
                };
                tbl.add_row(vec![
                    palette.amber(code),
                    reading.current.to_string(),
                    reading.max.to_string(),
                    decoded,
                ]);
            }
            println!("\n{}\n", tbl.render(palette));
            Ok(())
        }
        VcpAction::Caps { service } => {
            let caps = client.vcp_caps(service)?;
            let parsed: Vec<String> = panedeck_hw::parse_mccs_vcp_list(&caps)
                .into_iter()
                .map(panedeck_hw::hex_byte)
                .collect();
            if json_out {
                emit_json(&json!({ "ok": true, "capabilities": caps, "safeVcpCodes": parsed }));
            } else {
                println!("  MCCS Raw: {}", caps);
                println!("  Safe VCP: {}", palette.amber(&parsed.join(", ")));
            }
            Ok(())
        }
    }
}

pub fn cmd_mirror(
    client: &PaneDeckClient,
    dry_run: bool,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    if dry_run {
        let preview = json!({ "ok": true, "dryRun": true, "action": "display.mirror" });
        if json_out {
            emit_json(&preview);
        } else {
            println!("[dry-run] Would run macOS mirror / Ghost Extended Desktop repair.");
        }
        return Ok(());
    }
    let res = client.mirror_repair()?;
    if json_out {
        emit_json(&res);
    } else {
        println!("{} Display mirror repair complete.", palette.emerald("✓"));
    }
    Ok(())
}

pub fn cmd_profiles(
    client: &PaneDeckClient,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    let (profiles, matched) = client.fetch_profiles()?;
    if json_out {
        emit_json(&json!({
            "ok": true,
            "matched": matched,
            "profiles": profiles,
        }));
        return Ok(());
    }
    if let Some(m) = matched {
        if let Some(p) = m.profile {
            println!(
                "\n  {} {} (Tier {}, {}% — {})",
                palette.muted("Active Match:"),
                palette.bold_amber(&p.display_name),
                m.tier,
                m.confidence,
                m.match_reason
            );
        }
    }
    let mut tbl = Table::new(&["ID", "Monitor", "Vendor", "EDID", "Native", "Verified"]);
    for p in &profiles {
        tbl.add_row(vec![
            p.id.clone(),
            p.display_name.clone(),
            p.vendor.clone(),
            p.edid_pnp.clone(),
            format!("{}×{}", p.native_width, p.native_height),
            if p.verified {
                palette.emerald("VERIFIED")
            } else {
                palette.muted("STARTER")
            },
        ]);
    }
    println!("\n{}\n", tbl.render(palette));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_input_aliases_and_relative_brightness() {
        assert_eq!(parse_input_alias("dp").unwrap(), 15);
        assert_eq!(parse_input_alias("USB-C").unwrap(), 16);
        assert_eq!(parse_input_alias("hdmi1").unwrap(), 17);
        assert_eq!(parse_input_alias("0x12").unwrap(), 18);
        assert!(parse_input_alias("invalid_port").is_err());

        assert_eq!(resolve_relative_brightness("+15", 60).unwrap(), 75);
        assert_eq!(resolve_relative_brightness("-30", 20).unwrap(), 0);
        assert_eq!(resolve_relative_brightness("120", 50).unwrap(), 100);
        assert_eq!(resolve_relative_brightness_bounded("150", 50, 200).unwrap(), 150);
        assert_eq!(resolve_relative_brightness_bounded("+80", 150, 200).unwrap(), 200);
    }
}
