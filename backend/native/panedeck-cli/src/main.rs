mod cli;
mod commands;
mod config;
mod help;
mod http;
mod transport;
mod tui;
mod ui;

use clap::Parser;
use serde_json::json;
use std::io::IsTerminal;

use crate::cli::{Cli, Commands, ConfigAction, VcpAction};
use crate::config::{has_explicit_url, load_token, resolve_base_url};
use crate::help::render_fleet_help;
use crate::transport::PaneDeckClient;
use crate::ui::theme::{color_enabled, StylePalette};

fn needs_daemon_probe(cmd: Option<&Commands>) -> bool {
    !matches!(
        cmd,
        Some(
            Commands::Udev
                | Commands::Completion { .. }
                | Commands::Service { .. }
                | Commands::Demo { .. }
                | Commands::Relay { .. }
                | Commands::Config {
                    action: Some(ConfigAction::Path)
                }
                | Commands::Vcp {
                    action: VcpAction::Blocklist
                }
        )
    )
}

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
    let explicit_url = has_explicit_url(cli.global.url.as_deref());
    let base_url = resolve_base_url(cli.global.url.as_deref());
    let token = load_token(cli.global.token.as_deref());
    let sim = cli.global.sim
        || std::env::var("PANEDECK_HW_SIM")
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);
    let force_direct = cli.global.direct || !needs_daemon_probe(cli.command.as_ref());
    let client = PaneDeckClient::connect_with_options(
        base_url,
        explicit_url,
        token,
        force_direct,
        sim,
    );

    let res = match cli.command {
        Some(Commands::Tui) => tui::run_tui(&client, cli.global.no_color),
        Some(cmd) => commands::dispatch_command(cmd, &client, cli.global.json, &palette),
        None => {
            if !cli.global.json
                && std::io::stdin().is_terminal()
                && std::io::stdout().is_terminal()
            {
                tui::run_tui(&client, cli.global.no_color)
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
