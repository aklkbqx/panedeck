use ratatui::style::Color;
use std::io::IsTerminal;

pub const CANVAS: Color = Color::Rgb(11, 13, 17);
pub const ELEVATED: Color = Color::Rgb(18, 22, 29);
pub const BORDER: Color = Color::Rgb(37, 44, 56);
pub const AMBER: Color = Color::Rgb(245, 158, 11);
pub const TEXT: Color = Color::Rgb(236, 239, 244);
pub const MUTED: Color = Color::Rgb(126, 138, 158);
pub const EMERALD: Color = Color::Rgb(34, 197, 94);
pub const SKY: Color = Color::Rgb(56, 189, 248);
pub const ORANGE: Color = Color::Rgb(251, 146, 60);
pub const CRIMSON: Color = Color::Rgb(239, 68, 68);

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
        self.wrap((245, 158, 11), text)
    }

    pub fn emerald(&self, text: &str) -> String {
        self.wrap((34, 197, 94), text)
    }

    pub fn sky(&self, text: &str) -> String {
        self.wrap((56, 189, 248), text)
    }

    pub fn orange(&self, text: &str) -> String {
        self.wrap((251, 146, 60), text)
    }

    pub fn crimson(&self, text: &str) -> String {
        self.wrap((239, 68, 68), text)
    }

    pub fn muted(&self, text: &str) -> String {
        self.wrap((126, 138, 158), text)
    }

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
        format!("\x1b[1;38;2;245;158;11m{text}\x1b[0m")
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
