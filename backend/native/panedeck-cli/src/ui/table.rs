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

        let mut lines = Vec::with_capacity(self.rows.len() + 2);
        let mut hdr_parts = Vec::with_capacity(col_count);
        for (i, hdr) in self.headers.iter().enumerate() {
            let padded = pad_visible(hdr, widths[i]);
            hdr_parts.push(palette.muted(&padded));
        }
        lines.push(format!("  {}", hdr_parts.join("  ")));

        for row in &self.rows {
            let mut row_parts = Vec::with_capacity(col_count);
            for i in 0..col_count {
                let cell = row.get(i).map(|s| s.as_str()).unwrap_or("");
                row_parts.push(pad_visible(cell, widths[i]));
            }
            lines.push(format!("  {}", row_parts.join("  ")));
        }

        lines.join("\n")
    }
}

pub fn gauge(val: u16, max: u16, width: usize, palette: &StylePalette) -> String {
    let pct = if max == 0 {
        0.0
    } else {
        (val as f64 / max as f64).clamp(0.0, 1.0)
    };
    let filled = (pct * width as f64).round() as usize;
    let empty = width.saturating_sub(filled);
    let fill_str = if palette.color {
        palette.amber(&"━".repeat(filled))
    } else {
        "=".repeat(filled)
    };
    let empty_str = if palette.color {
        palette.muted(&"░".repeat(empty))
    } else {
        "-".repeat(empty)
    };
    let pct_num = (pct * 100.0).round() as u16;
    format!("{fill_str}{empty_str} {pct_num:>3}%")
}

pub fn status_pill(ok: bool, on_label: &str, off_label: &str, palette: &StylePalette) -> String {
    if ok {
        let dot = if palette.color {
            palette.emerald("●")
        } else {
            "*".to_string()
        };
        format!("{dot} {on_label}")
    } else {
        let dot = if palette.color {
            palette.muted("○")
        } else {
            "-".to_string()
        };
        format!("{dot} {off_label}")
    }
}

pub fn visible_width(s: &str) -> usize {
    let mut len = 0usize;
    let mut in_esc = false;
    for ch in s.chars() {
        if in_esc {
            if ch == 'm' {
                in_esc = false;
            }
            continue;
        }
        if ch == '\x1b' {
            in_esc = true;
            continue;
        }
        len += 1;
    }
    len
}

fn pad_visible(s: &str, target: usize) -> String {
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
        assert!(bar.contains("72%"));
    }
}
