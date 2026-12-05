use crate::ui::theme::StylePalette;

#[derive(Debug, Clone)]
pub struct Table {
    headers: Vec<String>,
    rows: Vec<Vec<String>>,
}

impl Table {
    pub fn new(headers: &[&str]) -> Self {
        Self {
            headers: headers.iter().map(|s| s.to_ascii_uppercase()).collect(),
            rows: Vec::new(),
        }
    }

    pub fn add_row(&mut self, cols: Vec<String>) {
        self.rows.push(cols);
    }

    pub fn render(&self, palette: &StylePalette) -> String {
        let col_count = self.headers.len();
        if col_count == 0 {
            return String::new();
        }
        let mut widths: Vec<usize> = self
            .headers
            .iter()
            .map(|h| visible_width(h))
            .collect();
        for row in &self.rows {
            for (i, cell) in row.iter().enumerate().take(col_count) {
                widths[i] = widths[i].max(visible_width(cell));
            }
        }

        let mut lines = Vec::with_capacity(self.rows.len() + 3);
        let mut hdr_parts = Vec::with_capacity(col_count);
        let mut rule_parts = Vec::with_capacity(col_count);
        for (i, hdr) in self.headers.iter().enumerate() {
            let padded = pad_visible(hdr, widths[i]);
            hdr_parts.push(palette.muted(&padded));
            if palette.color {
                rule_parts.push(palette.dim(&"─".repeat(widths[i])));
            } else {
                rule_parts.push("-".repeat(widths[i]));
            }
        }
        lines.push(format!("  {}", hdr_parts.join("  ")));
        lines.push(format!("  {}", rule_parts.join("  ")));

        for row in &self.rows {
            let mut row_parts = Vec::with_capacity(col_count);
            for (i, &w) in widths.iter().enumerate().take(col_count) {
                let cell = row.get(i).map(String::as_str).unwrap_or("");
                row_parts.push(pad_visible(cell, w));
            }
            lines.push(format!("  {}", row_parts.join("  ")));
        }

        lines.join("\n")
    }
}

pub fn gauge(val: u16, max: u16, width: usize, palette: &StylePalette) -> String {
    let w = width.max(4);
    let pct = if max == 0 {
        0.0
    } else {
        (val as f64 / max as f64).clamp(0.0, 1.0)
    };
    let knob = ((pct * (w - 1) as f64).round() as usize).min(w - 1);
    let right = w.saturating_sub(knob + 1);
    let left_str = if palette.color {
        palette.amber(&"━".repeat(knob))
    } else {
        "=".repeat(knob)
    };
    let knob_str = if palette.color {
        palette.bold("●")
    } else {
        "o".to_string()
    };
    let right_str = if palette.color {
        palette.dim(&"─".repeat(right))
    } else {
        "-".repeat(right)
    };
    let pct_num = (pct * 100.0).round() as u16;
    format!("{left_str}{knob_str}{right_str} {pct_num:>3}%")
}

pub fn status_pill(ok: bool, on_label: &str, off_label: &str, palette: &StylePalette) -> String {
    if ok {
        let dot = if palette.color {
            palette.emerald("●")
        } else {
            "*".to_string()
        };
        if palette.color {
            format!("{dot} {}", palette.emerald(on_label))
        } else {
            format!("{dot} {on_label}")
        }
    } else {
        let dot = if palette.color {
            palette.dim("○")
        } else {
            "-".to_string()
        };
        if palette.color {
            format!("{dot} {}", palette.muted(off_label))
        } else {
            format!("{dot} {off_label}")
        }
    }
}

/// Pure-Rust terminal cell width estimate for a Unicode scalar (zero external crates).
pub fn char_display_width(ch: char) -> usize {
    let cp = ch as u32;
    if cp < 0x20 || cp == 0x7F {
        return 0;
    }
    // Combining marks, zero-width joiners/spaces, variation selectors, Thai combining marks
    if matches!(
        cp,
        0x0300..=0x036F
            | 0x0E31
            | 0x0E34..=0x0E3A
            | 0x0E47..=0x0E4E
            | 0x1AB0..=0x1AFF
            | 0x1DC0..=0x1DFF
            | 0x200B..=0x200F
            | 0x202A..=0x202E
            | 0x20D0..=0x20FF
            | 0xFE00..=0xFE0F
            | 0xFE20..=0xFE2F
    ) {
        return 0;
    }
    // East Asian Wide / Fullwidth / Emoji presentation blocks
    if matches!(
        cp,
        0x1100..=0x115F
            | 0x2329..=0x232A
            | 0x2E80..=0x303E
            | 0x3040..=0xA4CF
            | 0xAC00..=0xD7A3
            | 0xF900..=0xFAFF
            | 0xFE10..=0xFE19
            | 0xFE30..=0xFE6F
            | 0xFF00..=0xFF60
            | 0xFFE0..=0xFFE6
            | 0x1F300..=0x1FAFF
            | 0x20000..=0x3FFFD
    ) {
        return 2;
    }
    1
}

/// Computes terminal display width ignoring full ANSI CSI (`\x1b[...`) and OSC (`\x1b]...`) escapes.
pub fn visible_width(s: &str) -> usize {
    let mut width = 0usize;
    let mut chars = s.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            }
            continue;
        }
        width += char_display_width(ch);
    }
    width
}

pub fn pad_visible(s: &str, target: usize) -> String {
    let w = visible_width(s);
    if w >= target {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len() + target - w);
    out.push_str(s);
    for _ in 0..(target - w) {
        out.push(' ');
    }
    out
}

/// Truncates plain text safely on UTF-8 char boundaries to at most `max_width` display columns.
pub fn truncate_visible(s: &str, max_width: usize) -> String {
    if max_width == 0 {
        return String::new();
    }
    if visible_width(s) <= max_width {
        return s.to_string();
    }
    if max_width == 1 {
        return "…".to_string();
    }
    let limit = max_width - 1;
    let mut out = String::new();
    let mut used = 0usize;
    for ch in s.chars() {
        let cw = char_display_width(ch);
        if used + cw > limit {
            break;
        }
        out.push(ch);
        used += cw;
    }
    out.push('…');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_color_table_and_gauge_contain_no_ansi_escapes() {
        let palette = StylePalette::plain();
        let mut tbl = Table::new(&["Display", "Res", "State"]);
        tbl.add_row(vec![
            "PHL 499P9".into(),
            "5120x1440".into(),
            status_pill(true, "ONLINE", "OFFLINE", &palette),
        ]);
        let rendered = tbl.render(&palette);
        assert!(!rendered.contains('\x1b'));
        assert!(rendered.contains("PHL 499P9"));
        assert!(rendered.contains("* ONLINE"));

        let bar = gauge(72, 100, 10, &palette);
        assert!(!bar.contains('\x1b'));
        assert!(bar.contains('o'));
        assert!(bar.contains("72%"));
    }

    #[test]
    fn colored_table_and_gauge_render_slider_and_hairline_rule() {
        let palette = StylePalette { color: true };
        let mut tbl = Table::new(&["Display", "State"]);
        tbl.add_row(vec![
            "PHL 499P9".into(),
            status_pill(true, "OK", "OFF", &palette),
        ]);
        let rendered = tbl.render(&palette);
        assert!(rendered.contains('\x1b'));
        assert!(rendered.contains('─'));
        assert!(rendered.contains("●"));
        assert!(rendered.contains("OK"));

        let bar = gauge(72, 100, 12, &palette);
        assert!(bar.contains('\x1b'));
        assert!(bar.contains('━'));
        assert!(bar.contains('●'));
        assert!(bar.contains('─'));
        assert!(bar.contains("72%"));
    }

    #[test]
    fn visible_width_handles_csi_osc_wide_and_combining_chars() {
        assert_eq!(visible_width("\x1b[38;2;202;162;120mPHL\x1b[0m"), 3);
        assert_eq!(visible_width("\x1b[2Khello\x1b[0G"), 5);
        assert_eq!(visible_width("\x1b]8;;https://example.com\x07link\x1b]8;;\x07"), 4);
        assert_eq!(visible_width("\u{65E5}\u{672C}\u{8A9E}"), 6);
        assert_eq!(visible_width("\u{0E17}\u{0E35}\u{0E48}"), 1); // base consonant + combining vowel + tone mark
        assert_eq!(truncate_visible("PHL 499P9 Ultrawide", 10), "PHL 499P9…");
        assert_eq!(truncate_visible("\u{65E5}\u{672C}\u{8A9E}ABC", 5), "\u{65E5}\u{672C}…");
    }
}
