use super::*;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

#[test]
fn parses_http_and_https_urls_and_rejects_malformed_inputs() {
    let p = parse_http_url("http://127.0.0.1:3190/").unwrap();
    assert!(!p.is_https);
    assert_eq!(p.host, "127.0.0.1");
    assert_eq!(p.port, 3190);
    assert_eq!(p.request_target("/api/state"), "/api/state");

    let upper = parse_http_url("HTTP://192.168.1.20:3190").unwrap();
    assert!(!upper.is_https);
    assert_eq!(upper.host, "192.168.1.20");
    assert_eq!(upper.port, 3190);

    let tls = parse_http_url("HTTPS://panedeck.example/sub/").unwrap();
    assert!(tls.is_https);
    assert_eq!(tls.host, "panedeck.example");
    assert_eq!(tls.port, 443);
    assert_eq!(tls.host_header(), "panedeck.example");
    assert_eq!(
        tls.full_url("/api/state"),
        "https://panedeck.example/sub/api/state"
    );

    let tls_port = parse_http_url("https://panedeck.example:8443").unwrap();
    assert!(tls_port.is_https);
    assert_eq!(tls_port.port, 8443);
    assert_eq!(tls_port.host_header(), "panedeck.example:8443");

    let v6 = parse_http_url("http://[::1]:3190/sub").unwrap();
    assert_eq!(v6.host, "::1");
    assert_eq!(v6.port, 3190);
    assert!(v6.is_ipv6);
    assert_eq!(v6.host_header(), "[::1]:3190");
    assert_eq!(v6.request_target("/api/health"), "/sub/api/health");

    assert!(parse_http_url("ftp://panedeck.example").is_err());
    assert!(parse_http_url("https://user:pass@panedeck.example").is_err());
    assert!(parse_http_url("http://user:pass@127.0.0.1:3190").is_err());
    assert!(parse_http_url("https://panedeck.example\r\nX-Injected: 1").is_err());
    assert!(parse_http_url("http://127.0.0.1:3190?foo=bar").is_err());
}

#[test]
fn builds_escaped_curl_stdin_config_and_parses_writeout() {
    assert_eq!(
        curl::escape_curl_config_value("a\"b\\c\nd\te\rf"),
        "a\\\"b\\\\c\\nd\\te\\rf"
    );

    let cfg = curl::build_curl_json_config(
        "POST",
        "https://panedeck.example/api/vcp",
        Some("tok-secret-123"),
        Some(r#"{"code":"0x10","value":75}"#),
        Duration::from_millis(2500),
    );
    assert!(cfg.contains("url = \"https://panedeck.example/api/vcp\""));
    assert!(cfg.contains("request = \"POST\""));
    assert!(cfg.contains("header = \"Authorization: Bearer tok-secret-123\""));
    assert!(cfg.contains("header = \"Content-Type: application/json\""));
    assert!(cfg.contains("data-raw = \"{\\\"code\\\":\\\"0x10\\\",\\\"value\\\":75}\""));
    assert!(cfg.contains("write-out = \"\\n%{http_code}\""));

    let empty_post = curl::build_curl_json_config(
        "POST",
        "https://panedeck.example/api/kvm/start",
        Some("tok-secret-123"),
        None,
        Duration::from_millis(2500),
    );
    assert!(empty_post.contains("header = \"Content-Length: 0\""));

    let sse_cfg = curl::build_curl_sse_config(
        "https://panedeck.example/api/events",
        Some("tok-sse-456"),
    );
    assert!(sse_cfg.contains("url = \"https://panedeck.example/api/events\""));
    assert!(sse_cfg.contains("header = \"Accept: text/event-stream\""));
    assert!(sse_cfg.contains("header = \"Authorization: Bearer tok-sse-456\""));
    assert!(sse_cfg.contains("speed-time = \"65\""));
    assert_eq!(curl::CURL_JSON_ARGS[0], "-q");
    assert_eq!(curl::CURL_SSE_ARGS[0], "-q");
    assert!(curl::CURL_SSE_ARGS.contains(&"--include"));

    // Verify HTTPS SSE header parser rejects 401/502 and accepts HTTP/2 200 + 100 Continue
    let stop = AtomicBool::new(false);
    let mut r401 = std::io::BufReader::new(
        &b"HTTP/2 401\r\ncontent-type: application/json\r\n\r\n{\"error\":\"unauthorized\"}"[..],
    );
    assert_eq!(
        curl::read_curl_sse_headers(&mut r401, &stop).unwrap_err(),
        "sse_http_401"
    );
    let mut r200 = std::io::BufReader::new(
        &b"HTTP/1.1 100 Continue\r\n\r\nHTTP/2 200 \r\ncontent-type: text/event-stream\r\n\r\nevent: connected\n"[..],
    );
    assert_eq!(curl::read_curl_sse_headers(&mut r200, &stop).unwrap(), 200);

    let parsed = curl::parse_curl_writeout(b"{\"ok\":true}\n200").unwrap();
    assert_eq!(parsed.status, 200);
    assert_eq!(parsed.body, "{\"ok\":true}");

    let err_401 = curl::parse_curl_writeout(b"{\"ok\":false,\"error\":\"unauthorized\"}\n401").unwrap();
    assert_eq!(err_401.status, 401);
    assert!(curl::parse_curl_writeout(b"no-newline").is_err());
}

#[test]
fn enforces_crlf_and_private_host_bearer_guards() {
    assert!(is_private_or_loopback_host("localhost"));
    assert!(is_private_or_loopback_host("127.0.0.1"));
    assert!(is_private_or_loopback_host("::1"));
    assert!(is_private_or_loopback_host("10.0.0.5"));
    assert!(is_private_or_loopback_host("172.16.4.2"));
    assert!(is_private_or_loopback_host("192.168.1.44"));
    assert!(!is_private_or_loopback_host("8.8.8.8"));
    assert!(!is_private_or_loopback_host("panedeck.example"));

    let crlf_tok = get_json(
        "http://127.0.0.1:3190",
        "/api/health",
        Some("bad\r\nX-Evil: 1"),
        Duration::from_millis(200),
    );
    assert!(crlf_tok.unwrap_err().contains("invalid_bearer_token"));

    let crlf_path = get_json(
        "http://127.0.0.1:3190",
        "/api/health\r\nEvil: 1",
        None,
        Duration::from_millis(200),
    );
    assert!(crlf_path.unwrap_err().contains("invalid_http_path"));

    let pub_err = get_json(
        "http://8.8.8.8:3190",
        "/api/health",
        Some("secret-token"),
        Duration::from_millis(200),
    );
    assert!(pub_err
        .unwrap_err()
        .contains("refused_plaintext_bearer_on_public_http"));
}

#[test]
fn handles_content_length_chunked_and_bearer_auth() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = thread::spawn(move || {
        for (i, mut stream) in listener.incoming().flatten().take(3).enumerate() {
            let mut buf = [0u8; 2048];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            if i == 0 {
                assert!(req.contains("Authorization: Bearer sec-tok"));
                let body = r#"{"ok":true,"mode":"cl"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            } else if i == 1 {
                let c1 = r#"{"ok":true,"#;
                let c2 = r#""mode":"chunked"}"#;
                let resp = format!(
                    "HTTP/1.1 401 Unauthorized\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{}\r\n{:x}\r\n{}\r\n0\r\n\r\n",
                    c1.len(),
                    c1,
                    c2.len(),
                    c2
                );
                let _ = stream.write_all(resp.as_bytes());
            } else {
                let resp = "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n";
                let _ = stream.write_all(resp.as_bytes());
            }
        }
    });

    let base = format!("http://127.0.0.1:{port}");
    let r1 = get_json(&base, "/api/health", Some("sec-tok"), Duration::from_secs(2)).unwrap();
    assert_eq!(r1.status, 200);
    assert_eq!(r1.body, r#"{"ok":true,"mode":"cl"}"#);

    let r2 = get_json(&base, "/api/secret", None, Duration::from_secs(2)).unwrap();
    assert_eq!(r2.status, 401);
    assert_eq!(r2.body, r#"{"ok":true,"mode":"chunked"}"#);

    let r3 = delete_json(&base, "/api/empty", None, Duration::from_secs(2)).unwrap();
    assert_eq!(r3.status, 204);
    assert!(r3.body.is_empty());

    let _ = handle.join();
}

#[test]
fn chunked_decoder_handles_embedded_zero_crlf_and_trailers() {
    let payload = "before0\r\n\r\nafter";
    let wire = format!(
        "{:x};ext=1\r\n{}\r\n0\r\nX-Trailer: ok\r\n\r\n",
        payload.len(),
        payload
    );
    let decoded = decode_chunked(wire.as_bytes()).unwrap();
    assert_eq!(String::from_utf8(decoded).unwrap(), payload);

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = thread::spawn(move || {
        if let Some(mut stream) = listener.incoming().flatten().next() {
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf);
            let resp = format!(
                "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{wire}"
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });
    let res = get_json(
        &format!("http://127.0.0.1:{port}"),
        "/api/test",
        None,
        Duration::from_secs(2),
    )
    .unwrap();
    assert_eq!(res.body, payload);
    let _ = handle.join();
}

#[test]
fn returns_read_timeout_instead_of_truncating_body() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = thread::spawn(move || {
        if let Some(mut stream) = listener.incoming().flatten().next() {
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf);
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{\"ok\":");
            thread::sleep(Duration::from_millis(350));
        }
    });

    let err = get_json(
        &format!("http://127.0.0.1:{port}"),
        "/api/slow",
        None,
        Duration::from_millis(120),
    )
    .unwrap_err();
    assert_eq!(err, "read_timeout");
    let _ = handle.join();
}

#[test]
fn parses_sse_events_from_loopback_stream() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = thread::spawn(move || {
        if let Some(mut stream) = listener.incoming().flatten().next() {
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf);
            let chunk1 = ": keepalive\n\nevent: state_changed\n";
            let chunk2 = "data: {\"reason\":\"mode_switch\"}\n\n";
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n";
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(format!("{:x}\r\n{}\r\n", chunk1.len(), chunk1).as_bytes());
            let _ = stream.flush();
            thread::sleep(Duration::from_millis(40));
            let _ = stream.write_all(format!("{:x}\r\n{}\r\n", chunk2.len(), chunk2).as_bytes());
            let _ = stream.flush();
            thread::sleep(Duration::from_millis(200));
        }
    });

    let stop = Arc::new(AtomicBool::new(false));
    let mut sub = spawn_sse_listener(format!("http://127.0.0.1:{port}"), None, stop.clone());
    let first = sub.recv_timeout(Duration::from_secs(2)).unwrap();
    assert!(matches!(first, SseMessage::Connected));
    let second = sub.recv_timeout(Duration::from_secs(2)).unwrap();
    match second {
        SseMessage::Event { event, data } => {
            assert_eq!(event, "state_changed");
            assert!(data.contains("mode_switch"));
        }
        other => panic!("unexpected SSE message: {other:?}"),
    }
    // Server closes cleanly after 200ms -> SSE listener must emit Disconnected
    let third = sub.recv_timeout(Duration::from_secs(2)).unwrap();
    assert!(matches!(third, SseMessage::Disconnected));
    sub.stop();
    let _ = handle.join();
}

#[test]
fn allows_tailscale_ula_link_local_and_mdns_local_hosts() {
    // Tailscale / RFC6598 100.64.0.0/10
    assert!(is_private_or_loopback_host("100.64.0.1"));
    assert!(is_private_or_loopback_host("100.100.100.100"));
    assert!(is_private_or_loopback_host("100.127.255.254"));
    assert!(!is_private_or_loopback_host("100.63.255.255"));
    assert!(!is_private_or_loopback_host("100.128.0.1"));
    // IPv4 link-local / cloud metadata remains blocked
    assert!(!is_private_or_loopback_host("169.254.169.254"));
    // IPv6 ULA (fc00::/7), link-local (fe80::/10), and mapped CGNAT
    assert!(is_private_or_loopback_host("fc00::1"));
    assert!(is_private_or_loopback_host("fd12:3456::1"));
    assert!(is_private_or_loopback_host("fe80::1"));
    assert!(is_private_or_loopback_host("fe80::1%en0"));
    assert!(is_private_or_loopback_host("febf::1"));
    assert!(is_private_or_loopback_host("::ffff:100.64.1.2"));
    assert!(!is_private_or_loopback_host("fec0::1"));
    assert!(!is_private_or_loopback_host("2001:db8::1"));
    assert!(!is_private_or_loopback_host("::ffff:8.8.8.8"));
    // mDNS .local hostnames
    assert!(is_private_or_loopback_host("hub.local"));
    assert!(is_private_or_loopback_host("Mac-mini.local."));
    assert!(!is_private_or_loopback_host(".local"));
    assert!(!is_private_or_loopback_host("..local"));
    assert!(!is_private_or_loopback_host("hub.local.evil.com"));
}

#[test]
fn emits_cacert_in_curl_config_when_configured() {
    let json_cfg = curl::build_curl_json_config_with_ca(
        "GET",
        "https://hub.local:3190/api/health",
        Some("tok"),
        None,
        Duration::from_secs(2),
        Some("/etc/ssl/certs/panedeck-\"ca\".pem"),
    );
    assert!(json_cfg.contains("cacert = \"/etc/ssl/certs/panedeck-\\\"ca\\\".pem\""));

    let sse_cfg = curl::build_curl_sse_config_with_ca(
        "https://hub.local:3190/api/events",
        Some("tok"),
        Some("/tmp/panedeck-ca.pem"),
    );
    assert!(sse_cfg.contains("cacert = \"/tmp/panedeck-ca.pem\""));

    let without_ca = curl::build_curl_json_config_with_ca(
        "GET",
        "https://hub.local:3190/api/health",
        None,
        None,
        Duration::from_secs(2),
        Some("   "),
    );
    assert!(!without_ca.contains("cacert ="));
}

#[test]
fn sse_listener_stops_without_retrying_on_terminal_errors() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    for (status_line, expected_err) in [
        ("401 Unauthorized", "sse_http_401"),
        ("403 Forbidden", "sse_http_403"),
        ("404 Not Found", "sse_http_404"),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_bg = hits.clone();
        let stop_srv = Arc::new(AtomicBool::new(false));
        let stop_srv_bg = stop_srv.clone();
        listener.set_nonblocking(true).unwrap();

        let handle = thread::spawn(move || {
            while !stop_srv_bg.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        hits_bg.fetch_add(1, Ordering::SeqCst);
                        let mut buf = [0u8; 1024];
                        let _ = stream.read(&mut buf);
                        let resp = format!(
                            "HTTP/1.1 {status_line}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
                        );
                        let _ = stream.write_all(resp.as_bytes());
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        let stop = Arc::new(AtomicBool::new(false));
        let mut sub = spawn_sse_listener(format!("http://127.0.0.1:{port}"), Some("bad-tok".into()), stop);
        let msg = sub.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(msg, SseMessage::FatalError(expected_err.to_string()));
        // Confirm SSE worker exits cleanly (channel closed) after 1 attempt without retrying.
        thread::sleep(Duration::from_millis(80));
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        assert!(matches!(
            sub.recv_timeout(Duration::from_millis(200)),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected)
        ));
        stop_srv.store(true, Ordering::Relaxed);
        sub.stop();
        let _ = handle.join();
    }

    // Policy error on public HTTP with bearer token is also immediately terminal.
    let stop_pub = Arc::new(AtomicBool::new(false));
    let mut sub_pub = spawn_sse_listener(
        "http://8.8.8.8:3190".to_string(),
        Some("secret-token".to_string()),
        stop_pub,
    );
    let pub_msg = sub_pub.recv_timeout(Duration::from_secs(2)).unwrap();
    assert_eq!(
        pub_msg,
        SseMessage::FatalError("refused_plaintext_bearer_on_public_http".to_string())
    );
    sub_pub.stop();

    assert!(sse::is_terminal_sse_error("sse_http_401"));
    assert!(sse::is_terminal_sse_error("sse_http_403"));
    assert!(sse::is_terminal_sse_error("sse_http_404"));
    assert!(sse::is_terminal_sse_error("invalid_http_path_characters"));
    assert!(!sse::is_terminal_sse_error("sse_http_408"));
    assert!(!sse::is_terminal_sse_error("sse_http_429"));
    assert!(!sse::is_terminal_sse_error("sse_http_502"));
}

#[test]
fn sse_parsers_reset_event_on_empty_block_and_preserve_data_spaces() {
    let raw_stream = concat!(
        "HTTP/1.1 200 OK\r\n",
        "Content-Type: text/event-stream\r\n",
        "Connection: close\r\n\r\n",
        "event: custom\n",
        "\n",
        "data:   two-leading-spaces\n",
        "data:no-leading-space\n",
        "data: \n",
        "\n"
    );

    // 1. Direct TCP SSE parser (`run_sse_once`)
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let raw_owned = raw_stream.to_string();
    let handle = thread::spawn(move || {
        if let Some(mut stream) = listener.incoming().flatten().next() {
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf);
            let _ = stream.write_all(raw_owned.as_bytes());
        }
    });
    let stop = Arc::new(AtomicBool::new(false));
    let mut sub = spawn_sse_listener(format!("http://127.0.0.1:{port}"), None, stop);
    assert_eq!(sub.recv_timeout(Duration::from_secs(2)).unwrap(), SseMessage::Connected);
    let ev = sub.recv_timeout(Duration::from_secs(2)).unwrap();
    assert_eq!(
        ev,
        SseMessage::Event {
            event: "message".to_string(),
            data: "  two-leading-spaces\nno-leading-space\n".to_string(),
        }
    );
    sub.stop();
    let _ = handle.join();

    // 2. HTTPS curl SSE parser (`curl::read_sse_lines_from_curl`)
    let (tx, rx) = mpsc::channel();
    let stop_curl = AtomicBool::new(false);
    curl::read_sse_lines_from_curl(raw_stream.as_bytes(), &stop_curl, &tx).unwrap();
    assert_eq!(rx.recv().unwrap(), SseMessage::Connected);
    assert_eq!(
        rx.recv().unwrap(),
        SseMessage::Event {
            event: "message".to_string(),
            data: "  two-leading-spaces\nno-leading-space\n".to_string(),
        }
    );
}

#[test]
fn multi_address_connect_splits_deadline_and_stop_bounded_exits_fast() {
    assert_eq!(
        compute_addr_connect_budget(Duration::from_millis(300), 2),
        Duration::from_millis(150)
    );
    assert_eq!(
        compute_addr_connect_budget(Duration::from_millis(300), 3),
        Duration::from_millis(100)
    );
    assert_eq!(
        compute_addr_connect_budget(Duration::from_millis(150), 1),
        Duration::from_millis(150)
    );

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let live_addr = listener.local_addr().unwrap();
    let handle = thread::spawn(move || {
        let _ = listener.accept();
    });
    // First address is non-listening/TEST-NET; second is live loopback.
    let dead_addr: std::net::SocketAddr = "192.0.2.1:81".parse().unwrap();
    let stream = connect_addrs_with_deadline(
        &[dead_addr, live_addr],
        Instant::now() + Duration::from_millis(400),
        None,
    )
    .unwrap();
    assert_eq!(stream.peer_addr().unwrap(), live_addr);
    let _ = handle.join();

    // Bounded stop on stalled SSE connect returns well under 2s connect timeout.
    let stop = Arc::new(AtomicBool::new(false));
    let mut sub = spawn_sse_listener("http://192.0.2.1:81".to_string(), None, stop);
    let t0 = Instant::now();
    sub.stop_bounded(Duration::from_millis(60));
    assert!(
        t0.elapsed() < Duration::from_millis(500),
        "stop_bounded stalled for {:?}",
        t0.elapsed()
    );
}
