use ratatui::layout::{Alignment, Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Paragraph};
use ratatui::Frame;

use crate::transport::TransportMode;
use crate::tui::app::AppState;
use crate::tui::rack::{render_compact_overview, render_control_rack_pane};
use crate::tui::widgets::{horizontal_rule, render_mode_chip, vertical_rule};
use crate::ui::table::truncate_visible;
use crate::ui::theme::{format_input_value, TuiTheme};

pub fn render_console_workspace(frame: &mut Frame, area: Rect, state: &mut AppState) {
    state.compact_layout = area.width < 88 || area.height < 21;
    if state.compact_layout {
        render_compact_overview(frame, area, state);
        return;
    }

    let padded = Rect::new(
        area.x.saturating_add(1),
        area.y,
        area.width.saturating_sub(2),
        area.height,
    );
    let cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([
            Constraint::Percentage(57),
            Constraint::Length(3),
            Constraint::Percentage(42),
        ])
        .split(padded);

    render_hardware_stage_pane(frame, cols[0], state);
    vertical_rule(
        frame,
        Rect::new(cols[1].x + 1, cols[1].y, 1, cols[1].height),
        &state.theme,
    );
    render_control_rack_pane(frame, cols[2], state);
}

fn render_hardware_stage_pane(frame: &mut Frame, area: Rect, state: &mut AppState) {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(2),
            Constraint::Min(8),
            Constraint::Length(3),
            Constraint::Length(2),
            Constraint::Length(4),
        ])
        .split(area);

    let cur_mode = state.snapshot.active_mode.as_deref();
    let mode_enabled = state.mode_controls_enabled();

    render_stage_header(frame, chunks[0], state, cur_mode);
    render_monitor_bezel(frame, chunks[1], state, cur_mode);

    let mode_cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([
            Constraint::Percentage(33),
            Constraint::Percentage(34),
            Constraint::Percentage(33),
        ])
        .split(chunks[2]);
    let theme = state.theme;
    let chips = [
        ("mac", "1", "Primary Full", mode_cols[0]),
        ("split", "2", "Split PBP", mode_cols[1]),
        ("windows", "3", "Peer Full", mode_cols[2]),
    ];
    for (id, key, label, rect) in chips {
        render_mode_chip(frame, rect, cur_mode == Some(id), mode_enabled, key, label, &theme);
        state.hit_map.mode_chip_rects.push((id, rect));
    }

    render_stage_actions(frame, chunks[3], state);
    render_bridges_rows(frame, chunks[4], state);
}

fn render_stage_header(frame: &mut Frame, area: Rect, state: &AppState, cur_mode: Option<&str>) {
    let theme = &state.theme;
    let ddc_ok = state.selected_ddc_supported();
    let (mode_heading, sub_label) = match cur_mode {
        Some("mac") => ("Primary Full", if state.is_daemon() { "Primary host full canvas" } else { "Direct display control" }),
        Some("windows") => ("Peer Full", "Secondary host driving full canvas"),
        Some("split") => ("Split PBP 50:50", "Dual workstation picture-by-picture"),
        _ if state.snapshot.displays.is_empty() => ("No Monitor", "Press [r] to re-scan or [D] Doctor"),
        _ if !ddc_ok => ("Software Gamma", "DDC/CI unavailable — software dimming active"),
        _ => ("Direct Monitor", "Hardware DDC/CI active"),
    };

    let (res_label, hz_label) = match state.selected_display_info() {
        Some(d) => {
            let res = match (d.pixel_width, d.pixel_height) {
                (Some(w), Some(h)) => format!("{w} × {h}"),
                _ => "-".to_string(),
            };
            let hz = d
                .refresh_hz
                .map(|h| format!("{h} Hz"))
                .unwrap_or_else(|| "-- Hz".to_string());
            let ctrl = if d.ddc_supported { "DDC/CI" } else { "SW-Gamma" };
            (res, format!("{hz} · {ctrl}"))
        }
        None => ("-".to_string(), "No display".to_string()),
    };

    let hdr_split = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Min(18), Constraint::Length(24)])
        .split(area);
    frame.render_widget(
        Paragraph::new(vec![
            Line::from(Span::styled(
                mode_heading,
                Style::default().fg(theme.text).add_modifier(Modifier::BOLD),
            )),
            Line::from(Span::styled(
                truncate_visible(sub_label, hdr_split[0].width as usize),
                Style::default().fg(theme.muted),
            )),
        ]),
        hdr_split[0],
    );
    frame.render_widget(
        Paragraph::new(vec![
            Line::from(Span::styled(
                res_label,
                Style::default().fg(theme.text).add_modifier(Modifier::BOLD),
            )),
            Line::from(Span::styled(hz_label, Style::default().fg(theme.dim))),
        ])
        .alignment(Alignment::Right),
        hdr_split[1],
    );
}

fn render_stage_actions(frame: &mut Frame, area: Rect, state: &AppState) {
    let theme = &state.theme;
    let util_rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(1), Constraint::Length(1)])
        .split(area);
    let util_cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Min(20), Constraint::Length(26)])
        .split(util_rows[0]);

    let active_input = state
        .snapshot
        .ddc
        .values
        .get("0x60")
        .map(|v| format_input_value(v.current));

    let mut action_spans = Vec::new();
    if state.is_daemon() {
        action_spans.push(Span::styled(" [s] ", Style::default().fg(theme.amber)));
        action_spans.push(Span::styled("Swap PBP ", Style::default().fg(theme.muted)));
    } else {
        action_spans.push(Span::raw(" "));
    }
    action_spans.extend([
        Span::styled("[i] ", Style::default().fg(theme.amber)),
        Span::styled("Input", Style::default().fg(theme.muted)),
        Span::styled("  [r] ", Style::default().fg(theme.dim)),
        Span::styled("Refresh", Style::default().fg(theme.dim)),
    ]);
    frame.render_widget(Paragraph::new(Line::from(action_spans)), util_cols[0]);

    let input_line = match active_input {
        Some(lbl) => Line::from(vec![
            Span::styled("Input: ", Style::default().fg(theme.dim)),
            Span::styled(lbl, Style::default().fg(theme.sky).add_modifier(Modifier::BOLD)),
        ]),
        None => Line::from(vec![
            Span::styled("Transport: ", Style::default().fg(theme.dim)),
            Span::styled(
                state
                    .selected_display_info()
                    .map(|d| d.transport.as_str())
                    .unwrap_or("-"),
                Style::default().fg(theme.muted),
            ),
        ]),
    };
    frame.render_widget(Paragraph::new(input_line).alignment(Alignment::Right), util_cols[1]);
    horizontal_rule(frame, util_rows[1], theme);
}

fn render_bridges_rows(frame: &mut Frame, area: Rect, state: &AppState) {
    let theme = &state.theme;
    let has_bridges = state.is_daemon();
    if !has_bridges {
        let subtitle = if matches!(state.transport_mode, TransportMode::Sim) {
            "  Simulated bus — start daemon for KVM, Audio, USB Hub & WoL bridges"
        } else {
            "  Direct HW mode — daemon offline (start daemon for KVM, Audio & WoL)"
        };
        let lines = vec![
            Line::from(Span::styled(
                "Bridges & Host Control",
                Style::default().fg(theme.text).add_modifier(Modifier::BOLD),
            )),
            Line::from(Span::styled(subtitle, Style::default().fg(theme.muted))),
            Line::from(vec![
                Span::styled("  [h] ", Style::default().fg(theme.amber)),
                Span::styled("mDNS LAN Relay scan   ", Style::default().fg(theme.muted)),
                Span::styled("[D] ", Style::default().fg(theme.amber)),
                Span::styled("Run Doctor diagnostics", Style::default().fg(theme.muted)),
            ]),
        ];
        frame.render_widget(Paragraph::new(lines), area);
        return;
    }

    let usb_on = state.snapshot.usb_hub.hub_attached_to_mac;
    let kvm_on = state.snapshot.kvm.server_running;
    let audio_on = state.snapshot.audio.active;
    let peer_on = state.snapshot.peer_health.reachable;
    let peer_addr = state
        .snapshot
        .peer_health
        .url
        .as_deref()
        .unwrap_or("Not paired");
    let hosts_online = state
        .snapshot
        .hosts_status
        .values()
        .filter(|h| h.power_state == "online")
        .count();

    let lines = vec![
        Line::from(vec![
            Span::styled("KVM, Audio & Hosts  ", Style::default().fg(theme.text).add_modifier(Modifier::BOLD)),
            Span::styled(
                format!(
                    "Hosts: {}/{} online · Remote: {}/{}",
                    hosts_online,
                    state.snapshot.hosts_status.len(),
                    state.remote_sessions.len(),
                    state.remote_max_sessions
                ),
                Style::default().fg(theme.muted),
            ),
        ]),
        Line::from(vec![
            Span::styled(if kvm_on { " ● " } else { " ○ " }, Style::default().fg(if kvm_on { theme.emerald } else { theme.dim })),
            Span::styled("[K] ", Style::default().fg(theme.amber)),
            Span::styled("KVM Bridge  ", Style::default().fg(theme.text)),
            Span::styled(if kvm_on { "Running" } else { "Standby" }, Style::default().fg(if kvm_on { theme.emerald } else { theme.muted })),
            Span::styled("   ", Style::default()),
            Span::styled(if audio_on { "● " } else { "○ " }, Style::default().fg(if audio_on { theme.emerald } else { theme.dim })),
            Span::styled("[a] ", Style::default().fg(theme.amber)),
            Span::styled("Audio  ", Style::default().fg(theme.text)),
            Span::styled(if audio_on { "48 kHz Live" } else { "Idle" }, Style::default().fg(if audio_on { theme.emerald } else { theme.muted })),
        ]),
        Line::from(vec![
            Span::styled(if usb_on { " ● " } else { " ○ " }, Style::default().fg(if usb_on { theme.emerald } else { theme.sky })),
            Span::styled("[u] ", Style::default().fg(theme.amber)),
            Span::styled(
                if usb_on {
                    format!("USB Hub: Primary ({})  ", state.snapshot.usb_hub.peripherals.len())
                } else {
                    "USB Hub: Peer / Detached  ".to_string()
                },
                Style::default().fg(theme.muted),
            ),
            Span::styled(if peer_on { "● Peer " } else { "○ Peer " }, Style::default().fg(if peer_on { theme.emerald } else { theme.dim })),
            Span::styled(peer_addr, Style::default().fg(theme.sky)),
        ]),
    ];
    frame.render_widget(Paragraph::new(lines), area);
}

fn render_monitor_bezel(frame: &mut Frame, area: Rect, state: &AppState, cur_mode: Option<&str>) {
    let theme = &state.theme;
    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Min(6), Constraint::Length(1)])
        .split(area);

    let bezel = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(theme.border_active))
        .style(Style::default().bg(theme.surface_well).fg(theme.text));
    let inner = bezel.inner(rows[0]);
    frame.render_widget(bezel, rows[0]);

    if inner.width >= 12 && inner.height >= 4 {
        if state.snapshot.displays.is_empty() {
            let msg = if state.loading {
                "Probing displays…"
            } else {
                "No displays detected — press [r] to refresh or [D] Doctor"
            };
            frame.render_widget(
                Paragraph::new(Line::from(Span::styled(msg, Style::default().fg(theme.muted))))
                    .alignment(Alignment::Center),
                inner,
            );
        } else {
            let v = Layout::default()
                .direction(Direction::Vertical)
                .constraints([Constraint::Length(1), Constraint::Min(3)])
                .split(inner);
            let bar_w = v[0].width.saturating_sub(4) as usize;
            let bar_ch = if theme.is_plain() { "=" } else { "━" };
            frame.render_widget(
                Paragraph::new(Line::from(vec![
                    Span::raw(" "),
                    Span::styled(
                        format!("●{}", bar_ch.repeat(bar_w.min(44))),
                        Style::default().fg(theme.amber),
                    ),
                ])),
                v[0],
            );

            let halves = Layout::default()
                .direction(Direction::Horizontal)
                .constraints([
                    Constraint::Percentage(49),
                    Constraint::Length(1),
                    Constraint::Percentage(50),
                ])
                .split(v[1]);
            render_bezel_halves(frame, &halves, state, cur_mode);
        }
    }

    let stand = if theme.is_plain() { "-------+-------" } else { "━━━━━━━┻━━━━━━━" };
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(stand, Style::default().fg(theme.border_active))))
            .alignment(Alignment::Center),
        rows[1],
    );
}

fn bezel_pane_block(active: bool, theme: &TuiTheme) -> Block<'static> {
    Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(if active { theme.border_active } else { theme.border }))
        .style(Style::default().bg(if active { theme.elevated } else { theme.surface_well }))
}

fn render_bezel_halves(frame: &mut Frame, halves: &[Rect], state: &AppState, cur_mode: Option<&str>) {
    let theme = &state.theme;
    let is_split = cur_mode == Some("split");
    let left_active = cur_mode != Some("windows");
    let right_active = cur_mode == Some("windows") || is_split;

    let disp = state.selected_display_info();
    let input_lbl = state
        .snapshot
        .ddc
        .values
        .get("0x60")
        .map(|x| format_input_value(x.current))
        .unwrap_or_else(|| {
            disp.map(|d| d.name.clone()).unwrap_or_else(|| "Primary".to_string())
        });
    let bri_str = match state.current_brightness() {
        Some((v, m, true)) => format!("{}% (SW-Gamma)", ((v as f64 / m.max(1) as f64) * 100.0).round() as u16),
        Some((v, m, false)) => format!("{}% (DDC)", ((v as f64 / m.max(1) as f64) * 100.0).round() as u16),
        None => "Brightness n/a".to_string(),
    };
    let hz_str = disp
        .and_then(|d| d.refresh_hz)
        .map(|h| format!("{h} Hz"))
        .unwrap_or_else(|| "-- Hz".to_string());
    let pane_res = match disp.and_then(|d| d.pixel_width.zip(d.pixel_height)) {
        Some((w, h)) if is_split => format!("{} × {}", w / 2, h),
        Some((w, h)) => format!("{w} × {h}"),
        None => "-".to_string(),
    };

    let left_lines = vec![
        Line::from(vec![
            Span::styled(if left_active { " ● " } else { " ○ " }, Style::default().fg(if left_active { theme.amber } else { theme.dim })),
            Span::styled(input_lbl, Style::default().fg(if left_active { theme.text } else { theme.muted }).add_modifier(Modifier::BOLD)),
        ]),
        Line::from(Span::styled(format!("   {pane_res} · {hz_str}"), Style::default().fg(theme.muted))),
        Line::from(Span::styled(format!("   {bri_str}"), Style::default().fg(theme.dim))),
    ];
    frame.render_widget(Paragraph::new(left_lines).block(bezel_pane_block(left_active, theme)), halves[0]);

    let sep = if theme.is_plain() { "|" } else { "┆" };
    let split_lines: Vec<Line> = (0..halves[1].height)
        .map(|_| Line::from(Span::styled(sep, Style::default().fg(theme.dim))))
        .collect();
    frame.render_widget(Paragraph::new(split_lines), halves[1]);

    let right_lines = if right_active {
        vec![
            Line::from(vec![
                Span::styled(" ● ", Style::default().fg(theme.sky)),
                Span::styled(
                    if is_split { "PBP Right" } else { "Peer Full" },
                    Style::default().fg(theme.text).add_modifier(Modifier::BOLD),
                ),
            ]),
            Line::from(Span::styled(format!("   {pane_res} · {hz_str}"), Style::default().fg(theme.muted))),
            Line::from(Span::styled(
                if state.snapshot.kvm.server_running { "   KVM Bridge Active" } else { "   KVM Standby" },
                Style::default().fg(theme.dim),
            )),
        ]
    } else {
        vec![
            Line::from(Span::styled(" ○ Single Canvas", Style::default().fg(theme.dim))),
            Line::from(Span::styled("   Full-width display output", Style::default().fg(theme.dim))),
            Line::from(Span::styled(
                if state.is_daemon() { "   Press [2] for Split PBP" } else { "   Direct hardware mode" },
                Style::default().fg(theme.dim),
            )),
        ]
    };
    frame.render_widget(Paragraph::new(right_lines).block(bezel_pane_block(right_active, theme)), halves[2]);
}
