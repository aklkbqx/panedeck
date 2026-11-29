use ratatui::style::Color;
use std::io::IsTerminal;

pub const CANVAS: Color = Color::Rgb(9, 10, 12);
pub const SURFACE_WELL: Color = Color::Rgb(14, 16, 21);
pub const ELEVATED: Color = Color::Rgb(18, 20, 26);
pub const BORDER: Color = Color::Rgb(35, 39, 50);
pub const BORDER_ACTIVE: Color = Color::Rgb(56, 64, 82);
pub const AMBER: Color = Color::Rgb(202, 162, 120);
pub const TEXT: Color = Color::Rgb(244, 245, 247);
pub const MUTED: Color = Color::Rgb(140, 147, 164);
pub const DIM: Color = Color::Rgb(90, 97, 115);
pub const EMERALD: Color = Color::Rgb(123, 179, 149);
pub const SKY: Color = Color::Rgb(128, 166, 200);
pub const ORANGE: Color = Color::Rgb(218, 152, 104);
pub const CRIMSON: Color = Color::Rgb(212, 140, 134);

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
        self.wrap((140, 147, 164), text)
    }

    pub fn dim(&self, text: &str) -> String {
        self.wrap((90, 97, 115), text)
    }

    pub fn rule(&self, width: usize) -> String {
        if self.color {
            self.dim(&"─".repeat(width))
        } else {
            "-".repeat(width)
        }
    }

    pub fn bold(&self, text: &str) -> String {
        if !self.color {
            return text.to_string();
        }
        format!("\x1b[1;38;2;244;245;247m{text}\x1b[0m")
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
