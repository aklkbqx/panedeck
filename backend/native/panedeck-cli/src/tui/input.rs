use crossterm::event::{
    KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseButton, MouseEvent, MouseEventKind,
};
use ratatui::layout::Rect;
use std::time::Instant;

use super::app::AppState;
use super::types::{ConfirmAction, HostsSubPane, PictureSlider, TuiAction, TuiView};

impl AppState {
    pub fn handle_key(&mut self, key: KeyEvent) -> Option<TuiAction> {
        if !matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat) {
            return None;
        }
        self.dirty = true;
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
            self.should_quit = true;
            return Some(TuiAction::Quit);
        }
        if let Some(action) = self.handle_modal_key(key.code) {
            return action;
        }
        if let Some(action) = self.handle_global_nav_key(key.code) {
            return action;
        }
        self.handle_view_key(key.code)
    }

    fn handle_modal_key(&mut self, code: KeyCode) -> Option<Option<TuiAction>> {
        if let Some(pending) = self.confirm.clone() {
            match code {
                KeyCode::Char('y') | KeyCode::Char('Y') | KeyCode::Enter => {
                    self.confirm = None;
                    return Some(self.resolve_confirmed_action(pending));
                }
                KeyCode::Char('n') | KeyCode::Char('N') | KeyCode::Esc => {
                    self.confirm = None;
                    self.set_toast("Cancelled", false);
                    return Some(None);
                }
                _ => return Some(None),
            }
        }
        match code {
            KeyCode::Char('q') => {
                self.should_quit = true;
                Some(Some(TuiAction::Quit))
            }
            KeyCode::Char('?') => {
                self.show_help = !self.show_help;
                Some(None)
            }
            KeyCode::Esc if self.show_help => {
                self.show_help = false;
                Some(None)
            }
            _ if self.show_help => Some(None),
            _ => None,
        }
    }

    fn handle_global_nav_key(&mut self, code: KeyCode) -> Option<Option<TuiAction>> {
        let next_view = match code {
            KeyCode::Tab => Some(self.active_view.next()),
            KeyCode::BackTab => Some(self.active_view.prev()),
            KeyCode::Char('o') => Some(TuiView::Console),
            KeyCode::Char('h') | KeyCode::Char('p') => Some(TuiView::Hosts),
            KeyCode::Char('v') => Some(TuiView::VcpInspector),
            KeyCode::Char('l') => Some(TuiView::Logs),
            KeyCode::Char('D') => Some(TuiView::Doctor),
            KeyCode::Char('r') => {
                return Some(Some(match self.active_view {
                    TuiView::Doctor => TuiAction::RefreshDoctor,
                    TuiView::VcpInspector => TuiAction::RefreshVcp,
                    TuiView::Hosts => TuiAction::RefreshHosts,
                    _ => TuiAction::Refresh { full: true },
                }));
            }
            _ => None,
        };
        next_view.map(|view| self.switch_to_view(view))
    }

    pub fn switch_to_view(&mut self, view: TuiView) -> Option<TuiAction> {
        self.active_view = view;
        self.dirty = true;
        self.clamp_selections();
        match view {
            TuiView::VcpInspector
                if self.vcp_snapshot.is_empty() && self.selected_ddc_supported() =>
            {
                Some(TuiAction::RefreshVcp)
            }
            TuiView::Doctor if self.doctor.is_none() => Some(TuiAction::RefreshDoctor),
            TuiView::Hosts if self.is_daemon() => Some(TuiAction::RefreshHosts),
            TuiView::Logs if self.is_daemon() && self.logs.is_empty() => {
                Some(TuiAction::Refresh { full: false })
            }
            _ => None,
        }
    }

    fn handle_view_key(&mut self, code: KeyCode) -> Option<TuiAction> {
        match self.active_view {
            TuiView::Console => self.handle_console_key(code),
            TuiView::Hosts => self.handle_hosts_key(code),
            TuiView::VcpInspector => self.handle_vcp_key(code),
            TuiView::Logs => self.handle_logs_key(code),
            TuiView::Doctor => None,
        }
    }

    fn handle_console_key(&mut self, code: KeyCode) -> Option<TuiAction> {
        match code {
            KeyCode::Char('j') | KeyCode::Down => self.step_display(1),
            KeyCode::Char('k') | KeyCode::Up => self.step_display(-1),
            KeyCode::Char('b') => {
                self.active_slider = PictureSlider::Brightness;
                None
            }
            KeyCode::Char('c') => {
                self.active_slider = PictureSlider::Contrast;
                None
            }
            KeyCode::Char('V') => {
                self.active_slider = PictureSlider::Speaker;
                None
            }
            KeyCode::Char(' ') => {
                self.active_slider = if self.compact_layout {
                    match self.active_slider {
                        PictureSlider::Brightness => PictureSlider::Contrast,
                        _ => PictureSlider::Brightness,
                    }
                } else {
                    self.active_slider.next()
                };
                None
            }
            KeyCode::Char('+') | KeyCode::Char('=') | KeyCode::Char(']') | KeyCode::Right => {
                Some(TuiAction::AdjustSlider { slider: self.active_slider, delta: 5 })
            }
            KeyCode::Char('-') | KeyCode::Char('_') | KeyCode::Char('[') | KeyCode::Left => {
                Some(TuiAction::AdjustSlider { slider: self.active_slider, delta: -5 })
            }
            KeyCode::Char('1') => self.guard_mode_action("mac"),
            KeyCode::Char('2') => self.guard_mode_action("split"),
            KeyCode::Char('3') => self.guard_mode_action("windows"),
            KeyCode::Char('i') => {
                self.confirm = Some(ConfirmAction::CycleInput);
                None
            }
            KeyCode::Char('s') => self.prompt_daemon_confirm(ConfirmAction::SwapPbp, "Swap PBP"),
            KeyCode::Char('u') => self.prompt_daemon_confirm(ConfirmAction::ToggleUsb, "USB hub routing"),
            KeyCode::Char('K') => self.handle_kvm_toggle_key(),
            KeyCode::Char('a') => self.handle_audio_toggle_key(),
            KeyCode::Char('w') => self.prompt_wake_selected_host(),
            KeyCode::Char('m') => {
                self.confirm = Some(ConfirmAction::MirrorRepair);
                None
            }
            KeyCode::Char('d') => Some(TuiAction::DiscoverPeers),
            _ => None,
        }
    }

    fn resolve_confirmed_action(&mut self, pending: ConfirmAction) -> Option<TuiAction> {
        match pending {
            ConfirmAction::SwitchMode(mode) => Some(TuiAction::SwitchMode(mode)),
            ConfirmAction::CycleInput => Some(TuiAction::CycleInput),
            ConfirmAction::ToggleUsb => Some(TuiAction::ToggleUsb),
            ConfirmAction::WakeSelectedHost(host_id) => Some(TuiAction::WakeSelectedHost(host_id)),
            ConfirmAction::LockHost(host_id) => Some(TuiAction::PowerHost { host_id, action: "lock" }),
            ConfirmAction::SleepHost(host_id) => Some(TuiAction::PowerHost { host_id, action: "sleep" }),
            ConfirmAction::KillSession(session_id) => Some(TuiAction::KillSession { session_id }),
            ConfirmAction::KillAllSessions => Some(TuiAction::KillAllSessions),
            ConfirmAction::MirrorRepair => Some(TuiAction::MirrorRepair),
            ConfirmAction::SwapPbp => Some(TuiAction::SwapPbp),
            ConfirmAction::StartKvm => {
                if !self.snapshot.kvm.server_running {
                    Some(TuiAction::ToggleKvm)
                } else {
                    self.set_toast("KVM bridge already running", false);
                    None
                }
            }
            ConfirmAction::StopKvm => {
                if self.snapshot.kvm.server_running {
                    Some(TuiAction::ToggleKvm)
                } else {
                    self.set_toast("KVM bridge already stopped", false);
                    None
                }
            }
            ConfirmAction::StartAudio => {
                if !self.snapshot.audio.active {
                    Some(TuiAction::ToggleAudio)
                } else {
                    self.set_toast("Audio bridge already running", false);
                    None
                }
            }
            ConfirmAction::StopAudio => {
                if self.snapshot.audio.active {
                    Some(TuiAction::ToggleAudio)
                } else {
                    self.set_toast("Audio bridge already stopped", false);
                    None
                }
            }
        }
    }

    fn prompt_wake_selected_host(&mut self) -> Option<TuiAction> {
        if let Some((id, _)) = self.sorted_hosts().get(self.selected_host) {
            self.confirm = Some(ConfirmAction::WakeSelectedHost((*id).clone()));
        } else {
            let msg = if self.is_daemon() {
                "No hosts configured — add a host in Settings or run `panedeck wake --mac <MAC>`"
            } else {
                "Wake requires configured hosts (start daemon or run `panedeck wake --mac <MAC>`)"
            };
            self.set_toast(msg, true);
        }
        None
    }

    fn prompt_daemon_confirm(&mut self, confirm: ConfirmAction, label: &str) -> Option<TuiAction> {
        if !self.is_daemon() {
            self.set_toast(format!("{label} requires a running PaneDeck daemon"), true);
            return None;
        }
        self.confirm = Some(confirm);
        None
    }

    fn handle_kvm_toggle_key(&mut self) -> Option<TuiAction> {
        if !self.is_daemon() {
            self.set_toast("KVM bridge requires a running PaneDeck daemon", true);
            return None;
        }
        self.confirm = Some(if self.snapshot.kvm.server_running {
            ConfirmAction::StopKvm
        } else {
            ConfirmAction::StartKvm
        });
        None
    }

    fn handle_audio_toggle_key(&mut self) -> Option<TuiAction> {
        if !self.is_daemon() {
            self.set_toast("Audio bridge requires a running PaneDeck daemon", true);
            return None;
        }
        self.confirm = Some(if self.snapshot.audio.active {
            ConfirmAction::StopAudio
        } else {
            ConfirmAction::StartAudio
        });
        None
    }

    fn guard_mode_action(&mut self, mode: &'static str) -> Option<TuiAction> {
        if !self.mode_controls_enabled() {
            self.set_toast("Mode switching requires daemon or DDC/CI display", true);
            return None;
        }
        self.confirm = Some(ConfirmAction::SwitchMode(mode));
        None
    }

    fn handle_hosts_key(&mut self, code: KeyCode) -> Option<TuiAction> {
        match code {
            KeyCode::Char(' ') | KeyCode::Right => {
                self.hosts_pane = self.hosts_pane.next();
                None
            }
            KeyCode::Left => {
                self.hosts_pane = self.hosts_pane.prev();
                None
            }
            KeyCode::Char('j') | KeyCode::Down => {
                self.step_hosts_selection(1);
                None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.step_hosts_selection(-1);
                None
            }
            KeyCode::Char('w') => {
                if self.hosts_pane != HostsSubPane::Hosts {
                    self.set_toast("Press [Space] to focus Hosts pane before Wake", false);
                    return None;
                }
                self.prompt_wake_selected_host()
            }
            KeyCode::Char('d') => Some(TuiAction::DiscoverPeers),
            KeyCode::Char('L') => {
                if self.hosts_pane != HostsSubPane::Hosts {
                    self.set_toast("Press [Space] to focus Hosts pane before Lock", false);
                    return None;
                }
                if let Some((id, _)) = self.sorted_hosts().get(self.selected_host) {
                    self.confirm = Some(ConfirmAction::LockHost((*id).clone()));
                }
                None
            }
            KeyCode::Char('S') => {
                if self.hosts_pane != HostsSubPane::Hosts {
                    self.set_toast("Press [Space] to focus Hosts pane before Sleep", false);
                    return None;
                }
                if let Some((id, _)) = self.sorted_hosts().get(self.selected_host) {
                    self.confirm = Some(ConfirmAction::SleepHost((*id).clone()));
                }
                None
            }
            KeyCode::Char('x') => {
                if self.hosts_pane != HostsSubPane::Sessions {
                    self.set_toast("Press [Space] to focus Remote Sessions pane", false);
                    return None;
                }
                if let Some(sess) = self.remote_sessions.get(self.selected_session) {
                    self.confirm = Some(ConfirmAction::KillSession(sess.id.clone()));
                }
                None
            }
            KeyCode::Char('X') if !self.remote_sessions.is_empty() => {
                if self.hosts_pane != HostsSubPane::Sessions {
                    self.set_toast("Press [Space] to focus Remote Sessions pane", false);
                    return None;
                }
                self.confirm = Some(ConfirmAction::KillAllSessions);
                None
            }
            _ => None,
        }
    }

    fn handle_vcp_key(&mut self, code: KeyCode) -> Option<TuiAction> {
        let max_idx = self.active_vcp_map().len().saturating_sub(1);
        match code {
            KeyCode::Char('j') | KeyCode::Down => self.vcp_scroll = (self.vcp_scroll + 1).min(max_idx),
            KeyCode::Char('k') | KeyCode::Up => self.vcp_scroll = self.vcp_scroll.saturating_sub(1),
            KeyCode::PageDown => self.vcp_scroll = (self.vcp_scroll + 8).min(max_idx),
            KeyCode::PageUp => self.vcp_scroll = self.vcp_scroll.saturating_sub(8),
            KeyCode::Char('g') => self.vcp_scroll = 0,
            KeyCode::Char('G') => self.vcp_scroll = max_idx,
            _ => {}
        }
        None
    }

    fn handle_logs_key(&mut self, code: KeyCode) -> Option<TuiAction> {
        let max_idx = self.filtered_logs().len().saturating_sub(1);
        match code {
            KeyCode::Char('j') | KeyCode::Down => self.log_scroll = (self.log_scroll + 1).min(max_idx),
            KeyCode::Char('k') | KeyCode::Up => self.log_scroll = self.log_scroll.saturating_sub(1),
            KeyCode::PageDown => self.log_scroll = (self.log_scroll + 10).min(max_idx),
            KeyCode::PageUp => self.log_scroll = self.log_scroll.saturating_sub(10),
            KeyCode::Char('g') => self.log_scroll = 0,
            KeyCode::Char('G') => self.log_scroll = max_idx,
            KeyCode::Char('f') => {
                self.log_filter = self.log_filter.next();
                self.log_scroll = 0;
            }
            _ => {}
        }
        None
    }

    fn step_display(&mut self, delta: isize) -> Option<TuiAction> {
        if self.snapshot.displays.is_empty() {
            return None;
        }
        let max = self.snapshot.displays.len() - 1;
        let next = (self.selected_display as isize + delta).clamp(0, max as isize) as usize;
        if next != self.selected_display {
            self.selected_display = next;
            self.next_gen();
            self.pending_display_refresh = Some(Instant::now());
            self.dirty = true;
        }
        None
    }

    fn step_hosts_selection(&mut self, delta: isize) {
        match self.hosts_pane {
            HostsSubPane::Hosts => {
                let max = self.snapshot.hosts_status.len().saturating_sub(1);
                self.selected_host = (self.selected_host as isize + delta).clamp(0, max as isize) as usize;
            }
            HostsSubPane::Sessions => {
                let max = self.remote_sessions.len().saturating_sub(1);
                self.selected_session = (self.selected_session as isize + delta).clamp(0, max as isize) as usize;
            }
            HostsSubPane::Relays => {
                let max = self.discovered_peers.len().saturating_sub(1);
                self.selected_peer = (self.selected_peer as isize + delta).clamp(0, max as isize) as usize;
            }
        }
    }

    pub fn handle_mouse(&mut self, mouse: MouseEvent) -> Option<TuiAction> {
        if self.show_help || self.confirm.is_some() {
            return None;
        }
        match mouse.kind {
            MouseEventKind::ScrollDown => self.handle_view_key(KeyCode::Down),
            MouseEventKind::ScrollUp => self.handle_view_key(KeyCode::Up),
            MouseEventKind::Down(MouseButton::Left) => self.handle_left_click(mouse.column, mouse.row),
            _ => None,
        }
    }

    fn handle_left_click(&mut self, col: u16, row: u16) -> Option<TuiAction> {
        for (view, rect) in self.hit_map.tab_rects.clone() {
            if rect_contains(rect, col, row) {
                return self.switch_to_view(view);
            }
        }
        if self.active_view == TuiView::Console {
            for (mode, rect) in self.hit_map.mode_chip_rects.clone() {
                if rect_contains(rect, col, row) {
                    return self.guard_mode_action(mode);
                }
            }
            for (slider, rect) in self.hit_map.slider_rects.clone() {
                if rect_contains(rect, col, row) {
                    self.active_slider = slider;
                    self.dirty = true;
                    return None;
                }
            }
            if let Some(drect) = self.hit_map.display_list_rect {
                if rect_contains(drect, col, row) && row > drect.y {
                    let idx = (row - drect.y - 1) as usize;
                    if idx < self.snapshot.displays.len() && idx != self.selected_display {
                        self.selected_display = idx;
                        self.next_gen();
                        self.pending_display_refresh = Some(Instant::now());
                        self.dirty = true;
                        return None;
                    }
                }
            }
        }
        None
    }
}

fn rect_contains(r: Rect, col: u16, row: u16) -> bool {
    col >= r.x && col < r.x.saturating_add(r.width) && row >= r.y && row < r.y.saturating_add(r.height)
}
