use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Cell, Clear, Paragraph, Row, Table, TableState, Wrap};
use ratatui::Frame;

use crate::tui::app::{AppState, ConfirmAction};
use crate::tui::types::ConfirmTone;
use crate::tui::widgets::panel_block;
use crate::ui::theme::{format_input_value, vcp_register_name, TuiTheme};

pub fn render_vcp_inspector(frame: &mut Frame, area: Rect, state: &AppState) {
    let theme = &state.theme;
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Min(5), Constraint::Length(3)])
        .split(area);

    let map = state.active_vcp_map();
    let ddc_supported = state.selected_ddc_supported();

    let rows: Vec<Row> = if map.is_empty() {
        let msg = if !ddc_supported {
            "Software-gamma display: hardware DDC/CI VCP registers are unavailable on this link."
        } else {
            "No VCP registers cached yet — press [r] to capture a read-only safe snapshot."
        };
        vec![Row::new(vec![
            Cell::from("-"),
            Cell::from(msg),
            Cell::from("-"),
            Cell::from("-"),
            Cell::from("-"),
        ])
        .style(Style::default().fg(theme.muted))]
    } else {
        map.iter()
            .map(|(code, v)| {
                let decoded = if code.eq_ignore_ascii_case("0x60") {
                    format_input_value(v.current)
                } else {
                    String::new()
                };
                Row::new(vec![
                    Cell::from(code.clone()).style(Style::default().fg(theme.amber)),
                    Cell::from(vcp_register_name(code)).style(Style::default().fg(theme.text)),
                    Cell::from(v.current.to_string()).style(Style::default().fg(theme.text)),
                    Cell::from(v.max.to_string()).style(Style::default().fg(theme.muted)),
                    Cell::from(decoded).style(Style::default().fg(theme.sky)),
                ])
            })
            .collect()
    };

    let hdr = Row::new(vec!["CODE", "REGISTER", "CUR", "MAX", "DECODED"])
        .style(Style::default().fg(theme.muted).add_modifier(Modifier::BOLD));

    let tbl = Table::new(
        rows,
        [
            Constraint::Length(7),
            Constraint::Min(18),
            Constraint::Length(7),
            Constraint::Length(7),
            Constraint::Length(18),
        ],
    )
    .header(hdr)
    .row_highlight_style(theme.row_highlight_style())
    .block(panel_block("Read-Only Safe VCP Inspector ([j/k] Scroll · [r] Snapshot)", theme));

    let mut ts = TableState::default();
    if !map.is_empty() {
        ts.select(Some(state.vcp_scroll.min(map.len() - 1)));
    }
    frame.render_stateful_widget(tbl, chunks[0], &mut ts);

    let guard_note = Paragraph::new(
        "  Hard-blocked factory-reset VCP codes: 0x04, 0x05, 0x06, 0x08, 0x0A, 0xB0",
    )
    .style(Style::default().fg(theme.crimson))
    .block(panel_block("Safety Policy (Immutable)", theme));
    frame.render_widget(guard_note, chunks[1]);
}

pub fn render_logs_view(frame: &mut Frame, area: Rect, state: &AppState) {
    let theme = &state.theme;
    let filtered = state.filtered_logs();
    let hdr = Row::new(vec!["TIME", "LVL", "CAT", "MESSAGE", "MS"])
        .style(Style::default().fg(theme.muted).add_modifier(Modifier::BOLD));

    let rows: Vec<Row> = if filtered.is_empty() {
        let msg = if state.is_daemon() {
            "No matching daemon logs (press [f] to cycle level filter or [r] to refresh)"
        } else {
            "Daemon offline — live event logs require a running PaneDeck daemon"
        };
        vec![Row::new(vec![
            Cell::from("-"),
            Cell::from("-"),
            Cell::from("-"),
            Cell::from(msg),
            Cell::from("-"),
        ])
        .style(Style::default().fg(theme.muted))]
    } else {
        filtered
            .iter()
            .map(|e| {
                let ts: String = if e.ts.is_ascii() && e.ts.len() >= 19 {
                    e.ts[11..19].to_string()
                } else {
                    e.ts.chars().take(8).collect()
                };
                let lvl_color = match e.level.as_str() {
                    "error" => theme.crimson,
                    "warn" => theme.orange,
                    "debug" => theme.muted,
                    _ => theme.emerald,
                };
                Row::new(vec![
                    Cell::from(ts).style(Style::default().fg(theme.muted)),
                    Cell::from(e.level.clone()).style(Style::default().fg(lvl_color)),
                    Cell::from(e.category.clone()).style(Style::default().fg(theme.sky)),
                    Cell::from(e.message.clone()).style(Style::default().fg(theme.text)),
                    Cell::from(
                        e.duration_ms
                            .map(|ms| ms.to_string())
                            .unwrap_or_else(|| "-".to_string()),
                    )
                    .style(Style::default().fg(theme.muted)),
                ])
            })
            .collect()
    };

    let title = format!(
        "Live Event Logs · Filter: {} ({}) ([j/k/g/G] Scroll · [f] Filter)",
        state.log_filter.label(),
        filtered.len()
    );
    let tbl = Table::new(
        rows,
        [
            Constraint::Length(9),
            Constraint::Length(6),
            Constraint::Length(10),
            Constraint::Min(18),
            Constraint::Length(6),
        ],
    )
    .header(hdr)
    .row_highlight_style(theme.row_highlight_style())
    .block(panel_block(&title, theme));

    let mut ts = TableState::default();
    if !filtered.is_empty() {
        ts.select(Some(state.log_scroll.min(filtered.len() - 1)));
    }
    frame.render_stateful_widget(tbl, area, &mut ts);
}

fn centered_safe_rect(area: Rect, max_w: u16, max_h: u16) -> Rect {
    let w = area.width.saturating_sub(4).min(max_w).max(1).min(area.width);
    let h = area.height.saturating_sub(2).min(max_h).max(1).min(area.height);
    let x = area.x + area.width.saturating_sub(w) / 2;
    let y = area.y + area.height.saturating_sub(h) / 2;
    Rect::new(x, y, w, h)
}

pub fn render_help_modal(frame: &mut Frame, area: Rect, theme: &TuiTheme) {
    let modal_rect = centered_safe_rect(area, 72, 18);
    frame.render_widget(Clear, modal_rect);
    let block = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(theme.amber))
        .style(Style::default().bg(theme.elevated).fg(theme.text))
        .title(Span::styled(
            " PaneDeck Keybindings (Esc / ? to close) ",
            Style::default().fg(theme.amber).add_modifier(Modifier::BOLD),
        ));

    let lines = vec![
        Line::from(vec![
            Span::styled("  Tab / o h v l D ", Style::default().fg(theme.amber)),
            Span::raw("Switch Console, Hosts & Remote, VCP, Logs, Doctor"),
        ]),
        Line::from(vec![
            Span::styled("  j / k / Up / Dn ", Style::default().fg(theme.amber)),
            Span::raw("Select display, host, session, or scroll table"),
        ]),
        Line::from(vec![
            Span::styled("  Space / b c V   ", Style::default().fg(theme.amber)),
            Span::raw("Select Brightness / Contrast / Speaker (or Hosts pane)"),
        ]),
        Line::from(vec![
            Span::styled("  ←/→ or +/-      ", Style::default().fg(theme.amber)),
            Span::raw("Adjust active slider ±5% (auto DDC or SW-Gamma)"),
        ]),
        Line::from(vec![
            Span::styled("  1/2/3  i  s  u  ", Style::default().fg(theme.amber)),
            Span::raw("Switch Mode / Cycle Input / Swap PBP / Toggle USB"),
        ]),
        Line::from(vec![
            Span::styled("  K / a / m / r   ", Style::default().fg(theme.amber)),
            Span::raw("Toggle KVM / Toggle Audio / Mirror repair / Refresh"),
        ]),
        Line::from(vec![
            Span::styled("  w / L / S / x X ", Style::default().fg(theme.amber)),
            Span::raw("Hosts tab: Wake / Lock / Sleep / Kill Session / Kill All"),
        ]),
        Line::from(vec![
            Span::styled("  d / f / g G / q ", Style::default().fg(theme.amber)),
            Span::raw("mDNS scan / Log filter / Top-Bottom / Quit (Ctrl+C)"),
        ]),
    ];

    frame.render_widget(Paragraph::new(lines).block(block).wrap(Wrap { trim: true }), modal_rect);
}

fn wrapped_line_count(text: &str, max_width: usize) -> usize {
    if max_width == 0 {
        return 1;
    }
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return 1;
    }
    let mut rows = 1usize;
    // Account for up to 2 leading spaces on first line if present.
    let leading = text.len().saturating_sub(text.trim_start().len());
    let mut col = leading.min(max_width);
    for word in trimmed.split_whitespace() {
        let wlen = crate::ui::table::visible_width(word);
        if col == 0 {
            if wlen <= max_width {
                col = wlen;
            } else {
                rows += (wlen - 1) / max_width;
                col = wlen % max_width;
                if col == 0 {
                    col = max_width;
                }
            }
        } else if col + 1 + wlen <= max_width {
            col += 1 + wlen;
        } else {
            rows += 1;
            if wlen <= max_width {
                col = wlen;
            } else {
                rows += (wlen - 1) / max_width;
                col = wlen % max_width;
                if col == 0 {
                    col = max_width;
                }
            }
        }
    }
    rows
}

pub fn render_confirm_modal(frame: &mut Frame, area: Rect, action: &ConfirmAction, theme: &TuiTheme) {
    let horiz_margin = if area.width >= 52 { 4 } else { 2 };
    let modal_w = area
        .width
        .saturating_sub(horiz_margin)
        .min(64)
        .max(1)
        .min(area.width);
    let inner_w = modal_w.saturating_sub(2).max(1) as usize;
    let summary_text = format!("  {}", action.summary());
    let detail_text = format!("  {}", action.detail());
    let compact_footer = inner_w < 38;
    let footer_text = if compact_footer {
        "[y/Enter] Confirm [n/Esc] Cancel"
    } else {
        "  [y/Enter] Confirm   [n/Esc] Cancel"
    };

    let core_rows = wrapped_line_count(&summary_text, inner_w)
        + wrapped_line_count(&detail_text, inner_w)
        + wrapped_line_count(footer_text, inner_w);
    let avail_h = area
        .height
        .saturating_sub(if area.height > 12 { 2 } else { 0 })
        .max(1);
    let max_inner_h = avail_h.saturating_sub(2) as usize;
    let add_gap = core_rows + 1 <= max_inner_h;
    let add_top_pad = core_rows + 2 <= max_inner_h;
    let extra_blanks = usize::from(add_gap) + usize::from(add_top_pad);
    let modal_h = ((core_rows + extra_blanks + 2) as u16).min(avail_h).max(1);
    let modal_rect = Rect::new(
        area.x + area.width.saturating_sub(modal_w) / 2,
        area.y + area.height.saturating_sub(modal_h) / 2,
        modal_w,
        modal_h,
    );

    frame.render_widget(Clear, modal_rect);
    let accent = match action.tone() {
        ConfirmTone::Danger => theme.crimson,
        ConfirmTone::Warning => theme.orange,
    };
    let confirm_key_color = match action.tone() {
        ConfirmTone::Danger => theme.crimson,
        ConfirmTone::Warning => theme.emerald,
    };
    let block = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(accent).add_modifier(Modifier::BOLD))
        .style(Style::default().bg(theme.elevated).fg(theme.text))
        .title(Span::styled(
            action.dialog_title(),
            Style::default().fg(accent).add_modifier(Modifier::BOLD),
        ));

    let mut lines = Vec::with_capacity(6);
    if add_top_pad {
        lines.push(Line::from(""));
    }
    lines.push(Line::from(Span::styled(
        summary_text,
        Style::default().fg(theme.text).add_modifier(Modifier::BOLD),
    )));
    lines.push(Line::from(Span::styled(
        detail_text,
        Style::default().fg(theme.muted),
    )));
    if add_gap {
        lines.push(Line::from(""));
    }
    lines.push(Line::from(vec![
        Span::styled(
            if compact_footer { "[y/Enter] " } else { "  [y/Enter] " },
            Style::default().fg(confirm_key_color).add_modifier(Modifier::BOLD),
        ),
        Span::styled("Confirm", Style::default().fg(theme.text).add_modifier(Modifier::BOLD)),
        Span::raw(if compact_footer { " " } else { "   " }),
        Span::styled(
            "[n/Esc] ",
            Style::default().fg(theme.amber).add_modifier(Modifier::BOLD),
        ),
        Span::styled("Cancel", Style::default().fg(theme.muted)),
    ]));
    frame.render_widget(Paragraph::new(lines).block(block).wrap(Wrap { trim: true }), modal_rect);
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::backend::TestBackend;
    use ratatui::Terminal;

    #[test]
    fn renders_warning_and_danger_confirm_modals_across_sizes() {
        let cases = [
            (ConfirmAction::WakeSelectedHost("win-pc".into()), "! Confirm Action", "Send Wake-on-LAN to host 'win-pc'?"),
            (ConfirmAction::SwitchMode("split"), "! Confirm Action", "Switch display to Split PBP?"),
            (ConfirmAction::LockHost("win-pc".into()), "! Confirm Action", "Lock host 'win-pc'?"),
            (ConfirmAction::SleepHost("win-pc".into()), "DANGER", "Put host 'win-pc' to sleep?"),
            (ConfirmAction::KillSession("rs-1".into()), "! Confirm Action", "Disconnect remote session 'rs-1'?"),
            (ConfirmAction::KillAllSessions, "DANGER", "Terminate ALL active remote sessions?"),
            (ConfirmAction::MirrorRepair, "! Confirm Action", "Repair display mirroring topology?"),
            (ConfirmAction::SwapPbp, "! Confirm Action", "Swap Split PBP left/right sides?"),
            (ConfirmAction::StopKvm, "! Confirm Action", "Stop active KVM keyboard/mouse bridge?"),
            (ConfirmAction::StopAudio, "! Confirm Action", "Stop active 48 kHz LAN audio bridge?"),
        ];
        for (w, h) in [(46, 12), (46, 16), (60, 18), (80, 24), (120, 32)] {
            for (action, title_snip, prompt_snip) in &cases {
                let mut term = Terminal::new(TestBackend::new(w, h)).unwrap();
                let theme = TuiTheme::truecolor();
                term.draw(|f| render_confirm_modal(f, f.area(), action, &theme)).unwrap();
                let buf = term.backend().buffer();
                let mut txt = String::new();
                for y in 0..buf.area.height {
                    for x in 0..buf.area.width {
                        txt.push_str(buf[(x, y)].symbol());
                    }
                    txt.push('\n');
                }
                assert!(txt.contains(title_snip), "missing title '{title_snip}' at {w}x{h}:\n{txt}");
                assert!(txt.contains(prompt_snip), "missing prompt '{prompt_snip}' at {w}x{h}:\n{txt}");
                assert!(txt.contains("[y/Enter] Confirm"), "missing confirm footer at {w}x{h}:\n{txt}");
                assert!(txt.contains("[n/Esc] Cancel"), "missing cancel footer at {w}x{h}:\n{txt}");
            }
        }
    }
}
