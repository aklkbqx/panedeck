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
