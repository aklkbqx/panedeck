pub mod app;
pub mod console;
mod dispatch;
pub mod doctor;
pub mod hosts;
mod input;
pub mod rack;
pub mod render;
mod types;
pub mod views;
pub mod widgets;
pub mod worker;

use crossterm::cursor::Show;
use crossterm::event::{self, DisableMouseCapture, EnableMouseCapture, Event};
use crossterm::execute;
use crossterm::terminal::{
    disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen,
};
use ratatui::backend::CrosstermBackend;
use ratatui::Terminal;
use std::io::{self, Write};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

use crate::http::{self, SseSubscription};
use crate::transport::{PaneDeckClient, StateSnapshot};
use crate::tui::app::AppState;
use crate::tui::dispatch::{
    dispatch_tui_action, drain_sse_events, drain_worker_events, enqueue_refresh,
    flush_debounced_display_refresh, flush_debounced_slider,
};
use crate::tui::render::render_app;
use crate::tui::worker::{spawn_worker, TuiWorker, WorkerCmd};
use crate::ui::theme::TuiTheme;

const AUTO_POLL_DISCONNECTED_SECS: u64 = 5;
const AUTO_POLL_SSE_CONNECTED_SECS: u64 = 30;

struct TerminalGuard;

impl TerminalGuard {
    fn enter() -> Result<Self, String> {
        enable_raw_mode().map_err(|e| format!("enable_raw_mode_failed: {e}"))?;
        let mut stdout = io::stdout();
        if let Err(e) = execute!(stdout, EnterAlternateScreen, EnableMouseCapture) {
            let _ = disable_raw_mode();
            let _ = execute!(stdout, DisableMouseCapture, LeaveAlternateScreen, Show);
            let _ = stdout.flush();
            return Err(format!("enter_alternate_screen_failed: {e}"));
        }
        Ok(Self)
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        restore_terminal();
    }
}

fn restore_terminal() {
    let _ = disable_raw_mode();
    let mut stdout = io::stdout();
    let _ = execute!(stdout, DisableMouseCapture, LeaveAlternateScreen, Show);
    let _ = stdout.flush();
}

fn install_panic_hook() {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        restore_terminal();
        prev(info);
    }));
}

pub fn run_tui(client: &PaneDeckClient, no_color: bool) -> Result<(), String> {
    install_panic_hook();
    let _guard = TerminalGuard::enter()?;

    let theme = TuiTheme::detect(no_color);
    let mut state = AppState::new(
        client.mode().clone(),
        StateSnapshot::default(),
        theme,
        client.configured_url().to_string(),
        client.auth_error().map(ToString::to_string),
    );

    let backend = CrosstermBackend::new(io::stdout());
    let mut terminal =
        Terminal::new(backend).map_err(|e| format!("terminal_init_failed: {e}"))?;

    // Draw instant first frame BEFORE any blocking hardware/network I/O
    terminal
        .draw(|f| render_app(f, &mut state))
        .map_err(|e| format!("tui_draw_failed: {e}"))?;
    state.dirty = false;

    let worker = spawn_worker(client.clone());
    // Fast initial load (`full: false`) and lazy Doctor loading (only on `[D]`) avoid multi-second startup stalls.
    enqueue_refresh(&worker, &mut state, false, true);

    let stop_flag = Arc::new(AtomicBool::new(false));
    let mut sse_sub: Option<SseSubscription> = if client.auth_error().is_none() {
        client.base_url().map(|url| {
            http::spawn_sse_listener(
                url.to_string(),
                client.token().map(ToString::to_string),
                stop_flag.clone(),
            )
        })
    } else {
        None
    };

    let res = run_event_loop(&mut terminal, &worker, &mut state, sse_sub.as_ref());
    let _ = worker.tx.send(WorkerCmd::Shutdown);
    if let Some(ref mut sub) = sse_sub {
        sub.stop_bounded(Duration::from_millis(120));
    }
    res
}

fn run_event_loop(
    terminal: &mut Terminal<CrosstermBackend<io::Stdout>>,
    worker: &TuiWorker,
    state: &mut AppState,
    sse_sub: Option<&SseSubscription>,
) -> Result<(), String> {
    loop {
        state.expire_toast();
        drain_worker_events(worker, state);
        flush_debounced_slider(worker, state);
        flush_debounced_display_refresh(worker, state);

        if state.inflight_count > 0 {
            state.spinner_tick = state.spinner_tick.wrapping_add(1);
            state.dirty = true;
        }

        state.sse_dirty |= drain_sse_events(sse_sub, state);
        let poll_secs = if state.sse_connected {
            AUTO_POLL_SSE_CONNECTED_SECS
        } else {
            AUTO_POLL_DISCONNECTED_SECS
        };
        if (state.sse_dirty || state.last_refresh.elapsed() >= Duration::from_secs(poll_secs))
            && state.inflight_count == 0
            && state.pending_slider.is_none()
            && state.pending_display_refresh.is_none()
        {
            state.sse_dirty = false;
            enqueue_refresh(worker, state, false, false);
        }

        if state.dirty {
            terminal
                .draw(|f| render_app(f, state))
                .map_err(|e| format!("tui_draw_failed: {e}"))?;
            state.dirty = false;
        }

        if state.should_quit {
            break;
        }

        if !event::poll(Duration::from_millis(80)).map_err(|e| e.to_string())? {
            continue;
        }
        loop {
            match event::read().map_err(|e| e.to_string())? {
                Event::Key(key) => {
                    if let Some(action) = state.handle_key(key) {
                        dispatch_tui_action(worker, state, action);
                    }
                }
                Event::Mouse(mouse) => {
                    if let Some(action) = state.handle_mouse(mouse) {
                        dispatch_tui_action(worker, state, action);
                    }
                }
                Event::Resize(_, _) => {
                    state.dirty = true;
                }
                _ => {}
            }
            if state.should_quit || !event::poll(Duration::ZERO).map_err(|e| e.to_string())? {
                break;
            }
        }
    }
    Ok(())
}
