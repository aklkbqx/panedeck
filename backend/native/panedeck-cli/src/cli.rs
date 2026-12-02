use clap::{Args, Parser, Subcommand, ValueEnum};
use clap_complete::Shell;

#[derive(Debug, Clone, Args)]
pub struct GlobalOpts {
    #[arg(long, global = true, env = "PANEDECK_LOCAL_URL", help = "PaneDeck daemon base URL")]
    pub url: Option<String>,

    #[arg(long, global = true, env = "PANEDECK_WEB_TOKEN", hide_env_values = true, help = "Bearer web token for step-up / auth endpoints")]
    pub token: Option<String>,

    #[arg(long, global = true, help = "Bypass daemon HTTP and talk directly to native hardware")]
    pub direct: bool,

    #[arg(long, global = true, help = "Use simulated 2-monitor + PBP bus (also PANEDECK_HW_SIM=1)")]
    pub sim: bool,

    #[arg(long, global = true, help = "Output machine-readable JSON")]
    pub json: bool,

    #[arg(long, global = true, help = "Disable ANSI color output")]
    pub no_color: bool,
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
        #[arg(
            long,
            num_args = 0..=1,
            default_missing_value = "true",
            help = "Sync KVM & audio bridges after mode switch"
        )]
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
        #[arg(short, long, help = "Filter by category: mode | ddc | usb | kvm | audio | power | remote | relay | http | system")]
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
        #[arg(value_name = "VALUE", allow_hyphen_values = true, help = "Target brightness 0-100, or relative +10 / -10")]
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
    /// Send Wake-on-LAN magic packet (multi-host daemon or direct --mac)
    Wake {
        #[arg(value_name = "HOST_ID", help = "Configured host ID (e.g. primary, peer, windows)")]
        host_id: Option<String>,
        #[arg(long, help = "Direct mode target MAC address (aa:bb:cc:dd:ee:ff)")]
        mac: Option<String>,
        #[arg(long, help = "Literal IPv4 broadcast address (default: 255.255.255.255)")]
        broadcast: Option<String>,
        #[arg(long, help = "WoL UDP port (7 or 9; default: 9)")]
        port: Option<u16>,
        #[arg(long, default_value_t = 3, help = "Direct WoL magic packet burst count (1-5)")]
        burst: u8,
        #[arg(long, help = "Wait until host network/agent responds (daemon mode)")]
        wait: bool,
        #[arg(long, help = "Wait until host streaming endpoint reaches remote_ready")]
        await_remote: bool,
        #[arg(long, default_value_t = 45_000, help = "Wake-and-Wait timeout in milliseconds")]
        timeout_ms: u64,
        #[arg(long, help = "Cancel an in-flight Wake-and-Wait operation for HOST_ID")]
        cancel: bool,
        #[arg(long, help = "Preview WOL action without transmitting")]
        dry_run: bool,
    },
    /// Send OS power action (lock | sleep | reboot | shutdown) to a configured host
    Power {
        #[arg(value_name = "HOST_ID", help = "Configured host ID")]
        host_id: String,
        #[arg(value_enum, value_name = "ACTION", help = "lock | sleep | reboot | shutdown")]
        action: PowerActionArg,
        #[arg(long, help = "Confirm destructive reboot/shutdown action")]
        confirm: bool,
        #[arg(long, default_value_t = 1, help = "Graceful delay in seconds before OS transition (0-30)")]
        delay_sec: u8,
        #[arg(long, help = "Preview power action without executing")]
        dry_run: bool,
    },
    /// Inspect host remote readiness, list/kill active remote sessions, or detect MAC
    Remote {
        #[command(subcommand)]
        action: RemoteAction,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum PowerActionArg {
    Lock,
    Sleep,
    Reboot,
    Shutdown,
}

impl PowerActionArg {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Lock => "lock",
            Self::Sleep => "sleep",
            Self::Reboot => "reboot",
            Self::Shutdown => "shutdown",
        }
    }
}

#[derive(Debug, Subcommand)]
pub enum RemoteAction {
    /// Show configured hosts power state, streaming readiness & active sessions
    Status {
        #[arg(long, help = "Filter to a specific host ID")]
        host: Option<String>,
    },
    /// List active Web Remote / Touchpad sessions
    Sessions,
    /// Disconnect a specific remote session immediately (optional --lock)
    Kill {
        #[arg(value_name = "SESSION_ID")]
        session_id: String,
        #[arg(long, help = "Lock target host OS immediately after disconnect")]
        lock: bool,
    },
    /// Emergency panic kill: disconnect every active remote session & clear tickets
    KillAll,
    /// Auto-detect target host MAC address from LAN agent/ARP/mDNS
    DetectMac {
        #[arg(long, help = "Configured host ID")]
        host: Option<String>,
        #[arg(long, help = "Private LAN IPv4 address")]
        ip: Option<String>,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_wake_power_and_remote_subcommands() {
        let wake = Cli::try_parse_from([
            "panedeck",
            "wake",
            "win-1",
            "--wait",
            "--await-remote",
            "--timeout-ms",
            "30000",
        ])
        .unwrap();
        match wake.command {
            Some(Commands::Wake {
                host_id,
                wait,
                await_remote,
                timeout_ms,
                ..
            }) => {
                assert_eq!(host_id.as_deref(), Some("win-1"));
                assert!(wait);
                assert!(await_remote);
                assert_eq!(timeout_ms, 30_000);
            }
            other => panic!("unexpected wake parse: {other:?}"),
        }

        let pwr =
            Cli::try_parse_from(["panedeck", "power", "win-1", "reboot", "--confirm", "--delay-sec", "3"])
                .unwrap();
        match pwr.command {
            Some(Commands::Power {
                host_id,
                action,
                confirm,
                delay_sec,
                ..
            }) => {
                assert_eq!(host_id, "win-1");
                assert_eq!(action, PowerActionArg::Reboot);
                assert!(confirm);
                assert_eq!(delay_sec, 3);
            }
            other => panic!("unexpected power parse: {other:?}"),
        }

        let kill = Cli::try_parse_from(["panedeck", "remote", "kill", "rs-1", "--lock"]).unwrap();
        match kill.command {
            Some(Commands::Remote {
                action: RemoteAction::Kill { session_id, lock },
            }) => {
                assert_eq!(session_id, "rs-1");
                assert!(lock);
            }
            other => panic!("unexpected remote parse: {other:?}"),
        }

        let kill_all = Cli::try_parse_from(["panedeck", "remote", "kill-all"]).unwrap();
        assert!(matches!(
            kill_all.command,
            Some(Commands::Remote {
                action: RemoteAction::KillAll
            })
        ));
    }

    #[test]
    fn parses_mode_sync_negative_brightness_and_rejects_global_all() {
        let mode_sync = Cli::try_parse_from(["panedeck", "mode", "split", "--sync"]).unwrap();
        assert!(matches!(
            mode_sync.command,
            Some(Commands::Mode {
                sync: Some(true),
                ..
            })
        ));
        let mode_no_sync =
            Cli::try_parse_from(["panedeck", "mode", "split", "--sync", "false"]).unwrap();
        assert!(matches!(
            mode_no_sync.command,
            Some(Commands::Mode {
                sync: Some(false),
                ..
            })
        ));

        let bri_neg = Cli::try_parse_from(["panedeck", "brightness", "-10", "--dry-run"]).unwrap();
        assert!(matches!(
            bri_neg.command,
            Some(Commands::Brightness {
                value: Some(ref v),
                dry_run: true,
                ..
            }) if v == "-10"
        ));

        // `--all` is restricted to top-level `--help --all` (intercepted before clap parse)
        assert!(Cli::try_parse_from(["panedeck", "--all"]).is_err());
    }
}
