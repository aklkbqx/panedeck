use std::collections::BTreeMap;
use std::time::Instant;

use crate::transport::{
    DisplayInfo, DoctorReport, HostRuntimeStatus, LogEntry, PeerDiscovery, RemoteSessionItem,
    StateSnapshot, TransportMode, VcpReading,
};
use crate::ui::theme::TuiTheme;

pub use super::types::{
    ConfirmAction, HostsSubPane, LayoutHitMap, LogFilter, PendingSlider, PictureSlider, TuiAction,
    TuiView,
};

pub struct AppState {
    pub theme: TuiTheme,
    pub transport_mode: TransportMode,
    pub daemon_url: String,
    pub auth_error: Option<String>,
    pub snapshot: StateSnapshot,
    pub gamma_brightness: Option<u16>,
    pub selected_display: usize,
    pub active_view: TuiView,
    pub active_slider: PictureSlider,
    pub vcp_snapshot: BTreeMap<String, VcpReading>,
    pub vcp_scroll: usize,
    pub logs: Vec<LogEntry>,
    pub log_scroll: usize,
    pub log_filter: LogFilter,
    pub hosts_pane: HostsSubPane,
    pub selected_host: usize,
    pub remote_sessions: Vec<RemoteSessionItem>,
    pub remote_max_sessions: usize,
    pub remote_gateway_configured: bool,
    pub selected_session: usize,
    pub discovered_peers: Vec<PeerDiscovery>,
    pub selected_peer: usize,
    pub doctor: Option<DoctorReport>,
    pub sse_connected: bool,
    pub sse_dirty: bool,
    pub loading: bool,
    pub initial_loaded: bool,
    pub inflight_count: usize,
    pub busy_label: Option<String>,
    pub state_gen: u64,
    pub spinner_tick: usize,
    pub last_error: Option<String>,
    pub sse_error: Option<String>,
    pub show_help: bool,
    pub confirm: Option<ConfirmAction>,
    pub status_toast: Option<(String, bool, Instant)>,
    pub pending_slider: Option<PendingSlider>,
    pub last_slider_gen: [u64; 3],
    pub pending_display_refresh: Option<Instant>,
    pub compact_layout: bool,
    pub dirty: bool,
    pub last_refresh: Instant,
    pub refresh_latency_ms: u64,
    pub should_quit: bool,
    pub hit_map: LayoutHitMap,
}

impl AppState {
    pub fn new(
        transport_mode: TransportMode,
        snapshot: StateSnapshot,
        theme: TuiTheme,
        daemon_url: String,
        auth_error: Option<String>,
    ) -> Self {
        let initial_loaded = snapshot.ok || !snapshot.displays.is_empty();
        Self {
            theme,
            transport_mode,
            daemon_url,
            auth_error,
            snapshot,
            gamma_brightness: None,
            selected_display: 0,
            active_view: TuiView::Console,
            active_slider: PictureSlider::Brightness,
            vcp_snapshot: BTreeMap::new(),
            vcp_scroll: 0,
            logs: Vec::new(),
            log_scroll: 0,
            log_filter: LogFilter::All,
            hosts_pane: HostsSubPane::Hosts,
            selected_host: 0,
            remote_sessions: Vec::new(),
            remote_max_sessions: 2,
            remote_gateway_configured: false,
            selected_session: 0,
            discovered_peers: Vec::new(),
            selected_peer: 0,
            doctor: None,
            sse_connected: false,
            sse_dirty: false,
            loading: !initial_loaded,
            initial_loaded,
            inflight_count: 0,
            busy_label: if initial_loaded { None } else { Some("Connecting…".to_string()) },
            state_gen: 0,
            spinner_tick: 0,
            last_error: None,
            sse_error: None,
            show_help: false,
            confirm: None,
            status_toast: None,
            pending_slider: None,
            last_slider_gen: [0; 3],
            pending_display_refresh: None,
            compact_layout: false,
            dirty: true,
            last_refresh: Instant::now(),
            refresh_latency_ms: 0,
            should_quit: false,
            hit_map: LayoutHitMap::default(),
        }
    }

    pub fn begin_work(&mut self, label: impl Into<String>) {
        self.inflight_count = self.inflight_count.saturating_add(1);
        self.busy_label = Some(label.into());
        self.dirty = true;
    }

    pub fn end_work(&mut self) {
        self.inflight_count = self.inflight_count.saturating_sub(1);
        if self.inflight_count == 0 {
            self.busy_label = None;
        }
        self.dirty = true;
    }

    pub fn next_gen(&mut self) -> u64 {
        self.state_gen = self.state_gen.wrapping_add(1);
        self.state_gen
    }

    pub fn slider_gen(&self, slider: PictureSlider) -> u64 {
        self.last_slider_gen[slider_slot(slider)]
    }

    pub fn set_slider_gen(&mut self, slider: PictureSlider, gen: u64) {
        self.last_slider_gen[slider_slot(slider)] = gen;
    }

    pub fn is_daemon(&self) -> bool {
        matches!(self.transport_mode, TransportMode::Daemon { .. }) && self.auth_error.is_none()
    }

    pub fn mode_controls_enabled(&self) -> bool {
        self.is_daemon()
            || matches!(self.transport_mode, TransportMode::Sim)
            || self.selected_ddc_supported()
    }

    pub fn selected_display_info(&self) -> Option<&DisplayInfo> {
        self.snapshot.displays.get(self.selected_display)
    }

    pub fn selected_service_index(&self) -> Option<usize> {
        self.selected_display_info()
            .and_then(|d| d.service_index)
            .or(self.snapshot.selected_service_index)
    }

    pub fn selected_display_id(&self) -> Option<String> {
        self.selected_display_info().map(|d| d.id.clone())
    }

    pub fn selected_ddc_supported(&self) -> bool {
        if let Some(d) = self.selected_display_info() {
            if d.ddc_supported {
                return true;
            }
            // Daemon peer-relay DDC (e.g. windows-relay) drives the primary display even if
            // local OS display enumeration reports software-gamma.
            if self.is_daemon()
                && self.snapshot.ddc.ok
                && (self.selected_display == 0
                    || d.service_index == self.snapshot.selected_service_index)
            {
                return true;
            }
            return false;
        }
        self.snapshot.ddc.ok
    }

    pub fn current_brightness(&self) -> Option<(u16, u16, bool)> {
        if let Some(v) = self.snapshot.ddc.values.get("0x10") {
            return Some((v.current, v.max.max(100), false));
        }
        self.gamma_brightness.map(|g| (g, 100, true))
    }

    pub fn sorted_hosts(&self) -> Vec<(&String, &HostRuntimeStatus)> {
        self.snapshot.hosts_status.iter().collect()
    }

    pub fn filtered_logs(&self) -> Vec<&LogEntry> {
        self.logs
            .iter()
            .filter(|e| self.log_filter.matches(&e.level))
            .collect()
    }

    pub fn active_vcp_map(&self) -> &BTreeMap<String, VcpReading> {
        if self.vcp_snapshot.is_empty() {
            &self.snapshot.ddc.values
        } else {
            &self.vcp_snapshot
        }
    }

    pub fn clamp_selections(&mut self) {
        if self.snapshot.displays.is_empty() {
            self.selected_display = 0;
        } else {
            self.selected_display = self.selected_display.min(self.snapshot.displays.len() - 1);
        }
        let log_len = self.filtered_logs().len();
        self.log_scroll = self.log_scroll.min(log_len.saturating_sub(1));
        let vcp_len = self.active_vcp_map().len();
        self.vcp_scroll = self.vcp_scroll.min(vcp_len.saturating_sub(1));
        let host_len = self.snapshot.hosts_status.len();
        self.selected_host = self.selected_host.min(host_len.saturating_sub(1));
        self.selected_session = self
            .selected_session
            .min(self.remote_sessions.len().saturating_sub(1));
        self.selected_peer = self
            .selected_peer
            .min(self.discovered_peers.len().saturating_sub(1));
    }

    pub fn set_toast(&mut self, msg: impl Into<String>, is_err: bool) {
        self.status_toast = Some((msg.into(), is_err, Instant::now()));
        self.dirty = true;
    }

    pub fn expire_toast(&mut self) {
        if let Some((_, _, at)) = &self.status_toast {
            if at.elapsed().as_secs() >= 4 {
                self.status_toast = None;
                self.dirty = true;
            }
        }
    }

    pub fn spinner_glyph(&self) -> &'static str {
        const FRAMES: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
        FRAMES[self.spinner_tick % FRAMES.len()]
    }
}

fn slider_slot(slider: PictureSlider) -> usize {
    match slider {
        PictureSlider::Brightness => 0,
        PictureSlider::Contrast => 1,
        PictureSlider::Speaker => 2,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    #[test]
    fn key_and_mouse_handlers_navigate_tabs_sliders_and_confirm_prompts() {
        let mut snap = StateSnapshot::default();
        snap.ok = true;
        snap.displays = vec![
            DisplayInfo { id: "d0".into(), service_index: Some(0), name: "PHL 499P9".into(), ddc_supported: true, ..Default::default() },
            DisplayInfo { id: "d1".into(), service_index: Some(1), name: "DELL U2723QE".into(), ddc_supported: false, ..Default::default() },
        ];
        snap.hosts_status.insert("win-pc".into(), HostRuntimeStatus { host_id: "win-pc".into(), power_state: "online".into(), ..Default::default() });

        let mut app = AppState::new(TransportMode::Sim, snap, TuiTheme::truecolor(), "http://127.0.0.1:3190".into(), None);
        assert_eq!(app.handle_key(key(KeyCode::Tab)), None);
        assert_eq!(app.active_view, TuiView::Hosts);
        assert_eq!(app.handle_key(key(KeyCode::Char('L'))), None);
        assert_eq!(app.confirm, Some(ConfirmAction::LockHost("win-pc".into())));
        assert_eq!(app.handle_key(key(KeyCode::Char('y'))), Some(TuiAction::PowerHost { host_id: "win-pc".into(), action: "lock" }));
        assert_eq!(app.handle_key(key(KeyCode::Tab)), Some(TuiAction::RefreshVcp));
        assert_eq!(app.handle_key(key(KeyCode::Tab)), None);
        assert_eq!(app.handle_key(key(KeyCode::Tab)), Some(TuiAction::RefreshDoctor));
        assert_eq!(app.active_view, TuiView::Doctor);

        // Mouse tab click hits recorded hit-map rect
        app.hit_map.tab_rects.push((TuiView::Console, ratatui::layout::Rect::new(50, 0, 11, 1)));
        let click = MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column: 52, row: 0, modifiers: KeyModifiers::NONE };
        assert_eq!(app.handle_mouse(click), None);
        assert_eq!(app.active_view, TuiView::Console);
        assert_eq!(app.handle_key(key(KeyCode::Right)), Some(TuiAction::AdjustSlider { slider: PictureSlider::Brightness, delta: 5 }));
        assert_eq!(app.handle_key(key(KeyCode::Char('q'))), Some(TuiAction::Quit));
        assert!(app.should_quit);
    }

    #[test]
    fn ignores_key_release_enforces_hosts_pane_and_detects_daemon_relay_ddc() {
        use crossterm::event::{KeyEventKind, KeyEventState};

        let mut snap = StateSnapshot::default();
        snap.ok = true;
        snap.ddc.ok = true;
        snap.ddc.via = Some("windows-relay".into());
        snap.displays = vec![DisplayInfo {
            id: "cg-2".into(),
            service_index: Some(0),
            name: "PHL 499P9".into(),
            ddc_supported: false,
            transport: "software-gamma".into(),
            ..Default::default()
        }];
        snap.hosts_status.insert(
            "win-pc".into(),
            HostRuntimeStatus {
                host_id: "win-pc".into(),
                power_state: "online".into(),
                ..Default::default()
            },
        );
        let mut app = AppState::new(
            TransportMode::Daemon {
                base_url: "https://rig.example".into(),
            },
            snap,
            TuiTheme::truecolor(),
            "https://rig.example".into(),
            None,
        );
        // Relay DDC on daemon marks primary display DDC-capable
        assert!(app.selected_ddc_supported());

        // KeyEventKind::Release must never trigger navigation or actions
        let rel = KeyEvent {
            code: KeyCode::Tab,
            modifiers: KeyModifiers::NONE,
            kind: KeyEventKind::Release,
            state: KeyEventState::NONE,
        };
        assert_eq!(app.handle_key(rel), None);
        assert_eq!(app.active_view, TuiView::Console);

        // Hosts tab: `x` ignored while Hosts pane (not Sessions pane) is focused
        app.active_view = TuiView::Hosts;
        app.hosts_pane = HostsSubPane::Hosts;
        app.remote_sessions.push(RemoteSessionItem {
            id: "rs-1".into(),
            ..Default::default()
        });
        assert_eq!(app.handle_key(key(KeyCode::Char('x'))), None);
        assert_eq!(app.confirm, None);
        app.hosts_pane = HostsSubPane::Sessions;
        assert_eq!(app.handle_key(key(KeyCode::Char('x'))), None);
        assert_eq!(app.confirm, Some(ConfirmAction::KillSession("rs-1".into())));
    }

    #[test]
    fn discards_stale_state_generation_and_applies_vcp_confirmed_incrementally() {
        use crate::transport::VcpReading;
        use crate::tui::dispatch::{apply_state_refresh, handle_sse_event, queue_slider_delta};

        let mut snap = StateSnapshot::default();
        snap.ok = true;
        snap.ddc.ok = true;
        snap.ddc.values.insert(
            "0x10".into(),
            VcpReading {
                current: 70,
                max: 200,
                vcp_type: 0,
            },
        );
        snap.displays.push(DisplayInfo {
            id: "d0".into(),
            service_index: Some(0),
            ddc_supported: true,
            ..Default::default()
        });
        let mut app = AppState::new(
            TransportMode::Sim,
            snap,
            TuiTheme::truecolor(),
            "http://127.0.0.1:3190".into(),
            None,
        );

        // Slider honors VCP max=200 (5% of 200 = +10 -> 80) and increments state_gen
        queue_slider_delta(&mut app, PictureSlider::Brightness, 5);
        assert_eq!(app.snapshot.ddc.values["0x10"].current, 80);
        assert_eq!(app.pending_slider.as_ref().unwrap().value, 80);
        let current_gen = app.state_gen;

        // While dragging (pending_slider active), SSE vcp_confirmed must not stomp optimistic value
        assert!(!handle_sse_event("vcp_confirmed", r#"{"code":"0x10","value":60}"#, &mut app));
        assert_eq!(app.snapshot.ddc.values["0x10"].current, 80);

        // Stale StateRefreshed (gen < current_gen) MUST NOT revert brightness to 70
        let mut stale = StateSnapshot::default();
        stale.ok = true;
        stale.ddc.values.insert(
            "0x10".into(),
            VcpReading {
                current: 70,
                max: 200,
                vcp_type: 0,
            },
        );
        app.pending_slider = None;
        app.begin_work("Syncing…");
        apply_state_refresh(&mut app, current_gen - 1, Ok(stale), None, None, None, 10);
        assert_eq!(app.snapshot.ddc.values["0x10"].current, 80);
        assert_eq!(app.inflight_count, 0);

        // Incremental SSE vcp_confirmed updates value directly and returns false (no full poll)
        let needs_poll = handle_sse_event("vcp_confirmed", r#"{"code":"0x10","value":95}"#, &mut app);
        assert!(!needs_poll);
        assert_eq!(app.snapshot.ddc.values["0x10"].current, 95);

        // SSE log_entry unwraps backend {"entry":{...}} envelope and rejects empty objects
        let wrapped_log = r#"{"entry":{"id":"e-1","ts":"2026-12-03T07:00:00Z","level":"info","category":"mode","action":"mode.switch","ok":true,"message":"Split active"}}"#;
        assert!(!handle_sse_event("log_entry", wrapped_log, &mut app));
        assert_eq!(app.logs.len(), 1);
        assert_eq!(app.logs[0].message, "Split active");
        assert!(!handle_sse_event("log_entry", r#"{"unrelated":true}"#, &mut app));
        assert_eq!(app.logs.len(), 1);
    }

    #[test]
    fn confirm_modal_guards_disruptive_actions_and_supports_confirm_and_cancel() {
        let mut snap = StateSnapshot::default();
        snap.ok = true;
        snap.displays.push(DisplayInfo { id: "d0".into(), service_index: Some(0), ddc_supported: true, ..Default::default() });
        snap.kvm.server_running = true;
        snap.audio.active = false;
        snap.hosts_status.insert("win-pc".into(), HostRuntimeStatus { host_id: "win-pc".into(), power_state: "online".into(), ..Default::default() });

        let mut app = AppState::new(
            TransportMode::Daemon { base_url: "http://127.0.0.1:3190".into() },
            snap,
            TuiTheme::truecolor(),
            "http://127.0.0.1:3190".into(),
            None,
        );
        app.remote_sessions.push(RemoteSessionItem { id: "rs-1".into(), ..Default::default() });

        // Mode switch, USB toggle, and Audio start all require confirmation before executing
        assert_eq!(app.handle_key(key(KeyCode::Char('1'))), None);
        assert_eq!(app.confirm, Some(ConfirmAction::SwitchMode("mac")));
        assert_eq!(app.handle_key(key(KeyCode::Char('y'))), Some(TuiAction::SwitchMode("mac")));
        assert_eq!(app.handle_key(key(KeyCode::Char('u'))), None);
        assert_eq!(app.confirm, Some(ConfirmAction::ToggleUsb));
        assert_eq!(app.handle_key(key(KeyCode::Enter)), Some(TuiAction::ToggleUsb));
        assert_eq!(app.handle_key(key(KeyCode::Char('a'))), None);
        assert_eq!(app.confirm, Some(ConfirmAction::StartAudio));
        assert_eq!(app.handle_key(key(KeyCode::Char('y'))), Some(TuiAction::ToggleAudio));
        assert_eq!(app.confirm, None);

        // MirrorRepair: `m` prompts -> `Esc` cancels -> `m` prompts -> `y` confirms
        assert_eq!(app.handle_key(key(KeyCode::Char('m'))), None);
        assert_eq!(app.confirm, Some(ConfirmAction::MirrorRepair));
        assert_eq!(app.handle_key(key(KeyCode::Char('q'))), None); // swallowed while modal open
        assert!(!app.should_quit);
        assert_eq!(app.handle_key(key(KeyCode::Esc)), None);
        assert_eq!(app.confirm, None);
        assert_eq!(app.handle_key(key(KeyCode::Char('m'))), None);
        assert_eq!(app.handle_key(key(KeyCode::Char('y'))), Some(TuiAction::MirrorRepair));

        // SwapPbp: `s` prompts -> `Enter` confirms
        assert_eq!(app.handle_key(key(KeyCode::Char('s'))), None);
        assert_eq!(app.confirm, Some(ConfirmAction::SwapPbp));
        assert_eq!(app.handle_key(key(KeyCode::Enter)), Some(TuiAction::SwapPbp));

        // StopKvm & StopAudio when active prompt confirm; stale state before confirm is race-safe
        assert_eq!(app.handle_key(key(KeyCode::Char('K'))), None);
        assert_eq!(app.confirm, Some(ConfirmAction::StopKvm));
        assert_eq!(app.handle_key(key(KeyCode::Char('n'))), None);
        assert_eq!(app.handle_key(key(KeyCode::Char('K'))), None);
        assert_eq!(app.handle_key(key(KeyCode::Enter)), Some(TuiAction::ToggleKvm));
        app.snapshot.audio.active = true;
        assert_eq!(app.handle_key(key(KeyCode::Char('a'))), None);
        assert_eq!(app.confirm, Some(ConfirmAction::StopAudio));
        app.snapshot.audio.active = false; // stopped externally while modal open
        assert_eq!(app.handle_key(key(KeyCode::Char('y'))), None);

        // Hosts tab: Sleep (`S` + Enter), KillSession (`x` + Esc), KillAllSessions (`X` + y)
        app.active_view = TuiView::Hosts;
        app.hosts_pane = HostsSubPane::Hosts;
        assert_eq!(app.handle_key(key(KeyCode::Char('S'))), None);
        assert_eq!(app.confirm, Some(ConfirmAction::SleepHost("win-pc".into())));
        assert_eq!(app.handle_key(key(KeyCode::Enter)), Some(TuiAction::PowerHost { host_id: "win-pc".into(), action: "sleep" }));

        app.hosts_pane = HostsSubPane::Sessions;
        assert_eq!(app.handle_key(key(KeyCode::Char('x'))), None);
        assert_eq!(app.confirm, Some(ConfirmAction::KillSession("rs-1".into())));
        assert_eq!(app.handle_key(key(KeyCode::Esc)), None);
        assert_eq!(app.handle_key(key(KeyCode::Char('X'))), None);
        assert_eq!(app.confirm, Some(ConfirmAction::KillAllSessions));
        assert_eq!(app.handle_key(key(KeyCode::Char('y'))), Some(TuiAction::KillAllSessions));
    }

    #[test]
    fn wake_key_blocks_empty_hosts_and_displays_target_host_id() {
        let mut snap = StateSnapshot::default();
        snap.ok = true;
        let mut app = AppState::new(
            TransportMode::Daemon {
                base_url: "http://127.0.0.1:3190".into(),
            },
            snap,
            TuiTheme::truecolor(),
            "http://127.0.0.1:3190".into(),
            None,
        );

        // Console: `w` with empty hosts[] must block & show guidance toast (no confirm modal).
        assert_eq!(app.handle_key(key(KeyCode::Char('w'))), None);
        assert_eq!(app.confirm, None);
        let (toast, is_err, _) = app.status_toast.as_ref().expect("guidance toast");
        assert!(*is_err);
        assert!(toast.contains("No hosts configured"));

        // Hosts tab: `w` with empty hosts[] must also block & show guidance toast.
        app.active_view = TuiView::Hosts;
        app.hosts_pane = HostsSubPane::Hosts;
        app.status_toast = None;
        assert_eq!(app.handle_key(key(KeyCode::Char('w'))), None);
        assert_eq!(app.confirm, None);
        assert!(app.status_toast.as_ref().unwrap().1);

        // When a host exists, `w` opens confirm showing the target host ID and confirms WakeSelectedHost(id).
        app.snapshot.hosts_status.insert(
            "win-rig".into(),
            HostRuntimeStatus {
                host_id: "win-rig".into(),
                power_state: "offline".into(),
                ..Default::default()
            },
        );
        assert_eq!(app.handle_key(key(KeyCode::Char('w'))), None);
        assert_eq!(
            app.confirm,
            Some(ConfirmAction::WakeSelectedHost("win-rig".into()))
        );
        assert!(app
            .confirm
            .as_ref()
            .unwrap()
            .summary()
            .contains("win-rig"));
        assert_eq!(
            app.handle_key(key(KeyCode::Char('y'))),
            Some(TuiAction::WakeSelectedHost("win-rig".into()))
        );
    }

    #[test]
    fn failed_slider_mutation_rolls_back_optimistic_ddc_and_gamma_values() {
        use crate::transport::{PaneDeckClient, VcpReading};
        use crate::tui::dispatch::{
            drain_worker_events, flush_pending_slider_now, queue_slider_delta,
        };
        use crate::tui::worker::{run_mutation_cmd, TuiWorker};
        use std::sync::mpsc;

        // 1. DDC brightness (0x10) multi-step burst (70 -> 75 -> 80) rolls back to original 70 on failure.
        let mut snap = StateSnapshot::default();
        snap.ok = true;
        snap.ddc.ok = true;
        snap.ddc.values.insert(
            "0x10".into(),
            VcpReading {
                current: 70,
                max: 100,
                vcp_type: 0,
            },
        );
        snap.displays.push(DisplayInfo {
            id: "d0".into(),
            service_index: Some(0),
            ddc_supported: true,
            ..Default::default()
        });
        let mut app = AppState::new(
            TransportMode::Daemon {
                base_url: "http://127.0.0.1:1".into(),
            },
            snap,
            TuiTheme::truecolor(),
            "http://127.0.0.1:1".into(),
            None,
        );
        let dead_client = PaneDeckClient::connect_with_options(
            "http://127.0.0.1:1".into(),
            true,
            None,
            false,
            false,
        );
        let (cmd_tx, cmd_rx) = mpsc::channel();
        let (evt_tx, evt_rx) = mpsc::channel();
        let worker = TuiWorker {
            tx: cmd_tx,
            rx: evt_rx,
        };

        queue_slider_delta(&mut app, PictureSlider::Brightness, 5);
        queue_slider_delta(&mut app, PictureSlider::Brightness, 5);
        assert_eq!(app.snapshot.ddc.values["0x10"].current, 80);
        flush_pending_slider_now(&worker, &mut app);
        let cmd = cmd_rx.recv().unwrap();
        let ev = run_mutation_cmd(&dead_client, cmd);
        evt_tx.send(ev).unwrap();
        drain_worker_events(&worker, &mut app);
        assert_eq!(app.snapshot.ddc.values["0x10"].current, 70);
        assert!(app.status_toast.as_ref().unwrap().1);

        // 2. Previously absent VCP register (0x12) is removed on failed write rollback.
        queue_slider_delta(&mut app, PictureSlider::Contrast, 5);
        assert_eq!(app.snapshot.ddc.values["0x12"].current, 55);
        flush_pending_slider_now(&worker, &mut app);
        let cmd_con = cmd_rx.recv().unwrap();
        evt_tx.send(run_mutation_cmd(&dead_client, cmd_con)).unwrap();
        drain_worker_events(&worker, &mut app);
        assert!(!app.snapshot.ddc.values.contains_key("0x12"));

        // 3. Software-gamma brightness rolls back from 65 -> 60 on failed write.
        let mut sw_snap = StateSnapshot::default();
        sw_snap.ok = true;
        sw_snap.displays.push(DisplayInfo {
            id: "sw-0".into(),
            service_index: Some(0),
            ddc_supported: false,
            transport: "software-gamma".into(),
            ..Default::default()
        });
        let mut sw_app = AppState::new(
            TransportMode::Daemon {
                base_url: "http://127.0.0.1:1".into(),
            },
            sw_snap,
            TuiTheme::truecolor(),
            "http://127.0.0.1:1".into(),
            None,
        );
        sw_app.gamma_brightness = Some(60);
        queue_slider_delta(&mut sw_app, PictureSlider::Brightness, 5);
        assert_eq!(sw_app.gamma_brightness, Some(65));
        flush_pending_slider_now(&worker, &mut sw_app);
        let cmd_sw = cmd_rx.recv().unwrap();
        evt_tx.send(run_mutation_cmd(&dead_client, cmd_sw)).unwrap();
        drain_worker_events(&worker, &mut sw_app);
        assert_eq!(sw_app.gamma_brightness, Some(60));
    }
}
