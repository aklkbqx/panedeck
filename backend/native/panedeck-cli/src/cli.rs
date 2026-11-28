use clap::{Args, Parser, Subcommand};
use clap_complete::Shell;

#[derive(Debug, Clone, Args)]
pub struct GlobalOpts {
    #[arg(long, global = true, env = "PANEDECK_LOCAL_URL", help = "PaneDeck daemon base URL")]
    pub url: Option<String>,

    #[arg(long, global = true, env = "PANEDECK_WEB_TOKEN", help = "Bearer web token for step-up / auth endpoints")]
    pub token: Option<String>,

    #[arg(long, global = true, help = "Bypass daemon HTTP and talk directly to native hardware")]
    pub direct: bool,

    #[arg(long, global = true, help = "Use simulated 2-monitor + PBP bus (also PANEDECK_HW_SIM=1)")]
    pub sim: bool,

    #[arg(long, global = true, help = "Output machine-readable JSON")]
    pub json: bool,

    #[arg(long, global = true, help = "Disable ANSI color output")]
    pub no_color: bool,

    #[arg(long, global = true, help = "Show every command and alias in help output")]
    pub all: bool,
}

#[derive(Debug, Parser)]
#[command(
    name = "panedeck",
    version = env!("CARGO_PKG_VERSION"),
    about = "Universal display, PBP split, cross-screen KVM & workstation console",
    disable_help_subcommand = true
)]
pub struct Cli {
    #[command(flatten)]
    pub global: GlobalOpts,

    #[command(subcommand)]
    pub command: Option<Commands>,
}

#[derive(Debug, Subcommand)]
pub enum Commands {
    /// Open interactive 2-pane Dashboard TUI
    Tui,
    /// Show system, display, DDC, KVM, audio & peer telemetry
    Status {
        #[arg(short, long, help = "Target DDC service index (0-7)")]
        service: Option<usize>,
        #[arg(long, help = "Poll full extended VCP register set")]
        full: bool,
    },
    /// Show or switch active display mode (primary | split | secondary)
    Mode {
        #[arg(value_name = "MODE", help = "primary | split | secondary")]
        target: Option<String>,
        #[arg(long, help = "Sync KVM & audio bridges after mode switch")]
        sync: Option<bool>,
        #[arg(long, help = "Preview action without applying hardware writes")]
        dry_run: bool,
    },
    /// Open PaneDeck signed in with a one-time session link
    Open,
    /// Launch isolated 2-monitor + PBP simulator server (requires repo/bundle backend)
    Demo {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        extra: Vec<String>,
    },
    /// View or stream live console event logs
    Logs {
        #[arg(short, long, help = "Filter by level: debug | info | warn | error")]
        level: Option<String>,
        #[arg(short, long, help = "Filter by category: mode | ddc | usb | kvm | audio | relay | http | system")]
        category: Option<String>,
        #[arg(short = 'q', long, help = "Search substring in log messages")]
        search: Option<String>,
        #[arg(short = 'n', long, default_value_t = 30, help = "Number of entries to show")]
        limit: usize,
        #[arg(short, long, help = "Stream live logs over SSE")]
        follow: bool,
        #[arg(long, help = "Clear buffered logs (requires bearer token / step-up)")]
        clear: bool,
    },
    /// List connected monitors with EDID PNP, resolution & DDC transport
    Displays,
    /// Read or set monitor brightness (0-100, +10, -10)
    Brightness {
        #[arg(value_name = "VALUE", help = "Target brightness 0-100, or relative +10 / -10")]
        value: Option<String>,
        #[arg(short, long, help = "Target DDC service index")]
        service: Option<usize>,
        #[arg(long, help = "Target display ID for software gamma dimming")]
        display: Option<String>,
        #[arg(long, help = "Sync brightness across all attached displays")]
        all_displays: bool,
        #[arg(long, help = "Use OS gamma dimming instead of hardware DDC/CI")]
        software: bool,
        #[arg(long, help = "Preview action without applying writes")]
        dry_run: bool,
    },
    /// Read or switch monitor video input (dp, usbc, hdmi1, hdmi2, 0x0F)
    Input {
        #[arg(value_name = "INPUT", help = "dp | usbc | hdmi1 | hdmi2 | dvi | vga | 0x0F")]
        target: Option<String>,
        #[arg(short, long, help = "Target DDC service index")]
        service: Option<usize>,
        #[arg(long, help = "Preview action without applying writes")]
        dry_run: bool,
    },
    /// Safe DDC/CI VCP inspector & register access (0x04-0x0A, 0xB0 blocked)
    Vcp {
        #[command(subcommand)]
        action: VcpAction,
    },
    /// Force macOS mirror / ghost extended desktop repair
    Mirror {
        #[arg(long, help = "Preview action without applying repair")]
        dry_run: bool,
    },
    /// List CC0 community monitor profiles & matched monitor profile
    Profiles,
    /// Inspect USB hub attachment or route monitor hub to primary/secondary host
    Usb {
        #[arg(value_name = "TARGET", help = "primary | secondary")]
        target: Option<String>,
        #[arg(long, help = "Preview action without switching USB")]
        dry_run: bool,
    },
    /// Control Deskflow / Input Leap cross-screen KVM bridge
    Kvm {
        #[command(subcommand)]
        action: KvmAction,
    },
    /// Inspect or control OS audio outputs & LAN audio bridge
    Audio {
        #[command(subcommand)]
        action: AudioAction,
    },
    /// Send Wake-on-LAN magic packet to peer workstation
    Wake {
        #[arg(long, help = "Target MAC address (aa:bb:cc:dd:ee:ff)")]
        mac: Option<String>,
        #[arg(long, default_value = "255.255.255.255", help = "UDP broadcast address")]
        broadcast: String,
        #[arg(long, help = "Preview WOL packet without transmitting")]
        dry_run: bool,
    },
    /// Inspect peer health, discover LAN mDNS relays, or pair a peer host
    Peers {
        #[command(subcommand)]
        action: PeerAction,
    },
    /// Start headless LAN Peer Relay daemon (in-process panedeck-hw relay)
    Relay {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
    /// Generate one-time 60-bit pairing code + scannable terminal QR
    Pair,
    /// Generate single-use launch ticket URL
    Ticket,
    /// Configure 6-8 digit fallback PIN
    Pin {
        #[command(subcommand)]
        action: PinAction,
    },
    /// List active signed-in browser sessions
    Sessions,
    /// Sign out and revoke every active web session immediately
    RevokeAll,
    /// Rotate 256-bit web.token secret
    RotateToken,
    /// Check native worker, daemon health, XDG config, profiles & permissions
    Doctor,
    /// Install, check, or remove background user service
    Service {
        #[command(subcommand)]
        action: Option<ServiceAction>,
        #[arg(long, global = true, help = "Preview generated service file without installing")]
        dry_run: bool,
    },
    /// Print Linux i2c/hidraw udev rules setup instructions
    Udev,
    /// Generate shell autocompletion script (bash | zsh | fish | powershell)
    Completion {
        #[arg(value_enum)]
        shell: Shell,
    },
    /// Inspect config paths or redacted configuration
    Config {
        #[command(subcommand)]
        action: Option<ConfigAction>,
    },
}

#[derive(Debug, Subcommand)]
pub enum VcpAction {
    /// Read a single VCP register (e.g. 0x10 or 0x60)
    Get {
        code: String,
        #[arg(short, long)]
        service: Option<usize>,
    },
    /// Write a VCP register (factory-reset codes unconditionally blocked)
    Set {
        code: String,
        value: String,
        #[arg(short, long)]
        service: Option<usize>,
        #[arg(long)]
        dry_run: bool,
    },
    /// Read-only Tier-1 safe VCP snapshot across standard monitor registers
    Snapshot {
        #[arg(short, long)]
        service: Option<usize>,
    },
    /// Query raw MCCS 0xF3 capabilities string
    Caps {
        #[arg(short, long)]
        service: Option<usize>,
    },
    /// Show kernel/IPC-enforced factory-reset VCP blocklist
    Blocklist,
}

#[derive(Debug, Subcommand)]
pub enum KvmAction {
    /// Show KVM daemon and peer link status
    Status,
    /// Start KVM server & connect peer
    Start {
        #[arg(long)]
        dry_run: bool,
    },
    /// Stop KVM server
    Stop {
        #[arg(long)]
        dry_run: bool,
    },
    /// Swap left/right PBP edges & Deskflow screen alignment
    Swap {
        #[arg(long)]
        dry_run: bool,
    },
}

#[derive(Debug, Subcommand)]
pub enum AudioAction {
    /// Show audio output / LAN bridge status
    Status,
    /// Start LAN audio bridge
    Start {
        #[arg(long)]
        dry_run: bool,
    },
    /// Stop LAN audio bridge
    Stop {
        #[arg(long)]
        dry_run: bool,
    },
    /// List native OS audio output & input devices
    Devices,
    /// Switch active OS audio output device
    Output {
        device: String,
        #[arg(long)]
        persist: bool,
        #[arg(long)]
        dry_run: bool,
    },
}

#[derive(Debug, Subcommand)]
pub enum PeerAction {
    /// Check configured LAN peer relay health
    Health,
    /// Discover _panedeck-peer._tcp.local. relays via mDNS
    Discover {
        #[arg(long, default_value_t = 800)]
        timeout_ms: u64,
    },
    /// Pair a peer relay URL + optional token
    Pair {
        url: String,
        #[arg(long)]
        token: Option<String>,
        #[arg(long)]
        dry_run: bool,
    },
}

#[derive(Debug, Subcommand)]
pub enum PinAction {
    /// Set 6-8 digit fallback PIN
    Set { pin: String },
}

#[derive(Debug, Subcommand)]
pub enum ServiceAction {
    /// Check installed user service status
    Status,
    /// Install & start user background service
    Install,
    /// Stop & remove user background service
    Uninstall,
}

#[derive(Debug, Subcommand)]
pub enum ConfigAction {
    /// Print resolved config, token, and workspace paths
    Path,
    /// Print current redacted configuration JSON
    Show,
}

pub fn render_fleet_help(show_all: bool, color: bool) -> String {
    let p = crate::ui::theme::StylePalette { color };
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
            buf.push_str(&format!("  {:<36} {}\n", p.amber(cmd), desc));
        }
        buf.push('\n');
    };

    section(
        "Console & Modes",
        &[
            ("panedeck", "Open interactive 2-pane Dashboard TUI"),
            ("panedeck status [--full] [--json]", "Show display, DDC, KVM, audio & peer summary"),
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
            ("panedeck displays [--json]", "List monitors with EDID PNP, resolution & DDC"),
            ("panedeck brightness [0-100|+10|-10]", "Read or adjust hardware DDC/CI or software brightness"),
            ("panedeck input [dp|usbc|hdmi1|hdmi2]", "Read or switch monitor video input (0x60)"),
            ("panedeck vcp <get|set|snapshot|caps>", "Safe VCP register inspector (0x04-0x0A, 0xB0 blocked)"),
            ("panedeck mirror", "Repair macOS mirror / ghost extended desktop"),
            ("panedeck profiles", "List CC0 monitor profiles and current match"),
        ],
        &mut out,
    );

    section(
        "KVM, Audio & Peers",
        &[
            ("panedeck usb [primary|secondary]", "Inspect monitor USB hub or route upstream host"),
            ("panedeck kvm <status|start|stop|swap>", "Control Deskflow / Input Leap KVM & swap PBP sides"),
            ("panedeck audio <status|devices|output>", "Switch OS audio devices or LAN audio bridge"),
            ("panedeck wake [--mac AA:BB:..]", "Wake secondary host via Wake-on-LAN"),
            ("panedeck peers <health|discover|pair>", "Discover _panedeck-peer._tcp.local. mDNS relays"),
            ("panedeck relay [--port 3850]", "Start headless cross-OS LAN Peer Relay daemon"),
        ],
        &mut out,
    );

    let mut ctrl_items = vec![
        ("panedeck pair", "Generate scannable terminal QR + 60-bit pairing code"),
        ("panedeck ticket", "Issue one-time signed-in launch URL"),
        ("panedeck sessions / revoke-all", "Inspect or revoke active Web UI sessions"),
        ("panedeck doctor [--json]", "Verify daemon, panedeck-hw, XDG config & permissions"),
        ("panedeck service <install|status|..>", "Manage background user service (launchd/systemd/task)"),
        ("panedeck completion <bash|zsh|fish>", "Generate shell completion script"),
    ];
    if show_all {
        ctrl_items.extend_from_slice(&[
            ("panedeck tui", "Alias to open interactive 2-pane Dashboard TUI"),
            ("panedeck vcp blocklist", "Print factory-reset blocked VCP codes"),
            ("panedeck pin set <6-8 digits>", "Configure 6-8 digit fallback PIN"),
            ("panedeck rotate-token", "Rotate 256-bit web.token secret"),
            ("panedeck udev", "Print Linux /dev/i2c-* & hidraw udev rules"),
            ("panedeck config [path|show]", "Show resolved config paths or redacted JSON"),
        ]);
    }
    section("Control Plane & Setup", &ctrl_items, &mut out);

    if show_all {
        section(
            "Global Flags",
            &[
                ("--url <URL>", "Daemon URL (env: PANEDECK_LOCAL_URL, default :3190)"),
                ("--token <TOKEN>", "Bearer token (env: PANEDECK_WEB_TOKEN)"),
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

    #[test]
    fn help_output_contains_four_fleet_groups_and_all_flag() {
        let brief = render_fleet_help(false, false);
        assert!(brief.contains("Console & Modes"));
        assert!(brief.contains("Displays & Hardware"));
        assert!(brief.contains("KVM, Audio & Peers"));
        assert!(brief.contains("Control Plane & Setup"));
        assert!(brief.contains("--help --all"));

        let full = render_fleet_help(true, false);
        assert!(full.contains("Global Flags"));
        assert!(full.contains("rotate-token"));
        assert!(!full.contains('\x1b'));
    }
}
