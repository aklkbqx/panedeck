use std::io::{Read, Write};
use std::net::{IpAddr, TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::pair::{constant_time_eq, is_private_lan_ip};
use crate::{is_hard_blocked, json_escape};

const MAX_HTTP_REQ_BYTES: usize = 16 * 1024;
const MAX_BATCH_CODES: usize = 32;

fn parse_u32_auto(raw: &str) -> Option<u32> {
    let s = raw.trim();
    if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        u32::from_str_radix(hex, 16).ok()
    } else {
        s.parse::<u32>().ok()
    }
}

fn status_text(code: u16) -> &'static str {
    match code {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        413 => "Payload Too Large",
        501 => "Not Implemented",
        _ => "Internal Server Error",
    }
}

fn extract_json_field(body: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let pos = body.find(&needle)?;
    let after = body[pos + needle.len()..].trim_start();
    let after_colon = after.strip_prefix(':')?.trim_start();
    if let Some(rest) = after_colon.strip_prefix('"') {
        let end = rest.find('"')?;
        return Some(rest[..end].to_string());
    }
    let end = after_colon
        .find(|c: char| c == ',' || c == '}' || c.is_whitespace())
        .unwrap_or(after_colon.len());
    let raw = after_colon[..end].trim();
    if raw.is_empty() {
        None
    } else {
        Some(raw.to_string())
    }
}

fn parse_query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return Some(v);
            }
        }
    }
    None
}

fn parse_content_length(headers_raw: &str) -> usize {
    for line in headers_raw.lines().skip(1) {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                if let Ok(len) = v.trim().parse::<usize>() {
                    return len;
                }
            }
        }
    }
    0
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

/// Processes a single HTTP/1.1 request against the relay security gates and hardware dispatcher.
pub fn handle_http_request<F>(
    raw_req: &str,
    peer_ip: IpAddr,
    expected_token: &str,
    dispatch: &mut F,
) -> (u16, String)
where
    F: FnMut(&[String]) -> String,
{
    if !is_private_lan_ip(peer_ip) {
        return (
            403,
            r#"{"ok":false,"error":"forbidden_non_lan_ip"}"#.to_string(),
        );
    }

    let (head, body) = raw_req.split_once("\r\n\r\n").unwrap_or((raw_req, ""));
    let mut lines = head.lines();
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("/");
    let (path, query) = target.split_once('?').unwrap_or((target, ""));

    let mut provided_token = "";
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("x-relay-token") {
                provided_token = v.trim();
            }
        }
    }

    if method == "GET" && path == "/health" {
        return (
            200,
            format!(
                r#"{{"ok":true,"service":"panedeck-peer-relay","version":{},"os":{},"capabilities":["vcp","vcp-batch","displays"]}}"#,
                json_escape(env!("CARGO_PKG_VERSION")),
                json_escape(std::env::consts::OS),
            ),
        );
    }

    if expected_token.is_empty() || !constant_time_eq(provided_token, expected_token) {
        return (401, r#"{"ok":false,"error":"unauthorized"}"#.to_string());
    }

    match (method, path) {
        ("GET", "/vcp") => {
            let Some(code) = parse_query_param(query, "code") else {
                return (400, r#"{"ok":false,"error":"missing_code"}"#.to_string());
            };
            let out = dispatch(&["get".into(), code.to_string()]);
            (200, out)
        }
        ("GET", "/vcp/batch") => {
            let codes_raw = parse_query_param(query, "codes").unwrap_or("");
            let decoded_list = codes_raw.replace("%2C", ",").replace("%2c", ",");
            let mut entries = Vec::new();
            for code in decoded_list
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .take(MAX_BATCH_CODES)
            {
                let res = dispatch(&["get".into(), code.to_string()]);
                entries.push(format!("{}:{res}", json_escape(code)));
            }
            (200, format!(r#"{{"ok":true,"values":{{{}}}}}"#, entries.join(",")))
        }
        ("POST", "/vcp") => {
            let Some(code_str) = extract_json_field(body, "code") else {
                return (400, r#"{"ok":false,"error":"missing_code"}"#.to_string());
            };
            let Some(val_str) = extract_json_field(body, "value") else {
                return (400, r#"{"ok":false,"error":"missing_value"}"#.to_string());
            };
            if let Some(code_u32) = parse_u32_auto(&code_str) {
                if code_u32 <= 255 && is_hard_blocked(code_u32 as u8) {
                    return (
                        403,
                        r#"{"ok":false,"error":"blocked_factory_reset_vcp"}"#.to_string(),
                    );
                }
            }
            let out = dispatch(&["set".into(), code_str, val_str]);
            (200, out)
        }
        ("GET", "/displays") => (200, dispatch(&["displays".into()])),
        ("GET", "/usb")
        | ("POST", "/kvm/start")
        | ("POST", "/kvm/stop")
        | ("POST", "/audio/start")
        | ("POST", "/audio/stop") => (
            501,
            r#"{"ok":false,"error":"not_implemented_in_rust_relay"}"#.to_string(),
        ),
        _ => (404, r#"{"ok":false,"error":"not_found"}"#.to_string()),
    }
}

fn write_http_response(stream: &mut TcpStream, status: u16, json_body: &str) {
    let resp = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json_body}",
        status_text(status),
        json_body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
}

fn handle_client<F>(mut stream: TcpStream, expected_token: &str, dispatch: &Arc<Mutex<F>>)
where
    F: FnMut(&[String]) -> String,
{
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let Ok(peer_addr) = stream.peer_addr() else {
        return;
    };

    let mut req_buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    let mut header_end: Option<usize> = None;
    let mut target_len: Option<usize> = None;

    loop {
        if let Some(total_needed) = target_len {
            if req_buf.len() >= total_needed {
                break;
            }
        }
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if req_buf.len() + n > MAX_HTTP_REQ_BYTES {
                    write_http_response(
                        &mut stream,
                        413,
                        r#"{"ok":false,"error":"request_too_large"}"#,
                    );
                    return;
                }
                req_buf.extend_from_slice(&chunk[..n]);
                if header_end.is_none() {
                    if let Some(hend) = find_header_end(&req_buf) {
                        header_end = Some(hend);
                        let headers_str = String::from_utf8_lossy(&req_buf[..hend]);
                        let content_len = parse_content_length(&headers_str);
                        let needed = hend + 4 + content_len;
                        if needed > MAX_HTTP_REQ_BYTES {
                            write_http_response(
                                &mut stream,
                                413,
                                r#"{"ok":false,"error":"request_too_large"}"#,
                            );
                            return;
                        }
                        target_len = Some(needed);
                    }
                }
            }
            Err(_) => break,
        }
    }

    if req_buf.is_empty() {
        return;
    }

    let raw_req = String::from_utf8_lossy(&req_buf);
    let (status, json_body) = {
        let mut guard = dispatch.lock().unwrap_or_else(|e| e.into_inner());
        handle_http_request(&raw_req, peer_addr.ip(), expected_token, &mut *guard)
    };
    write_http_response(&mut stream, status, &json_body);
}

pub fn serve_http<F>(bind_addr: &str, port: u16, token: String, dispatch: F) -> i32
where
    F: FnMut(&[String]) -> String + Send + 'static,
{
    let listener = match TcpListener::bind((bind_addr, port)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!(
                r#"{{"ok":false,"error":"relay_bind_failed","detail":{}}}"#,
                json_escape(&e.to_string())
            );
            return 1;
        }
    };
    let shared = Arc::new(Mutex::new(dispatch));
    for stream in listener.incoming().flatten() {
        handle_client(stream, &token, &shared);
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    #[test]
    fn relay_http_enforces_lan_ip_token_and_vcp_blocklist() {
        let mut dummy_dispatch = |args: &[String]| format!(r#"{{"ok":true,"args":{:?}}}"#, args);
        let lan_ip = IpAddr::V4(Ipv4Addr::new(192, 168, 50, 10));

        let (st_pub, _) = handle_http_request(
            "GET /health HTTP/1.1\r\n\r\n",
            IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8)),
            "tok",
            &mut dummy_dispatch,
        );
        assert_eq!(st_pub, 403);

        let (st_health, health_body) = handle_http_request(
            "GET /health HTTP/1.1\r\n\r\n",
            lan_ip,
            "tok",
            &mut dummy_dispatch,
        );
        assert_eq!(st_health, 200);
        assert!(health_body.contains(r#"["vcp","vcp-batch","displays"]"#));
        assert!(!health_body.contains("\"kvm\""));
        assert!(!health_body.contains("\"audio\""));

        let (st_empty_tok, _) = handle_http_request(
            "GET /vcp?code=0x10 HTTP/1.1\r\nX-Relay-Token: \r\n\r\n",
            lan_ip,
            "",
            &mut dummy_dispatch,
        );
        assert_eq!(st_empty_tok, 401);

        let (st_unauth, _) = handle_http_request(
            "GET /vcp?code=0x10 HTTP/1.1\r\nX-Relay-Token: wrong\r\n\r\n",
            lan_ip,
            "tok",
            &mut dummy_dispatch,
        );
        assert_eq!(st_unauth, 401);

        let (st_blk, blk_body) = handle_http_request(
            "POST /vcp HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n{\"code\":\"0x04\",\"value\":1}",
            lan_ip,
            "tok",
            &mut dummy_dispatch,
        );
        assert_eq!(st_blk, 403);
        assert!(blk_body.contains("blocked_factory_reset_vcp"));

        let (st_batch, batch_body) = handle_http_request(
            "GET /vcp/batch?codes=0x10%2C0x60 HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n",
            lan_ip,
            "tok",
            &mut dummy_dispatch,
        );
        assert_eq!(st_batch, 200);
        assert!(batch_body.contains("\"0x10\":"));
        assert!(batch_body.contains("\"0x60\":"));

        for stub_req in [
            "GET /usb HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n",
            "POST /kvm/start HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n",
            "POST /audio/stop HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n",
        ] {
            let (st_stub, stub_body) =
                handle_http_request(stub_req, lan_ip, "tok", &mut dummy_dispatch);
            assert_eq!(st_stub, 501);
            assert!(stub_body.contains("not_implemented_in_rust_relay"));
        }

        let (st_ok, ok_body) = handle_http_request(
            "POST /vcp HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n{\"code\":\"0x10\",\"value\":75}",
            lan_ip,
            "tok",
            &mut dummy_dispatch,
        );
        assert_eq!(st_ok, 200);
        assert!(ok_body.contains("\"ok\":true"));
    }
}
