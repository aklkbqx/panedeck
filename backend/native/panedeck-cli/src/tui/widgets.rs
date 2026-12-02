use ratatui::layout::{Alignment, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Paragraph};
use ratatui::Frame;

use crate::ui::table::{truncate_visible, visible_width};
use crate::ui::theme::TuiTheme;

pub fn panel_block<'a>(title: &'a str, theme: &TuiTheme) -> Block<'a> {
    active_panel_block(title, false, theme)
}

pub fn active_panel_block<'a>(title: &'a str, focused: bool, theme: &TuiTheme) -> Block<'a> {
    let border_color = if focused { theme.amber } else { theme.border };
    let title_style = if focused {
        Style::default().fg(theme.amber).add_modifier(Modifier::BOLD)
    } else {
        Style::default().fg(theme.muted).add_modifier(Modifier::BOLD)
    };
    Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(border_color))
        .style(Style::default().bg(theme.elevated).fg(theme.text))
        .title(Span::styled(format!(" {title} "), title_style))
}

pub fn horizontal_rule(frame: &mut Frame, area: Rect, theme: &TuiTheme) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    let glyph = if theme.is_plain() { "-" } else { "─" };
    let line = glyph.repeat(area.width as usize);
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            line,
            Style::default().fg(theme.border),
        ))),
        area,
    );
}

pub fn vertical_rule(frame: &mut Frame, area: Rect, theme: &TuiTheme) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    let glyph = if theme.is_plain() { "|" } else { "│" };
    let lines: Vec<Line> = (0..area.height)
        .map(|_| Line::from(Span::styled(glyph, Style::default().fg(theme.border))))
        .collect();
    frame.render_widget(Paragraph::new(lines), area);
}

pub fn render_mode_chip(
    frame: &mut Frame,
    area: Rect,
    active: bool,
    enabled: bool,
    key_num: &str,
    label: &str,
    theme: &TuiTheme,
) {
    if area.width < 3 || area.height < 1 {
        return;
    }
    let border_fg = if active {
        theme.amber
    } else if enabled {
        theme.border
    } else {
        theme.dim
    };
    let bg = if active {
        theme.elevated
    } else {
        theme.surface_well
    };
    let blk = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(border_fg))
        .style(Style::default().bg(bg));

    let dot = if active { "● " } else { "○ " };
    let dot_fg = if active { theme.amber } else { theme.dim };
    let text_style = if active {
        if theme.is_plain() {
            Style::default().add_modifier(Modifier::BOLD | Modifier::REVERSED)
        } else {
            Style::default().fg(theme.text).add_modifier(Modifier::BOLD)
        }
    } else if enabled {
        Style::default().fg(theme.muted)
    } else {
        Style::default().fg(theme.dim)
    };

    let mut spans = vec![
        Span::styled(dot, Style::default().fg(dot_fg)),
        Span::styled(label, text_style),
    ];
    if !key_num.is_empty() && area.width >= 14 {
        spans.push(Span::styled(
            format!(" [{key_num}]"),
            Style::default().fg(theme.dim),
        ));
    }
    frame.render_widget(
        Paragraph::new(Line::from(spans).alignment(Alignment::Center)).block(blk),
        area,
    );
}

fn format_slider_ticks(track_w: usize) -> String {
    if track_w >= 22 {
        // "0%" (2) + "25%" (3) + "50%" (3) + "75%" (3) + "100%" (4) = 15 cols
        let rem = track_w - 15;
        let base = rem / 4;
        let extra = rem % 4;
        return format!(
            "0%{}25%{}50%{}75%{}100%",
            " ".repeat(base + usize::from(extra > 0)),
            " ".repeat(base + usize::from(extra > 1)),
            " ".repeat(base + usize::from(extra > 2)),
            " ".repeat(base),
        );
    }
    if track_w >= 13 {
        // "0%" (2) + "50%" (3) + "100%" (4) = 9 cols
        let rem = track_w - 9;
        return format!(
            "0%{}50%{}100%",
            " ".repeat(rem / 2 + (rem % 2)),
            " ".repeat(rem / 2),
        );
    }
    if track_w >= 7 {
        return format!("0%{}100%", " ".repeat(track_w - 6));
    }
    String::new()
}

#[allow(clippy::too_many_arguments)]
pub fn render_slider_rows(
    label: &str,
    reading: Option<(u16, u16)>,
    focused: bool,
    tag: Option<&str>,
    fill_color: Color,
    width: usize,
    with_ticks: bool,
    theme: &TuiTheme,
) -> Vec<Line<'static>> {
    if width == 0 {
        return Vec::new();
    }
    let pct = reading
        .map(|(v, m)| ((v as f64 / m.max(1) as f64).clamp(0.0, 1.0) * 100.0).round() as u16)
        .unwrap_or(0);
    let val_label = match (reading.is_some(), tag) {
        (true, Some(t)) => format!("{pct}% [{t}]"),
        (true, None) => format!("{pct}%"),
        (false, Some(t)) => format!("n/a [{t}]"),
        (false, None) => "n/a".to_string(),
    };

    let prefix = if focused { "▸ " } else { "  " };
    let val_w = visible_width(&val_label);
    let label_style = if focused {
        Style::default().fg(theme.amber).add_modifier(Modifier::BOLD)
    } else {
        Style::default().fg(theme.muted)
    };
    let val_style = Style::default().fg(theme.text).add_modifier(Modifier::BOLD);
    let hdr_line = if width > val_w + 1 {
        let title = truncate_visible(&format!("{prefix}{label}"), width - val_w - 1);
        let pad_len = width.saturating_sub(visible_width(&title) + val_w).max(1);
        Line::from(vec![
            Span::styled(title, label_style),
            Span::raw(" ".repeat(pad_len)),
            Span::styled(val_label, val_style),
        ])
    } else {
        Line::from(Span::styled(truncate_visible(&val_label, width), val_style))
    };

    let track_w = width;
    let ratio = reading
        .map(|(v, m)| (v as f64 / m.max(1) as f64).clamp(0.0, 1.0))
        .unwrap_or(0.0);
    let knob = ((ratio * track_w.saturating_sub(1) as f64).round() as usize).min(track_w - 1);
    let right = track_w.saturating_sub(knob + 1);

    let (fill_ch, knob_ch, rest_ch) = if theme.is_plain() {
        ("=", "o", "-")
    } else {
        ("━", "●", "─")
    };
    let bar_fg = if focused { theme.amber } else { fill_color };
    let bar_line = Line::from(vec![
        Span::styled(fill_ch.repeat(knob), Style::default().fg(bar_fg)),
        Span::styled(knob_ch, val_style),
        Span::styled(rest_ch.repeat(right), Style::default().fg(theme.border_active)),
    ]);

    if with_ticks {
        let ticks = format_slider_ticks(track_w);
        vec![
            hdr_line,
            bar_line,
            Line::from(Span::styled(ticks, Style::default().fg(theme.dim))),
        ]
    } else {
        vec![hdr_line, bar_line]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line_text(line: &Line<'_>) -> String {
        line.spans.iter().map(|s| s.content.as_ref()).collect()
    }

    #[test]
    fn slider_rows_and_ticks_never_overflow_narrow_widths() {
        let theme = TuiTheme::truecolor();
        assert!(render_slider_rows("Brightness", Some((75, 100)), true, Some("DDC"), theme.amber, 0, true, &theme).is_empty());

        for w in [6usize, 12, 16, 20, 21, 22, 24, 26, 28, 32, 36, 40, 42, 46] {
            let rows = render_slider_rows(
                "Contrast (0x12)",
                Some((100, 100)),
                true,
                Some("DDC"),
                theme.amber,
                w,
                true,
                &theme,
            );
            assert_eq!(rows.len(), 3, "expected 3 rows at width {w}");
            for (idx, row) in rows.iter().enumerate() {
                let text = line_text(row);
                let vw = visible_width(&text);
                assert!(
                    vw <= w,
                    "slider row {idx} overflowed width {w}: got {vw} ({text:?})"
                );
            }
            let tick_txt = line_text(&rows[2]);
            if w >= 22 {
                assert_eq!(visible_width(&tick_txt), w);
                assert!(tick_txt.starts_with("0%") && tick_txt.contains("50%") && tick_txt.ends_with("100%"));
            } else if w >= 13 {
                assert_eq!(visible_width(&tick_txt), w);
                assert!(tick_txt.starts_with("0%") && tick_txt.contains("50%") && tick_txt.ends_with("100%"));
                assert!(!tick_txt.contains("25%"));
            } else if w >= 7 {
                assert_eq!(visible_width(&tick_txt), w);
                assert!(tick_txt.starts_with("0%") && tick_txt.ends_with("100%"));
            } else {
                assert!(tick_txt.is_empty());
            }
        }
    }
}
