mod cli;
mod commands;
mod config;
mod http;
mod transport;
mod tui;
mod ui;

use clap::Parser;
use serde_json::json;
use std::io::IsTerminal;

use crate::cli::{render_fleet_help, Cli, Commands};
use crate::config::{load_token, resolve_base_url};
use crate::transport::PaneDeckClient;
use crate::ui::theme::{color_enabled, StylePalette};

fn wants_top_level_help(raw_args: &[String]) -> Option<bool> {
    let mut has_help = false;
    let mut show_all = false;
    let mut skip_next = false;
    for arg in raw_args.iter().skip(1) {
        if skip_next {
            skip_next = false;
            continue;
        }
        if matches!(arg.as_str(), "--url" | "--token") {
            skip_next = true;
            continue;
        }
        if arg == "-h" || arg == "--help" {
            has_help = true;
            continue;
        }
        if arg == "--all" {
            show_all = true;
            continue;
        }
        if !arg.starts_with('-') {
            return None;
        }
    }
    if has_help {
        Some(show_all)
    } else {
        None
    }
}

fn main() {
    let raw_args: Vec<String> = std::env::args().collect();
    let has_no_color = raw_args.iter().any(|a| a == "--no-color");
    if let Some(show_all) = wants_top_level_help(&raw_args) {
        println!("{}", render_fleet_help(show_all, color_enabled(has_no_color)));
        return;
    }

    let cli = Cli::parse();
    let palette = StylePalette::detect(cli.global.no_color);
    let base_url = resolve_base_url(cli.global.url.as_deref());
    let token = load_token(cli.global.token.as_deref());
    let sim = cli.global.sim
        || std::env::var("PANEDECK_HW_SIM")
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);
    let client = PaneDeckClient::connect(base_url, token, cli.global.direct, sim);

    let res = match cli.command {
        Some(Commands::Tui) => tui::run_tui(&client),
        Some(cmd) => commands::dispatch_command(cmd, &client, cli.global.json, &palette),
        None => {
            if !cli.global.json
                && std::io::stdin().is_terminal()
                && std::io::stdout().is_terminal()
            {
                tui::run_tui(&client)
            } else {
                commands::console::cmd_status(&client, None, false, cli.global.json, &palette)
            }
        }
    };

    if let Err(err) = res {
        if cli.global.json {
            println!("{}", json!({ "ok": false, "error": err }));
        } else {
            eprintln!("{} {err}", palette.crimson("error:"));
        }
        std::process::exit(1);
    }
}
