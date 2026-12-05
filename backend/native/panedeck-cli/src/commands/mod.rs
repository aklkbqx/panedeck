pub mod bridges;
pub mod console;
pub mod control;
pub mod doctor;
pub mod hardware;
pub mod logs;
pub mod remote;
pub mod service;

use crate::cli::Commands;
use crate::transport::PaneDeckClient;
use crate::ui::theme::StylePalette;

pub fn emit_json(val: &serde_json::Value) {
    println!(
        "{}",
        serde_json::to_string_pretty(val).unwrap_or_else(|_| val.to_string())
    );
}

pub fn dispatch_command(
    cmd: Commands,
    client: &PaneDeckClient,
    json: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    match cmd {
        Commands::Tui => Ok(()),
        Commands::Status { service, full } => console::cmd_status(client, service, full, json, palette),
        Commands::Mode {
            target,
            sync,
            dry_run,
        } => console::cmd_mode(client, target.as_deref(), sync, dry_run, json, palette),
        Commands::Open => console::cmd_open(client, json),
        Commands::Demo { extra } => console::cmd_demo(&extra),
        Commands::Logs {
            level,
            category,
            search,
            limit,
            follow,
            clear,
        } => logs::cmd_logs(
            client,
            level.as_deref(),
            category.as_deref(),
            search.as_deref(),
            limit,
            follow,
            clear,
            json,
            palette,
        ),
        Commands::Displays => hardware::cmd_displays(client, json, palette),
        Commands::Brightness {
            value,
            service,
            display,
            all_displays,
            software,
            dry_run,
        } => hardware::cmd_brightness(
            client,
            value.as_deref(),
            service,
            display.as_deref(),
            all_displays,
            software,
            dry_run,
            json,
            palette,
        ),
        Commands::Input {
            target,
            service,
            dry_run,
        } => hardware::cmd_input(client, target.as_deref(), service, dry_run, json, palette),
        Commands::Vcp { action } => hardware::cmd_vcp(client, action, json, palette),
        Commands::Mirror { dry_run } => hardware::cmd_mirror(client, dry_run, json, palette),
        Commands::Profiles => hardware::cmd_profiles(client, json, palette),
        Commands::Usb { target, dry_run } => {
            bridges::cmd_usb(client, target.as_deref(), dry_run, json, palette)
        }
        Commands::Kvm { action } => bridges::cmd_kvm(client, action, json, palette),
        Commands::Audio { action } => bridges::cmd_audio(client, action, json, palette),
        Commands::Wake {
            host_id,
            mac,
            broadcast,
            port,
            burst,
            wait,
            await_remote,
            timeout_ms,
            cancel,
            dry_run,
        } => remote::cmd_wake(
            client,
            host_id.as_deref(),
            mac.as_deref(),
            broadcast.as_deref(),
            port,
            burst,
            wait,
            await_remote,
            timeout_ms,
            cancel,
            dry_run,
            json,
            palette,
        ),
        Commands::Power {
            host_id,
            action,
            confirm,
            delay_sec,
            dry_run,
        } => remote::cmd_power(
            client,
            remote::PowerCommandOpts {
                host_id: &host_id,
                action,
                confirm,
                delay_sec,
                dry_run,
                json_out: json,
                palette,
            },
        ),
        Commands::Remote { action } => remote::cmd_remote(client, action, json, palette),
        Commands::Peers { action } => bridges::cmd_peers(client, action, json, palette),
        Commands::Relay { args } => {
            let sim = matches!(client.mode(), crate::transport::TransportMode::Sim);
            let code = panedeck_hw::relay::run_relay_cli(&args, sim);
            if code != 0 {
                Err(format!("relay_exited_with_{code}"))
            } else {
                Ok(())
            }
        }
        Commands::Pair => control::cmd_pair(client, json, palette),
        Commands::Ticket => control::cmd_ticket(client, json),
        Commands::Pin { action } => control::cmd_pin(client, action, json, palette),
        Commands::Sessions => control::cmd_sessions(client, json, palette),
        Commands::RevokeAll => control::cmd_revoke_all(client, json, palette),
        Commands::RotateToken => control::cmd_rotate_token(client, json, palette),
        Commands::Doctor => doctor::cmd_doctor(client, json, palette),
        Commands::Service { action, dry_run } => {
            service::cmd_service(action, dry_run, json, palette)
        }
        Commands::Udev => service::cmd_udev(json),
        Commands::Completion { shell } => service::cmd_completion(shell),
        Commands::Config { action } => control::cmd_config(client, action, json),
    }
}
