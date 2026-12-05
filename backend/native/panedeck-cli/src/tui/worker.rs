use std::collections::{BTreeMap, VecDeque};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;
use std::time::Instant;

use crate::transport::{
    DoctorReport, HostRuntimeStatus, LogEntry, PaneDeckClient, PeerDiscovery, RemoteSessionItem,
    StateSnapshot, TransportMode, VcpReading, WakeRequest,
};
use crate::tui::types::SliderRollback;

#[derive(Debug, Clone)]
pub enum WorkerCmd {
    RefreshAll {
        gen: u64,
        full: bool,
        fetch_logs: bool,
        service_idx: Option<usize>,
        display_id: Option<String>,
        ddc_supported: bool,
    },
    RefreshVcp {
        service_idx: Option<usize>,
    },
    RefreshDoctor,
    RefreshHosts,
    SetBrightness {
        value: u16,
        service_idx: Option<usize>,
        display_id: Option<String>,
        ddc_supported: bool,
        rollback: Option<SliderRollback>,
    },
    SetVcp {
        code: u8,
        value: u16,
        service_idx: Option<usize>,
        label: &'static str,
        rollback: Option<SliderRollback>,
    },
    SwitchMode {
        mode: &'static str,
        service_idx: Option<usize>,
    },
    SwapPbp,
    ToggleUsb(&'static str),
    ToggleKvm(&'static str),
    ToggleAudio(&'static str),
    MirrorRepair,
    WakeHost {
        host_id: Option<String>,
    },
    PowerHost {
        host_id: String,
        action: &'static str,
    },
    KillRemoteSession {
        session_id: String,
    },
    KillAllRemoteSessions,
    DiscoverPeers,
    Shutdown,
}

#[derive(Debug)]
pub enum WorkerEvent {
    Coalesced,
    StateRefreshed {
        gen: u64,
        result: Box<Result<StateSnapshot, String>>,
        gamma_brightness: Option<u16>,
        logs: Option<Vec<LogEntry>>,
        sessions: Option<(Vec<RemoteSessionItem>, usize, bool)>,
        latency_ms: u64,
    },
    VcpRefreshed(Result<BTreeMap<String, VcpReading>, String>),
    DoctorRefreshed(Box<DoctorReport>),
    HostsRefreshed {
        hosts: Result<BTreeMap<String, HostRuntimeStatus>, String>,
        sessions: Result<(Vec<RemoteSessionItem>, usize, bool), String>,
    },
    PeersDiscovered(Result<Vec<PeerDiscovery>, String>),
    ActionDone {
        ok_msg: Option<String>,
        err_msg: Option<String>,
        trigger_refresh: bool,
        rollback: Option<SliderRollback>,
    },
}

pub struct TuiWorker {
    pub tx: Sender<WorkerCmd>,
    pub rx: Receiver<WorkerEvent>,
}

pub fn spawn_worker(client: PaneDeckClient) -> TuiWorker {
    let (cmd_tx, cmd_rx) = mpsc::channel::<WorkerCmd>();
    let (evt_tx, evt_rx) = mpsc::channel::<WorkerEvent>();

    let _ = thread::Builder::new()
        .name("panedeck-tui-worker".to_string())
        .spawn(move || worker_loop(client, cmd_rx, evt_tx));

    TuiWorker {
        tx: cmd_tx,
        rx: evt_rx,
    }
}

fn is_background_refresh_cmd(cmd: &WorkerCmd) -> bool {
    matches!(
        cmd,
        WorkerCmd::RefreshAll { .. }
            | WorkerCmd::RefreshVcp { .. }
            | WorkerCmd::RefreshDoctor
            | WorkerCmd::RefreshHosts
            | WorkerCmd::DiscoverPeers
    )
}

/// Pops the next command from `pending`:
/// 1. `Shutdown` exits immediately.
/// 2. Interactive mutation commands jump ahead of queued background refreshes (FIFO among mutations).
/// 3. Superseded `RefreshAll` commands coalesce cleanly while preserving `full: true` if requested.
pub(super) fn pop_next_worker_cmd(
    pending: &mut VecDeque<WorkerCmd>,
    coalesced: &mut usize,
) -> Option<WorkerCmd> {
    if let Some(pos) = pending.iter().position(|c| matches!(c, WorkerCmd::Shutdown)) {
        return pending.remove(pos);
    }
    if let Some(pos) = pending.iter().position(|c| !is_background_refresh_cmd(c)) {
        return pending.remove(pos);
    }
    while let Some(cmd) = pending.pop_front() {
        if let WorkerCmd::RefreshAll { full, .. } = cmd {
            if let Some(later_idx) = pending
                .iter()
                .rposition(|c| matches!(c, WorkerCmd::RefreshAll { .. }))
            {
                if full {
                    if let Some(WorkerCmd::RefreshAll { full: later_full, .. }) =
                        pending.get_mut(later_idx)
                    {
                        *later_full = true;
                    }
                }
                *coalesced += 1;
                continue;
            }
        }
        return Some(cmd);
    }
    None
}

fn worker_loop(
    client: PaneDeckClient,
    cmd_rx: Receiver<WorkerCmd>,
    evt_tx: Sender<WorkerEvent>,
) {
    let mut pending: VecDeque<WorkerCmd> = VecDeque::new();
    loop {
        if pending.is_empty() {
            match cmd_rx.recv() {
                Ok(cmd) => pending.push_back(cmd),
                Err(_) => break,
            }
        }
        while let Ok(extra) = cmd_rx.try_recv() {
            pending.push_back(extra);
        }
        let mut coalesced = 0usize;
        let cmd = pop_next_worker_cmd(&mut pending, &mut coalesced);
        for _ in 0..coalesced {
            if evt_tx.send(WorkerEvent::Coalesced).is_err() {
                return;
            }
        }
        let Some(cmd) = cmd else {
            continue;
        };
        if matches!(cmd, WorkerCmd::Shutdown) {
            break;
        }
        let ev = execute_worker_cmd(&client, cmd);
        if evt_tx.send(ev).is_err() {
            break;
        }
    }
}

fn execute_worker_cmd(client: &PaneDeckClient, cmd: WorkerCmd) -> WorkerEvent {
    match cmd {
        WorkerCmd::RefreshAll {
            gen,
            full,
            fetch_logs,
            service_idx,
            display_id,
            ddc_supported,
        } => run_refresh_all(
            client,
            gen,
            full,
            fetch_logs,
            service_idx,
            display_id.as_deref(),
            ddc_supported,
        ),
        WorkerCmd::RefreshVcp { service_idx } => {
            WorkerEvent::VcpRefreshed(client.vcp_snapshot(service_idx))
        }
        WorkerCmd::RefreshDoctor => WorkerEvent::DoctorRefreshed(Box::new(client.fetch_doctor())),
        WorkerCmd::RefreshHosts => WorkerEvent::HostsRefreshed {
            hosts: client.hosts_status(),
            sessions: client.remote_sessions_envelope(),
        },
        WorkerCmd::DiscoverPeers => WorkerEvent::PeersDiscovered(client.discover_peers(800)),
        other => run_mutation_cmd(client, other),
    }
}

fn run_refresh_all(
    client: &PaneDeckClient,
    gen: u64,
    full: bool,
    fetch_logs: bool,
    service_idx: Option<usize>,
    display_id: Option<&str>,
    ddc_supported: bool,
) -> WorkerEvent {
    let t0 = Instant::now();
    let result = client.fetch_state(full, service_idx);
    let latency_ms = t0.elapsed().as_millis() as u64;

    let gamma_brightness = match &result {
        Ok(snap) => {
            let target = snap
                .displays
                .iter()
                .find(|d| display_id.map(|id| d.id == id).unwrap_or(false))
                .or_else(|| snap.displays.first());
            let has_ddc_bri = snap.ddc.ok && snap.ddc.values.contains_key("0x10");
            let use_gamma = !has_ddc_bri
                && (target.map(|d| !d.ddc_supported).unwrap_or(!ddc_supported) || !snap.ddc.ok);
            if use_gamma && !snap.displays.is_empty() {
                client
                    .get_gamma(target.map(|d| d.id.as_str()).or(display_id))
                    .ok()
            } else {
                None
            }
        }
        Err(_) => None,
    };

    let daemon_ok =
        matches!(client.mode(), TransportMode::Daemon { .. }) && client.auth_error().is_none();
    let logs = if daemon_ok && (full || fetch_logs) {
        client.fetch_logs(None, None, None, 80).ok().map(|(l, _)| l)
    } else {
        None
    };
    let sessions = if daemon_ok {
        client.remote_sessions_envelope().ok()
    } else {
        None
    };

    WorkerEvent::StateRefreshed {
        gen,
        result: Box::new(result),
        gamma_brightness,
        logs,
        sessions,
        latency_ms,
    }
}

fn format_switch_mode_toast(mode: &str, response: &serde_json::Value) -> String {
    response
        .get("message")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("Switched mode -> {mode}"))
}

pub(super) fn run_mutation_cmd(client: &PaneDeckClient, cmd: WorkerCmd) -> WorkerEvent {
    let mut rollback: Option<SliderRollback> = None;
    let outcome: Result<(String, bool), String> = match cmd {
        WorkerCmd::SetBrightness {
            value,
            service_idx,
            display_id,
            ddc_supported,
            rollback: rb,
        } => {
            rollback = rb;
            client
                .set_brightness_auto(value, service_idx, display_id.as_deref(), ddc_supported, false)
                .map(|via| (format!("Brightness -> {value}% ({via})"), false))
        }
        WorkerCmd::SetVcp {
            code,
            value,
            service_idx,
            label,
            rollback: rb,
        } => {
            rollback = rb;
            client
                .set_vcp(code, value, service_idx, false)
                .map(|_| (format!("{label} -> {value}"), false))
        }
        WorkerCmd::SwitchMode { mode, service_idx } => client
            .switch_mode_on_service(mode, Some(false), service_idx)
            .map(|val| (format_switch_mode_toast(mode, &val), true)),
        WorkerCmd::SwapPbp => client
            .kvm_action("swap")
            .map(|_| ("Swapped PBP sides & KVM alignment".to_string(), true)),
        WorkerCmd::ToggleUsb(next) => client
            .route_usb(next)
            .map(|_| (format!("Routed USB hub -> {next}"), true)),
        WorkerCmd::ToggleKvm(act) => client
            .kvm_action(act)
            .map(|_| (format!("KVM {act} completed"), true)),
        WorkerCmd::ToggleAudio(act) => client
            .audio_action(act, None, false)
            .map(|_| (format!("Audio {act} completed"), true)),
        WorkerCmd::MirrorRepair => client
            .mirror_repair()
            .map(|_| ("Mirror repair complete".to_string(), true)),
        WorkerCmd::WakeHost { host_id } => {
            let res = if host_id.is_some() {
                let req = WakeRequest {
                    host_id: host_id.as_deref(),
                    mac: None,
                    broadcast: "255.255.255.255",
                    broadcast_explicit: false,
                    port: 9,
                    port_explicit: false,
                    burst: 3,
                    wait: false,
                    await_remote: false,
                    timeout_ms: 45_000,
                    cancel: false,
                };
                client.wake_with_opts(&req)
            } else {
                client.wake(None, "255.255.255.255")
            };
            res.map(|_| {
                let target = host_id.as_deref().unwrap_or("peer");
                (format!("Dispatched Wake-on-LAN -> {target}"), true)
            })
        }
        WorkerCmd::PowerHost { host_id, action } => client
            .power_host(&host_id, action, false, 0)
            .map(|_| (format!("Sent '{action}' -> {host_id}"), true)),
        WorkerCmd::KillRemoteSession { session_id } => client
            .remote_kill(&session_id, false)
            .map(|_| (format!("Disconnected remote session {session_id}"), true)),
        WorkerCmd::KillAllRemoteSessions => client
            .remote_kill_all()
            .map(|_| ("Terminated all active remote sessions".to_string(), true)),
        _ => Ok((String::new(), false)),
    };

    match outcome {
        Ok((msg, trigger_refresh)) => WorkerEvent::ActionDone {
            ok_msg: if msg.is_empty() { None } else { Some(msg) },
            err_msg: None,
            trigger_refresh,
            rollback: None,
        },
        Err(err) => WorkerEvent::ActionDone {
            ok_msg: None,
            err_msg: Some(err),
            trigger_refresh: false,
            rollback,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::format_switch_mode_toast;
    use serde_json::json;

    #[test]
    fn switch_mode_toast_prefers_response_message_and_falls_back_cleanly() {
        let direct_msg = "Switched monitor to mac (Direct HW — start daemon for KVM & Audio)";
        assert_eq!(
            format_switch_mode_toast("mac", &json!({ "ok": true, "message": direct_msg })),
            direct_msg
        );
        assert_eq!(
            format_switch_mode_toast("split", &json!({ "ok": true, "mode": "split" })),
            "Switched mode -> split"
        );
        assert_eq!(
            format_switch_mode_toast("windows", &json!({ "ok": true, "message": "   " })),
            "Switched mode -> windows"
        );
    }

    #[test]
    fn worker_queue_prioritizes_mutations_ahead_of_background_refreshes() {
        use super::{pop_next_worker_cmd, WorkerCmd};
        use std::collections::VecDeque;

        let mut pending = VecDeque::from([
            WorkerCmd::RefreshAll {
                gen: 1,
                full: true,
                fetch_logs: false,
                service_idx: None,
                display_id: None,
                ddc_supported: true,
            },
            WorkerCmd::RefreshHosts,
            WorkerCmd::KillRemoteSession {
                session_id: "rs-1".into(),
            },
            WorkerCmd::RefreshAll {
                gen: 2,
                full: false,
                fetch_logs: false,
                service_idx: None,
                display_id: None,
                ddc_supported: true,
            },
            WorkerCmd::PowerHost {
                host_id: "win-1".into(),
                action: "lock",
            },
        ]);

        let mut coalesced = 0usize;
        assert!(matches!(
            pop_next_worker_cmd(&mut pending, &mut coalesced),
            Some(WorkerCmd::KillRemoteSession { .. })
        ));
        assert!(matches!(
            pop_next_worker_cmd(&mut pending, &mut coalesced),
            Some(WorkerCmd::PowerHost { .. })
        ));
        assert!(matches!(
            pop_next_worker_cmd(&mut pending, &mut coalesced),
            Some(WorkerCmd::RefreshHosts)
        ));
        // Coalesced RefreshAll preserves `full: true` from earlier manual refresh.
        match pop_next_worker_cmd(&mut pending, &mut coalesced) {
            Some(WorkerCmd::RefreshAll { gen, full, .. }) => {
                assert_eq!(gen, 2);
                assert!(full);
            }
            other => panic!("expected coalesced RefreshAll, got {other:?}"),
        }
        assert_eq!(coalesced, 1);
        assert!(pending.is_empty());

        // Shutdown always preempts everything.
        pending.push_back(WorkerCmd::RefreshDoctor);
        pending.push_back(WorkerCmd::KillAllRemoteSessions);
        pending.push_back(WorkerCmd::Shutdown);
        assert!(matches!(
            pop_next_worker_cmd(&mut pending, &mut coalesced),
            Some(WorkerCmd::Shutdown)
        ));
    }
}
