use std::time::{Duration, Instant};

use crate::http::{SseMessage, SseSubscription};
use crate::transport::{LogEntry, RemoteSessionItem, StateSnapshot, VcpReading};
use crate::tui::app::{AppState, PendingSlider, PictureSlider, TuiAction, TuiView};
use crate::tui::types::SliderRollback;
use crate::tui::worker::{TuiWorker, WorkerCmd, WorkerEvent};
use crate::ui::theme::format_input_value;

const SLIDER_DEBOUNCE_MS: u64 = 150;
const DISPLAY_SWITCH_DEBOUNCE_MS: u64 = 120;
const INPUT_CYCLE_CODES: [u16; 4] = [15, 16, 17, 18];

pub(super) fn enqueue_refresh(
    worker: &TuiWorker,
    state: &mut AppState,
    full: bool,
    fetch_logs: bool,
) {
    let gen = state.next_gen();
    state.begin_work(if full { "Refreshing…" } else { "Syncing…" });
    state.last_refresh = Instant::now();
    let want_logs = fetch_logs || full || state.active_view == TuiView::Logs;
    let _ = worker.tx.send(WorkerCmd::RefreshAll {
        gen,
        full,
        fetch_logs: want_logs,
        service_idx: state.selected_service_index(),
        display_id: state.selected_display_id(),
        ddc_supported: state.selected_ddc_supported(),
    });
}

pub(super) fn flush_debounced_display_refresh(worker: &TuiWorker, state: &mut AppState) {
    let Some(at) = state.pending_display_refresh else {
        return;
    };
    if at.elapsed() < Duration::from_millis(DISPLAY_SWITCH_DEBOUNCE_MS) {
        return;
    }
    state.pending_display_refresh = None;
    enqueue_refresh(worker, state, false, false);
}

#[allow(clippy::too_many_arguments)]
pub(super) fn apply_state_refresh(
    state: &mut AppState,
    gen: u64,
    result: Result<StateSnapshot, String>,
    gamma_brightness: Option<u16>,
    logs: Option<Vec<LogEntry>>,
    sessions: Option<(Vec<RemoteSessionItem>, usize, bool)>,
    latency_ms: u64,
) {
    state.loading = false;
    state.end_work();
    // Discard stale responses superseded by newer mutations/display switches or active slider drags.
    if gen < state.state_gen || state.pending_slider.is_some() {
        return;
    }
    state.refresh_latency_ms = latency_ms;
    state.last_refresh = Instant::now();
    match result {
        Ok(snap) => {
            state.snapshot = snap;
            state.initial_loaded = true;
            state.last_error = None;
            if gamma_brightness.is_some() {
                state.gamma_brightness = gamma_brightness;
            }
            if let Some(l) = logs {
                state.logs = l;
            }
            if let Some((sess, max_s, gw)) = sessions {
                state.remote_sessions = sess;
                state.remote_max_sessions = max_s;
                state.remote_gateway_configured = gw;
            }
            state.clamp_selections();
        }
        Err(e) => {
            state.last_error = Some(e.clone());
            state.set_toast(e, true);
        }
    }
}

pub(super) fn drain_worker_events(worker: &TuiWorker, state: &mut AppState) {
    while let Ok(ev) = worker.rx.try_recv() {
        match ev {
            WorkerEvent::Coalesced => state.end_work(),
            WorkerEvent::StateRefreshed {
                gen,
                result,
                gamma_brightness,
                logs,
                sessions,
                latency_ms,
            } => apply_state_refresh(
                state,
                gen,
                *result,
                gamma_brightness,
                logs,
                sessions,
                latency_ms,
            ),
            WorkerEvent::VcpRefreshed(res) => {
                state.end_work();
                match res {
                    Ok(map) => {
                        state.vcp_snapshot = map;
                        state.clamp_selections();
                        state.set_toast("Captured read-only VCP snapshot", false);
                    }
                    Err(e) => state.set_toast(e, true),
                }
            }
            WorkerEvent::DoctorRefreshed(doc) => {
                state.end_work();
                state.doctor = Some(*doc);
            }
            WorkerEvent::HostsRefreshed { hosts, sessions } => {
                state.end_work();
                if let Ok(map) = hosts {
                    state.snapshot.hosts_status = map;
                }
                if let Ok((sess, max_s, gw)) = sessions {
                    state.remote_sessions = sess;
                    state.remote_max_sessions = max_s;
                    state.remote_gateway_configured = gw;
                }
                state.clamp_selections();
            }
            WorkerEvent::PeersDiscovered(res) => {
                state.end_work();
                match res {
                    Ok(peers) => {
                        let count = peers.len();
                        state.discovered_peers = peers;
                        state.clamp_selections();
                        state.set_toast(format!("Discovered {count} LAN relay(s)"), false);
                    }
                    Err(e) => state.set_toast(e, true),
                }
            }
            WorkerEvent::ActionDone {
                ok_msg,
                err_msg,
                trigger_refresh,
                rollback,
            } => {
                state.end_work();
                if let Some(err) = err_msg {
                    if let Some(rb) = rollback {
                        apply_slider_rollback(state, &rb);
                    }
                    state.set_toast(err, true);
                } else if let Some(msg) = ok_msg {
                    state.set_toast(msg, false);
                }
                if trigger_refresh {
                    enqueue_refresh(worker, state, false, false);
                }
            }
        }
    }
}

pub(super) fn drain_sse_events(sse_sub: Option<&SseSubscription>, state: &mut AppState) -> bool {
    let Some(sub) = sse_sub else {
        return false;
    };
    let mut dirty = false;
    while let Ok(msg) = sub.try_recv() {
        state.dirty = true;
        match msg {
            SseMessage::Connected => {
                state.sse_connected = true;
                state.sse_error = None;
            }
            SseMessage::Disconnected => state.sse_connected = false,
            SseMessage::FatalError(err) => {
                state.sse_connected = false;
                let banner = format!("SSE stream error ({err}) — check auth/URL or press [D] Doctor");
                state.sse_error = Some(banner.clone());
                state.set_toast(banner, true);
            }
            SseMessage::Event { event, data } => {
                if handle_sse_event(&event, &data, state) {
                    dirty = true;
                }
            }
        }
    }
    dirty
}

pub(super) fn handle_sse_event(event: &str, data: &str, state: &mut AppState) -> bool {
    if event == "log_entry" {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(data) {
            let inner = val.get("entry").unwrap_or(&val);
            if let Ok(entry) = serde_json::from_value::<LogEntry>(inner.clone()) {
                if !(entry.id.is_empty() && entry.message.is_empty() && entry.action.is_empty()) {
                    state.logs.insert(0, entry);
                    state.logs.truncate(200);
                    state.clamp_selections();
                }
            }
        }
        return false;
    }
    // Apply incremental VCP updates directly without triggering a full /api/state poll mid-drag.
    if event == "vcp_confirmed" {
        if state.pending_slider.is_some() {
            return false;
        }
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(data) {
            let via = val.get("via").and_then(|v| v.as_str()).unwrap_or("");
            let code = val.get("code").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(num) = val.get("value").and_then(|v| v.as_u64()) {
                let v16 = num.min(u16::MAX as u64) as u16;
                if via == "software-gamma" && code.eq_ignore_ascii_case("0x10") {
                    state.gamma_brightness = Some(v16.min(100));
                } else if !code.is_empty() {
                    let key = if code.len() == 4 && code.starts_with("0x") {
                        format!("0x{}", code[2..].to_ascii_uppercase())
                    } else {
                        code.to_string()
                    };
                    state
                        .snapshot
                        .ddc
                        .values
                        .entry(key)
                        .and_modify(|r| r.current = v16)
                        .or_insert(VcpReading {
                            current: v16,
                            max: 100,
                            vcp_type: 0,
                        });
                }
                return false;
            }
        }
    }
    matches!(
        event,
        "state_changed"
            | "kvm_changed"
            | "audio_changed"
            | "host_wake_progress"
            | "host_status_changed"
            | "remote_sessions_changed"
    )
}

pub(super) fn apply_slider_rollback(state: &mut AppState, rb: &SliderRollback) {
    let same_pending = state.pending_slider.as_ref().is_some_and(|p| {
        p.slider == rb.slider
            && p.service_idx == rb.service_idx
            && p.display_id == rb.display_id
    });
    if same_pending
        || rb.gen < state.slider_gen(rb.slider)
        || state.selected_service_index() != rb.service_idx
        || state.selected_display_id() != rb.display_id
    {
        return;
    }
    if rb.was_gamma {
        state.gamma_brightness = rb.prev_gamma;
    } else {
        let key = rb.slider.vcp_key();
        match &rb.prev_vcp {
            Some(prev) => {
                state.snapshot.ddc.values.insert(key.to_string(), prev.clone());
            }
            None => {
                state.snapshot.ddc.values.remove(key);
            }
        }
    }
    state.dirty = true;
}

pub(super) fn flush_pending_slider_now(worker: &TuiWorker, state: &mut AppState) {
    let Some(mut p) = state.pending_slider.take() else {
        return;
    };
    let gen = state.next_gen();
    state.set_slider_gen(p.slider, gen);
    p.rollback.gen = gen;
    state.begin_work(format!("Setting {}…", p.slider.label()));
    if p.slider == PictureSlider::Brightness {
        let _ = worker.tx.send(WorkerCmd::SetBrightness {
            value: p.value,
            service_idx: p.service_idx,
            display_id: p.display_id,
            ddc_supported: p.ddc_supported,
            rollback: Some(p.rollback),
        });
    } else {
        let _ = worker.tx.send(WorkerCmd::SetVcp {
            code: p.slider.vcp_code(),
            value: p.value,
            service_idx: p.service_idx,
            label: p.slider.label(),
            rollback: Some(p.rollback),
        });
    }
}

pub(super) fn flush_debounced_slider(worker: &TuiWorker, state: &mut AppState) {
    let Some(pending) = state.pending_slider.as_ref() else {
        return;
    };
    if pending.updated_at.elapsed() < Duration::from_millis(SLIDER_DEBOUNCE_MS) {
        return;
    }
    flush_pending_slider_now(worker, state);
}

pub(super) fn dispatch_tui_action(worker: &TuiWorker, state: &mut AppState, action: TuiAction) {
    match action {
        TuiAction::Quit => {}
        TuiAction::Refresh { full } => enqueue_refresh(worker, state, full, false),
        TuiAction::RefreshVcp => {
            if !state.selected_ddc_supported() {
                state.set_toast("DDC/CI unavailable on this software-gamma display", true);
                return;
            }
            state.begin_work("Reading VCP…");
            let _ = worker.tx.send(WorkerCmd::RefreshVcp {
                service_idx: state.selected_service_index(),
            });
        }
        TuiAction::RefreshDoctor => {
            state.begin_work("Running Doctor…");
            let _ = worker.tx.send(WorkerCmd::RefreshDoctor);
        }
        TuiAction::RefreshHosts => {
            if !state.is_daemon() {
                state.set_toast("Hosts & Remote status requires running daemon", true);
                return;
            }
            state.begin_work("Refreshing hosts…");
            let _ = worker.tx.send(WorkerCmd::RefreshHosts);
        }
        TuiAction::AdjustSlider { slider, delta } => {
            if let Some(prev) = state.pending_slider.as_ref() {
                if prev.slider != slider
                    || prev.service_idx != state.selected_service_index()
                    || prev.display_id != state.selected_display_id()
                {
                    flush_pending_slider_now(worker, state);
                }
            }
            queue_slider_delta(state, slider, delta);
        }
        TuiAction::CycleInput => dispatch_cycle_input(worker, state),
        TuiAction::SwitchMode(mode) => {
            state.next_gen();
            state.begin_work(format!("Switching -> {mode}…"));
            let _ = worker.tx.send(WorkerCmd::SwitchMode {
                mode,
                service_idx: state.selected_service_index(),
            });
        }
        TuiAction::SwapPbp => {
            state.next_gen();
            state.begin_work("Swapping PBP…");
            let _ = worker.tx.send(WorkerCmd::SwapPbp);
        }
        TuiAction::ToggleUsb => {
            let next = if state.snapshot.usb_hub.hub_attached_to_mac {
                "windows"
            } else {
                "mac"
            };
            state.next_gen();
            state.begin_work(format!("Routing USB -> {next}…"));
            let _ = worker.tx.send(WorkerCmd::ToggleUsb(next));
        }
        TuiAction::ToggleKvm => {
            let act = if state.snapshot.kvm.server_running {
                "stop"
            } else {
                "start"
            };
            state.next_gen();
            state.begin_work(format!("KVM {act}…"));
            let _ = worker.tx.send(WorkerCmd::ToggleKvm(act));
        }
        TuiAction::ToggleAudio => {
            let act = if state.snapshot.audio.active {
                "stop"
            } else {
                "start"
            };
            state.next_gen();
            state.begin_work(format!("Audio {act}…"));
            let _ = worker.tx.send(WorkerCmd::ToggleAudio(act));
        }
        TuiAction::MirrorRepair => {
            state.next_gen();
            state.begin_work("Repairing mirror…");
            let _ = worker.tx.send(WorkerCmd::MirrorRepair);
        }
        TuiAction::WakeSelectedHost(host_id) => {
            state.begin_work(format!("Sending WoL -> {host_id}…"));
            let _ = worker.tx.send(WorkerCmd::WakeHost {
                host_id: Some(host_id),
            });
        }
        TuiAction::PowerHost { host_id, action } => {
            state.begin_work(format!("Sending {action}…"));
            let _ = worker.tx.send(WorkerCmd::PowerHost { host_id, action });
        }
        TuiAction::KillSession { session_id } => {
            state.begin_work("Killing session…");
            let _ = worker.tx.send(WorkerCmd::KillRemoteSession { session_id });
        }
        TuiAction::KillAllSessions => {
            state.begin_work("Killing all sessions…");
            let _ = worker.tx.send(WorkerCmd::KillAllRemoteSessions);
        }
        TuiAction::DiscoverPeers => {
            state.begin_work("Scanning mDNS…");
            let _ = worker.tx.send(WorkerCmd::DiscoverPeers);
        }
    }
}

pub(super) fn queue_slider_delta(state: &mut AppState, slider: PictureSlider, delta: i16) {
    let ddc_supported = state.selected_ddc_supported();
    if slider != PictureSlider::Brightness && !ddc_supported {
        state.set_toast(
            format!(
                "{} requires hardware DDC/CI (unavailable on SW-Gamma)",
                slider.label()
            ),
            true,
        );
        return;
    }
    let (cur, max_val) = if slider == PictureSlider::Brightness {
        state
            .current_brightness()
            .map(|(v, m, _)| (v, m.max(1)))
            .unwrap_or((50, 100))
    } else {
        state
            .snapshot
            .ddc
            .values
            .get(slider.vcp_key())
            .map(|r| (r.current, r.max.max(1)))
            .unwrap_or((50, 100))
    };
    let step = if max_val > 100 {
        ((max_val as i32 * delta as i32) / 100).clamp(-50, 50)
    } else {
        delta as i32
    };
    let next = (cur as i32 + step).clamp(0, max_val as i32) as u16;
    let use_ddc_map = ddc_supported || state.snapshot.ddc.values.contains_key(slider.vcp_key());
    let service_idx = state.selected_service_index();
    let display_id = state.selected_display_id();
    let mut rollback = match state.pending_slider.as_ref() {
        Some(existing)
            if existing.slider == slider
                && existing.service_idx == service_idx
                && existing.display_id == display_id =>
        {
            existing.rollback.clone()
        }
        _ => SliderRollback {
            gen: state.state_gen,
            slider,
            service_idx,
            display_id: display_id.clone(),
            was_gamma: slider == PictureSlider::Brightness && !use_ddc_map,
            prev_gamma: state.gamma_brightness,
            prev_vcp: state.snapshot.ddc.values.get(slider.vcp_key()).cloned(),
        },
    };
    if slider == PictureSlider::Brightness && !use_ddc_map {
        state.gamma_brightness = Some(next.min(100));
    } else {
        state
            .snapshot
            .ddc
            .values
            .entry(slider.vcp_key().to_string())
            .and_modify(|r| r.current = next)
            .or_insert(VcpReading {
                current: next,
                max: max_val,
                vcp_type: 0,
            });
    }
    let gen = state.next_gen();
    state.set_slider_gen(slider, gen);
    rollback.gen = gen;
    state.pending_slider = Some(PendingSlider {
        slider,
        value: next,
        service_idx,
        display_id,
        ddc_supported,
        updated_at: Instant::now(),
        rollback,
    });
    let pct = ((next as f64 / max_val as f64) * 100.0).round() as u16;
    state.set_toast(format!("{} -> {pct}%", slider.label()), false);
}

fn dispatch_cycle_input(worker: &TuiWorker, state: &mut AppState) {
    if !state.selected_ddc_supported() {
        state.set_toast("Input switching (VCP 0x60) requires hardware DDC/CI", true);
        return;
    }
    let cur = state
        .snapshot
        .ddc
        .values
        .get("0x60")
        .map(|r| r.current)
        .unwrap_or(15);
    let idx = INPUT_CYCLE_CODES
        .iter()
        .position(|c| *c == cur)
        .map(|i| (i + 1) % INPUT_CYCLE_CODES.len())
        .unwrap_or(0);
    let next_code = INPUT_CYCLE_CODES[idx];
    state.next_gen();
    state.begin_work(format!("Input -> {}…", format_input_value(next_code)));
    let _ = worker.tx.send(WorkerCmd::SetVcp {
        code: 0x60,
        value: next_code,
        service_idx: state.selected_service_index(),
        label: "Input (0x60)",
        rollback: None,
    });
}
