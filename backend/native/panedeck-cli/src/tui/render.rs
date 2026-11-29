use ratatui::layout::{Alignment, Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Paragraph};
use ratatui::Frame;

use crate::transport::TransportMode;
use crate::tui::app::{AppState, TuiView};
use crate::tui::console::render_console_workspace;
use crate::tui::views::{render_help_modal, render_logs_view, render_peers_view, render_vcp_inspector};
use crate::tui::widgets::horizontal_rule;
use crate::ui::theme::{AMBER, BORDER, CANVAS, DIM, EMERALD, MUTED, SKY, TEXT};

pub fn render_app(frame: &mut Frame, state: &AppState) {
    let area = frame.area();
    frame.render_widget(Block::default().style(Style::default().bg(CANVAS)), area);

    let root = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(2),
            Constraint::Min(10),
            Constraint::Length(1),
        ])
        .split(area);

    render_header(frame, root[0], state);

    match state.active_view {
        TuiView::Overview => render_console_workspace(frame, root[1], state),
        TuiView::VcpInspector => render_vcp_inspector(frame, root[1], state),
        TuiView::Logs => render_logs_view(frame, root[1], state),
        TuiView::Peers => render_peers_view(frame, root[1], state),
    }

    render_footer(frame, root[2], state);

    if state.show_help {
        render_help_modal(frame, area);
    }
}

fn header_left_spans<'a>(state: &'a AppState, full: bool) -> Vec<Span<'a>> {
    let active_disp = state.snapshot.displays.get(state.selected_display);
    let mon_name = active_disp
        .map(|d| d.name.as_str())
        .or_else(|| {
            if state.snapshot.display.name.is_empty() {
                None
            } else {
                Some(state.snapshot.display.name.as_str())
            }
        })
        .unwrap_or("No Monitor");
    let aspect = active_disp
        .map(|d| d.aspect_ratio.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("32:9");

    let (transport_label, transport_color) = match &state.transport_mode {
        TransportMode::Daemon { .. } if state.sse_connected => ("DDC Online · SSE", EMERALD),
        TransportMode::Daemon { .. } => ("Daemon · Poll", SKY),
        TransportMode::Direct => ("DDC Direct HW", AMBER),
        TransportMode::Sim => ("DDC Online · Sim", EMERALD),
    };

    let mut spans = vec![
        Span::styled(
            " ◫ PANEDECK ",
            Style::default()
                .bg(AMBER)
                .fg(CANVAS)
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled(" │ ", Style::default().fg(BORDER)),
        Span::styled("● ", Style::default().fg(AMBER)),
        Span::styled(
            mon_name,
            Style::default().fg(TEXT).add_modifier(Modifier::BOLD),
        ),
        Span::styled(format!(" · {aspect}"), Style::default().fg(MUTED)),
    ];
    if full {
        spans.push(Span::styled("  │  ", Style::default().fg(BORDER)));
        spans.push(Span::styled("● ", Style::default().fg(transport_color)));
        spans.push(Span::styled(
            transport_label,
            Style::default().fg(transport_color),
        ));
        spans.push(Span::styled(
            format!(" ({}ms)", state.refresh_latency_ms),
            Style::default().fg(DIM),
        ));
    }
    spans
}

fn render_header(frame: &mut Frame, area: Rect, state: &AppState) {
    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(1), Constraint::Length(1)])
        .split(area);

    let wide_tabs = area.width >= 96;
    let tabs = if wide_tabs {
        [
            (TuiView::Overview, "[o] Console"),
            (TuiView::VcpInspector, "[v] VCP"),
            (TuiView::Logs, "[l] Logs"),
            (TuiView::Peers, "[p] Peers"),
        ]
    } else {
        [
            (TuiView::Overview, "[o] Con"),
            (TuiView::VcpInspector, "[v] VCP"),
            (TuiView::Logs, "[l] Log"),
            (TuiView::Peers, "[p] Peer"),
        ]
    };

    let cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([
            Constraint::Min(30),
            Constraint::Length(if wide_tabs { 42 } else { 32 }),
        ])
        .split(rows[0]);

    frame.render_widget(
        Paragraph::new(Line::from(header_left_spans(state, area.width >= 104))),
        cols[0],
    );

    let mut right_spans = Vec::new();
    for (idx, (view, label)) in tabs.iter().enumerate() {
        if idx > 0 {
            right_spans.push(Span::styled("  ", Style::default()));
        }
        let active = *view == state.active_view;
        right_spans.push(Span::styled(
            *label,
            Style::default()
                .fg(if active { AMBER } else { MUTED })
                .add_modifier(if active {
                    Modifier::BOLD
                } else {
                    Modifier::empty()
                }),
        ));
    }
    frame.render_widget(
        Paragraph::new(Line::from(right_spans)).alignment(Alignment::Right),
        cols[1],
    );
    horizontal_rule(frame, rows[1]);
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

    fn sample_vcp_map() -> BTreeMap<String, VcpReading> {
        let mut vals = BTreeMap::new();
        for (code, current, max) in [("0x10", 72, 100), ("0x12", 50, 100), ("0x60", 15, 255), ("0x62", 40, 100)] {
            vals.insert(
                code.to_string(),
                VcpReading {
                    current,
                    max,
                    vcp_type: 0,
                },
            );
        }
        vals
    }

    fn sample_state() -> AppState {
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
                values: sample_vcp_map(),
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

    #[test]
    fn renders_primary_full_and_split_pbp_console_layouts() {
        let mut term = Terminal::new(TestBackend::new(120, 36)).unwrap();
        let mut app = sample_state();
        app.snapshot.active_mode = Some("split".to_string());
        term.draw(|f| render_app(f, &app)).unwrap();
        let split_txt = buffer_to_string(term.backend().buffer());
        assert!(split_txt.contains("Split PBP 50:50"));
        assert!(split_txt.contains("USB-C / DP-2"));
        assert!(split_txt.contains("Picture & sound"));
        assert!(split_txt.contains("Daylight Work"));

        app.snapshot.active_mode = Some("mac".to_string());
        term.draw(|f| render_app(f, &app)).unwrap();
        let mac_txt = buffer_to_string(term.backend().buffer());
        assert!(mac_txt.contains("Primary Full"));
        assert!(mac_txt.contains("Standby"));

        let mut narrow = Terminal::new(TestBackend::new(72, 24)).unwrap();
        narrow.draw(|f| render_app(f, &app)).unwrap();
        let narrow_txt = buffer_to_string(narrow.backend().buffer());
        assert!(narrow_txt.contains("PHL 499P9"));
        assert!(narrow_txt.contains("Brightness"));
        assert!(narrow_txt.contains("DisplayPort"));
    }
}
