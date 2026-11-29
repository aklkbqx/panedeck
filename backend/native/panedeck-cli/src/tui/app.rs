use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use std::collections::BTreeMap;
use std::time::Instant;

use crate::transport::{LogEntry, PeerDiscovery, StateSnapshot, TransportMode, VcpReading};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TuiView {
    Overview,
    VcpInspector,
    Logs,
    Peers,
}

impl TuiView {
    pub fn next(self) -> Self {
        match self {
            Self::Overview => Self::VcpInspector,
            Self::VcpInspector => Self::Logs,
            Self::Logs => Self::Peers,
            Self::Peers => Self::Overview,
        }
    }

    pub fn prev(self) -> Self {
        match self {
            Self::Overview => Self::Peers,
            Self::VcpInspector => Self::Overview,
            Self::Logs => Self::VcpInspector,
            Self::Peers => Self::Logs,
        }
    }

    #[allow(dead_code)]
    pub fn index(self) -> usize {
        match self {
            Self::Overview => 0,
            Self::VcpInspector => 1,
            Self::Logs => 2,
            Self::Peers => 3,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TuiAction {
    Quit,
    Refresh { full: bool },
    RefreshVcp,
    SwitchMode(&'static str),
    AdjustBrightness(i16),
    SwapPbp,
    ToggleUsb,
    ToggleKvm,
    ToggleAudio,
    WakePeer,
    MirrorRepair,
    DiscoverPeers,
}

pub struct AppState {
    pub transport_mode: TransportMode,
    pub snapshot: StateSnapshot,
    pub selected_display: usize,
    pub active_view: TuiView,
    pub log_scroll: usize,
    pub vcp_snapshot: BTreeMap<String, VcpReading>,
    pub logs: Vec<LogEntry>,
    pub discovered_peers: Vec<PeerDiscovery>,
    pub sse_connected: bool,
    pub show_help: bool,
    pub status_toast: Option<(String, bool, Instant)>,
    pub last_refresh: Instant,
    pub refresh_latency_ms: u64,
    pub should_quit: bool,
}

impl AppState {
    pub fn new(transport_mode: TransportMode, snapshot: StateSnapshot) -> Self {
        Self {
            transport_mode,
            snapshot,
            selected_display: 0,
            active_view: TuiView::Overview,
            log_scroll: 0,
            vcp_snapshot: BTreeMap::new(),
            logs: Vec::new(),
            discovered_peers: Vec::new(),
            sse_connected: false,
            show_help: false,
            status_toast: None,
            last_refresh: Instant::now(),
            refresh_latency_ms: 0,
            should_quit: false,
        }
    }

    pub fn selected_service_index(&self) -> Option<usize> {
        self.snapshot
            .displays
            .get(self.selected_display)
            .and_then(|d| d.service_index)
            .or(self.snapshot.selected_service_index)
    }

    pub fn set_toast(&mut self, msg: impl Into<String>, is_err: bool) {
        self.status_toast = Some((msg.into(), is_err, Instant::now()));
    }

    pub fn expire_toast(&mut self) {
        if let Some((_, _, at)) = &self.status_toast {
            if at.elapsed().as_secs() >= 4 {
                self.status_toast = None;
            }
        }
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> Option<TuiAction> {
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
            self.should_quit = true;
            return Some(TuiAction::Quit);
        }

        match key.code {
            KeyCode::Char('q') => {
                self.should_quit = true;
                return Some(TuiAction::Quit);
            }
            KeyCode::Char('?') => {
                self.show_help = !self.show_help;
                return None;
            }
            KeyCode::Esc if self.show_help => {
                self.show_help = false;
                return None;
            }
            _ if self.show_help => return None,
            _ => {}
        }

        match key.code {
            KeyCode::Tab => {
                self.active_view = self.active_view.next();
                if self.active_view == TuiView::VcpInspector && self.vcp_snapshot.is_empty() {
                    return Some(TuiAction::RefreshVcp);
                }
                None
            }
            KeyCode::BackTab => {
                self.active_view = self.active_view.prev();
                if self.active_view == TuiView::VcpInspector && self.vcp_snapshot.is_empty() {
                    return Some(TuiAction::RefreshVcp);
                }
                None
            }
            KeyCode::Char('o') => {
                self.active_view = TuiView::Overview;
                None
            }
            KeyCode::Char('v') => {
                self.active_view = TuiView::VcpInspector;
                Some(TuiAction::RefreshVcp)
            }
            KeyCode::Char('l') => {
                self.active_view = TuiView::Logs;
                None
            }
            KeyCode::Char('p') => {
                self.active_view = TuiView::Peers;
                None
            }
            KeyCode::Char('j') | KeyCode::Down => {
                if self.active_view == TuiView::Logs {
                    let max_scroll = self.logs.len().saturating_sub(1);
                    self.log_scroll = (self.log_scroll + 1).min(max_scroll);
                    return None;
                }
                if !self.snapshot.displays.is_empty() {
                    let next = (self.selected_display + 1).min(self.snapshot.displays.len() - 1);
                    if next != self.selected_display {
                        self.selected_display = next;
                        return Some(TuiAction::Refresh { full: false });
                    }
                }
                None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                if self.active_view == TuiView::Logs {
                    self.log_scroll = self.log_scroll.saturating_sub(1);
                    return None;
                }
                if self.selected_display > 0 {
                    self.selected_display -= 1;
                    return Some(TuiAction::Refresh { full: false });
                }
                None
            }
            KeyCode::Char('1') => Some(TuiAction::SwitchMode("mac")),
            KeyCode::Char('2') => Some(TuiAction::SwitchMode("split")),
            KeyCode::Char('3') => Some(TuiAction::SwitchMode("windows")),
            KeyCode::Char('+') | KeyCode::Char('=') | KeyCode::Char(']') => {
                Some(TuiAction::AdjustBrightness(5))
            }
            KeyCode::Char('-') | KeyCode::Char('_') | KeyCode::Char('[') => {
                Some(TuiAction::AdjustBrightness(-5))
            }
            KeyCode::Char('s') => Some(TuiAction::SwapPbp),
            KeyCode::Char('u') => Some(TuiAction::ToggleUsb),
            KeyCode::Char('K') => Some(TuiAction::ToggleKvm),
            KeyCode::Char('a') => Some(TuiAction::ToggleAudio),
            KeyCode::Char('w') => Some(TuiAction::WakePeer),
            KeyCode::Char('m') => Some(TuiAction::MirrorRepair),
            KeyCode::Char('d') => Some(TuiAction::DiscoverPeers),
            KeyCode::Char('r') => Some(TuiAction::Refresh { full: true }),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::DisplayInfo;

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    #[test]
    fn key_handler_transitions_views_displays_and_actions() {
        let mut snap = StateSnapshot::default();
        snap.displays = vec![
            DisplayInfo {
                id: "d0".into(),
                service_index: Some(0),
                name: "PHL 499P9".into(),
                ..Default::default()
            },
            DisplayInfo {
                id: "d1".into(),
                service_index: Some(1),
                name: "DELL U2723QE".into(),
                ..Default::default()
            },
        ];

        let mut app = AppState::new(TransportMode::Sim, snap);
        assert_eq!(app.active_view, TuiView::Overview);

        assert_eq!(app.handle_key(key(KeyCode::Tab)), Some(TuiAction::RefreshVcp));
        assert_eq!(app.active_view, TuiView::VcpInspector);
        assert_eq!(app.handle_key(key(KeyCode::Tab)), None);
        assert_eq!(app.active_view, TuiView::Logs);

        assert_eq!(app.handle_key(key(KeyCode::Char('p'))), None);
        assert_eq!(app.active_view, TuiView::Peers);
        assert_eq!(app.handle_key(key(KeyCode::Char('o'))), None);
        assert_eq!(app.active_view, TuiView::Overview);

        assert_eq!(app.handle_key(key(KeyCode::Char('?'))), None);
        assert!(app.show_help);
        assert_eq!(app.handle_key(key(KeyCode::Char('1'))), None);
        assert_eq!(app.handle_key(key(KeyCode::Esc)), None);
        assert!(!app.show_help);

        assert_eq!(
            app.handle_key(key(KeyCode::Char('j'))),
            Some(TuiAction::Refresh { full: false })
        );
        assert_eq!(app.selected_display, 1);

        assert_eq!(
            app.handle_key(key(KeyCode::Char('+'))),
            Some(TuiAction::AdjustBrightness(5))
        );
        assert_eq!(
            app.handle_key(key(KeyCode::Char('2'))),
            Some(TuiAction::SwitchMode("split"))
        );
        assert_eq!(app.handle_key(key(KeyCode::Char('q'))), Some(TuiAction::Quit));
        assert!(app.should_quit);
    }
}
