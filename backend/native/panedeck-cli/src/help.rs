use crate::ui::table::pad_visible;
use crate::ui::theme::StylePalette;

const CMD_COL_WIDTH: usize = 38;

pub fn render_fleet_help(show_all: bool, color: bool) -> String {
    let p = StylePalette { color };
    let v = env!("CARGO_PKG_VERSION");
    let mut out = String::new();
    out.push_str(&format!(
        "{} — universal display, PBP split, KVM & workstation console ({})\n\n",
        p.bold_amber("panedeck"),
        p.muted(&format!("v{v}"))
    ));

    let section = |title: &str, items: &[(&str, &str)], buf: &mut String| {
        buf.push_str(&format!("{}\n", p.bold(title)));
        for (cmd, desc) in items {
            // Pad raw command text BEFORE ANSI styling so columns stay aligned in colored output
            let padded_cmd = pad_visible(cmd, CMD_COL_WIDTH);
            buf.push_str(&format!("  {} {}\n", p.amber(&padded_cmd), desc));
        }
        buf.push('\n');
    };

    section(
        "Console & Modes",
        &[
            ("panedeck", "Open interactive Hardware Console TUI (Console/Hosts/VCP/Logs/Doctor)"),
            ("panedeck status [--full] [--json]", "Show display, DDC/SW-gamma, KVM, audio & peer summary"),
            ("panedeck mode [primary|split|secondary]", "Inspect or switch active display mode"),
            ("panedeck open", "Open PaneDeck Web UI with a one-time session link"),
            ("panedeck demo", "Launch ephemeral 2-monitor + PBP simulator server"),
            ("panedeck logs [-n 30] [-f]", "Inspect or stream console event logs over SSE"),
        ],
        &mut out,
    );

    section(
        "Displays & Hardware",
        &[
            ("panedeck displays [--json]", "List monitors with EDID PNP, resolution & DDC/SW transport"),
            ("panedeck brightness [0-100|+10|-10]", "Read or adjust DDC/CI or software-gamma brightness"),
            ("panedeck input [dp|usbc|hdmi1|hdmi2]", "Read or switch monitor video input (VCP 0x60)"),
            ("panedeck vcp <get|set|snapshot|caps>", "Safe VCP register inspector (0x04-0x0A, 0xB0 blocked)"),
            ("panedeck mirror", "Repair macOS mirror / ghost extended desktop"),
            ("panedeck profiles", "List CC0 monitor profiles and current match"),
        ],
        &mut out,
    );

    section(
        "KVM, Audio, Power & Remote",
        &[
            ("panedeck usb [primary|secondary]", "Inspect monitor USB hub or route upstream host"),
            ("panedeck kvm <status|start|stop|swap>", "Control Deskflow / Input Leap KVM & swap PBP sides"),
            ("panedeck audio <status|devices|output>", "Switch OS audio devices or LAN audio bridge"),
            ("panedeck wake [HOST_ID] [--wait]", "Wake host via WoL (multi-host FSM or direct --mac)"),
            ("panedeck power <HOST> <ACTION>", "Lock, sleep, reboot, or shutdown a configured host"),
            ("panedeck remote <status|sessions|..>", "Inspect remote readiness or kill active streams"),
            ("panedeck peers <health|discover|pair>", "Discover _panedeck-peer._tcp.local. mDNS relays"),
            ("panedeck relay [--port 3850]", "Start headless cross-OS LAN Peer Relay daemon"),
        ],
        &mut out,
    );

    let mut ctrl_items = vec![
        ("panedeck pair", "Generate scannable terminal QR + 60-bit pairing code"),
        ("panedeck ticket", "Issue one-time signed-in launch URL"),
        ("panedeck sessions / revoke-all", "Inspect or revoke active Web UI sessions"),
        ("panedeck doctor [--json]", "Verify daemon, panedeck-hw, displays, remote & OS hints"),
        ("panedeck service <install|status|..>", "Manage background user service (launchd/systemd/task)"),
        ("panedeck completion <bash|zsh|fish>", "Generate shell completion script"),
    ];
    if show_all {
        ctrl_items.extend_from_slice(&[
            ("panedeck tui", "Alias to open interactive Hardware Console TUI"),
            ("panedeck vcp blocklist", "Print factory-reset blocked VCP codes"),
            ("panedeck pin set <6-8 digits>", "Configure 6-8 digit fallback PIN"),
            ("panedeck rotate-token", "Rotate 256-bit web.token secret"),
            ("panedeck udev", "Print Linux /dev/i2c-*, hidraw & uinput udev rules"),
            ("panedeck config [path|show]", "Show resolved config paths or redacted JSON"),
        ]);
    }
    section("Control Plane & Setup", &ctrl_items, &mut out);

    if show_all {
        section(
            "Global Flags",
            &[
                ("--url <URL>", "Daemon URL (env: PANEDECK_URL / PANEDECK_LOCAL_URL)"),
                ("--token <TOKEN>", "Bearer token (env: PANEDECK_TOKEN / PANEDECK_WEB_TOKEN)"),
                ("--direct", "Bypass daemon HTTP and use in-process panedeck-hw"),
                ("--sim", "Run against built-in 2-monitor + PBP simulator"),
                ("--json", "Machine-readable JSON output"),
                ("--no-color", "Disable ANSI color escapes (honors NO_COLOR)"),
            ],
            &mut out,
        );
    } else {
        out.push_str(&format!(
            "{}\n",
            p.muted(
                "Run \"panedeck --help --all\" to see all commands & flags, or \"panedeck <command> --help\"."
            )
        ));
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ui::table::visible_width;

    #[test]
    fn help_output_contains_four_fleet_groups_and_all_flag() {
        let brief = render_fleet_help(false, false);
        assert!(brief.contains("Console & Modes"));
        assert!(brief.contains("Displays & Hardware"));
        assert!(brief.contains("KVM, Audio, Power & Remote"));
        assert!(brief.contains("Control Plane & Setup"));
        assert!(brief.contains("panedeck power"));
        assert!(brief.contains("panedeck remote"));
        assert!(brief.contains("--help --all"));

        let full = render_fleet_help(true, false);
        assert!(full.contains("Global Flags"));
        assert!(full.contains("rotate-token"));
        assert!(!full.contains('\x1b'));
    }

    #[test]
    fn colored_help_aligns_command_columns_identically_to_plain() {
        let plain = render_fleet_help(false, false);
        let colored = render_fleet_help(false, true);
        let plain_line = plain
            .lines()
            .find(|l| l.contains("panedeck doctor"))
            .expect("plain doctor line");
        let colored_line = colored
            .lines()
            .find(|l| l.contains("panedeck doctor"))
            .expect("colored doctor line");
        assert_eq!(visible_width(plain_line), visible_width(colored_line));
    }
}
