use ratatui::layout::Rect;
use std::time::Instant;

#[derive(Debug, Clone)]
pub struct SliderRollback {
    pub gen: u64,
    pub slider: PictureSlider,
    pub service_idx: Option<usize>,
    pub display_id: Option<String>,
    pub was_gamma: bool,
    pub prev_gamma: Option<u16>,
    pub prev_vcp: Option<crate::transport::VcpReading>,
}

#[derive(Debug, Clone)]
pub struct PendingSlider {
    pub slider: PictureSlider,
    pub value: u16,
    pub service_idx: Option<usize>,
    pub display_id: Option<String>,
    pub ddc_supported: bool,
    pub updated_at: Instant,
    pub rollback: SliderRollback,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TuiView {
    Console,
    Hosts,
    VcpInspector,
    Logs,
    Doctor,
}

impl TuiView {
    #[cfg(test)]
    pub const ALL: [TuiView; 5] = [
        Self::Console,
        Self::Hosts,
        Self::VcpInspector,
        Self::Logs,
        Self::Doctor,
    ];

    pub fn next(self) -> Self {
        match self {
            Self::Console => Self::Hosts,
            Self::Hosts => Self::VcpInspector,
            Self::VcpInspector => Self::Logs,
            Self::Logs => Self::Doctor,
            Self::Doctor => Self::Console,
        }
    }

    pub fn prev(self) -> Self {
        match self {
            Self::Console => Self::Doctor,
            Self::Hosts => Self::Console,
            Self::VcpInspector => Self::Hosts,
            Self::Logs => Self::VcpInspector,
            Self::Doctor => Self::Logs,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PictureSlider {
    Brightness,
    Contrast,
    Speaker,
}

impl PictureSlider {
    pub fn next(self) -> Self {
        match self {
            Self::Brightness => Self::Contrast,
            Self::Contrast => Self::Speaker,
            Self::Speaker => Self::Brightness,
        }
    }

    pub fn vcp_code(self) -> u8 {
        match self {
            Self::Brightness => 0x10,
            Self::Contrast => 0x12,
            Self::Speaker => 0x62,
        }
    }

    pub fn vcp_key(self) -> &'static str {
        match self {
            Self::Brightness => "0x10",
            Self::Contrast => "0x12",
            Self::Speaker => "0x62",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Brightness => "Brightness",
            Self::Contrast => "Contrast",
            Self::Speaker => "Speaker",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogFilter {
    All,
    WarnPlus,
    ErrorOnly,
}

impl LogFilter {
    pub fn next(self) -> Self {
        match self {
            Self::All => Self::WarnPlus,
            Self::WarnPlus => Self::ErrorOnly,
            Self::ErrorOnly => Self::All,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::All => "ALL",
            Self::WarnPlus => "WARN+",
            Self::ErrorOnly => "ERROR",
        }
    }

    pub fn matches(self, level: &str) -> bool {
        match self {
            Self::All => true,
            Self::WarnPlus => matches!(level, "warn" | "error"),
            Self::ErrorOnly => level == "error",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostsSubPane {
    Hosts,
    Sessions,
    Relays,
}

impl HostsSubPane {
    pub fn next(self) -> Self {
        match self {
            Self::Hosts => Self::Sessions,
            Self::Sessions => Self::Relays,
            Self::Relays => Self::Hosts,
        }
    }

    pub fn prev(self) -> Self {
        match self {
            Self::Hosts => Self::Relays,
            Self::Sessions => Self::Hosts,
            Self::Relays => Self::Sessions,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfirmTone {
    Warning,
    Danger,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConfirmAction {
    SwitchMode(&'static str),
    CycleInput,
    ToggleUsb,
    StartKvm,
    StopKvm,
    StartAudio,
    StopAudio,
    WakeSelectedHost(String),
    LockHost(String),
    SleepHost(String),
    KillSession(String),
    KillAllSessions,
    MirrorRepair,
    SwapPbp,
}

impl ConfirmAction {
    pub fn tone(&self) -> ConfirmTone {
        match self {
            Self::SleepHost(_) | Self::KillAllSessions => ConfirmTone::Danger,
            Self::SwitchMode(_)
            | Self::CycleInput
            | Self::ToggleUsb
            | Self::StartKvm
            | Self::StopKvm
            | Self::StartAudio
            | Self::StopAudio
            | Self::WakeSelectedHost(_)
            | Self::LockHost(_)
            | Self::KillSession(_)
            | Self::MirrorRepair
            | Self::SwapPbp => ConfirmTone::Warning,
        }
    }

    pub fn dialog_title(&self) -> &'static str {
        match self.tone() {
            ConfirmTone::Danger => " !! Confirm Action · DANGER ",
            ConfirmTone::Warning => " ! Confirm Action ",
        }
    }

    pub fn summary(&self) -> String {
        match self {
            Self::SwitchMode("mac") => "Switch display to Mac mini?".to_string(),
            Self::SwitchMode("split") => "Switch display to Split PBP?".to_string(),
            Self::SwitchMode("windows") => "Switch display to Windows PC?".to_string(),
            Self::SwitchMode(m) => format!("Switch display to mode '{m}'?"),
            Self::CycleInput => "Switch monitor to next video input?".to_string(),
            Self::ToggleUsb => "Route monitor USB hub to other host?".to_string(),
            Self::StartKvm => "Start KVM keyboard/mouse bridge?".to_string(),
            Self::StopKvm => "Stop active KVM keyboard/mouse bridge?".to_string(),
            Self::StartAudio => "Start 48 kHz LAN audio bridge?".to_string(),
            Self::StopAudio => "Stop active 48 kHz LAN audio bridge?".to_string(),
            Self::WakeSelectedHost(id) => format!("Send Wake-on-LAN to host '{id}'?"),
            Self::LockHost(id) => format!("Lock host '{id}'?"),
            Self::SleepHost(id) => format!("Put host '{id}' to sleep?"),
            Self::KillSession(id) => format!("Disconnect remote session '{id}'?"),
            Self::KillAllSessions => "Terminate ALL active remote sessions?".to_string(),
            Self::MirrorRepair => "Repair display mirroring topology?".to_string(),
            Self::SwapPbp => "Swap Split PBP left/right sides?".to_string(),
        }
    }

    pub fn detail(&self) -> &'static str {
        match self {
            Self::SwitchMode(_) => "Switches physical monitor input, Split PBP, USB hub, and bridges.",
            Self::CycleInput => "Sends DDC/CI input change (0x60) to the physical monitor.",
            Self::ToggleUsb => "Moves monitor USB keyboard, mouse, and audio devices across hosts.",
            Self::StartKvm => "Starts Deskflow/Input-Leap shared keyboard and mouse routing.",
            Self::StopKvm => "Disconnects shared mouse & keyboard routing across screens.",
            Self::StartAudio => "Starts 48 kHz LAN audio bridge and switches system audio output.",
            Self::StopAudio => "Halts low-latency 48 kHz LAN audio streaming between hosts.",
            Self::WakeSelectedHost(_) => "Broadcasts Wake-on-LAN magic packets to power on the host.",
            Self::LockHost(_) => "Locks the remote OS session immediately until unlocked locally.",
            Self::SleepHost(_) => "Suspends the host and drops active remote, KVM, and audio links.",
            Self::KillSession(_) => "Ends the selected remote desktop stream immediately.",
            Self::KillAllSessions => "Force-disconnects every active remote viewer on this daemon.",
            Self::MirrorRepair => "Re-applies display mirror arrangement; monitors may briefly blank.",
            Self::SwapPbp => "Swaps physical PBP inputs and flips KVM screen-edge alignment.",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TuiAction {
    Quit,
    Refresh { full: bool },
    RefreshVcp,
    RefreshDoctor,
    RefreshHosts,
    SwitchMode(&'static str),
    AdjustSlider { slider: PictureSlider, delta: i16 },
    CycleInput,
    SwapPbp,
    ToggleUsb,
    ToggleKvm,
    ToggleAudio,
    WakeSelectedHost(String),
    PowerHost { host_id: String, action: &'static str },
    KillSession { session_id: String },
    KillAllSessions,
    MirrorRepair,
    DiscoverPeers,
}

#[derive(Debug, Default, Clone)]
pub struct LayoutHitMap {
    pub tab_rects: Vec<(TuiView, Rect)>,
    pub mode_chip_rects: Vec<(&'static str, Rect)>,
    pub display_list_rect: Option<Rect>,
    pub slider_rects: Vec<(PictureSlider, Rect)>,
}

impl LayoutHitMap {
    pub fn clear(&mut self) {
        self.tab_rects.clear();
        self.mode_chip_rects.clear();
        self.display_list_rect = None;
        self.slider_rects.clear();
    }
}
