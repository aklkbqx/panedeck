use super::*;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::thread;

use crate::transport::decode::redact_config_json;
use crate::transport::models::{DisplayInfo, DisplaySummary};

#[test]
fn sim_bus_roundtrip_and_factory_reset_block() {
    let client = PaneDeckClient::connect("http://127.0.0.1:0".to_string(), None, false, true);
    assert_eq!(client.mode(), &TransportMode::Sim);
    let cloned = client.clone();

    let initial = cloned.fetch_state(true, Some(0)).unwrap();
    assert_eq!(initial.displays.len(), 2);
    assert_eq!(initial.displays[0].name, "PHL 499P9");
    assert_eq!(initial.ddc.values.get("0x10").map(|v| v.current), Some(72));

    cloned.set_vcp(0x10, 88, Some(0), false).unwrap();
    let after = client.get_vcp(0x10, Some(0)).unwrap();
    assert_eq!(after.get("current").and_then(|v| v.as_u64()), Some(88));

    for &blocked in panedeck_hw::HARD_BLOCKED_VCP {
        let err = client.set_vcp(blocked, 1, Some(0), false).unwrap_err();
        assert!(err.contains("blocked_factory_reset_vcp"));
    }
}

#[test]
fn decodes_macos_float_refresh_hz_and_software_gamma_display() {
    let raw_macos_displays = r#"{
        "ok": true,
        "displays": [
            {
                "id": "cg-1",
                "index": 0,
                "serviceIndex": null,
                "name": "PHL 092A",
                "vendorHex": "410c",
                "modelHex": "0x092A",
                "edidPnp": "PHL",
                "pixelWidth": 5120,
                "pixelHeight": 1440,
                "refreshHz": 70.00,
                "aspectRatio": "32:9",
                "builtin": false,
                "isMain": true,
                "asleep": false,
                "mirrored": false,
                "edidMissing": false,
                "ddcSupported": false,
                "transport": "software-gamma"
            },
            {
                "id": "cg-2",
                "index": 1,
                "serviceIndex": 0,
                "name": "Built-in Display",
                "pixelWidth": 3024,
                "pixelHeight": 1964,
                "refreshHz": 59.94,
                "aspectRatio": "16:10",
                "builtin": true,
                "isMain": false,
                "asleep": false,
                "mirrored": false,
                "edidMissing": false,
                "ddcSupported": false,
                "transport": "software-gamma"
            }
        ]
    }"#;
    let val: Value = serde_json::from_str(raw_macos_displays).unwrap();
    let disps: Vec<DisplayInfo> =
        serde_json::from_value(val.get("displays").unwrap().clone()).unwrap();
    assert_eq!(disps.len(), 2);
    assert_eq!(disps[0].name, "PHL 092A");
    assert_eq!(disps[0].refresh_hz, Some(70));
    assert!(!disps[0].ddc_supported);
    assert_eq!(disps[0].transport, "software-gamma");
    assert_eq!(disps[1].refresh_hz, Some(60));

    let raw_summary = r#"{"ok":true,"pixelWidth":5120,"pixelHeight":1440,"refreshHz":0.00,"asleep":false,"physicalCount":1,"edidMissing":true}"#;
    let summary: DisplaySummary = serde_json::from_str(raw_summary).unwrap();
    assert_eq!(summary.refresh_hz, None);
    assert!(summary.edid_missing);
}

#[test]
fn redacts_direct_config_secrets_recursively() {
    let mut cfg = json!({
        "monitorName": "PHL 499P9",
        "peerRelay": { "enabled": true, "windowsUrl": "http://192.168.1.50:3850", "token": "super-secret-relay" },
        "primaryRelay": { "enabled": false, "token": "primary-secret" },
        "hosts": [
            { "id": "win-1", "hasToken": true, "tokenPath": "/tmp/web.token", "password": "pw", "apiSecret": "sec" }
        ]
    });
    redact_config_json(&mut cfg);
    assert_eq!(cfg["peerRelay"]["token"], "[REDACTED]");
    assert_eq!(cfg["primaryRelay"]["token"], "[REDACTED]");
    assert_eq!(cfg["hosts"][0]["password"], "[REDACTED]");
    assert_eq!(cfg["hosts"][0]["apiSecret"], "[REDACTED]");
    assert_eq!(cfg["hosts"][0]["hasToken"], true);
    assert_eq!(cfg["hosts"][0]["tokenPath"], "/tmp/web.token");
}

#[test]
fn auto_detects_daemon_versus_direct() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = thread::spawn(move || {
        // 1-RTT probe hits /api/health directly, followed by /api/vcp/0x10 and /api/display/gamma
        for mut stream in listener.incoming().flatten().take(3) {
            let mut buf = [0u8; 2048];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let (status, payload) = if req.contains("/api/health") {
                ("200 OK", r#"{"ok":true,"service":"panedeck"}"#)
            } else if req.contains("/api/display/gamma") {
                ("200 OK", r#"{"ok":true,"brightness":64,"transport":"software-gamma"}"#)
            } else {
                ("200 OK", r#"{"ok":true,"code":"0x10","current":72,"max":100}"#)
            };
            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                payload.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });

    let client = PaneDeckClient::connect(
        format!("http://127.0.0.1:{port}"),
        Some("tok".to_string()),
        false,
        false,
    );
    assert!(matches!(client.mode(), TransportMode::Daemon { .. }));
    assert!(client.auth_error().is_none());
    assert!(client
        .set_vcp(0x04, 1, None, false)
        .unwrap_err()
        .contains("blocked_factory_reset_vcp"));
    let vcp = client.get_vcp(0x10, None).unwrap();
    assert_eq!(vcp.get("current").and_then(|v| v.as_u64()), Some(72));
    // Daemon get_gamma MUST hit GET /api/display/gamma (never local panedeck-hw)
    assert_eq!(client.get_gamma(Some("cg-2")).unwrap(), 64);

    let direct = PaneDeckClient::connect(format!("http://127.0.0.1:{port}"), None, true, false);
    assert_eq!(direct.mode(), &TransportMode::Direct);
    let _ = handle.join();
}

#[test]
fn surfaces_daemon_auth_401_and_honors_explicit_unreachable_url() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = thread::spawn(move || {
        for mut stream in listener.incoming().flatten().take(2) {
            let mut buf = [0u8; 1024];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let (status, payload) = if req.contains("/healthz") {
                ("200 OK", r#"{"ok":true,"service":"panedeck"}"#)
            } else {
                ("401 Unauthorized", r#"{"ok":false,"error":"unauthorized"}"#)
            };
            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                payload.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });

    let client = PaneDeckClient::connect_with_options(
        format!("http://127.0.0.1:{port}"),
        true,
        Some("wrong-tok".to_string()),
        false,
        false,
    );
    assert!(matches!(client.mode(), TransportMode::Daemon { .. }));
    assert!(client.is_daemon_reachable());
    assert!(client.auth_error().unwrap().contains("401"));
    let _ = handle.join();

    // Unreachable explicit URL MUST NOT silently fall back to Direct hardware.
    let dead = PaneDeckClient::connect_with_options(
        "http://127.0.0.1:1".to_string(),
        true,
        None,
        false,
        false,
    );
    assert!(matches!(dead.mode(), TransportMode::Daemon { .. }));
    assert!(!dead.is_daemon_reachable());
}

#[test]
fn brightness_auto_routes_gamma_and_sync_all_and_doctor_redacts_token() {
    let client = PaneDeckClient::connect(
        "http://127.0.0.1:0".to_string(),
        Some("super-secret-bearer-token-xyz".to_string()),
        false,
        true,
    );
    let (ddc_cur, via_ddc) = client.get_brightness_auto(Some(0), Some("sim-0"), true).unwrap();
    assert_eq!(ddc_cur, 72);
    assert_eq!(via_ddc, "ddc");

    let via_gamma = client
        .set_brightness_auto(45, Some(0), Some("sim-0"), false, false)
        .unwrap();
    assert_eq!(via_gamma, "software-gamma");
    let (gamma_cur, via_g_read) = client
        .get_brightness_auto(Some(0), Some("sim-0"), false)
        .unwrap();
    assert_eq!(gamma_cur, 45);
    assert_eq!(via_g_read, "software-gamma");

    let via_sync = client
        .set_brightness_auto(66, Some(0), None, true, true)
        .unwrap();
    assert_eq!(via_sync, "ddc");
    assert_eq!(
        client
            .get_vcp(0x10, Some(1))
            .unwrap()
            .get("current")
            .and_then(|v| v.as_u64()),
        Some(66)
    );

    let rep = client.fetch_doctor();
    assert_eq!(rep.display_count, 2);
    assert_eq!(rep.primary_display_name.as_deref(), Some("PHL 499P9"));
    let serialized = serde_json::to_string(&rep).unwrap();
    assert!(!serialized.contains("super-secret-bearer-token-xyz"));
}

#[test]
fn remote_and_power_daemon_endpoints_roundtrip() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = thread::spawn(move || {
        for mut stream in listener.incoming().flatten().take(6) {
            let mut buf = [0u8; 2048];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let payload = if req.starts_with("GET /healthz") {
                r#"{"ok":true,"service":"panedeck"}"#
            } else if req.starts_with("GET /api/health") {
                r#"{"ok":true,"service":"panedeck"}"#
            } else if req.starts_with("POST /api/hosts/win-1/wake") {
                r#"{"ok":true,"via":"hub-udp","wakeId":"w-1"}"#
            } else if req.starts_with("POST /api/hosts/win-1/power") {
                r#"{"ok":true,"action":"lock","scheduled":true}"#
            } else if req.starts_with("GET /api/remote/sessions") {
                r#"{"ok":true,"maxSessions":2,"gatewayConfigured":true,"sessions":[{"id":"rs-1","hostId":"win-1","hostLabel":"Workstation","provider":"apollo-webrtc","transport":"webrtc-direct","state":"active","startedAt":"2026-12-01T00:00:00Z","lastActivityAt":"2026-12-01T00:01:00Z","hardExpiresAt":"2026-12-01T04:00:00Z","resumes":0}]}"#
            } else if req.starts_with("DELETE /api/remote/sessions/rs-1?lock=1") {
                r#"{"ok":true,"sessionId":"rs-1"}"#
            } else {
                r#"{"ok":true,"killed":1,"ticketsCleared":0}"#
            };
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                payload.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });

    let client = PaneDeckClient::connect(
        format!("http://127.0.0.1:{port}"),
        Some("tok".to_string()),
        false,
        false,
    );

    let wake = client
        .wake_with_opts(&WakeRequest {
            host_id: Some("win-1"),
            mac: None,
            broadcast: "255.255.255.255",
            broadcast_explicit: false,
            port: 9,
            port_explicit: false,
            burst: 3,
            wait: false,
            await_remote: false,
            timeout_ms: 5_000,
            cancel: false,
        })
        .unwrap();
    assert_eq!(wake.get("wakeId").and_then(|v| v.as_str()), Some("w-1"));

    let pwr = client.power_host("win-1", "lock", false, 1).unwrap();
    assert_eq!(pwr.get("action").and_then(|v| v.as_str()), Some("lock"));

    let (sessions, max_s, gw) = client.remote_sessions_envelope().unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, "rs-1");
    assert_eq!(max_s, 2);
    assert!(gw);

    let killed = client.remote_kill("rs-1", true).unwrap();
    assert_eq!(killed.get("sessionId").and_then(|v| v.as_str()), Some("rs-1"));

    let all = client.remote_kill_all().unwrap();
    assert_eq!(all.get("killed").and_then(|v| v.as_u64()), Some(1));
    let _ = handle.join();
}

#[test]
fn direct_wol_rejects_invalid_port_and_multicast_mac() {
    let client = PaneDeckClient::connect("http://127.0.0.1:0".to_string(), None, true, false);
    let bad_port = client.wake_with_opts(&WakeRequest {
        host_id: None,
        mac: Some("AA:BB:CC:DD:EE:FF"),
        broadcast: "255.255.255.255",
        broadcast_explicit: false,
        port: 53,
        port_explicit: true,
        burst: 1,
        wait: false,
        await_remote: false,
        timeout_ms: 5_000,
        cancel: false,
    });
    assert!(bad_port.unwrap_err().contains("invalid_wol_port"));

    let bad_mac = client.wake_with_opts(&WakeRequest {
        host_id: None,
        mac: Some("01:00:5E:00:00:01"),
        broadcast: "255.255.255.255",
        broadcast_explicit: false,
        port: 9,
        port_explicit: false,
        burst: 1,
        wait: false,
        await_remote: false,
        timeout_ms: 5_000,
        cancel: false,
    });
    assert!(bad_mac.unwrap_err().contains("invalid_mac_address"));
}

#[test]
fn direct_mode_switching_resolves_config_and_updates_sim_vcp() {
    use crate::transport::decode::resolve_direct_mode_from_json;

    let custom_cfg = json!({
        "split": { "pbpOnVcp": "0xE9", "pbpOnValue": 2, "pbpOffVcp": "0xE9", "pbpOffValue": 0 },
        "modes": {
            "mac": { "inputVcp": 15 },
            "windows": { "inputVcp": 18 },
            "console": { "inputVcp": 17 }
        },
        "hosts": [
            { "id": "workstation", "role": "peer", "inputVcp": 17 }
        ]
    });
    let mac_cfg = resolve_direct_mode_from_json("mac", Some(&custom_cfg));
    assert_eq!(mac_cfg.pbp_off_vcp, 0xE9);
    assert_eq!(mac_cfg.pbp_off_value, 0);
    assert_eq!(mac_cfg.input_vcp, Some(15));

    let console_cfg = resolve_direct_mode_from_json("console", Some(&custom_cfg));
    assert_eq!(console_cfg.input_vcp, Some(17));

    let default_mac = resolve_direct_mode_from_json("mac", None);
    assert_eq!(default_mac.pbp_on_vcp, 0xA5);
    assert_eq!(default_mac.pbp_on_value, 512);
    assert_eq!(default_mac.input_vcp, Some(16));

    let client = PaneDeckClient::connect("http://127.0.0.1:0".to_string(), None, false, true);
    let split_res = client.switch_mode("split", None).unwrap();
    assert_eq!(split_res["directHwOnly"], true);
    assert!(split_res["message"]
        .as_str()
        .unwrap()
        .contains("Switched monitor to split (Direct HW"));
    assert_eq!(client.fetch_state(false, Some(0)).unwrap().active_mode.as_deref(), Some("split"));

    let win_res = client.switch_mode("secondary", None).unwrap();
    assert_eq!(win_res["mode"], "windows");
    assert_eq!(win_res["directHwOnly"], true);
    assert_eq!(client.fetch_state(false, Some(0)).unwrap().active_mode.as_deref(), Some("windows"));
}

#[test]
fn decodes_cross_os_hardware_and_daemon_contract_fixtures_without_silent_swallow() {
    use crate::transport::decode::check_hw_ok;

    // 1. Linux i2c + built-in null serviceIndex, Windows ddc-win32, and empty 0-display envelope
    let cross_os_fixtures = [
        (
            r#"{"ok":true,"displays":[{"id":"i2c-5","index":0,"serviceIndex":0,"name":"DELL U2723QE","pixelWidth":3840,"pixelHeight":2160,"refreshHz":60,"aspectRatio":"16:9","builtin":false,"isMain":true,"asleep":false,"mirrored":false,"ddcSupported":true,"transport":"ddc-linux-i2c"},{"id":"edp-1","index":1,"serviceIndex":null,"name":"Built-in Panel","pixelWidth":2560,"pixelHeight":1600,"refreshHz":120.00,"aspectRatio":"16:10","builtin":true,"isMain":false,"asleep":false,"mirrored":false,"ddcSupported":false,"transport":"software-gamma"}]}"#,
            2usize,
        ),
        (
            r#"{"ok":true,"displays":[{"id":"win-0","index":0,"serviceIndex":0,"name":"PHL 499P9","pixelWidth":5120,"pixelHeight":1440,"refreshHz":70,"aspectRatio":"32:9","builtin":false,"isMain":true,"asleep":false,"mirrored":false,"ddcSupported":null,"ddcProbed":false,"transport":"ddc-unprobed"}]}"#,
            1usize,
        ),
        (r#"{"ok":true,"displays":[]}"#, 0usize),
    ];
    for (raw, expected_len) in cross_os_fixtures {
        let v: Value = serde_json::from_str(raw).unwrap();
        check_hw_ok(&v, "fallback").unwrap();
        let disps: Vec<DisplayInfo> =
            serde_json::from_value(v.get("displays").unwrap().clone()).unwrap();
        assert_eq!(disps.len(), expected_len);
    }

    // 2. Explicit hardware error envelope MUST fail closed with original error code (never swallowed)
    let hw_err: Value =
        serde_json::from_str(r#"{"ok":false,"error":"cg_list_failed","detail":"display_offline"}"#)
            .unwrap();
    let err = check_hw_ok(&hw_err, "unable_to_enumerate_displays").unwrap_err();
    assert_eq!(err, "cg_list_failed: display_offline");

    // 3. Corrupt / wrong-type display payload MUST return an explicit serde error
    let corrupt_display = r#"{"id":12345,"index":"not-a-number"}"#;
    assert!(serde_json::from_str::<DisplayInfo>(corrupt_display).is_err());

    // 4. Full Daemon /api/state contract with float refreshHz, hostsStatus & null optional fields
    let daemon_state = r#"{
        "ok": true,
        "timestamp": "2026-12-03T01:00:00Z",
        "host": "macmini",
        "activeMode": "split",
        "display": { "name": "PHL 092A", "resolution": "5120 x 1440", "refreshHz": 59.94, "asleep": false, "pixelWidth": 5120, "pixelHeight": 1440, "physicalCount": 1 },
        "displays": [{ "id": "cg-2", "index": 0, "serviceIndex": null, "name": "PHL 092A", "pixelWidth": 5120, "pixelHeight": 1440, "refreshHz": 70.00, "aspectRatio": "32:9", "ddcSupported": false, "transport": "software-gamma" }],
        "ddc": { "ok": false, "responsive": false, "values": {} },
        "hostsStatus": { "peer": { "hostId": "peer", "powerState": "offline", "wakeStage": "idle", "networkReachable": false, "agentReachable": false, "remoteReady": false, "remoteProvider": "apollo-webrtc", "capabilities": ["wol"], "checkedAt": "2026-12-03T01:00:00Z" } }
    }"#;
    let snap: StateSnapshot = serde_json::from_str(daemon_state).unwrap();
    assert_eq!(snap.display.refresh_hz, Some(60));
    assert_eq!(snap.displays[0].refresh_hz, Some(70));
    assert_eq!(snap.displays[0].service_index, None);
    assert_eq!(snap.hosts_status.get("peer").unwrap().power_state, "offline");
}

#[test]
fn surfaces_403_step_up_and_500_non_json_from_mock_daemon() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = thread::spawn(move || {
        for mut stream in listener.incoming().flatten().take(3) {
            let mut buf = [0u8; 2048];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let (status, payload) = if req.starts_with("GET /healthz") || req.starts_with("GET /api/health") {
                ("200 OK", r#"{"ok":true,"service":"panedeck"}"#)
            } else if req.starts_with("POST /api/hosts/win-1/power") {
                ("403 Forbidden", r#"{"ok":false,"error":"STEP_UP_REQUIRED","message":"passkey_needed"}"#)
            } else {
                ("500 Internal Server Error", "upstream gateway panic")
            };
            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                payload.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });

    let client = PaneDeckClient::connect(
        format!("http://127.0.0.1:{port}"),
        Some("tok".to_string()),
        false,
        false,
    );
    let err403 = client.power_host("win-1", "shutdown", true, 1).unwrap_err();
    assert!(err403.contains("403") && err403.contains("STEP_UP_REQUIRED"));

    let err500 = client.fetch_logs(None, None, None, 10).unwrap_err();
    assert!(err500.contains("500"));
    let _ = handle.join();
}
