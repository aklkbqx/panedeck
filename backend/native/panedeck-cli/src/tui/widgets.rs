use ratatui::layout::{Alignment, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Paragraph};
use ratatui::Frame;

use crate::ui::theme::{AMBER, BORDER, BORDER_ACTIVE, DIM, ELEVATED, MUTED, SURFACE_WELL, TEXT};

pub fn panel_block(title: &str) -> Block<'_> {
    Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(BORDER))
        .style(Style::default().bg(ELEVATED).fg(TEXT))
        .title(Span::styled(
            format!(" {title} "),
            Style::default().fg(MUTED).add_modifier(Modifier::BOLD),
        ))
}

pub fn horizontal_rule(frame: &mut Frame, area: Rect) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    let line = "─".repeat(area.width as usize);
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(line, Style::default().fg(BORDER)))),
        area,
    );
}

pub fn vertical_rule(frame: &mut Frame, area: Rect) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    let lines: Vec<Line> = (0..area.height)
        .map(|_| Line::from(Span::styled("│", Style::default().fg(BORDER))))
        .collect();
    frame.render_widget(Paragraph::new(lines), area);
}

pub fn render_mode_chip(
    frame: &mut Frame,
    area: Rect,
    active: bool,
    key_num: &str,
    label: &str,
) {
    let blk = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(if active { AMBER } else { BORDER }))
        .style(Style::default().bg(if active { ELEVATED } else { SURFACE_WELL }));
    let mut spans = vec![
        Span::styled(
            if active { "● " } else { "○ " },
            Style::default().fg(if active { AMBER } else { DIM }),
        ),
        Span::styled(
            label,
            Style::default()
                .fg(if active { TEXT } else { MUTED })
                .add_modifier(if active {
                    Modifier::BOLD
                } else {
                    Modifier::empty()
                }),
        ),
    ];
    if !key_num.is_empty() {
        spans.push(Span::styled(format!("  {key_num}"), Style::default().fg(DIM)));
    }
    frame.render_widget(
        Paragraph::new(Line::from(spans).alignment(Alignment::Center)).block(blk),
        area,
    );
}

pub fn render_slider_rows(
    label: &str,
    reading: Option<(u16, u16)>,
    fill_color: Color,
    width: usize,
    with_ticks: bool,
) -> Vec<Line<'static>> {
    let pct = reading
        .map(|(v, m)| ((v as f64 / m.max(1) as f64).clamp(0.0, 1.0) * 100.0).round() as u16)
        .unwrap_or(0);
    let val_label = if reading.is_some() {
        format!("{pct}%")
    } else {
        "n/a".to_string()
    };

    let pad_len = width
        .saturating_sub(label.chars().count() + val_label.len())
        .max(2);
    let hdr_line = Line::from(vec![
        Span::styled(label.to_string(), Style::default().fg(MUTED)),
        Span::raw(" ".repeat(pad_len)),
        Span::styled(
            val_label,
            Style::default().fg(TEXT).add_modifier(Modifier::BOLD),
        ),
    ]);

    let track_w = width.max(10);
    let ratio = reading
        .map(|(v, m)| (v as f64 / m.max(1) as f64).clamp(0.0, 1.0))
        .unwrap_or(0.0);
    let knob = ((ratio * (track_w - 1) as f64).round() as usize).min(track_w - 1);
    let right = track_w.saturating_sub(knob + 1);

    let bar_line = Line::from(vec![
        Span::styled("━".repeat(knob), Style::default().fg(fill_color)),
        Span::styled("●", Style::default().fg(TEXT).add_modifier(Modifier::BOLD)),
        Span::styled("─".repeat(right), Style::default().fg(BORDER_ACTIVE)),
    ]);

    if with_ticks {
        let mid_gap = track_w.saturating_sub(14) / 4;
        let ticks = format!(
            "0%{}25%{}50%{}75%{}100%",
            " ".repeat(mid_gap),
            " ".repeat(mid_gap),
            " ".repeat(mid_gap),
            " ".repeat(mid_gap)
        );
        vec![
            hdr_line,
            bar_line,
            Line::from(Span::styled(ticks, Style::default().fg(DIM))),
        ]
    } else {
        vec![hdr_line, bar_line]
    }
}
