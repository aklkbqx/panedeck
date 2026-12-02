use serde_json::Value;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const BIN: &str = env!("CARGO_BIN_EXE_panedeck");

fn unique_temp_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "panedeck-cli-int-{tag}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

struct MockDaemon {
    url: String,
    stop: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
}

impl MockDaemon {
    fn start<F>(handler: F) -> Self
    where
        F: Fn(&str) -> (&'static str, &'static str, String) + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = stop.clone();

        let handle = thread::spawn(move || {
            while !stop_bg.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let mut buf = [0u8; 4096];
                        let n = stream.read(&mut buf).unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]).to_string();
                        let (status, extra_hdrs, body) = handler(&req);
                        let resp = if extra_hdrs.contains("Transfer-Encoding: chunked") {
                            format!(
                                "HTTP/1.1 {status}\r\n{extra_hdrs}Connection: close\r\n\r\n{body}"
                            )
                        } else {
                            format!(
                                "HTTP/1.1 {status}\r\n{extra_hdrs}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                body.len()
                            )
                        };
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.flush();
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::yield_now();
                    }
                    Err(_) => break,
                }
            }
        });

        Self {
            url: format!("http://127.0.0.1:{port}"),
            stop,
            handle: Some(handle),
        }
    }
}

impl Drop for MockDaemon {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn run_cli(args: &[&str], envs: &[(&str, &str)]) -> std::process::Output {
    let mut cmd = Command::new(BIN);
    cmd.args(args)
        .env_remove("PANEDECK_URL")
        .env_remove("PANEDECK_LOCAL_URL")
        .env_remove("PANEDECK_TOKEN")
        .env_remove("PANEDECK_WEB_TOKEN")
        .env_remove("DISPLAY_CONTROL_TOKEN")
        .env_remove("PANEDECK_HW_SIM");
    for &(k, v) in envs {
        cmd.env(k, v);
    }
    cmd.output().unwrap()
}

#[test]
fn mock_daemon_integration_covers_displays_state_doctor_wake_power_remote_and_chunked() {
    let secret_token = "mock-daemon-bearer-secret-0123456789abcdef";
    let daemon = MockDaemon::start(move |req| {
        let first_line = req.lines().next().unwrap_or("");
        if first_line.starts_with("GET /healthz") {
            return (
                "200 OK",
                "Content-Type: application/json\r\n",
                r#"{"ok":true,"service":"panedeck"}"#.to_string(),
            );
        }
        if !req.contains(&format!("Authorization: Bearer {secret_token}")) {
            return (
                "401 Unauthorized",
                "Content-Type: application/json\r\n",
                r#"{"ok":false,"error":"unauthorized"}"#.to_string(),
            );
        }
        if first_line.starts_with("GET /api/health") {
            return (
                "200 OK",
                "Content-Type: application/json\r\n",
                r#"{"ok":true,"service":"panedeck"}"#.to_string(),
            );
        }
        if first_line.starts_with("GET /api/displays") {
            // Mix macOS float refreshHz, Linux i2c, Windows win32, and edidMissing
            let body = r#"{"ok":true,"displays":[{"id":"cg-2","index":0,"serviceIndex":null,"name":"PHL 092A","vendorHex":"0x410C","modelHex":"0x092A","edidPnp":"PHL","pixelWidth":5120,"pixelHeight":1440,"refreshHz":70.00,"aspectRatio":"32:9","builtin":false,"isMain":true,"asleep":false,"mirrored":false,"edidMissing":false,"ddcSupported":false,"transport":"software-gamma"},{"id":"linux-0","index":1,"serviceIndex":0,"name":"DELL U2723QE","pixelWidth":3840,"pixelHeight":2160,"refreshHz":59.94,"aspectRatio":"16:9","builtin":false,"isMain":false,"asleep":false,"mirrored":false,"edidMissing":false,"ddcSupported":true,"transport":"ddc-linux-i2c"},{"id":"win-0","index":2,"serviceIndex":1,"name":"LG 38WN95C","pixelWidth":3840,"pixelHeight":1600,"refreshHz":144,"aspectRatio":"21:9","builtin":false,"isMain":false,"asleep":false,"mirrored":false,"edidMissing":true,"ddcSupported":true,"transport":"ddc-win32"}]}"#;
            return ("200 OK", "Content-Type: application/json\r\n", body.to_string());
        }
        if first_line.starts_with("GET /api/state") {
            // Serve chunked payload containing embedded "0\r\n\r\n" text inside message-like field
            let payload = r#"{"ok":true,"timestamp":"2026-12-03T00:00:00Z","host":"macmini","transportMode":"daemon","activeMode":"split","display":{"name":"PHL 092A","resolution":"5120 x 1440","refreshHz":70.00,"asleep":false,"pixelWidth":5120,"pixelHeight":1440,"physicalCount":1},"displays":[{"id":"cg-2","index":0,"serviceIndex":null,"name":"PHL 092A","pixelWidth":5120,"pixelHeight":1440,"refreshHz":70.00,"aspectRatio":"32:9","ddcSupported":false,"transport":"software-gamma"}],"ddc":{"ok":false,"responsive":false,"values":{}},"hostsStatus":{"win-1":{"hostId":"win-1","powerState":"online","wakeStage":"idle","networkReachable":true,"agentReachable":true,"remoteReady":true,"remoteProvider":"apollo-webrtc","capabilities":["wol","power"],"checkedAt":"2026-12-03T00:00:00Z"}}}"#;
            let chunked = format!("{:x}\r\n{payload}\r\n0\r\n\r\n", payload.len());
            return (
                "200 OK",
                "Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n",
                chunked,
            );
        }
        if first_line.starts_with("GET /api/hosts/status") {
            return (
                "200 OK",
                "Content-Type: application/json\r\n",
                r#"{"ok":true,"hostsStatus":{"win-1":{"hostId":"win-1","powerState":"online","wakeStage":"idle","networkReachable":true,"agentReachable":true,"remoteReady":true,"remoteProvider":"apollo-webrtc","capabilities":["wol","power"],"checkedAt":"2026-12-03T00:00:00Z"}}}"#.to_string(),
            );
        }
        if first_line.starts_with("GET /api/remote/sessions") {
            return (
                "200 OK",
                "Content-Type: application/json\r\n",
                r#"{"ok":true,"maxSessions":2,"gatewayConfigured":true,"sessions":[{"id":"rs-1","hostId":"win-1","hostLabel":"Workstation","provider":"apollo-webrtc","transport":"webrtc-direct","state":"active","startedAt":"2026-12-03T00:00:00Z","lastActivityAt":"2026-12-03T00:01:00Z","hardExpiresAt":"2026-12-03T04:00:00Z","resumes":0}]}"#.to_string(),
            );
        }
        if first_line.starts_with("POST /api/hosts/win-1/wake") {
            return (
                "200 OK",
                "Content-Type: application/json\r\n",
                r#"{"ok":true,"via":"hub-udp","wakeId":"wk-9","status":{"wakeStage":"sending_magic"}}"#.to_string(),
            );
        }
        if first_line.starts_with("DELETE /api/hosts/win-1/wake") {
            return (
                "200 OK",
                "Content-Type: application/json\r\n",
                r#"{"ok":true,"cancelled":true}"#.to_string(),
            );
        }
        if first_line.starts_with("POST /api/hosts/win-1/power") {
            if req.contains("\"reboot\"") {
                return (
                    "403 Forbidden",
                    "Content-Type: application/json\r\n",
                    r#"{"ok":false,"error":"STEP_UP_REQUIRED","code":"STEP_UP_REQUIRED"}"#.to_string(),
                );
            }
            return (
                "200 OK",
                "Content-Type: application/json\r\n",
                r#"{"ok":true,"action":"lock","scheduled":true}"#.to_string(),
            );
        }
        if first_line.starts_with("DELETE /api/remote/sessions/rs-1?lock=1") {
            return (
                "200 OK",
                "Content-Type: application/json\r\n",
                r#"{"ok":true,"sessionId":"rs-1"}"#.to_string(),
            );
        }
        if first_line.starts_with("POST /api/remote/sessions/kill-all") {
            return (
                "200 OK",
                "Content-Type: application/json\r\n",
                r#"{"ok":true,"killed":1,"ticketsCleared":0}"#.to_string(),
            );
        }
        if first_line.starts_with("POST /api/hosts/detect-mac") {
            return (
                "200 OK",
                "Content-Type: application/json\r\n",
                r#"{"ok":true,"mac":"AA:BB:CC:DD:EE:02","source":"agent"}"#.to_string(),
            );
        }
        if first_line.starts_with("GET /api/logs") {
            // Simulate non-JSON HTTP 500 error from a misbehaving proxy/backend
            return (
                "500 Internal Server Error",
                "Content-Type: text/plain\r\n",
                "<html>500 Upstream Crash</html>".to_string(),
            );
        }
        (
            "404 Not Found",
            "Content-Type: application/json\r\n",
            r#"{"ok":false,"error":"not_found"}"#.to_string(),
        )
    });

    let envs = [("PANEDECK_TOKEN", secret_token)];

    // 1. displays --json decodes float 70.00 -> 70, 59.94 -> 60, Linux & Windows transports
    let out_disps = run_cli(&["--url", &daemon.url, "displays", "--json"], &envs);
    assert!(out_disps.status.success(), "stderr: {}", String::from_utf8_lossy(&out_disps.stderr));
    let v_disps: Value = serde_json::from_slice(&out_disps.stdout).unwrap();
    assert_eq!(v_disps["displays"].as_array().unwrap().len(), 3);
    assert_eq!(v_disps["displays"][0]["refreshHz"], 70);
    assert_eq!(v_disps["displays"][1]["refreshHz"], 60);
    assert_eq!(v_disps["displays"][2]["edidMissing"], true);

    // 2. status --json decodes chunked /api/state cleanly
    let out_status = run_cli(&["--url", &daemon.url, "status", "--json"], &envs);
    assert!(out_status.status.success());
    let v_status: Value = serde_json::from_slice(&out_status.stdout).unwrap();
    assert_eq!(v_status["transportMode"], "daemon");
    assert_eq!(v_status["display"]["refreshHz"], 70);

    // 3. doctor --json succeeds and NEVER echoes Bearer token
    let out_doc = run_cli(&["--url", &daemon.url, "doctor", "--json"], &envs);
    assert!(out_doc.status.success());
    let doc_stdout = String::from_utf8_lossy(&out_doc.stdout);
    assert!(!doc_stdout.contains(secret_token));
    let v_doc: Value = serde_json::from_slice(&out_doc.stdout).unwrap();
    assert_eq!(v_doc["daemonReachable"], true);
    assert_eq!(v_doc["daemonAuthOk"], true);
    assert_eq!(v_doc["remoteGatewayConfigured"], true);
    assert_eq!(v_doc["hostsTotal"], 1);

    // 4. wake & wake --cancel
    let out_wake = run_cli(&["--url", &daemon.url, "wake", "win-1", "--json"], &envs);
    assert!(out_wake.status.success());
    let v_wake: Value = serde_json::from_slice(&out_wake.stdout).unwrap();
    assert_eq!(v_wake["wakeId"], "wk-9");
    let out_cancel = run_cli(&["--url", &daemon.url, "wake", "win-1", "--cancel", "--json"], &envs);
    assert!(out_cancel.status.success());

    // 5. power: destructive reboot without --confirm rejected locally; with --confirm surfaces 403 STEP_UP_REQUIRED; lock succeeds
    let out_no_confirm = run_cli(&["--url", &daemon.url, "power", "win-1", "reboot", "--json"], &envs);
    assert!(!out_no_confirm.status.success());
    assert!(String::from_utf8_lossy(&out_no_confirm.stdout).contains("--confirm"));

    let out_stepup = run_cli(
        &["--url", &daemon.url, "power", "win-1", "reboot", "--confirm", "--json"],
        &envs,
    );
    assert!(!out_stepup.status.success());
    let stepup_stdout = String::from_utf8_lossy(&out_stepup.stdout);
    assert!(stepup_stdout.contains("STEP_UP_REQUIRED"));
    assert!(!stepup_stdout.contains(secret_token));

    let out_lock = run_cli(&["--url", &daemon.url, "power", "win-1", "lock", "--json"], &envs);
    assert!(out_lock.status.success());

    // 6. remote subcommands
    for sub in [
        &["remote", "status", "--json"][..],
        &["remote", "sessions", "--json"][..],
        &["remote", "kill", "rs-1", "--lock", "--json"][..],
        &["remote", "kill-all", "--json"][..],
        &["remote", "detect-mac", "--host", "win-1", "--json"][..],
    ] {
        let mut full_args = vec!["--url", &daemon.url];
        full_args.extend_from_slice(sub);
        let out = run_cli(&full_args, &envs);
        assert!(out.status.success(), "remote subcommand {sub:?} failed: {}", String::from_utf8_lossy(&out.stdout));
    }

    // 7. 500 non-JSON error returns exit 1 with structured JSON error
    let out_500 = run_cli(&["--url", &daemon.url, "logs", "--json"], &envs);
    assert!(!out_500.status.success());
    let v_500: Value = serde_json::from_slice(&out_500.stdout).unwrap();
    assert_eq!(v_500["ok"], false);
    assert!(v_500["error"].as_str().unwrap_or("").contains("500"));

    // 8. Wrong token -> 401 surfaces auth error (NOT daemon_not_running and NOT Direct fallback)
    let out_401 = run_cli(
        &["--url", &daemon.url, "status", "--json"],
        &[("PANEDECK_TOKEN", "wrong-token")],
    );
    assert!(!out_401.status.success());
    let s_401 = String::from_utf8_lossy(&out_401.stdout);
    assert!(s_401.contains("401") || s_401.contains("unauthorized"), "got: {s_401}");
    assert!(!s_401.contains("daemon_not_running"));
}

#[test]
fn enforces_security_guards_vcp_blocklist_config_redaction_and_unreachable_explicit_url() {
    // 1. Explicit unreachable --url MUST NOT fall back to Direct hardware
    let out_unreach = run_cli(&["--url", "http://127.0.0.1:1", "displays", "--json"], &[]);
    assert!(!out_unreach.status.success());
    let v_unreach: Value = serde_json::from_slice(&out_unreach.stdout).unwrap();
    assert_eq!(v_unreach["ok"], false);

    // 2. Public HTTP plaintext Bearer refused & token never echoed
    let secret = "never-leak-this-public-bearer-token-999";
    let out_pub = run_cli(
        &["--url", "http://8.8.8.8:3190", "status", "--json"],
        &[("PANEDECK_TOKEN", secret)],
    );
    assert!(!out_pub.status.success());
    let pub_out = String::from_utf8_lossy(&out_pub.stdout);
    let pub_err = String::from_utf8_lossy(&out_pub.stderr);
    assert!(!pub_out.contains(secret) && !pub_err.contains(secret));
    assert!(pub_out.contains("refused_plaintext_bearer_on_public_http"));

    // 3. CRLF in Bearer token rejected cleanly
    let out_crlf = run_cli(
        &["--url", "http://127.0.0.1:1", "status", "--json"],
        &[("PANEDECK_TOKEN", "bad\r\nX-Injected: 1")],
    );
    assert!(!out_crlf.status.success());
    assert!(String::from_utf8_lossy(&out_crlf.stdout).contains("invalid_bearer_token"));

    // 4. All 6 HARD_BLOCKED_VCP factory-reset codes unconditionally blocked via CLI
    for code in ["0x04", "0x05", "0x06", "0x08", "0x0A", "0xB0"] {
        let out = run_cli(&["--sim", "vcp", "set", code, "1", "--json"], &[]);
        assert!(!out.status.success(), "VCP {code} should have been blocked");
        let body = String::from_utf8_lossy(&out.stdout);
        assert!(body.contains("blocked_factory_reset_vcp"), "code={code} body={body}");
    }

    // 5. Direct-mode `config show` recursively redacts secrets from disk config.json
    let tmp_dir = unique_temp_dir("cfg-redact");
    let cfg_path = tmp_dir.join("config.json");
    fs::write(
        &cfg_path,
        r#"{
            "monitorName": "PHL 499P9",
            "peerRelay": { "enabled": true, "windowsUrl": "http://192.168.1.50:3850", "token": "RAW_PEER_RELAY_SECRET_XYZ" },
            "hosts": [
                { "id": "win-1", "hasToken": true, "relayToken": "RAW_HOST_RELAY_SECRET_ABC", "password": "RAW_OS_PASSWORD_123" }
            ]
        }"#,
    )
    .unwrap();
    let out_cfg = run_cli(
        &["--direct", "config", "show"],
        &[("PANEDECK_CONFIG_PATH", cfg_path.to_str().unwrap())],
    );
    let _ = fs::remove_dir_all(&tmp_dir);
    assert!(out_cfg.status.success(), "stderr: {}", String::from_utf8_lossy(&out_cfg.stderr));
    let cfg_stdout = String::from_utf8_lossy(&out_cfg.stdout);
    assert!(!cfg_stdout.contains("RAW_PEER_RELAY_SECRET_XYZ"));
    assert!(!cfg_stdout.contains("RAW_HOST_RELAY_SECRET_ABC"));
    assert!(!cfg_stdout.contains("RAW_OS_PASSWORD_123"));
    let parsed_cfg: Value = serde_json::from_str(&cfg_stdout).unwrap();
    assert_eq!(parsed_cfg["ok"], true);
    let inner = &parsed_cfg["config"];
    assert_eq!(inner["peerRelay"]["token"], "[REDACTED]");
    assert_eq!(inner["hosts"][0]["relayToken"], "[REDACTED]");
    assert_eq!(inner["hosts"][0]["password"], "[REDACTED]");
    assert_eq!(inner["hosts"][0]["hasToken"], true);

    // 5b. Regression: PANEDECK_WEB_TOKEN MUST NOT leak in subcommand `--help`
    let help_out = run_cli(
        &["status", "--help"],
        &[("PANEDECK_WEB_TOKEN", "SECRET_MUST_NEVER_APPEAR_IN_HELP")],
    );
    assert!(help_out.status.success());
    let help_txt = String::from_utf8_lossy(&help_out.stdout);
    assert!(!help_txt.contains("SECRET_MUST_NEVER_APPEAR_IN_HELP"));

    // 5c. Regression: `brightness -10 --dry-run` parses negative delta cleanly, and invalid `--dry-run` fails
    let neg_bri = run_cli(&["--sim", "brightness", "-10", "--dry-run", "--json"], &[]);
    assert!(neg_bri.status.success(), "stderr: {}", String::from_utf8_lossy(&neg_bri.stderr));
    let neg_v: Value = serde_json::from_slice(&neg_bri.stdout).unwrap();
    assert_eq!(neg_v["brightness"], 62);

    assert!(!run_cli(&["--sim", "mode", "bogus_invalid", "--dry-run", "--json"], &[]).status.success());
    assert!(!run_cli(&["--sim", "usb", "bogus_target", "--dry-run", "--json"], &[]).status.success());
    assert!(!run_cli(&["--sim", "wake", "--mac", "BAD_MAC", "--dry-run", "--json"], &[]).status.success());
    assert!(!run_cli(&["--sim", "wake", "--mac", "02:11:22:33:44:55", "--port", "53", "--dry-run", "--json"], &[]).status.success());
    assert!(!run_cli(&["--sim", "usb", "--json"], &[]).status.success());

    // 6. Sim mode end-to-end CLI smoke (including non-TTY default command falling back to status)
    for args in [
        &["--sim"][..],
        &["--sim", "status", "--json"][..],
        &["--sim", "displays", "--json"][..],
        &["--sim", "brightness", "--json"][..],
        &["--sim", "vcp", "snapshot", "--json"][..],
        &["--sim", "vcp", "blocklist", "--json"][..],
        &["--sim", "wake", "--mac", "02:11:22:33:44:55", "--json"][..],
        &["--sim", "audio", "devices", "--json"][..],
        &["--sim", "peers", "discover", "--json"][..],
        &["--sim", "profiles", "--json"][..],
    ] {
        let out = run_cli(args, &[]);
        assert!(out.status.success(), "sim args {args:?} failed: {}", String::from_utf8_lossy(&out.stderr));
    }
}

#[test]
fn auto_discovers_daemon_via_configured_public_host_fallback() {
    // Skip only if a live local dev server is already occupying 3190 or 3191 on this machine.
    if std::net::TcpStream::connect("127.0.0.1:3190").is_ok()
        || std::net::TcpStream::connect("127.0.0.1:3191").is_ok()
    {
        return;
    }
    let tok = "public-host-autodiscovery-token";
    let daemon = MockDaemon::start(move |req| {
        let first = req.lines().next().unwrap_or("");
        if !req.contains(&format!("Authorization: Bearer {tok}")) {
            return (
                "401 Unauthorized",
                "Content-Type: application/json\r\n",
                r#"{"ok":false,"error":"unauthorized"}"#.to_string(),
            );
        }
        if first.starts_with("GET /api/health") {
            return (
                "200 OK",
                "Content-Type: application/json\r\n",
                r#"{"ok":true,"service":"panedeck"}"#.to_string(),
            );
        }
        if first.starts_with("GET /api/state") {
            return (
                "200 OK",
                "Content-Type: application/json\r\n",
                r#"{"ok":true,"timestamp":"2026-12-03T00:00:00Z","host":"hub-box","transportMode":"daemon","activeMode":"split","display":{"name":"PHL 499P9","resolution":"5120 x 1440","refreshHz":70,"asleep":false,"pixelWidth":5120,"pixelHeight":1440,"physicalCount":1},"displays":[],"ddc":{"ok":true,"responsive":true,"values":{}}}"#.to_string(),
            );
        }
        (
            "404 Not Found",
            "Content-Type: application/json\r\n",
            r#"{"ok":false,"error":"not_found"}"#.to_string(),
        )
    });

    let tmp_dir = unique_temp_dir("pubhost");
    let cfg_path = tmp_dir.join("config.json");
    fs::write(&cfg_path, format!(r#"{{"publicHost":"{}"}}"#, daemon.url)).unwrap();
    let out = run_cli(
        &["status", "--json"],
        &[
            ("PANEDECK_CONFIG_PATH", cfg_path.to_str().unwrap()),
            ("PANEDECK_TOKEN", tok),
        ],
    );
    let _ = fs::remove_dir_all(&tmp_dir);
    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["transportMode"], "daemon");
    assert_eq!(v["host"], "hub-box");
}
