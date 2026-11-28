pub mod http;
pub mod mdns;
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
    let _pair_mode = args.iter().any(|a| a == "--pair");
    let token = arg_value(args, "--token")
        .or_else(|| env::var("PANEDECK_RELAY_TOKEN").ok())
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(pair::generate_pairing_token);
    let no_mdns = args.iter().any(|a| a == "--no-mdns");
    let instance_name = arg_value(args, "--name")
        .unwrap_or_else(|| format!("panedeck-peer-{}", env::consts::OS));

    if !no_mdns {
        mdns::spawn_mdns_responder(instance_name.clone(), port, env::consts::OS.to_string());
    }

    println!(
        r#"{{"ok":true,"service":"panedeck-peer-relay","version":{},"bind":{},"port":{},"mdns":{},"pairingToken":{}}}"#,
        json_escape(env!("CARGO_PKG_VERSION")),
        json_escape(&bind),
        port,
        !no_mdns,
        json_escape(&token),
    );

    if sim {
        let mut bus = SimBus::new();
        http::serve_http(&bind, port, token, move |cmd| bus.dispatch(cmd))
    } else {
        http::serve_http(&bind, port, token, dispatch_native)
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
            format!(
                r#"{{"name":{},"host":{},"port":{},"url":{},"os":{}}}"#,
                json_escape(&p.name),
                json_escape(&p.host),
                p.port,
                json_escape(&p.url),
                json_escape(&p.os)
            )
        })
        .collect();
    format!(r#"{{"ok":true,"peers":[{}]}}"#, items.join(","))
}
