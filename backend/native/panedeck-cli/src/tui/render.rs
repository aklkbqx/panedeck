use ratatui::layout::{Alignment, Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Paragraph};
use ratatui::Frame;

use crate::transport::TransportMode;
use crate::tui::app::{AppState, TuiView};
use crate::tui::console::render_console_workspace;
use crate::tui::doctor::render_doctor_view;
use crate::tui::hosts::render_hosts_view;
use crate::tui::views::{render_confirm_modal, render_help_modal, render_logs_view, render_vcp_inspector};
use crate::tui::widgets::horizontal_rule;
use crate::ui::table::{truncate_visible, visible_width};

pub fn render_app(frame: &mut Frame, state: &mut AppState) {
    let area = frame.area();
    state.hit_map.clear();
    let theme = state.theme;

    frame.render_widget(Block::default().style(Style::default().bg(theme.canvas)), area);

    if area.width < 46 || area.height < 12 {
        let msg = format!(
            "PaneDeck TUI needs >= 46x12 (now {}x{})\nResize terminal or press [q] to exit.",
            area.width, area.height
        );
        frame.render_widget(
            Paragraph::new(msg)
                .style(Style::default().fg(theme.muted))
                .alignment(Alignment::Center),
            area,
        );
        return;
    }

    let banner = resolve_global_banner(state);
    let root = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(2),
            Constraint::Min(8),
            Constraint::Length(if banner.is_some() { 1 } else { 0 }),
            Constraint::Length(1),
        ])
        .split(area);

    render_header(frame, root[0], state);

    match state.active_view {
        TuiView::Console => render_console_workspace(frame, root[1], state),
        TuiView::Hosts => render_hosts_view(frame, root[1], state),
        TuiView::VcpInspector => render_vcp_inspector(frame, root[1], state),
        TuiView::Logs => render_logs_view(frame, root[1], state),
        TuiView::Doctor => render_doctor_view(frame, root[1], state),
    }

    if let Some((msg, is_err)) = banner {
        let fg = if is_err { theme.crimson } else { theme.emerald };
        let prefix = if is_err { " ! " } else { " ✓ " };
        let clipped = truncate_visible(&format!("{prefix}{msg}"), root[2].width as usize);
        frame.render_widget(
            Paragraph::new(clipped).style(
                Style::default()
                    .fg(fg)
                    .bg(theme.surface_well)
                    .add_modifier(Modifier::BOLD),
            ),
            root[2],
        );
    }

    render_footer(frame, root[3], state);

    if let Some(action) = &state.confirm {
        render_confirm_modal(frame, area, action, &theme);
    } else if state.show_help {
        render_help_modal(frame, area, &theme);
    }
}

fn resolve_global_banner(state: &AppState) -> Option<(String, bool)> {
    if let Some((msg, is_err, _)) = &state.status_toast {
        return Some((msg.clone(), *is_err));
    }
    if let Some(auth) = &state.auth_error {
        return Some((
            format!("Daemon auth failed at {} ({auth}) — check web.token or press [D] Doctor", state.daemon_url),
            true,
        ));
    }
    if let Some(sse_err) = &state.sse_error {
        return Some((sse_err.clone(), true));
    }
    if let Some(err) = &state.last_error {
        return Some((format!("{err} (press [r] to retry or [D] Doctor)"), true));
    }
    None
}

fn header_left_spans<'a>(state: &'a AppState, show_transport: bool, max_name: usize) -> Vec<Span<'a>> {
    let theme = &state.theme;
    let disp = state.selected_display_info();
    let raw_name = disp
        .map(|d| d.name.as_str())
        .or_else(|| (!state.snapshot.display.name.is_empty()).then_some(state.snapshot.display.name.as_str()))
        .unwrap_or(if state.loading { "Scanning…" } else { "No Monitor" });
    let mon_name = truncate_visible(raw_name, max_name);

    let (transport_label, transport_color) = if state.auth_error.is_some() {
        ("AUTH ERR", theme.crimson)
    } else if state.loading && !state.initial_loaded {
        ("Loading…", theme.amber)
    } else {
        match &state.transport_mode {
            TransportMode::Daemon { .. } if state.sse_connected => ("Daemon · SSE", theme.emerald),
            TransportMode::Daemon { .. } if state.sse_error.is_some() => ("Daemon · SSE ERR", theme.crimson),
            TransportMode::Daemon { .. } => ("Daemon · Poll", theme.sky),
            TransportMode::Sim => ("Sim · DDC", theme.emerald),
            TransportMode::Direct => {
                if state.snapshot.displays.is_empty() {
                    ("Direct · 0 Disp", theme.orange)
                } else if state.selected_ddc_supported() {
                    ("Direct · DDC", theme.emerald)
                } else {
                    ("Direct · SW-Gamma", theme.amber)
                }
            }
        }
    };

    let mut spans = vec![
        Span::styled(" ◫ PANEDECK ", theme.brand_badge_style()),
        Span::styled(" │ ", Style::default().fg(theme.border)),
        Span::styled(mon_name, Style::default().fg(theme.text).add_modifier(Modifier::BOLD)),
    ];
    if let Some(ar) = disp.map(|d| d.aspect_ratio.as_str()).filter(|s| !s.is_empty()) {
        if show_transport {
            spans.push(Span::styled(format!(" · {ar}"), Style::default().fg(theme.muted)));
        }
    }
    if show_transport {
        spans.push(Span::styled(" │ ", Style::default().fg(theme.border)));
        if state.busy_label.is_some() {
            spans.push(Span::styled(format!("{} ", state.spinner_glyph()), Style::default().fg(theme.amber)));
        } else {
            spans.push(Span::styled("● ", Style::default().fg(transport_color)));
        }
        spans.push(Span::styled(transport_label, Style::default().fg(transport_color)));
        if state.initial_loaded {
            spans.push(Span::styled(format!(" ({}ms)", state.refresh_latency_ms), Style::default().fg(theme.dim)));
        }
    } else if state.busy_label.is_some() {
        spans.push(Span::styled(format!(" {}", state.spinner_glyph()), Style::default().fg(theme.amber)));
    }
    spans
}

fn render_header(frame: &mut Frame, area: Rect, state: &mut AppState) {
    let theme = state.theme;
    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(1), Constraint::Length(1)])
        .split(area);

    let wide = area.width >= 108;
    let tabs: [(TuiView, &str); 5] = if wide {
        [
            (TuiView::Console, "[o] Console"),
            (TuiView::Hosts, "[h] Hosts"),
            (TuiView::VcpInspector, "[v] VCP"),
            (TuiView::Logs, "[l] Logs"),
            (TuiView::Doctor, "[D] Doctor"),
        ]
    } else {
        [
            (TuiView::Console, "o:Con"),
            (TuiView::Hosts, "h:Hst"),
            (TuiView::VcpInspector, "v:VCP"),
            (TuiView::Logs, "l:Log"),
            (TuiView::Doctor, "D:Doc"),
        ]
    };

    let tab_total_w: u16 = tabs
        .iter()
        .map(|(_, lbl)| visible_width(lbl) as u16)
        .sum::<u16>()
        + if wide { 8 } else { 4 };
    let right_w = tab_total_w.min(area.width.saturating_sub(18));

    let cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Min(18), Constraint::Length(right_w)])
        .split(rows[0]);

    let max_name = cols[0].width.saturating_sub(if wide { 36 } else { 16 }).max(8) as usize;
    frame.render_widget(
        Paragraph::new(Line::from(header_left_spans(state, area.width >= 96, max_name))),
        cols[0],
    );

    let sep = if wide { "  " } else { " " };
    let mut right_spans = Vec::new();
    let mut cursor_x = cols[1].x + cols[1].width.saturating_sub(tab_total_w);
    for (idx, (view, label)) in tabs.iter().enumerate() {
        if idx > 0 {
            right_spans.push(Span::raw(sep));
            cursor_x = cursor_x.saturating_add(sep.len() as u16);
        }
        let active = *view == state.active_view;
        let w = visible_width(label) as u16;
        state.hit_map.tab_rects.push((*view, Rect::new(cursor_x, cols[1].y, w, 1)));
        cursor_x = cursor_x.saturating_add(w);
        right_spans.push(Span::styled(
            *label,
            if active { theme.active_tab_style() } else { theme.muted_style() },
        ));
    }
    frame.render_widget(
        Paragraph::new(Line::from(right_spans)).alignment(Alignment::Right),
        cols[1],
    );
    horizontal_rule(frame, rows[1], &theme);
}

fn render_footer(frame: &mut Frame, area: Rect, state: &AppState) {
    let theme = &state.theme;
    let hints: &[(&str, &str)] = match state.active_view {
        TuiView::Console => &[
            ("[Tab]", "View"),
            ("[j/k]", "Disp"),
            ("[Space]", "Slider"),
            ("[←/→]", "±5%"),
            ("[1/2/3]", "Mode"),
            ("[i]", "Input"),
            ("[r]", "Refr"),
            ("[?]", "Help"),
            ("[q]", "Quit"),
        ],
        TuiView::Hosts => &[
            ("[Tab]", "View"),
            ("[Space]", "Pane"),
            ("[j/k]", "Sel"),
            ("[w]", "Wake"),
            ("[L]", "Lock"),
            ("[S]", "Sleep"),
            ("[x/X]", "Kill"),
            ("[d]", "Scan"),
            ("[q]", "Quit"),
        ],
        TuiView::VcpInspector => &[
            ("[Tab]", "View"),
            ("[j/k]", "Scroll"),
            ("[r]", "Snapshot"),
            ("[?]", "Help"),
            ("[q]", "Quit"),
        ],
        TuiView::Logs => &[
            ("[Tab]", "View"),
            ("[j/k/g/G]", "Scroll"),
            ("[f]", "Filter"),
            ("[r]", "Refr"),
            ("[?]", "Help"),
            ("[q]", "Quit"),
        ],
        TuiView::Doctor => &[
            ("[Tab]", "View"),
            ("[r]", "Re-run Doctor"),
            ("[?]", "Help"),
            ("[q]", "Quit"),
        ],
    };

    let mut spans = vec![Span::raw(" ")];
    for (k, v) in hints {
        spans.push(Span::styled(*k, Style::default().fg(theme.amber)));
        spans.push(Span::styled(format!(" {v}  "), Style::default().fg(theme.muted)));
    }
    frame.render_widget(
        Paragraph::new(Line::from(spans)).style(Style::default().bg(theme.canvas)),
        area,
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::{
        AudioInfo, DdcState, DisplayInfo, DoctorReport, HostRuntimeStatus, KvmInfo, PeerDiscovery,
        PeerHealthInfo, RemoteSessionItem, StateSnapshot, UsbHubInfo, VcpReading,
    };
    use crate::tui::app::ConfirmAction;
    use crate::ui::theme::TuiTheme;
    use ratatui::backend::TestBackend;
    use ratatui::buffer::Buffer;
    use ratatui::Terminal;
    use std::collections::BTreeMap;

    fn buf_text(buf: &Buffer) -> String {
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

    fn sample_state(theme: TuiTheme, ddc_supported: bool) -> AppState {
        let mut vals = BTreeMap::new();
        if ddc_supported {
            for (c, cur, max) in [("0x10", 72, 100), ("0x12", 50, 100), ("0x60", 15, 255), ("0x62", 40, 100)] {
                vals.insert(c.into(), VcpReading { current: cur, max, vcp_type: 0 });
            }
        }
        let mut hosts = BTreeMap::new();
        hosts.insert("win-pc".into(), HostRuntimeStatus {
            host_id: "win-pc".into(), power_state: "online".into(), remote_provider: "apollo-webrtc".into(),
            remote_ready: true, wake_stage: "idle".into(), ..Default::default()
        });
        let snap = StateSnapshot {
            ok: true,
            active_mode: if ddc_supported { Some("split".into()) } else { None },
            displays: vec![DisplayInfo {
                id: "cg-2".into(), service_index: Some(0), name: "PHL 092A".into(),
                pixel_width: Some(5120), pixel_height: Some(1440), refresh_hz: Some(70),
                aspect_ratio: "32:9".into(), ddc_supported,
                transport: if ddc_supported { "ddc-native".into() } else { "software-gamma".into() },
                ..Default::default()
            }],
            usb_hub: UsbHubInfo { hub_attached_to_mac: true, ..Default::default() },
            kvm: KvmInfo { server_running: true, layout: "mac-left".into(), ..Default::default() },
            audio: AudioInfo { active: false, state: "stopped".into(), ..Default::default() },
            peer_health: PeerHealthInfo { configured: true, reachable: true, url: Some("http://192.168.1.50:3850".into()), ..Default::default() },
            ddc: DdcState { ok: ddc_supported, values: vals, ..Default::default() },
            hosts_status: hosts,
            ..Default::default()
        };
        let mut app = AppState::new(
            if ddc_supported { TransportMode::Sim } else { TransportMode::Direct },
            snap,
            theme,
            "http://127.0.0.1:3190".into(),
            None,
        );
        if !ddc_supported {
            app.gamma_brightness = Some(85);
        }
        app.remote_sessions.push(RemoteSessionItem {
            id: "sess-abc12345".into(), host_id: "win-pc".into(), host_label: "Workstation".into(),
            provider: "apollo-webrtc".into(), transport: "webrtc-direct".into(), state: "active".into(),
            ..Default::default()
        });
        app.discovered_peers.push(PeerDiscovery {
            name: "win-relay".into(), host: "192.168.1.50".into(), port: 3850,
            url: "http://192.168.1.50:3850".into(), os: "windows".into(), ..Default::default()
        });
        app.doctor = Some(DoctorReport {
            version: "3.5.0".into(), platform: "macos".into(), arch: "aarch64".into(),
            transport_mode: "direct".into(), base_url: "http://127.0.0.1:3190".into(),
            hw_worker_embedded: true, display_count: 1, primary_display_name: Some("PHL 092A".into()),
            primary_display_transport: Some("software-gamma".into()), primary_ddc_supported: Some(false),
            os_remote_hint: "Grant Accessibility".into(), ..Default::default()
        });
        app
    }

    #[test]
    fn renders_all_five_tabs_and_modals_across_60x18_80x24_140x40_and_tiny() {
        for (w, h) in [(140, 40), (80, 24), (60, 18)] {
            for theme in [TuiTheme::truecolor(), TuiTheme::ansi256(), TuiTheme::plain()] {
                let mut term = Terminal::new(TestBackend::new(w, h)).unwrap();
                let mut app = sample_state(theme, true);
                app.set_toast("Saved cleanly", false);

                for view in TuiView::ALL {
                    app.active_view = view;
                    term.draw(|f| render_app(f, &mut app)).unwrap();
                    let out = buf_text(term.backend().buffer());
                    assert!(out.contains("PANEDECK"), "header missing at {w}x{h} on {view:?}");
                    assert!(out.contains("Saved cleanly"), "global toast missing at {w}x{h} on {view:?}");
                }

                app.show_help = true;
                term.draw(|f| render_app(f, &mut app)).unwrap();
                assert!(buf_text(term.backend().buffer()).contains("Keybindings"));

                app.show_help = false;
                app.confirm = Some(ConfirmAction::LockHost("win-pc".into()));
                term.draw(|f| render_app(f, &mut app)).unwrap();
                assert!(buf_text(term.backend().buffer()).contains("Confirm Action"));
            }
        }

        // Tiny terminal guard never panics
        let mut tiny = Terminal::new(TestBackend::new(30, 8)).unwrap();
        let mut app = sample_state(TuiTheme::plain(), true);
        tiny.draw(|f| render_app(f, &mut app)).unwrap();
        assert!(buf_text(tiny.backend().buffer()).contains("46x12"));
    }

    #[test]
    fn renders_software_gamma_zero_displays_and_auth_error_truthfully() {
        let mut term = Terminal::new(TestBackend::new(120, 32)).unwrap();
        let mut sw = sample_state(TuiTheme::ansi256(), false);
        term.draw(|f| render_app(f, &mut sw)).unwrap();
        let sw_txt = buf_text(term.backend().buffer());
        assert!(sw_txt.contains("SW-Gamma"));
        assert!(sw_txt.contains("85%"));
        assert!(sw_txt.contains("5120 × 1440"));
        assert!(!sw_txt.contains("Daylight Work"));

        let mut empty = AppState::new(
            TransportMode::Direct,
            StateSnapshot::default(),
            TuiTheme::truecolor(),
            "http://127.0.0.1:3190".into(),
            Some("401_unauthorized".into()),
        );
        empty.loading = false;
        term.draw(|f| render_app(f, &mut empty)).unwrap();
        let empty_txt = buf_text(term.backend().buffer());
        assert!(empty_txt.contains("AUTH ERR"));
        assert!(empty_txt.contains("No displays detected"));
    }

    #[test]
    fn renders_daemon_sse_sw_gamma_inspector_policy_and_clamped_log_scroll_across_sizes() {
        for (w, h) in [(60, 18), (80, 24), (140, 40)] {
            // Daemon SSE connected + Software-Gamma + NO_COLOR Plain tier
            let mut app = sample_state(TuiTheme::plain(), false);
            app.transport_mode = TransportMode::Daemon { base_url: "http://127.0.0.1:3190".into() };
            app.sse_connected = true;
            for i in 0..200 {
                app.logs.push(crate::transport::LogEntry {
                    id: format!("l-{i}"),
                    ts: "2026-12-03T01:00:00Z".into(),
                    level: if i % 2 == 0 { "info".into() } else { "error".into() },
                    category: "remote".into(),
                    action: "tick".into(),
                    ok: i % 2 == 0,
                    duration_ms: Some(4),
                    message: format!("event {i}"),
                });
            }
            app.log_scroll = 195;
            app.logs.clear();
            app.clamp_selections();
            assert_eq!(app.log_scroll, 0);

            let mut term = Terminal::new(TestBackend::new(w, h)).unwrap();
            app.active_view = TuiView::VcpInspector;
            term.draw(|f| render_app(f, &mut app)).unwrap();
            let vcp_txt = buf_text(term.backend().buffer());
            assert!(vcp_txt.contains("0x04") && vcp_txt.contains("Safety Policy"));
            if w >= 80 {
                assert!(vcp_txt.contains("0xB0"));
                assert!(vcp_txt.contains("Software-gamma"));
            }

            app.active_view = TuiView::Logs;
            term.draw(|f| render_app(f, &mut app)).unwrap();
            assert!(buf_text(term.backend().buffer()).contains("PANEDECK"));
        }
    }

    #[test]
    fn picture_and_sound_header_and_ticks_fit_narrow_right_panes() {
        // 88x24 -> right pane width 34 (compact hint, no clipped Select/±5%)
        let mut narrow = Terminal::new(TestBackend::new(88, 24)).unwrap();
        let mut app = sample_state(TuiTheme::truecolor(), true);
        narrow.draw(|f| render_app(f, &mut app)).unwrap();
        let out_88 = buf_text(narrow.backend().buffer());
        assert!(out_88.contains("Picture & Sound  [Space] [←/→]"));
        assert!(!out_88.contains("Picture & Sound  [Space] Select"));
        assert!(out_88.contains("0%") && out_88.contains("100%"));

        // 120x28 -> right pane width >= 46 (full hint fits cleanly)
        let mut wide = Terminal::new(TestBackend::new(120, 28)).unwrap();
        wide.draw(|f| render_app(f, &mut app)).unwrap();
        assert!(buf_text(wide.backend().buffer()).contains("Picture & Sound  [Space] Select  [←/→] ±5%"));

        // Direct narrow rack pane (width 28 < 32): title-only header, intact ticks
        let mut pane = Terminal::new(TestBackend::new(28, 20)).unwrap();
        pane.draw(|f| crate::tui::rack::render_control_rack_pane(f, f.area(), &mut app))
            .unwrap();
        let out_28 = buf_text(pane.backend().buffer());
        assert!(out_28.contains("Picture & Sound"));
        assert!(!out_28.contains("[Space]"));
        assert!(out_28.contains("0%") && out_28.contains("100%"));
    }

    #[test]
    fn renders_hosts_touchpad_and_compact_46x12_without_clipping_and_shows_sse_fatal_banner() {
        use crate::http::{self, SseMessage};
        use crate::tui::app::HostsSubPane;
        use crate::tui::dispatch::drain_sse_events;
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::sync::atomic::AtomicBool;
        use std::sync::Arc;
        use std::thread;
        use std::time::Duration;

        // 1. Hosts view at 46x12 and 46x16 collapses cleanly to the active sub-pane and shows TOUCHPAD/READY rows.
        let mut app = sample_state(TuiTheme::truecolor(), true);
        app.snapshot.hosts_status.insert(
            "mac-pad".into(),
            HostRuntimeStatus {
                host_id: "mac-pad".into(),
                power_state: "online".into(),
                remote_provider: "touchpad-only".into(),
                remote_ready: false,
                touchpad_ready: Some(true),
                wake_stage: "idle".into(),
                ..Default::default()
            },
        );
        app.active_view = TuiView::Hosts;
        for (w, h) in [(46, 12), (46, 16)] {
            let mut term = Terminal::new(TestBackend::new(w, h)).unwrap();
            app.hosts_pane = HostsSubPane::Hosts;
            term.draw(|f| render_app(f, &mut app)).unwrap();
            let h_txt = buf_text(term.backend().buffer());
            assert!(h_txt.contains("win-pc"), "missing win-pc at {w}x{h}:\n{h_txt}");
            assert!(h_txt.contains("READY"), "missing READY at {w}x{h}:\n{h_txt}");
            assert!(h_txt.contains("mac-pad"), "missing mac-pad at {w}x{h}:\n{h_txt}");
            assert!(h_txt.contains("TOUCHPAD"), "missing TOUCHPAD at {w}x{h}:\n{h_txt}");

            app.hosts_pane = HostsSubPane::Sessions;
            term.draw(|f| render_app(f, &mut app)).unwrap();
            let s_txt = buf_text(term.backend().buffer());
            assert!(s_txt.contains("Workstation"), "missing session host at {w}x{h}:\n{s_txt}");

            app.hosts_pane = HostsSubPane::Relays;
            term.draw(|f| render_app(f, &mut app)).unwrap();
            let r_txt = buf_text(term.backend().buffer());
            assert!(r_txt.contains("win-relay"), "missing relay at {w}x{h}:\n{r_txt}");
        }

        // 2. End-to-end SSE FatalError banner renders in header & global banner on HTTP 401.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            if let Some(mut stream) = listener.incoming().flatten().next() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(
                    b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                );
            }
        });
        let stop = Arc::new(AtomicBool::new(false));
        let mut sub = http::spawn_sse_listener(format!("http://127.0.0.1:{port}"), Some("bad".into()), stop);
        let msg = sub.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(msg, SseMessage::FatalError("sse_http_401".into()));

        // Re-seed via a fresh channel check using drain_sse_events
        let listener2 = TcpListener::bind("127.0.0.1:0").unwrap();
        let port2 = listener2.local_addr().unwrap().port();
        let handle2 = thread::spawn(move || {
            if let Some(mut stream) = listener2.incoming().flatten().next() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(
                    b"HTTP/1.1 403 Forbidden\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                );
            }
        });
        let mut sub2 = http::spawn_sse_listener(
            format!("http://127.0.0.1:{port2}"),
            Some("bad".into()),
            Arc::new(AtomicBool::new(false)),
        );
        thread::sleep(Duration::from_millis(60));
        let mut sse_app = sample_state(TuiTheme::truecolor(), true);
        sse_app.transport_mode = TransportMode::Daemon {
            base_url: format!("http://127.0.0.1:{port2}"),
        };
        drain_sse_events(Some(&sub2), &mut sse_app);
        // Simulate toast expiry so persistent `sse_error` banner must still show!
        sse_app.status_toast = None;
        let mut wide = Terminal::new(TestBackend::new(120, 24)).unwrap();
        wide.draw(|f| render_app(f, &mut sse_app)).unwrap();
        let sse_txt = buf_text(wide.backend().buffer());
        assert!(sse_txt.contains("SSE ERR"), "header missing SSE ERR:\n{sse_txt}");
        assert!(sse_txt.contains("sse_http_403"), "banner missing sse_http_403:\n{sse_txt}");

        sub.stop();
        sub2.stop();
        let _ = handle.join();
        let _ = handle2.join();
    }
}
