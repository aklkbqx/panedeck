use ratatui::layout::{Alignment, Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Paragraph};
use ratatui::Frame;

use crate::tui::app::AppState;
use crate::tui::rack::{render_compact_overview, render_control_rack_pane};
use crate::tui::widgets::{horizontal_rule, render_mode_chip, vertical_rule};
use crate::ui::theme::{
    format_input_value, AMBER, BORDER, BORDER_ACTIVE, CANVAS, CRIMSON, DIM, ELEVATED, EMERALD,
    MUTED, SKY, SURFACE_WELL, TEXT,
};

pub fn render_console_workspace(frame: &mut Frame, area: Rect, state: &AppState) {
    if area.width < 88 {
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
    vertical_rule(frame, Rect::new(cols[1].x + 1, cols[1].y, 1, cols[1].height));
    render_control_rack_pane(frame, cols[2], state);
}

fn render_hardware_stage_pane(frame: &mut Frame, area: Rect, state: &AppState) {
    let has_toast = state.status_toast.is_some();
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(3),
            Constraint::Min(9),
            Constraint::Length(3),
            Constraint::Length(2),
            Constraint::Length(4),
            Constraint::Length(if has_toast { 1 } else { 0 }),
        ])
        .split(area);

    let cur_mode = state.snapshot.active_mode.as_deref().unwrap_or("split");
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
    render_mode_chip(frame, mode_cols[0], cur_mode == "mac", "1", "Primary Full");
    render_mode_chip(frame, mode_cols[1], cur_mode == "split", "2", "Split PBP 50:50");
    render_mode_chip(frame, mode_cols[2], cur_mode == "windows", "3", "Peer Full");

    render_stage_actions(frame, chunks[3]);
    render_bridges_rows(frame, chunks[4], state);

    if let Some((msg, is_err, _)) = &state.status_toast {
        let style = Style::default()
            .fg(if *is_err { CRIMSON } else { EMERALD })
            .bg(CANVAS)
            .add_modifier(Modifier::BOLD);
        frame.render_widget(Paragraph::new(format!("  {msg}")).style(style), chunks[5]);
    }
}

fn render_stage_header(frame: &mut Frame, area: Rect, state: &AppState, cur_mode: &str) {
    let (mode_heading, sub_label) = match cur_mode {
        "mac" => ("Primary Full", "Deskflow KVM & 48 kHz bridge live"),
        "windows" => ("Peer Full", "Secondary host driving full canvas"),
        _ => ("Split PBP 50:50", "Dual workstation picture-by-picture active"),
    };
    let active_disp = state.snapshot.displays.get(state.selected_display);
    let (res_label, hz_label) = match active_disp {
        Some(d) => {
            let full_w = d.pixel_width.unwrap_or(5120);
            let h = d.pixel_height.unwrap_or(1440);
            let w = if cur_mode == "split" { full_w } else { full_w / 2 };
            let hz = d.refresh_hz.unwrap_or(70);
            let usb_host = if state.snapshot.usb_hub.hub_attached_to_mac {
                "Primary"
            } else {
                "Peer"
            };
            (format!("{w} × {h}"), format!("{hz} Hz · USB-C on {usb_host}"))
        }
        None => ("5120 × 1440".into(), "70 Hz · DDC Active".into()),
    };

    let hdr_split = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Min(20), Constraint::Length(26)])
        .split(area);
    frame.render_widget(
        Paragraph::new(vec![
            Line::from(Span::styled(
                mode_heading,
                Style::default().fg(TEXT).add_modifier(Modifier::BOLD),
            )),
            Line::from(Span::styled(sub_label, Style::default().fg(MUTED))),
        ]),
        hdr_split[0],
    );
    frame.render_widget(
        Paragraph::new(vec![
            Line::from(Span::styled(
                res_label,
                Style::default().fg(TEXT).add_modifier(Modifier::BOLD),
            )),
            Line::from(Span::styled(hz_label, Style::default().fg(DIM))),
        ])
        .alignment(Alignment::Right),
        hdr_split[1],
    );
}

fn render_stage_actions(frame: &mut Frame, area: Rect) {
    let util_rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(1), Constraint::Length(1)])
        .split(area);
    let util_cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Min(18), Constraint::Length(28)])
        .split(util_rows[0]);
    frame.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled(" ⇄ [s] ", Style::default().fg(AMBER)),
            Span::styled("Swap sides", Style::default().fg(MUTED)),
            Span::styled("   [r] ", Style::default().fg(DIM)),
            Span::styled("Refresh", Style::default().fg(DIM)),
        ])),
        util_cols[0],
    );
    frame.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("Direct: ", Style::default().fg(DIM)),
            Span::styled("DP", Style::default().fg(AMBER).add_modifier(Modifier::BOLD)),
            Span::styled(" · Type-C · HDMI", Style::default().fg(MUTED)),
        ]))
        .alignment(Alignment::Right),
        util_cols[1],
    );
    horizontal_rule(frame, util_rows[1]);
}

fn render_bridges_rows(frame: &mut Frame, area: Rect, state: &AppState) {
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

    let bridge_lines = vec![
        Line::from(vec![
            Span::styled(
                "KVM & audio bridges  ",
                Style::default().fg(TEXT).add_modifier(Modifier::BOLD),
            ),
            Span::styled("[50:50 · Audio]", Style::default().fg(MUTED)),
        ]),
        Line::from(vec![
            Span::styled(
                if kvm_on { " ● " } else { " ○ " },
                Style::default().fg(if kvm_on { EMERALD } else { DIM }),
            ),
            Span::styled("[K] ", Style::default().fg(AMBER)),
            Span::styled("Cross-screen KVM (Deskflow)  ", Style::default().fg(TEXT)),
            Span::styled(
                if kvm_on { "Connected" } else { "Standby" },
                Style::default().fg(if kvm_on { EMERALD } else { MUTED }),
            ),
        ]),
        Line::from(vec![
            Span::styled(
                if audio_on { " ● " } else { " ○ " },
                Style::default().fg(if audio_on { EMERALD } else { DIM }),
            ),
            Span::styled("[a] ", Style::default().fg(AMBER)),
            Span::styled("Workstation 48 kHz PCM audio ", Style::default().fg(TEXT)),
            Span::styled(
                if audio_on { "48 kHz Live" } else { "Idle" },
                Style::default().fg(if audio_on { EMERALD } else { MUTED }),
            ),
        ]),
        Line::from(vec![
            Span::styled(
                if usb_on { " ● " } else { " ○ " },
                Style::default().fg(if usb_on { EMERALD } else { SKY }),
            ),
            Span::styled("[u] ", Style::default().fg(AMBER)),
            Span::styled(
                if usb_on {
                    "USB Hub: Primary Host  "
                } else {
                    "USB Hub: Peer Host  "
                },
                Style::default().fg(MUTED),
            ),
            Span::styled(
                if peer_on { "● Peer " } else { "○ Peer " },
                Style::default().fg(if peer_on { EMERALD } else { DIM }),
            ),
            Span::styled(peer_addr, Style::default().fg(SKY)),
        ]),
    ];
    frame.render_widget(Paragraph::new(bridge_lines), area);
}

fn render_monitor_bezel(frame: &mut Frame, area: Rect, state: &AppState, cur_mode: &str) {
    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Min(7), Constraint::Length(1)])
        .split(area);

    let bezel = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(BORDER_ACTIVE))
        .style(Style::default().bg(SURFACE_WELL).fg(TEXT));
    let inner = bezel.inner(rows[0]);
    frame.render_widget(bezel, rows[0]);

    if inner.width >= 10 && inner.height >= 4 {
        let v = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Length(1), Constraint::Min(3)])
            .split(inner);

        let bar_w = v[0].width.saturating_sub(4) as usize;
        frame.render_widget(
            Paragraph::new(Line::from(vec![
                Span::styled(" ", Style::default()),
                Span::styled(
                    format!("●{}", "━".repeat(bar_w.min(44))),
                    Style::default().fg(AMBER),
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

    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            "━━━━━━━┻━━━━━━━",
            Style::default().fg(BORDER_ACTIVE),
        )))
        .alignment(Alignment::Center),
        rows[1],
    );
}

fn bezel_pane_block(active: bool) -> Block<'static> {
    Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(if active { BORDER_ACTIVE } else { BORDER }))
        .style(Style::default().bg(if active { ELEVATED } else { SURFACE_WELL }))
}

fn render_bezel_halves(frame: &mut Frame, halves: &[Rect], state: &AppState, cur_mode: &str) {
    let left_active = cur_mode == "mac" || cur_mode == "split";
    let right_active = cur_mode == "windows" || cur_mode == "split";

    render_left_bezel_pane(frame, halves[0], state, left_active);

    let split_lines: Vec<Line> = (0..halves[1].height)
        .map(|_| Line::from(Span::styled("┆", Style::default().fg(DIM))))
        .collect();
    frame.render_widget(Paragraph::new(split_lines), halves[1]);

    render_right_bezel_pane(frame, halves[2], cur_mode, right_active);
}

fn render_left_bezel_pane(frame: &mut Frame, area: Rect, state: &AppState, left_active: bool) {
    let input_code = state
        .snapshot
        .ddc
        .values
        .get("0x60")
        .map(|x| x.current)
        .unwrap_or(15);
    let bri_pct = state
        .snapshot
        .ddc
        .values
        .get("0x10")
        .map(|x| x.current)
        .unwrap_or(72);
    let usb_attached = if state.snapshot.usb_hub.hub_attached_to_mac {
        format!("Attached ({})", state.snapshot.usb_hub.peripherals.len().max(2))
    } else {
        "Peer Hosted".into()
    };

    let left_lines = vec![
        Line::from(vec![
            Span::styled(" ━ ", Style::default().fg(AMBER)),
            Span::styled(
                format_input_value(input_code),
                Style::default()
                    .fg(if left_active { TEXT } else { MUTED })
                    .add_modifier(Modifier::BOLD),
            ),
        ]),
        Line::from(Span::styled(
            format!("   {bri_pct}% · 70 Hz · 6500K"),
            Style::default().fg(MUTED),
        )),
        Line::from(vec![
            Span::styled("   USB ", Style::default().fg(DIM)),
            Span::styled(
                usb_attached,
                Style::default().fg(if left_active { EMERALD } else { MUTED }),
            ),
        ]),
    ];
    frame.render_widget(
        Paragraph::new(left_lines).block(bezel_pane_block(left_active)),
        area,
    );
}

fn render_right_bezel_pane(frame: &mut Frame, area: Rect, cur_mode: &str, right_active: bool) {
    let right_lines = if right_active {
        let label = if cur_mode == "split" {
            "USB-C / DP-2"
        } else {
            "Peer Active"
        };
        vec![
            Line::from(vec![
                Span::styled(" ● ", Style::default().fg(SKY)),
                Span::styled(
                    label,
                    Style::default().fg(TEXT).add_modifier(Modifier::BOLD),
                ),
            ]),
            Line::from(Span::styled(
                "   2560 × 1440 · PBP Right",
                Style::default().fg(MUTED),
            )),
            Line::from(Span::styled(
                "   Deskflow mTLS Edge",
                Style::default().fg(DIM),
            )),
        ]
    } else {
        vec![
            Line::from(Span::styled(" ○ Standby", Style::default().fg(DIM))),
            Line::from(Span::styled(
                "   Press [2] Split PBP",
                Style::default().fg(DIM),
            )),
            Line::from(vec![
                Span::styled(" ", Style::default()),
                Span::styled("●", Style::default().fg(EMERALD)),
            ])
            .alignment(Alignment::Right),
        ]
    };
    frame.render_widget(
        Paragraph::new(right_lines).block(bezel_pane_block(right_active)),
        area,
    );
}
