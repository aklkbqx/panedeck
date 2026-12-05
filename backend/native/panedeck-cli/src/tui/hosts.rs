use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Cell, Paragraph, Row, Table, TableState, Wrap};
use ratatui::Frame;

use crate::tui::app::{AppState, HostsSubPane};
use crate::tui::widgets::active_panel_block;

pub fn render_hosts_view(frame: &mut Frame, area: Rect, state: &AppState) {
    if area.height < 16 {
        let chunks = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Length(1), Constraint::Min(4)])
            .split(area);
        render_compact_hosts_bar(frame, chunks[0], state);
        match state.hosts_pane {
            HostsSubPane::Hosts => render_hosts_table(frame, chunks[1], state),
            HostsSubPane::Sessions => render_remote_sessions_table(frame, chunks[1], state),
            HostsSubPane::Relays => render_lan_relays_table(frame, chunks[1], state),
        }
        return;
    }

    let compact = area.height < 18;
    let constraints = if compact {
        vec![Constraint::Percentage(40), Constraint::Percentage(30), Constraint::Percentage(30)]
    } else {
        vec![Constraint::Percentage(42), Constraint::Percentage(30), Constraint::Percentage(28)]
    };
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints(constraints)
        .split(area);

    render_hosts_table(frame, chunks[0], state);
    render_remote_sessions_table(frame, chunks[1], state);
    render_lan_relays_table(frame, chunks[2], state);
}

fn render_compact_hosts_bar(frame: &mut Frame, area: Rect, state: &AppState) {
    let theme = &state.theme;
    let hosts_lbl = format!("Hosts ({})", state.snapshot.hosts_status.len());
    let sess_lbl = format!("Sessions ({})", state.remote_sessions.len());
    let relays_lbl = format!("Relays ({})", state.discovered_peers.len());
    let style_for = |pane: HostsSubPane| {
        if state.hosts_pane == pane {
            Style::default().fg(theme.amber).add_modifier(Modifier::BOLD)
        } else {
            Style::default().fg(theme.muted)
        }
    };
    let mut spans = vec![
        Span::styled(" ", Style::default()),
        Span::styled(hosts_lbl, style_for(HostsSubPane::Hosts)),
        Span::styled(" · ", Style::default().fg(theme.border)),
        Span::styled(sess_lbl, style_for(HostsSubPane::Sessions)),
        Span::styled(" · ", Style::default().fg(theme.border)),
        Span::styled(relays_lbl, style_for(HostsSubPane::Relays)),
    ];
    if area.width >= 52 {
        spans.push(Span::styled("  [Space] Switch", Style::default().fg(theme.dim)));
    }
    frame.render_widget(Paragraph::new(Line::from(spans)), area);
}

fn render_hosts_table(frame: &mut Frame, area: Rect, state: &AppState) {
    let theme = &state.theme;
    let focused = state.hosts_pane == HostsSubPane::Hosts;
    let narrow = area.width < 66;
    let hdr = if narrow {
        Row::new(vec!["HOST", "PWR", "REMOTE", "WAKE"])
    } else {
        Row::new(vec!["HOST", "POWER", "PROVIDER", "REMOTE", "LOCK", "WAKE"])
    }
    .style(Style::default().fg(theme.muted).add_modifier(Modifier::BOLD));

    let hosts = state.sorted_hosts();
    let title = if narrow {
        "Hosts ([w] Wake [L] Lock [S] Sleep)"
    } else {
        "Hosts & Power ([w] Wake · [L] Lock · [S] Sleep)"
    };
    let blk = active_panel_block(title, focused, theme);
    if hosts.is_empty() {
        let msg = if state.is_daemon() {
            "  No hosts configured in hosts[] — add hosts in Settings"
        } else {
            "  Daemon offline — start daemon for multi-host WoL & OS Power"
        };
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(msg, Style::default().fg(theme.muted))))
                .wrap(Wrap { trim: true })
                .block(blk),
            area,
        );
        return;
    }
    let rows: Vec<Row> = hosts
        .iter()
        .map(|(id, st)| {
            let p_color = match st.power_state.as_str() {
                "online" => theme.emerald,
                "waking" => theme.amber,
                _ => theme.muted,
            };
            let lock_lbl = match st.lock_screen_active {
                Some(true) => "LOCKED",
                Some(false) => "OPEN",
                None => "-",
            };
            let (remote_lbl, remote_color) = if st.remote_ready {
                ("READY", theme.emerald)
            } else if st.touchpad_ready == Some(true) {
                ("TOUCHPAD", theme.sky)
            } else {
                ("OFF", theme.dim)
            };
            if narrow {
                let state_col = if st.lock_screen_active == Some(true) && st.wake_stage == "idle" {
                    "LOCKED".to_string()
                } else {
                    st.wake_stage.clone()
                };
                Row::new(vec![
                    Cell::from((*id).clone()).style(Style::default().fg(theme.text)),
                    Cell::from(st.power_state.to_ascii_uppercase()).style(Style::default().fg(p_color)),
                    Cell::from(remote_lbl).style(Style::default().fg(remote_color)),
                    Cell::from(state_col).style(Style::default().fg(theme.amber)),
                ])
            } else {
                Row::new(vec![
                    Cell::from((*id).clone()).style(Style::default().fg(theme.text)),
                    Cell::from(st.power_state.to_ascii_uppercase()).style(Style::default().fg(p_color)),
                    Cell::from(st.remote_provider.clone()).style(Style::default().fg(theme.sky)),
                    Cell::from(remote_lbl).style(Style::default().fg(remote_color)),
                    Cell::from(lock_lbl).style(Style::default().fg(theme.muted)),
                    Cell::from(st.wake_stage.clone()).style(Style::default().fg(theme.amber)),
                ])
            }
        })
        .collect();

    let widths: Vec<Constraint> = if narrow {
        vec![
            Constraint::Min(9),
            Constraint::Length(7),
            Constraint::Length(9),
            Constraint::Length(8),
        ]
    } else {
        vec![
            Constraint::Length(14),
            Constraint::Length(9),
            Constraint::Length(14),
            Constraint::Length(9),
            Constraint::Length(7),
            Constraint::Min(10),
        ]
    };
    let tbl = Table::new(rows, widths)
        .header(hdr)
        .row_highlight_style(theme.row_highlight_style())
        .block(blk);

    let mut ts = TableState::default();
    if focused && !hosts.is_empty() {
        ts.select(Some(state.selected_host.min(hosts.len() - 1)));
    }
    frame.render_stateful_widget(tbl, area, &mut ts);
}

fn render_remote_sessions_table(frame: &mut Frame, area: Rect, state: &AppState) {
    let theme = &state.theme;
    let focused = state.hosts_pane == HostsSubPane::Sessions;
    let narrow = area.width < 66;
    let hdr = if narrow {
        Row::new(vec!["ID", "HOST", "PROV", "STATE"])
    } else {
        Row::new(vec!["ID", "HOST", "PROVIDER", "TRANSPORT", "STATE"])
    }
    .style(Style::default().fg(theme.muted).add_modifier(Modifier::BOLD));

    let title = if narrow {
        format!(
            "Sessions {}/{} ([x/X] Kill)",
            state.remote_sessions.len(),
            state.remote_max_sessions
        )
    } else {
        format!(
            "Remote Sessions {}/{} ([x] Kill · [X] Kill All)",
            state.remote_sessions.len(),
            state.remote_max_sessions
        )
    };
    let blk = active_panel_block(&title, focused, theme);
    if state.remote_sessions.is_empty() {
        let msg = format!(
            "  No active remote sessions (0/{} · gateway {})",
            state.remote_max_sessions,
            if state.remote_gateway_configured { "ready" } else { "unset" }
        );
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(msg, Style::default().fg(theme.muted))))
                .wrap(Wrap { trim: true })
                .block(blk),
            area,
        );
        return;
    }
    let rows: Vec<Row> = state
        .remote_sessions
        .iter()
        .map(|s| {
            let short_id: String = s.id.chars().take(if narrow { 8 } else { 10 }).collect();
            if narrow {
                Row::new(vec![
                    Cell::from(short_id).style(Style::default().fg(theme.amber)),
                    Cell::from(s.host_label.clone()).style(Style::default().fg(theme.text)),
                    Cell::from(s.provider.clone()).style(Style::default().fg(theme.sky)),
                    Cell::from(s.state.clone()).style(Style::default().fg(theme.emerald)),
                ])
            } else {
                Row::new(vec![
                    Cell::from(short_id).style(Style::default().fg(theme.amber)),
                    Cell::from(s.host_label.clone()).style(Style::default().fg(theme.text)),
                    Cell::from(s.provider.clone()).style(Style::default().fg(theme.sky)),
                    Cell::from(s.transport.clone()).style(Style::default().fg(theme.muted)),
                    Cell::from(s.state.clone()).style(Style::default().fg(theme.emerald)),
                ])
            }
        })
        .collect();

    let widths: Vec<Constraint> = if narrow {
        vec![
            Constraint::Length(9),
            Constraint::Min(10),
            Constraint::Length(10),
            Constraint::Length(8),
        ]
    } else {
        vec![
            Constraint::Length(12),
            Constraint::Length(16),
            Constraint::Length(14),
            Constraint::Length(14),
            Constraint::Min(10),
        ]
    };
    let tbl = Table::new(rows, widths)
        .header(hdr)
        .row_highlight_style(theme.row_highlight_style())
        .block(blk);

    let mut ts = TableState::default();
    if focused && !state.remote_sessions.is_empty() {
        ts.select(Some(state.selected_session.min(state.remote_sessions.len() - 1)));
    }
    frame.render_stateful_widget(tbl, area, &mut ts);
}

fn render_lan_relays_table(frame: &mut Frame, area: Rect, state: &AppState) {
    let theme = &state.theme;
    let focused = state.hosts_pane == HostsSubPane::Relays;
    let narrow = area.width < 66;
    let hdr = if narrow {
        Row::new(vec!["NAME", "OS", "HOST:PORT"])
    } else {
        Row::new(vec!["NAME", "OS", "HOST:PORT", "URL"])
    }
    .style(Style::default().fg(theme.muted).add_modifier(Modifier::BOLD));

    let title = if narrow {
        "LAN Relays ([d] Scan · [Space])"
    } else {
        "LAN Peer Relays ([d] mDNS Scan · [Space] Switch Pane)"
    };
    let blk = active_panel_block(title, focused, theme);
    if state.discovered_peers.is_empty() {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                "  Press [d] to run non-blocking _panedeck-peer._tcp.local. mDNS scan",
                Style::default().fg(theme.muted),
            )))
            .wrap(Wrap { trim: true })
            .block(blk),
            area,
        );
        return;
    }
    let rows: Vec<Row> = state
        .discovered_peers
        .iter()
        .map(|p| {
            if narrow {
                Row::new(vec![
                    Cell::from(p.name.clone()).style(Style::default().fg(theme.text)),
                    Cell::from(p.os.clone()).style(Style::default().fg(theme.amber)),
                    Cell::from(format!("{}:{}", p.host, p.port)).style(Style::default().fg(theme.muted)),
                ])
            } else {
                Row::new(vec![
                    Cell::from(p.name.clone()).style(Style::default().fg(theme.text)),
                    Cell::from(p.os.clone()).style(Style::default().fg(theme.amber)),
                    Cell::from(format!("{}:{}", p.host, p.port)).style(Style::default().fg(theme.muted)),
                    Cell::from(p.url.clone()).style(Style::default().fg(theme.sky)),
                ])
            }
        })
        .collect();

    let widths: Vec<Constraint> = if narrow {
        vec![
            Constraint::Min(10),
            Constraint::Length(7),
            Constraint::Min(14),
        ]
    } else {
        vec![
            Constraint::Length(16),
            Constraint::Length(9),
            Constraint::Length(20),
            Constraint::Min(16),
        ]
    };
    let tbl = Table::new(rows, widths)
        .header(hdr)
        .row_highlight_style(theme.row_highlight_style())
        .block(blk);

    let mut ts = TableState::default();
    if focused && !state.discovered_peers.is_empty() {
        ts.select(Some(state.selected_peer.min(state.discovered_peers.len() - 1)));
    }
    frame.render_stateful_widget(tbl, area, &mut ts);
}
