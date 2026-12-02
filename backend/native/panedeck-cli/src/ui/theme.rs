use ratatui::style::{Color, Modifier, Style};
use std::io::IsTerminal;

pub const CANVAS: Color = Color::Rgb(9, 10, 12);
pub const SURFACE_WELL: Color = Color::Rgb(14, 16, 21);
pub const ELEVATED: Color = Color::Rgb(18, 20, 26);
pub const BORDER: Color = Color::Rgb(42, 48, 62);
pub const BORDER_ACTIVE: Color = Color::Rgb(70, 80, 102);
pub const AMBER: Color = Color::Rgb(202, 162, 120);
pub const TEXT: Color = Color::Rgb(244, 245, 247);
pub const MUTED: Color = Color::Rgb(147, 155, 174);
pub const DIM: Color = Color::Rgb(100, 108, 128);
pub const EMERALD: Color = Color::Rgb(123, 179, 149);
pub const SKY: Color = Color::Rgb(128, 166, 200);
pub const ORANGE: Color = Color::Rgb(218, 152, 104);
pub const CRIMSON: Color = Color::Rgb(212, 140, 134);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ColorTier {
    TrueColor,
    Ansi256,
    Plain,
}

/// Adaptive 3-tier hardware console palette for Ratatui:
/// - `TrueColor`: Obsidian Hardware Console 24-bit RGB palette
/// - `Ansi256`: High-contrast xterm-256 indices safe for macOS Terminal.app & SSH
/// - `Plain`: `NO_COLOR` / light-terminal safe (`Color::Reset` + bold/reversed hierarchy)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TuiTheme {
    pub tier: ColorTier,
    pub canvas: Color,
    pub surface_well: Color,
    pub elevated: Color,
    pub border: Color,
    pub border_active: Color,
    pub amber: Color,
    pub text: Color,
    pub muted: Color,
    pub dim: Color,
    pub emerald: Color,
    pub sky: Color,
    pub orange: Color,
    pub crimson: Color,
    pub badge_fg: Color,
}

impl TuiTheme {
    pub fn detect(no_color_flag: bool) -> Self {
        if !color_enabled(no_color_flag) {
            return Self::plain();
        }
        if supports_truecolor() {
            Self::truecolor()
        } else {
            Self::ansi256()
        }
    }

    pub fn truecolor() -> Self {
        Self {
            tier: ColorTier::TrueColor,
            canvas: CANVAS,
            surface_well: SURFACE_WELL,
            elevated: ELEVATED,
            border: BORDER,
            border_active: BORDER_ACTIVE,
            amber: AMBER,
            text: TEXT,
            muted: MUTED,
            dim: DIM,
            emerald: EMERALD,
            sky: SKY,
            orange: ORANGE,
            crimson: CRIMSON,
            badge_fg: CANVAS,
        }
    }

    pub fn ansi256() -> Self {
        Self {
            tier: ColorTier::Ansi256,
            canvas: Color::Indexed(233),
            surface_well: Color::Indexed(234),
            elevated: Color::Indexed(236),
            border: Color::Indexed(239),
            border_active: Color::Indexed(244),
            amber: Color::Indexed(180),
            text: Color::Indexed(255),
            muted: Color::Indexed(247),
            dim: Color::Indexed(243),
            emerald: Color::Indexed(108),
            sky: Color::Indexed(110),
            orange: Color::Indexed(173),
            crimson: Color::Indexed(174),
            badge_fg: Color::Indexed(233),
        }
    }

    pub fn plain() -> Self {
        Self {
            tier: ColorTier::Plain,
            canvas: Color::Reset,
            surface_well: Color::Reset,
            elevated: Color::Reset,
            border: Color::Reset,
            border_active: Color::Reset,
            amber: Color::Reset,
            text: Color::Reset,
            muted: Color::Reset,
            dim: Color::Reset,
            emerald: Color::Reset,
            sky: Color::Reset,
            orange: Color::Reset,
            crimson: Color::Reset,
            badge_fg: Color::Reset,
        }
    }

    pub fn is_plain(&self) -> bool {
        self.tier == ColorTier::Plain
    }

    pub fn brand_badge_style(&self) -> Style {
        if self.is_plain() {
            Style::default().add_modifier(Modifier::BOLD | Modifier::REVERSED)
        } else {
            Style::default()
                .bg(self.amber)
                .fg(self.badge_fg)
                .add_modifier(Modifier::BOLD)
        }
    }

    pub fn row_highlight_style(&self) -> Style {
        if self.is_plain() {
            Style::default().add_modifier(Modifier::BOLD | Modifier::REVERSED)
        } else {
            Style::default()
                .bg(self.elevated)
                .fg(self.amber)
                .add_modifier(Modifier::BOLD)
        }
    }

    pub fn active_tab_style(&self) -> Style {
        if self.is_plain() {
            Style::default().add_modifier(Modifier::BOLD | Modifier::UNDERLINED)
        } else {
            Style::default().fg(self.amber).add_modifier(Modifier::BOLD)
        }
    }

    pub fn muted_style(&self) -> Style {
        if self.is_plain() {
            Style::default().add_modifier(Modifier::DIM)
        } else {
            Style::default().fg(self.muted)
        }
    }
}

fn supports_truecolor() -> bool {
    if let Ok(ct) = std::env::var("COLORTERM") {
        let low = ct.to_ascii_lowercase();
        if low.contains("truecolor") || low.contains("24bit") {
            return true;
        }
    }
    if let Ok(term) = std::env::var("TERM") {
        if term.to_ascii_lowercase().contains("direct") {
            return true;
        }
    }
    if let Ok(prog) = std::env::var("TERM_PROGRAM") {
        return matches!(
            prog.as_str(),
            "iTerm.app" | "WezTerm" | "ghostty" | "Alacritty" | "kitty" | "vscode" | "WarpTerminal"
        );
    }
    false
}

#[derive(Debug, Clone, Copy)]
pub struct StylePalette {
    pub color: bool,
}

impl StylePalette {
    pub fn detect(no_color_flag: bool) -> Self {
        Self {
            color: color_enabled(no_color_flag),
        }
    }

    #[cfg(test)]
    pub fn plain() -> Self {
        Self { color: false }
    }

    fn wrap(&self, rgb: (u8, u8, u8), text: &str) -> String {
        if !self.color {
            return text.to_string();
        }
        format!("\x1b[38;2;{};{};{}m{text}\x1b[0m", rgb.0, rgb.1, rgb.2)
    }

    pub fn amber(&self, text: &str) -> String {
        self.wrap((202, 162, 120), text)
    }

    pub fn emerald(&self, text: &str) -> String {
        self.wrap((123, 179, 149), text)
    }

    pub fn sky(&self, text: &str) -> String {
        self.wrap((128, 166, 200), text)
    }

    pub fn orange(&self, text: &str) -> String {
        self.wrap((218, 152, 104), text)
    }

    pub fn crimson(&self, text: &str) -> String {
        self.wrap((212, 140, 134), text)
    }

    pub fn muted(&self, text: &str) -> String {
        self.wrap((147, 155, 174), text)
    }

    pub fn dim(&self, text: &str) -> String {
        self.wrap((100, 108, 128), text)
    }

    pub fn rule(&self, width: usize) -> String {
        if self.color {
            self.dim(&"─".repeat(width))
        } else {
            "-".repeat(width)
        }
    }

    /// Uses default terminal foreground with bold weight so headings remain readable
    /// on both light and dark terminals (never forces white text on white backgrounds).
    pub fn bold(&self, text: &str) -> String {
        if !self.color {
            return text.to_string();
        }
        format!("\x1b[1m{text}\x1b[0m")
    }

    pub fn bold_amber(&self, text: &str) -> String {
        if !self.color {
            return text.to_string();
        }
        format!("\x1b[1;38;2;202;162;120m{text}\x1b[0m")
    }
}

pub fn color_enabled(no_color_flag: bool) -> bool {
    if no_color_flag {
        return false;
    }
    if std::env::var_os("NO_COLOR").is_some() {
        return false;
    }
    if std::env::var("TERM").ok().as_deref() == Some("dumb") {
        return false;
    }
    std::io::stdout().is_terminal()
}

pub fn input_name(code: u16) -> &'static str {
    match code {
        1 => "VGA",
        3 => "DVI",
        15 => "DisplayPort",
        16 => "USB-C / DP-2",
        17 => "HDMI 1",
        18 => "HDMI 2",
        27 => "USB-C",
        _ => "Unknown",
    }
}

pub fn format_input_value(code: u16) -> String {
    let label = input_name(code);
    if label == "Unknown" {
        format!("0x{code:02X}")
    } else {
        format!("{label} (0x{code:02X})")
    }
}

pub fn vcp_register_name(code: &str) -> &'static str {
    match code.trim().to_ascii_uppercase().as_str() {
        "0X04" => "Restore Factory (Blocked)",
        "0X05" => "Restore Luminance (Blocked)",
        "0X06" => "Restore Geometry (Blocked)",
        "0X08" => "Restore Color (Blocked)",
        "0X0A" => "Restore TV Defaults (Blocked)",
        "0X10" => "Luminance / Brightness",
        "0X12" => "Contrast",
        "0X14" => "Color Preset",
        "0X16" => "Red Video Gain",
        "0X18" => "Green Video Gain",
        "0X1A" => "Blue Video Gain",
        "0X52" => "Active Control",
        "0X60" => "Input Source",
        "0X62" => "Audio Speaker Volume",
        "0X8D" => "Audio Mute",
        "0XA5" => "PBP / Split Mode (Vendor)",
        "0XB0" => "Settings Store/Recall (Blocked)",
        "0XB6" => "Display Technology",
        "0XC0" => "Display Usage Time",
        "0XC6" => "Application Enable Key",
        "0XC8" => "Controller Type",
        "0XC9" => "Firmware Level",
        "0XCC" => "OSD Language",
        "0XD6" => "Power Mode (DPMS)",
        "0XDF" => "VCP Version",
        "0XE7" => "USB Upstream Hub (Vendor)",
        _ => "MCCS Register",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bold_uses_default_foreground_for_light_and_dark_terminals() {
        let p = StylePalette { color: true };
        let styled = p.bold("PaneDeck");
        assert_eq!(styled, "\x1b[1mPaneDeck\x1b[0m");
        assert!(!styled.contains("244;245;247"));
        assert_eq!(StylePalette::plain().bold("PaneDeck"), "PaneDeck");
    }

    #[test]
    fn tui_theme_tiers_have_distinct_safe_palettes() {
        let tc = TuiTheme::truecolor();
        assert_eq!(tc.tier, ColorTier::TrueColor);
        assert!(matches!(tc.amber, Color::Rgb(_, _, _)));

        let idx = TuiTheme::ansi256();
        assert_eq!(idx.tier, ColorTier::Ansi256);
        assert!(matches!(idx.amber, Color::Indexed(_)));
        assert_ne!(idx.canvas, idx.border);

        let plain = TuiTheme::plain();
        assert_eq!(plain.tier, ColorTier::Plain);
        assert_eq!(plain.canvas, Color::Reset);
        assert_eq!(plain.text, Color::Reset);
        assert!(plain.is_plain());
        assert_eq!(TuiTheme::detect(true).tier, ColorTier::Plain);
    }

    #[test]
    fn vcp_register_names_cover_common_and_blocked_codes() {
        assert_eq!(vcp_register_name("0x10"), "Luminance / Brightness");
        assert_eq!(vcp_register_name("0X60"), "Input Source");
        assert!(vcp_register_name("0x04").contains("Blocked"));
    }
}
