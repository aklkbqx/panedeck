pub mod app;
pub mod render;

use crossterm::event::{self, Event};
use crossterm::execute;
use crossterm::terminal::{
    disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen,
};
use ratatui::backend::CrosstermBackend;
use ratatui::Terminal;
use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Receiver;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::http::{self, SseMessage};
use crate::transport::{LogEntry, PaneDeckClient, TransportMode};
use crate::tui::app::{AppState, TuiAction, TuiView};
use crate::tui::render::render_app;

struct TerminalGuard;

impl TerminalGuard {
    fn enter() -> Result<Self, String> {
        enable_raw_mode().map_err(|e| format!("enable_raw_mode_failed: {e}"))?;
        let mut stdout = io::stdout();
        if let Err(e) = execute!(stdout, EnterAlternateScreen) {
            let _ = disable_raw_mode();
            return Err(format!("enter_alternate_screen_failed: {e}"));
        }
        Ok(Self)
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        let _ = disable_raw_mode();
        let _ = execute!(io::stdout(), LeaveAlternateScreen);
    }
}

fn install_panic_hook() {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let _ = disable_raw_mode();
        let _ = execute!(io::stdout(), LeaveAlternateScreen);
        prev(info);
    }));
}

pub fn run_tui(client: &PaneDeckClient) -> Result<(), String> {
    install_panic_hook();
    let _guard = TerminalGuard::enter()?;

    let t0 = Instant::now();
    let initial = client.fetch_state(true, None)?;
    let mut state = AppState::new(client.mode().clone(), initial);
    state.refresh_latency_ms = t0.elapsed().as_millis() as u64;

    if matches!(client.mode(), TransportMode::Daemon { .. }) {
        if let Ok((logs, _)) = client.fetch_logs(None, None, None, 60) {
            state.logs = logs;
        }
    }

    let stop_flag = Arc::new(AtomicBool::new(false));
    let sse_rx: Option<Receiver<SseMessage>> = client.base_url().map(|url| {
        http::spawn_sse_listener(
            url.to_string(),
            client.token().map(ToString::to_string),
            stop_flag.clone(),
        )
    });

    let backend = CrosstermBackend::new(io::stdout());
    let mut terminal =
        Terminal::new(backend).map_err(|e| format!("terminal_init_failed: {e}"))?;

    let res = run_event_loop(&mut terminal, client, &mut state, sse_rx.as_ref());
    stop_flag.store(true, Ordering::Relaxed);
    res
}

fn run_event_loop(
    terminal: &mut Terminal<CrosstermBackend<io::Stdout>>,
    client: &PaneDeckClient,
    state: &mut AppState,
    sse_rx: Option<&Receiver<SseMessage>>,
) -> Result<(), String> {
    loop {
        state.expire_toast();
        terminal
            .draw(|f| render_app(f, state))
            .map_err(|e| format!("tui_draw_failed: {e}"))?;

        if state.should_quit {
            break;
        }

        let mut sse_dirty = false;
        if let Some(rx) = sse_rx {
            while let Ok(msg) = rx.try_recv() {
                match msg {
                    SseMessage::Connected => {
                        state.sse_connected = true;
                    }
                    SseMessage::Disconnected => {
                        state.sse_connected = false;
                    }
                    SseMessage::Event { event, data } => {
                        if event == "log_entry" {
                            if let Ok(entry) = serde_json::from_str::<LogEntry>(&data) {
                                state.logs.insert(0, entry);
                                if state.logs.len() > 200 {
                                    state.logs.truncate(200);
                                }
                            }
                        } else if matches!(
                            event.as_str(),
                            "state_changed" | "vcp_confirmed" | "kvm_changed" | "audio_changed"
                        ) {
                            sse_dirty = true;
                        }
                    }
                }
            }
        }

        if sse_dirty || state.last_refresh.elapsed() >= Duration::from_secs(3) {
            refresh_state(client, state, false);
        }

        if event::poll(Duration::from_millis(120)).map_err(|e| e.to_string())? {
            if let Event::Key(key) = event::read().map_err(|e| e.to_string())? {
                if let Some(action) = state.handle_key(key) {
                    if let Err(err) = execute_action(client, state, action) {
                        state.set_toast(err, true);
                    }
                }
            }
        }
    }
    Ok(())
}

fn refresh_state(client: &PaneDeckClient, state: &mut AppState, full: bool) {
    let t0 = Instant::now();
    let svc = state.selected_service_index();
    match client.fetch_state(full, svc) {
        Ok(snap) => {
            state.snapshot = snap;
            if state.selected_display >= state.snapshot.displays.len()
                && !state.snapshot.displays.is_empty()
            {
                state.selected_display = state.snapshot.displays.len() - 1;
            }
            state.refresh_latency_ms = t0.elapsed().as_millis() as u64;
            state.last_refresh = Instant::now();
        }
        Err(e) => {
            state.set_toast(e, true);
            state.last_refresh = Instant::now();
        }
    }
}

fn execute_action(
    client: &PaneDeckClient,
    state: &mut AppState,
    action: TuiAction,
) -> Result<(), String> {
    match action {
        TuiAction::Quit => {}
        TuiAction::Refresh { full } => {
            refresh_state(client, state, full);
            if matches!(client.mode(), TransportMode::Daemon { .. }) && full {
                if let Ok((logs, _)) = client.fetch_logs(None, None, None, 60) {
                    state.logs = logs;
                }
            }
            if state.active_view == TuiView::VcpInspector {
                let svc = state.selected_service_index();
                if let Ok(map) = client.vcp_snapshot(svc) {
                    state.vcp_snapshot = map;
                }
            }
            state.set_toast("Refreshed telemetry", false);
        }
        TuiAction::RefreshVcp => {
            let svc = state.selected_service_index();
            let map = client.vcp_snapshot(svc)?;
            state.vcp_snapshot = map;
            state.set_toast("Captured read-only VCP snapshot", false);
        }
        TuiAction::SwitchMode(mode) => {
            client.switch_mode(mode, Some(true))?;
            refresh_state(client, state, false);
            state.set_toast(format!("Switched mode -> {mode}"), false);
        }
        TuiAction::AdjustBrightness(delta) => {
            let svc = state.selected_service_index();
            let cur = state
                .snapshot
                .ddc
                .values
                .get("0x10")
                .map(|v| v.current)
                .unwrap_or(50);
            let next = (cur as i16 + delta).clamp(0, 100) as u16;
            client.set_vcp(0x10, next, svc, false)?;
            if let Some(reading) = state.snapshot.ddc.values.get_mut("0x10") {
                reading.current = next;
            }
            state.set_toast(format!("Brightness -> {next}%"), false);
        }
        TuiAction::SwapPbp => {
            client.kvm_action("swap")?;
            refresh_state(client, state, false);
            state.set_toast("Swapped PBP sides & KVM alignment", false);
        }
        TuiAction::ToggleUsb => {
            let next = if state.snapshot.usb_hub.hub_attached_to_mac {
                "windows"
            } else {
                "mac"
            };
            client.route_usb(next)?;
            refresh_state(client, state, false);
            state.set_toast(format!("Routed USB hub -> {next}"), false);
        }
        TuiAction::ToggleKvm => {
            let act = if state.snapshot.kvm.server_running {
                "stop"
            } else {
                "start"
            };
            client.kvm_action(act)?;
            refresh_state(client, state, false);
            state.set_toast(format!("KVM {act} completed"), false);
        }
        TuiAction::ToggleAudio => {
            let act = if state.snapshot.audio.active {
                "stop"
            } else {
                "start"
            };
            client.audio_action(act, None, false)?;
            refresh_state(client, state, false);
            state.set_toast(format!("Audio {act} completed"), false);
        }
        TuiAction::WakePeer => {
            client.wake(None, "255.255.255.255")?;
            state.set_toast("Sent Wake-on-LAN packet", false);
        }
        TuiAction::MirrorRepair => {
            client.mirror_repair()?;
            refresh_state(client, state, false);
            state.set_toast("Mirror repair complete", false);
        }
        TuiAction::DiscoverPeers => {
            let peers = client.discover_peers(800)?;
            let count = peers.len();
            state.discovered_peers = peers;
            state.set_toast(format!("Discovered {count} LAN relay(s)"), false);
        }
    }
    Ok(())
}
