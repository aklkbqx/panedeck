use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Cell, Clear, Paragraph, Row, Table, Wrap};
use ratatui::Frame;

use crate::tui::app::AppState;
use crate::tui::widgets::panel_block;
use crate::ui::theme::{format_input_value, AMBER, CRIMSON, ELEVATED, EMERALD, MUTED, ORANGE, SKY, TEXT};

pub fn render_vcp_inspector(frame: &mut Frame, area: Rect, state: &AppState) {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Min(5), Constraint::Length(3)])
        .split(area);

    let map = if state.vcp_snapshot.is_empty() {
        &state.snapshot.ddc.values
    } else {
        &state.vcp_snapshot
    };

    let rows: Vec<Row> = map
        .iter()
        .map(|(code, v)| {
            let decoded = if code.eq_ignore_ascii_case("0x60") {
                format_input_value(v.current)
            } else {
                String::new()
            };
            Row::new(vec![
                Cell::from(code.clone()).style(Style::default().fg(AMBER)),
                Cell::from(v.current.to_string()).style(Style::default().fg(TEXT)),
                Cell::from(v.max.to_string()).style(Style::default().fg(MUTED)),
                Cell::from(decoded).style(Style::default().fg(SKY)),
            ])
        })
        .collect();

    let hdr = Row::new(vec!["CODE", "CURRENT", "MAX", "DECODED"])
        .style(Style::default().fg(MUTED).add_modifier(Modifier::BOLD));

    let tbl = Table::new(
        rows,
        [
            Constraint::Length(8),
            Constraint::Length(10),
            Constraint::Length(10),
            Constraint::Min(14),
        ],
    )
    .header(hdr)
    .block(panel_block("Read-Only Safe VCP Registers"));
    frame.render_widget(tbl, chunks[0]);

    let guard_note = Paragraph::new(
        "  Hard-blocked factory-reset VCP codes: 0x04, 0x05, 0x06, 0x08, 0x0A, 0xB0",
    )
    .style(Style::default().fg(CRIMSON))
    .block(panel_block("Safety Policy"));
    frame.render_widget(guard_note, chunks[1]);
}

pub fn render_logs_view(frame: &mut Frame, area: Rect, state: &AppState) {
    let hdr = Row::new(vec!["TIME", "LVL", "CAT", "MESSAGE", "MS"])
        .style(Style::default().fg(MUTED).add_modifier(Modifier::BOLD));

    let rows: Vec<Row> = if state.logs.is_empty() {
        vec![Row::new(vec![
            Cell::from("-"),
            Cell::from("-"),
            Cell::from("-"),
            Cell::from("No daemon logs loaded (available when daemon is running)"),
            Cell::from("-"),
        ])
        .style(Style::default().fg(MUTED))]
    } else {
        state
            .logs
            .iter()
            .skip(state.log_scroll)
            .map(|e| {
                let ts = e.ts.get(11..19).unwrap_or(e.ts.as_str()).to_string();
                let lvl_color = match e.level.as_str() {
                    "error" => CRIMSON,
                    "warn" => ORANGE,
                    "debug" => MUTED,
                    _ => EMERALD,
                };
                Row::new(vec![
                    Cell::from(ts).style(Style::default().fg(MUTED)),
                    Cell::from(e.level.clone()).style(Style::default().fg(lvl_color)),
                    Cell::from(e.category.clone()).style(Style::default().fg(SKY)),
                    Cell::from(e.message.clone()).style(Style::default().fg(TEXT)),
                    Cell::from(
                        e.duration_ms
                            .map(|ms| ms.to_string())
                            .unwrap_or_else(|| "-".into()),
                    )
                    .style(Style::default().fg(MUTED)),
                ])
            })
            .collect()
    };

    let tbl = Table::new(
        rows,
        [
            Constraint::Length(9),
            Constraint::Length(6),
            Constraint::Length(11),
            Constraint::Min(20),
            Constraint::Length(6),
        ],
    )
    .header(hdr)
    .block(panel_block("Live Event Logs ([j/k] Scroll)"));
    frame.render_widget(tbl, area);
}

pub fn render_peers_view(frame: &mut Frame, area: Rect, state: &AppState) {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(4), Constraint::Min(6)])
        .split(area);

    let ph = &state.snapshot.peer_health;
    let health_p = Paragraph::new(vec![
        Line::from(vec![
            Span::styled("  Configured: ", Style::default().fg(MUTED)),
            Span::styled(
                if ph.configured { "yes" } else { "no" },
                Style::default().fg(TEXT),
            ),
            Span::styled("   Reachable: ", Style::default().fg(MUTED)),
            Span::styled(
                if ph.reachable { "ONLINE" } else { "OFFLINE" },
                Style::default().fg(if ph.reachable { EMERALD } else { MUTED }),
            ),
        ]),
        Line::from(vec![
            Span::styled("  Endpoint:   ", Style::default().fg(MUTED)),
            Span::styled(
                ph.url.as_deref().unwrap_or("-"),
                Style::default().fg(SKY),
            ),
        ]),
    ])
    .block(panel_block("Configured Peer Relay"));
    frame.render_widget(health_p, chunks[0]);

    let hdr = Row::new(vec!["NAME", "OS", "HOST:PORT", "URL"])
        .style(Style::default().fg(MUTED).add_modifier(Modifier::BOLD));
    let rows: Vec<Row> = if state.discovered_peers.is_empty() {
        vec![Row::new(vec![
            Cell::from("-"),
            Cell::from("-"),
            Cell::from("-"),
            Cell::from("Press [d] to run _panedeck-peer._tcp.local. mDNS discovery"),
        ])
        .style(Style::default().fg(MUTED))]
    } else {
        state
            .discovered_peers
            .iter()
            .map(|p| {
                Row::new(vec![
                    Cell::from(p.name.clone()).style(Style::default().fg(TEXT)),
                    Cell::from(p.os.clone()).style(Style::default().fg(AMBER)),
                    Cell::from(format!("{}:{}", p.host, p.port)).style(Style::default().fg(MUTED)),
                    Cell::from(p.url.clone()).style(Style::default().fg(SKY)),
                ])
            })
            .collect()
    };

    let tbl = Table::new(
        rows,
        [
            Constraint::Length(18),
            Constraint::Length(9),
            Constraint::Length(20),
            Constraint::Min(18),
        ],
    )
    .header(hdr)
    .block(panel_block("Discovered LAN Relays ([d] Scan)"));
    frame.render_widget(tbl, chunks[1]);
}

pub fn render_help_modal(frame: &mut Frame, area: Rect) {
    let w = area.width.saturating_sub(4).min(68).max(24);
    let h = area.height.saturating_sub(4).min(18).max(10);
    let x = area.x + (area.width.saturating_sub(w)) / 2;
    let y = area.y + (area.height.saturating_sub(h)) / 2;
    let modal_rect = Rect::new(x, y, w, h);

    frame.render_widget(Clear, modal_rect);
    let block = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(AMBER))
        .style(Style::default().bg(ELEVATED).fg(TEXT))
        .title(Span::styled(
            " PaneDeck Keybindings (Esc / ? to close) ",
            Style::default().fg(AMBER).add_modifier(Modifier::BOLD),
        ));

    let lines = vec![
        Line::from(vec![
            Span::styled("  Tab / o v l p   ", Style::default().fg(AMBER)),
            Span::raw("Switch Console, VCP Inspector, Logs, Peers"),
        ]),
        Line::from(vec![
            Span::styled("  j / k / Up / Dn ", Style::default().fg(AMBER)),
            Span::raw("Select display (or scroll logs in Logs tab)"),
        ]),
        Line::from(vec![
            Span::styled("  1 / 2 / 3       ", Style::default().fg(AMBER)),
            Span::raw("Switch mode: Primary Full / Split PBP / Peer Full"),
        ]),
        Line::from(vec![
            Span::styled("  + / -           ", Style::default().fg(AMBER)),
            Span::raw("Adjust brightness ±5% (VCP 0x10)"),
        ]),
        Line::from(vec![
            Span::styled("  s / u / K / a   ", Style::default().fg(AMBER)),
            Span::raw("Swap PBP sides / Toggle USB / Toggle KVM / Toggle Audio"),
        ]),
        Line::from(vec![
            Span::styled("  w / m / d / r   ", Style::default().fg(AMBER)),
            Span::raw("Wake peer (WOL) / Mirror repair / mDNS scan / Force refresh"),
        ]),
        Line::from(vec![
            Span::styled("  q / Ctrl+C      ", Style::default().fg(AMBER)),
            Span::raw("Exit console"),
        ]),
    ];

    let p = Paragraph::new(lines).block(block).wrap(Wrap { trim: true });
    frame.render_widget(p, modal_rect);
}
