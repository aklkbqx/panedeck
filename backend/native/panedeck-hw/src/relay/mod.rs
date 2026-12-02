mod handlers;
pub mod http;
pub mod mdns;
mod mdns_wire;
pub mod pair;

use std::env;

use crate::{dispatch_native, json_escape, SimBus};

fn arg_value(args: &[String], flag: &str) -> Option<String> {
    args.windows(2)
        .find(|w| w[0] == flag)
        .map(|w| w[1].clone())
}

pub fn run_relay_cli(args: &[String], sim: bool) -> i32 {
    let port = arg_value(args, "--port")
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(3850);
    let bind = arg_value(args, "--bind").unwrap_or_else(|| "0.0.0.0".to_string());
    let pair_mode = args.iter().any(|a| a == "--pair");
    let cli_token = arg_value(args, "--token").filter(|t| !t.trim().is_empty());
    if cli_token.is_some() {
        eprintln!("Warning: --token exposes secrets in process listings; prefer PANEDECK_RELAY_TOKEN env var.");
    }
    let explicit_token = cli_token
        .or_else(|| env::var("PANEDECK_RELAY_TOKEN").ok())
        .filter(|t| !t.trim().is_empty());
    let token_generated = explicit_token.is_none();
    let token = explicit_token.unwrap_or_else(pair::generate_pairing_token);
    let no_mdns = args.iter().any(|a| a == "--no-mdns");
    let wol_only = args.iter().any(|a| a == "--wol-only");
    let allow_power = args.iter().any(|a| a == "--allow-power");
    let adv_mac = arg_value(args, "--mac");
    let adv_bcast = arg_value(args, "--bcast");
    let instance_name = arg_value(args, "--name")
        .unwrap_or_else(|| format!("panedeck-peer-{}", env::consts::OS));

    if !no_mdns && !wol_only {
        mdns::spawn_mdns_responder_with_wol(
            instance_name.clone(),
            port,
            env::consts::OS.to_string(),
            adv_mac,
            adv_bcast,
        );
    }

    if pair_mode && token_generated {
        eprintln!("Generated ephemeral relay pairing code (interactive --pair mode only): {token}");
        println!(
            r#"{{"ok":true,"service":"panedeck-peer-relay","version":{},"bind":{},"port":{},"mdns":{},"wolOnly":{},"allowPower":{},"tokenConfigured":true,"ephemeralPairing":true}}"#,
            json_escape(env!("CARGO_PKG_VERSION")),
            json_escape(&bind),
            port,
            !no_mdns && !wol_only,
            wol_only,
            allow_power,
        );
    } else {
        println!(
            r#"{{"ok":true,"service":"panedeck-peer-relay","version":{},"bind":{},"port":{},"mdns":{},"wolOnly":{},"allowPower":{},"tokenConfigured":true}}"#,
            json_escape(env!("CARGO_PKG_VERSION")),
            json_escape(&bind),
            port,
            !no_mdns && !wol_only,
            wol_only,
            allow_power,
        );
    }

    let policy = http::RelayPolicy {
        wol_only,
        allow_power: allow_power && !wol_only,
    };

    if sim {
        let mut bus = SimBus::new();
        http::serve_http_with_policy(&bind, port, token, policy, move |cmd| bus.dispatch(cmd))
    } else {
        http::serve_http_with_policy(&bind, port, token, policy, dispatch_native)
    }
}

pub fn run_discover_cli(args: &[String]) -> String {
    let timeout_ms = arg_value(args, "--timeout-ms")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(800);
    let peers = mdns::discover_peers(timeout_ms);
    let items: Vec<String> = peers
        .iter()
        .map(|p| {
            let mut extra = String::new();
            if let Some(m) = &p.mac {
                extra.push_str(&format!(r#","mac":{}"#, json_escape(m)));
            }
            if let Some(b) = &p.broadcast_ip {
                extra.push_str(&format!(r#","broadcastIp":{}"#, json_escape(b)));
            }
            format!(
                r#"{{"name":{},"host":{},"port":{},"url":{},"os":{}{}}}"#,
                json_escape(&p.name),
                json_escape(&p.host),
                p.port,
                json_escape(&p.url),
                json_escape(&p.os),
                extra
            )
        })
        .collect();
    format!(r#"{{"ok":true,"peers":[{}]}}"#, items.join(","))
}
