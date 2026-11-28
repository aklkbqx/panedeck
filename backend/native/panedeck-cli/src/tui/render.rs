use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{
    Block, BorderType, Borders, Cell, Clear, Gauge, List, ListItem, Paragraph, Row, Table, Tabs,
    Wrap,
};
use ratatui::Frame;

use crate::transport::TransportMode;
use crate::tui::app::{AppState, TuiView};
use crate::ui::theme::{
    format_input_value, AMBER, BORDER, CANVAS, CRIMSON, ELEVATED, EMERALD, MUTED, ORANGE, SKY,
    TEXT,
};

fn panel_block(title: &str) -> Block<'_> {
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

pub fn render_app(frame: &mut Frame, state: &AppState) {
    let area = frame.area();
    frame.render_widget(Block::default().style(Style::default().bg(CANVAS)), area);

    let root = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(3),
            Constraint::Min(10),
            Constraint::Length(1),
        ])
        .split(area);

    render_header(frame, root[0], state);

    let body = if area.width >= 84 {
        Layout::default()
            .direction(Direction::Horizontal)
            .constraints([Constraint::Percentage(34), Constraint::Percentage(66)])
            .split(root[1])
    } else {
        Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Percentage(42), Constraint::Percentage(58)])
            .split(root[1])
    };

    render_left_pane(frame, body[0], state);
    render_right_pane(frame, body[1], state);
    render_footer(frame, root[2], state);

    if state.show_help {
        render_help_modal(frame, area);
    }
}

fn render_header(frame: &mut Frame, area: Rect, state: &AppState) {
    let mode_text = state
        .snapshot
        .active_mode
        .as_deref()
        .unwrap_or("unknown")
        .to_ascii_uppercase();
    let mode_color = match mode_text.as_str() {
        "SPLIT" => SKY,
        "WINDOWS" => ORANGE,
        "MAC" => EMERALD,
        _ => MUTED,
    };

    let transport_label = match &state.transport_mode {
        TransportMode::Daemon { .. } if state.sse_connected => "DAEMON · SSE LIVE",
        TransportMode::Daemon { .. } => "DAEMON · POLL",
        TransportMode::Direct => "DIRECT HW",
        TransportMode::Sim => "SIMULATOR",
    };
    let transport_color = match &state.transport_mode {
        TransportMode::Daemon { .. } if state.sse_connected => EMERALD,
        TransportMode::Daemon { .. } => SKY,
        TransportMode::Direct => AMBER,
        TransportMode::Sim => SKY,
    };

    let mon_name = state
        .snapshot
        .displays
        .get(state.selected_display)
        .map(|d| d.name.as_str())
        .or_else(|| {
            if state.snapshot.display.name.is_empty() {
                None
            } else {
                Some(state.snapshot.display.name.as_str())
            }
        })
        .unwrap_or("No Monitor");

    let header_line = Line::from(vec![
        Span::styled(
            " PANEDECK ",
            Style::default()
                .bg(AMBER)
                .fg(CANVAS)
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled(
            format!(" v{} ", env!("CARGO_PKG_VERSION")),
            Style::default().fg(MUTED),
        ),
        Span::styled(" │ ", Style::default().fg(BORDER)),
        Span::styled("MODE ", Style::default().fg(MUTED)),
        Span::styled(
            mode_text,
            Style::default().fg(mode_color).add_modifier(Modifier::BOLD),
        ),
        Span::styled(" │ ", Style::default().fg(BORDER)),
        Span::styled(
            transport_label,
            Style::default()
                .fg(transport_color)
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled(" │ ", Style::default().fg(BORDER)),
        Span::styled(mon_name, Style::default().fg(TEXT)),
        Span::styled(
            format!(" ({}ms)", state.refresh_latency_ms),
            Style::default().fg(MUTED),
        ),
    ]);

    let blk = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(BORDER))
        .style(Style::default().bg(ELEVATED).fg(TEXT));
    let p = Paragraph::new(header_line).block(blk);
    frame.render_widget(p, area);
}

fn render_left_pane(frame: &mut Frame, area: Rect, state: &AppState) {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Min(6),
            Constraint::Length(5),
            Constraint::Length(6),
        ])
        .split(area);

    // Displays selector
    let disp_items: Vec<ListItem> = if state.snapshot.displays.is_empty() {
        vec![ListItem::new(Line::from(Span::styled(
            "  No displays detected",
            Style::default().fg(MUTED),
        )))]
    } else {
        state
            .snapshot
            .displays
            .iter()
            .enumerate()
            .map(|(i, d)| {
                let selected = i == state.selected_display;
                let cursor = if selected { "▸ " } else { "  " };
                let res = match (d.pixel_width, d.pixel_height) {
                    (Some(w), Some(h)) => format!("{w}×{h}"),
                    _ => String::new(),
                };
                let ddc_tag = if d.ddc_supported { "DDC" } else { "SW" };
                let line = Line::from(vec![
                    Span::styled(
                        cursor,
                        Style::default().fg(if selected { AMBER } else { MUTED }),
                    ),
                    Span::styled(
                        d.name.clone(),
                        Style::default()
                            .fg(if selected { AMBER } else { TEXT })
                            .add_modifier(if selected {
                                Modifier::BOLD
                            } else {
                                Modifier::empty()
                            }),
                    ),
                    Span::styled(
                        format!("  {res} [{ddc_tag}]"),
                        Style::default().fg(MUTED),
                    ),
                ]);
                ListItem::new(line)
            })
            .collect()
    };
    frame.render_widget(List::new(disp_items).block(panel_block("Displays")), chunks[0]);

    // Mode Deck
    let cur = state.snapshot.active_mode.as_deref().unwrap_or("");
    let modes_p = Paragraph::new(vec![
        render_mode_line(cur, "1", "mac", "Primary Full"),
        render_mode_line(cur, "2", "split", "Split PBP Dual"),
        render_mode_line(cur, "3", "windows", "Secondary Full"),
    ])
    .block(panel_block("Mode Deck"));
    frame.render_widget(modes_p, chunks[1]);

    // Bridges summary
    let usb_on = state.snapshot.usb_hub.hub_attached_to_mac;
    let kvm_on = state.snapshot.kvm.server_running;
    let audio_on = state.snapshot.audio.active;
    let peer_on = state.snapshot.peer_health.reachable;
    let bridges_p = Paragraph::new(vec![
        render_bridge_line(
            "USB",
            usb_on,
            if usb_on { "Primary Host" } else { "Peer / Idle" },
        ),
        render_bridge_line(
            "KVM",
            kvm_on,
            if kvm_on {
                state.snapshot.kvm.layout.as_str()
            } else {
                "Stopped"
            },
        ),
        render_bridge_line(
            "Audio",
            audio_on,
            if audio_on {
                &state.snapshot.audio.state
            } else {
                "Idle"
            },
        ),
        render_bridge_line(
            "Peer",
            peer_on,
            state
                .snapshot
                .peer_health
                .url
                .as_deref()
                .unwrap_or("Not paired"),
        ),
    ])
    .block(panel_block("Bridges"));
    frame.render_widget(bridges_p, chunks[2]);
}

fn render_mode_line(cur: &str, key_num: &'static str, id: &str, label: &'static str) -> Line<'static> {
    let active = cur == id;
    Line::from(vec![
        Span::styled(
            if active { " ● " } else { " ○ " },
            Style::default().fg(if active { AMBER } else { MUTED }),
        ),
        Span::styled(format!("[{key_num}] "), Style::default().fg(MUTED)),
        Span::styled(
            label,
            Style::default()
                .fg(if active { AMBER } else { TEXT })
                .add_modifier(if active {
                    Modifier::BOLD
                } else {
                    Modifier::empty()
                }),
        ),
    ])
}

fn render_bridge_line(label: &str, ok: bool, detail: &str) -> Line<'static> {
    Line::from(vec![
        Span::styled(
            if ok { " ● " } else { " ○ " },
            Style::default().fg(if ok { EMERALD } else { MUTED }),
        ),
        Span::styled(format!("{label:<6} "), Style::default().fg(TEXT)),
        Span::styled(detail.to_string(), Style::default().fg(MUTED)),
    ])
}

fn render_right_pane(frame: &mut Frame, area: Rect, state: &AppState) {
    let has_toast = state.status_toast.is_some();
    let constraints = if has_toast {
        vec![
            Constraint::Length(3),
            Constraint::Min(6),
            Constraint::Length(1),
        ]
    } else {
        vec![Constraint::Length(3), Constraint::Min(6)]
    };
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints(constraints)
        .split(area);

    let tab_titles = vec![
        "[o] Overview",
        "[v] VCP Inspector",
        "[l] Logs",
        "[p] Peers",
    ];
    let tabs = Tabs::new(tab_titles)
        .select(state.active_view.index())
        .block(panel_block("Inspector"))
        .style(Style::default().fg(MUTED))
        .highlight_style(Style::default().fg(AMBER).add_modifier(Modifier::BOLD))
        .divider(Span::styled(" │ ", Style::default().fg(BORDER)));
    frame.render_widget(tabs, chunks[0]);

    match state.active_view {
        TuiView::Overview => render_overview(frame, chunks[1], state),
        TuiView::VcpInspector => render_vcp_inspector(frame, chunks[1], state),
        TuiView::Logs => render_logs_view(frame, chunks[1], state),
        TuiView::Peers => render_peers_view(frame, chunks[1], state),
    }

    if let Some((msg, is_err, _)) = &state.status_toast {
        let style = Style::default()
            .fg(if *is_err { CRIMSON } else { EMERALD })
            .bg(CANVAS)
            .add_modifier(Modifier::BOLD);
        frame.render_widget(Paragraph::new(format!("  {msg}")).style(style), chunks[2]);
    }
}

fn render_overview(frame: &mut Frame, area: Rect, state: &AppState) {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(3),
            Constraint::Length(3),
            Constraint::Length(3),
            Constraint::Min(5),
        ])
        .split(area);

    let bri = state.snapshot.ddc.values.get("0x10").map(|v| (v.current, v.max.max(100)));
    let con = state.snapshot.ddc.values.get("0x12").map(|v| (v.current, v.max.max(100)));
    let vol = state.snapshot.ddc.values.get("0x62").map(|v| (v.current, v.max.max(100)));

    let draw_gauge = |frame: &mut Frame, r: Rect, label: &str, reading: Option<(u16, u16)>| {
        let (val, max) = reading.unwrap_or((0, 100));
        let ratio = (val as f64 / max.max(1) as f64).clamp(0.0, 1.0);
        let text = if reading.is_some() {
            format!("{val} / {max}")
        } else {
            "unavailable".to_string()
        };
        let g = Gauge::default()
            .block(panel_block(label))
            .gauge_style(Style::default().fg(AMBER).bg(BORDER))
            .ratio(ratio)
            .label(Span::styled(
                text,
                Style::default().fg(TEXT).add_modifier(Modifier::BOLD),
            ));
        frame.render_widget(g, r);
    };

    draw_gauge(frame, chunks[0], "Brightness (0x10) [+/-]", bri);
    draw_gauge(frame, chunks[1], "Contrast (0x12)", con);
    draw_gauge(frame, chunks[2], "Speaker Volume (0x62)", vol);

    let disp = state.snapshot.displays.get(state.selected_display);
    let input_str = state
        .snapshot
        .ddc
        .values
        .get("0x60")
        .map(|v| format_input_value(v.current))
        .unwrap_or_else(|| "-".into());
    let pbp_str = state
        .snapshot
        .ddc
        .values
        .get("0xA5")
        .map(|v| {
            if v.current > 0 {
                format!("Active ({})", v.current)
            } else {
                "Off (0)".to_string()
            }
        })
        .unwrap_or_else(|| "-".into());
    let prof_str = state
        .snapshot
        .matched_profile
        .as_ref()
        .and_then(|m| m.profile.as_ref())
        .map(|p| format!("{} ({})", p.display_name, if p.verified { "Verified" } else { "Starter" }))
        .unwrap_or_else(|| "-".into());

    let rows = vec![
        Row::new(vec![
            Cell::from("Input Source (0x60)").style(Style::default().fg(MUTED)),
            Cell::from(input_str).style(Style::default().fg(SKY).add_modifier(Modifier::BOLD)),
        ]),
        Row::new(vec![
            Cell::from("PBP Split (0xA5)").style(Style::default().fg(MUTED)),
            Cell::from(pbp_str).style(Style::default().fg(TEXT)),
        ]),
        Row::new(vec![
            Cell::from("EDID / Model").style(Style::default().fg(MUTED)),
            Cell::from(format!(
                "{} · {}",
                disp.and_then(|d| d.edid_pnp.as_deref())
                    .or(state.snapshot.display.edid_pnp.as_deref())
                    .unwrap_or("-"),
                disp.and_then(|d| d.model_hex.as_deref())
                    .or(state.snapshot.display.edid_product_code.as_deref())
                    .unwrap_or("-"),
            ))
            .style(Style::default().fg(TEXT)),
        ]),
        Row::new(vec![
            Cell::from("Profile Match").style(Style::default().fg(MUTED)),
            Cell::from(prof_str).style(Style::default().fg(TEXT)),
        ]),
    ];

    let tbl = Table::new(rows, [Constraint::Length(22), Constraint::Min(20)])
        .block(panel_block("Telemetry"));
    frame.render_widget(tbl, chunks[3]);
}

fn render_vcp_inspector(frame: &mut Frame, area: Rect, state: &AppState) {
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

fn render_logs_view(frame: &mut Frame, area: Rect, state: &AppState) {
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

fn render_peers_view(frame: &mut Frame, area: Rect, state: &AppState) {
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

fn render_footer(frame: &mut Frame, area: Rect, state: &AppState) {
    let line = Line::from(vec![
        Span::styled(" [Tab]", Style::default().fg(AMBER)),
        Span::styled(" View  ", Style::default().fg(MUTED)),
        Span::styled("[j/k]", Style::default().fg(AMBER)),
        Span::styled(
            if state.active_view == TuiView::Logs {
                " Scroll  "
            } else {
                " Display  "
            },
            Style::default().fg(MUTED),
        ),
        Span::styled("[1/2/3]", Style::default().fg(AMBER)),
        Span::styled(" Mode  ", Style::default().fg(MUTED)),
        Span::styled("[+/-]", Style::default().fg(AMBER)),
        Span::styled(" Bright  ", Style::default().fg(MUTED)),
        Span::styled("[s]", Style::default().fg(AMBER)),
        Span::styled(" Swap  ", Style::default().fg(MUTED)),
        Span::styled("[u]", Style::default().fg(AMBER)),
        Span::styled(" USB  ", Style::default().fg(MUTED)),
        Span::styled("[K]", Style::default().fg(AMBER)),
        Span::styled(" KVM  ", Style::default().fg(MUTED)),
        Span::styled("[a]", Style::default().fg(AMBER)),
        Span::styled(" Audio  ", Style::default().fg(MUTED)),
        Span::styled("[r]", Style::default().fg(AMBER)),
        Span::styled(" Refresh  ", Style::default().fg(MUTED)),
        Span::styled("[?]", Style::default().fg(AMBER)),
        Span::styled(" Help  ", Style::default().fg(MUTED)),
        Span::styled("[q]", Style::default().fg(AMBER)),
        Span::styled(" Quit", Style::default().fg(MUTED)),
    ]);
    frame.render_widget(
        Paragraph::new(line).style(Style::default().bg(CANVAS)),
        area,
    );
}

fn render_help_modal(frame: &mut Frame, area: Rect) {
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
            Span::raw("Switch Overview, VCP Inspector, Logs, Peers"),
        ]),
        Line::from(vec![
            Span::styled("  j / k / Up / Dn ", Style::default().fg(AMBER)),
            Span::raw("Select display (or scroll logs in Logs tab)"),
        ]),
        Line::from(vec![
            Span::styled("  1 / 2 / 3       ", Style::default().fg(AMBER)),
            Span::raw("Switch mode: Primary / Split PBP / Secondary"),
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
            Span::raw("Exit dashboard"),
        ]),
    ];

    let p = Paragraph::new(lines).block(block).wrap(Wrap { trim: true });
    frame.render_widget(p, modal_rect);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::{
        AudioInfo, DdcState, DisplayInfo, KvmInfo, PeerDiscovery, PeerHealthInfo, StateSnapshot,
        UsbHubInfo, VcpReading,
    };
    use ratatui::backend::TestBackend;
    use ratatui::buffer::Buffer;
    use ratatui::Terminal;
    use std::collections::BTreeMap;

    fn buffer_to_string(buf: &Buffer) -> String {
        let area = buf.area;
        let mut out = String::new();
        for y in 0..area.height {
            for x in 0..area.width {
                out.push_str(buf[(x, y)].symbol());
            }
            out.push('\n');
        }
        out
    }

    fn sample_state() -> AppState {
        let mut vals = BTreeMap::new();
        vals.insert(
            "0x10".to_string(),
            VcpReading {
                current: 72,
                max: 100,
                vcp_type: 0,
            },
        );
        vals.insert(
            "0x12".to_string(),
            VcpReading {
                current: 50,
                max: 100,
                vcp_type: 0,
            },
        );
        vals.insert(
            "0x60".to_string(),
            VcpReading {
                current: 15,
                max: 255,
                vcp_type: 0,
            },
        );
        vals.insert(
            "0x62".to_string(),
            VcpReading {
                current: 40,
                max: 100,
                vcp_type: 0,
            },
        );

        let snap = StateSnapshot {
            ok: true,
            active_mode: Some("split".to_string()),
            displays: vec![
                DisplayInfo {
                    id: "sim-0".into(),
                    service_index: Some(0),
                    name: "PHL 499P9".into(),
                    pixel_width: Some(5120),
                    pixel_height: Some(1440),
                    edid_pnp: Some("PHL".into()),
                    model_hex: Some("0xC16F".into()),
                    ddc_supported: true,
                    ..Default::default()
                },
                DisplayInfo {
                    id: "sim-1".into(),
                    service_index: Some(1),
                    name: "DELL U2723QE".into(),
                    pixel_width: Some(3840),
                    pixel_height: Some(2160),
                    ddc_supported: true,
                    ..Default::default()
                },
            ],
            usb_hub: UsbHubInfo {
                hub_attached_to_mac: true,
                ..Default::default()
            },
            kvm: KvmInfo {
                server_running: true,
                layout: "mac-left".into(),
                ..Default::default()
            },
            audio: AudioInfo {
                active: false,
                state: "stopped".into(),
                ..Default::default()
            },
            peer_health: PeerHealthInfo {
                configured: true,
                reachable: true,
                url: Some("http://192.168.1.50:3850".into()),
                ..Default::default()
            },
            ddc: DdcState {
                ok: true,
                values: vals,
                ..Default::default()
            },
            ..Default::default()
        };

        let mut app = AppState::new(TransportMode::Sim, snap);
        app.discovered_peers.push(PeerDiscovery {
            name: "win-workstation".into(),
            host: "192.168.1.50".into(),
            port: 3850,
            url: "http://192.168.1.50:3850".into(),
            os: "windows".into(),
        });
        app
    }

    #[test]
    fn renders_overview_and_tabs_at_wide_and_narrow_sizes() {
        for (w, h) in [(120, 36), (72, 24)] {
            let mut term = Terminal::new(TestBackend::new(w, h)).unwrap();
            let mut app = sample_state();

            term.draw(|f| render_app(f, &app)).unwrap();
            let txt = buffer_to_string(term.backend().buffer());
            assert!(txt.contains("PANEDECK"));
            assert!(txt.contains("PHL 499P9"));
            assert!(txt.contains("Brightness"));
            assert!(txt.contains("DisplayPort"));

            app.active_view = TuiView::VcpInspector;
            term.draw(|f| render_app(f, &app)).unwrap();
            let vcp_txt = buffer_to_string(term.backend().buffer());
            assert!(vcp_txt.contains("0x04"));
            assert!(vcp_txt.contains("0x10"));

            app.active_view = TuiView::Logs;
            term.draw(|f| render_app(f, &app)).unwrap();

            app.active_view = TuiView::Peers;
            term.draw(|f| render_app(f, &app)).unwrap();
            let peer_txt = buffer_to_string(term.backend().buffer());
            assert!(peer_txt.contains("win-workstation"));

            app.show_help = true;
            term.draw(|f| render_app(f, &app)).unwrap();
            let help_txt = buffer_to_string(term.backend().buffer());
            assert!(help_txt.contains("Keybindings"));
        }
    }
}
