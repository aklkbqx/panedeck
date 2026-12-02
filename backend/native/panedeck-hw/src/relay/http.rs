use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{IpAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::handlers::{dispatch_authorized_route, format_capabilities_json};
use super::pair::{constant_time_eq, is_private_lan_ip};
use crate::json_escape;

pub use super::handlers::RelayPolicy;

const MAX_HTTP_REQ_BYTES: usize = 16 * 1024;
const MAX_CONCURRENT_CLIENTS: usize = 16;
const TOTAL_READ_DEADLINE: Duration = Duration::from_secs(4);
const AUTH_FAIL_WINDOW: Duration = Duration::from_secs(60);
const AUTH_FAIL_LIMIT: u32 = 20;
const AUTH_TRACKED_IPS_MAX: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HttpReadError {
    ClosedEmpty,
    TooLarge,
    Timeout,
    BadRequest,
    UnsupportedEncoding,
}

#[derive(Default)]
struct AuthRateLimiter {
    failures: HashMap<IpAddr, (u32, Instant)>,
}

impl AuthRateLimiter {
    fn is_limited(&mut self, ip: IpAddr, now: Instant) -> bool {
        self.prune(now);
        self.failures
            .get(&ip)
            .map(|&(count, start)| {
                now.saturating_duration_since(start) < AUTH_FAIL_WINDOW && count >= AUTH_FAIL_LIMIT
            })
            .unwrap_or(false)
    }

    fn record_failure(&mut self, ip: IpAddr, now: Instant) {
        self.prune(now);
        if !self.failures.contains_key(&ip) && self.failures.len() >= AUTH_TRACKED_IPS_MAX {
            if let Some(oldest) = self
                .failures
                .iter()
                .min_by_key(|(_, (_, ts))| *ts)
                .map(|(k, _)| *k)
            {
                self.failures.remove(&oldest);
            }
        }
        let entry = self.failures.entry(ip).or_insert((0, now));
        if now.saturating_duration_since(entry.1) >= AUTH_FAIL_WINDOW {
            *entry = (1, now);
        } else {
            entry.0 = entry.0.saturating_add(1);
        }
    }

    fn reset(&mut self, ip: IpAddr) {
        self.failures.remove(&ip);
    }

    fn prune(&mut self, now: Instant) {
        self.failures
            .retain(|_, (_, start)| now.saturating_duration_since(*start) < AUTH_FAIL_WINDOW);
    }
}

fn status_text(code: u16) -> &'static str {
    match code {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        408 => "Request Timeout",
        413 => "Payload Too Large",
        429 => "Too Many Requests",
        501 => "Not Implemented",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    }
}

fn parse_headers_framing(headers_raw: &str) -> Result<usize, HttpReadError> {
    let mut content_length: Option<usize> = None;
    for line in headers_raw.lines().skip(1) {
        let Some((k, v)) = line.split_once(':') else {
            continue;
        };
        let key = k.trim();
        let val = v.trim();
        if key.eq_ignore_ascii_case("transfer-encoding") {
            if val.to_ascii_lowercase().contains("chunked") {
                return Err(HttpReadError::UnsupportedEncoding);
            }
        } else if key.eq_ignore_ascii_case("content-length") {
            let parsed = val.parse::<usize>().map_err(|_| HttpReadError::BadRequest)?;
            if let Some(prev) = content_length {
                if prev != parsed {
                    return Err(HttpReadError::BadRequest);
                }
            }
            content_length = Some(parsed);
        }
    }
    Ok(content_length.unwrap_or(0))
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
    handle_http_request_with_policy(raw_req, peer_ip, expected_token, RelayPolicy::default(), dispatch)
}

/// Processes a single HTTP/1.1 request enforcing `RelayPolicy` (`--wol-only`, `--allow-power`).
pub fn handle_http_request_with_policy<F>(
    raw_req: &str,
    peer_ip: IpAddr,
    expected_token: &str,
    policy: RelayPolicy,
    dispatch: &mut F,
) -> (u16, String)
where
    F: FnMut(&[String]) -> String,
{
    if !is_private_lan_ip(peer_ip) {
        return (403, r#"{"ok":false,"error":"forbidden_non_lan_ip"}"#.to_string());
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
                r#"{{"ok":true,"service":"panedeck-peer-relay","version":{},"os":{},"capabilities":{}}}"#,
                json_escape(env!("CARGO_PKG_VERSION")),
                json_escape(std::env::consts::OS),
                format_capabilities_json(policy),
            ),
        );
    }

    if expected_token.is_empty() || !constant_time_eq(provided_token, expected_token) {
        return (401, r#"{"ok":false,"error":"unauthorized"}"#.to_string());
    }

    if policy.wol_only && !(method == "POST" && path == "/wol") {
        return (403, r#"{"ok":false,"error":"wol_only_mode"}"#.to_string());
    }

    dispatch_authorized_route(method, path, query, body, policy, dispatch)
}

fn write_http_response(stream: &mut TcpStream, status: u16, json_body: &str) {
    let resp = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json_body}",
        status_text(status),
        json_body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
}

fn read_bounded_request(stream: &mut TcpStream) -> Result<Vec<u8>, HttpReadError> {
    let mut req_buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    let mut header_end: Option<usize> = None;
    let mut target_len: Option<usize> = None;
    let deadline = Instant::now() + TOTAL_READ_DEADLINE;

    loop {
        if let Some(need) = target_len {
            if req_buf.len() >= need {
                req_buf.truncate(need);
                return Ok(req_buf);
            }
        }
        let now = Instant::now();
        if now >= deadline {
            return Err(HttpReadError::Timeout);
        }
        let remain = deadline.saturating_duration_since(now).min(Duration::from_secs(2));
        let _ = stream.set_read_timeout(Some(remain));

        match stream.read(&mut chunk) {
            Ok(0) => {
                if req_buf.is_empty() {
                    return Err(HttpReadError::ClosedEmpty);
                }
                return match target_len {
                    Some(need) if req_buf.len() >= need => {
                        req_buf.truncate(need);
                        Ok(req_buf)
                    }
                    _ => Err(HttpReadError::BadRequest),
                };
            }
            Ok(n) => {
                let next_len = req_buf.len().checked_add(n).ok_or(HttpReadError::TooLarge)?;
                if next_len > MAX_HTTP_REQ_BYTES {
                    return Err(HttpReadError::TooLarge);
                }
                req_buf.extend_from_slice(&chunk[..n]);
                if header_end.is_none() {
                    if let Some(hend) = find_header_end(&req_buf) {
                        header_end = Some(hend);
                        let headers_str = String::from_utf8_lossy(&req_buf[..hend]);
                        let content_len = parse_headers_framing(&headers_str)?;
                        let needed = hend
                            .checked_add(4)
                            .and_then(|v| v.checked_add(content_len))
                            .ok_or(HttpReadError::TooLarge)?;
                        if needed > MAX_HTTP_REQ_BYTES {
                            return Err(HttpReadError::TooLarge);
                        }
                        target_len = Some(needed);
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                return Err(HttpReadError::Timeout);
            }
            Err(_) => return Err(HttpReadError::BadRequest),
        }
    }
}

fn handle_client<F>(
    mut stream: TcpStream,
    expected_token: &str,
    policy: RelayPolicy,
    dispatch: &Arc<Mutex<F>>,
    limiter: &Arc<Mutex<AuthRateLimiter>>,
) where
    F: FnMut(&[String]) -> String,
{
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let Ok(peer_addr) = stream.peer_addr() else {
        return;
    };
    let peer_ip = peer_addr.ip();
    if !is_private_lan_ip(peer_ip) {
        write_http_response(&mut stream, 403, r#"{"ok":false,"error":"forbidden_non_lan_ip"}"#);
        return;
    }
    let req_buf = match read_bounded_request(&mut stream) {
        Ok(b) => b,
        Err(HttpReadError::ClosedEmpty) => return,
        Err(HttpReadError::TooLarge) => {
            write_http_response(&mut stream, 413, r#"{"ok":false,"error":"request_too_large"}"#);
            return;
        }
        Err(HttpReadError::Timeout) => {
            write_http_response(&mut stream, 408, r#"{"ok":false,"error":"request_timeout"}"#);
            return;
        }
        Err(HttpReadError::UnsupportedEncoding) => {
            write_http_response(&mut stream, 501, r#"{"ok":false,"error":"unsupported_transfer_encoding"}"#);
            return;
        }
        Err(HttpReadError::BadRequest) => {
            write_http_response(&mut stream, 400, r#"{"ok":false,"error":"malformed_http_request"}"#);
            return;
        }
    };
    let raw_req = String::from_utf8_lossy(&req_buf);
    let (head, body) = raw_req.split_once("\r\n\r\n").unwrap_or((&raw_req, ""));
    let mut lines = head.lines();
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("/");
    let (path, query) = target.split_once('?').unwrap_or((target, ""));

    // Serve /health lock-free without contending on DDC/WoL mutex
    if method == "GET" && path == "/health" {
        let body = format!(
            r#"{{"ok":true,"service":"panedeck-peer-relay","version":{},"os":{},"capabilities":{}}}"#,
            json_escape(env!("CARGO_PKG_VERSION")),
            json_escape(std::env::consts::OS),
            format_capabilities_json(policy),
        );
        write_http_response(&mut stream, 200, &body);
        return;
    }

    let now = Instant::now();
    {
        let mut rl = limiter.lock().unwrap_or_else(|e| e.into_inner());
        if rl.is_limited(peer_ip, now) {
            write_http_response(&mut stream, 429, r#"{"ok":false,"error":"rate_limited"}"#);
            return;
        }
    }

    let mut provided_token = "";
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("x-relay-token") {
                provided_token = v.trim();
            }
        }
    }
    if expected_token.is_empty() || !constant_time_eq(provided_token, expected_token) {
        let mut rl = limiter.lock().unwrap_or_else(|e| e.into_inner());
        rl.record_failure(peer_ip, now);
        write_http_response(&mut stream, 401, r#"{"ok":false,"error":"unauthorized"}"#);
        return;
    }
    {
        let mut rl = limiter.lock().unwrap_or_else(|e| e.into_inner());
        rl.reset(peer_ip);
    }

    if policy.wol_only && !(method == "POST" && path == "/wol") {
        write_http_response(&mut stream, 403, r#"{"ok":false,"error":"wol_only_mode"}"#);
        return;
    }

    let (status, json_body) = {
        let mut guard = dispatch.lock().unwrap_or_else(|e| e.into_inner());
        dispatch_authorized_route(method, path, query, body, policy, &mut *guard)
    };
    write_http_response(&mut stream, status, &json_body);
}

struct ActiveSlot(Arc<AtomicUsize>);
impl Drop for ActiveSlot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

pub fn serve_http<F>(bind_addr: &str, port: u16, token: String, dispatch: F) -> i32
where
    F: FnMut(&[String]) -> String + Send + 'static,
{
    serve_http_with_policy(bind_addr, port, token, RelayPolicy::default(), dispatch)
}

pub fn serve_http_with_policy<F>(
    bind_addr: &str,
    port: u16,
    token: String,
    policy: RelayPolicy,
    dispatch: F,
) -> i32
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
    let limiter = Arc::new(Mutex::new(AuthRateLimiter::default()));
    let active = Arc::new(AtomicUsize::new(0));
    let token_arc = Arc::new(token);

    for mut stream in listener.incoming().flatten() {
        let prev = active.fetch_add(1, Ordering::SeqCst);
        if prev >= MAX_CONCURRENT_CLIENTS {
            active.fetch_sub(1, Ordering::SeqCst);
            let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
            write_http_response(&mut stream, 503, r#"{"ok":false,"error":"relay_busy"}"#);
            continue;
        }
        let slot = ActiveSlot(Arc::clone(&active));
        let disp = Arc::clone(&shared);
        let lim = Arc::clone(&limiter);
        let tok = Arc::clone(&token_arc);
        std::thread::spawn(move || {
            let _slot = slot;
            handle_client(stream, &tok, policy, &disp, &lim);
        });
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

        assert_eq!(
            handle_http_request("GET /health HTTP/1.1\r\n\r\n", IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8)), "tok", &mut dummy_dispatch).0,
            403
        );
        let (st_health, health_body) = handle_http_request("GET /health HTTP/1.1\r\n\r\n", lan_ip, "tok", &mut dummy_dispatch);
        assert_eq!(st_health, 200);
        assert!(health_body.contains(r#""vcp","vcp-batch","displays","wol","remote-health""#));
        assert!(!health_body.contains("\"power\""));
        assert!(!health_body.contains("macAddresses"));

        assert_eq!(handle_http_request("GET /vcp?code=0x10 HTTP/1.1\r\nX-Relay-Token: \r\n\r\n", lan_ip, "", &mut dummy_dispatch).0, 401);
        assert_eq!(handle_http_request("GET /vcp?code=0x10 HTTP/1.1\r\nX-Relay-Token: wrong\r\n\r\n", lan_ip, "tok", &mut dummy_dispatch).0, 401);

        let (st_blk, blk_body) = handle_http_request("POST /vcp HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n{\"code\":\"0x04\",\"value\":1}", lan_ip, "tok", &mut dummy_dispatch);
        assert_eq!(st_blk, 403);
        assert!(blk_body.contains("blocked_factory_reset_vcp"));

        let (st_batch, batch_body) = handle_http_request("GET /vcp/batch?codes=0x10%2C0x60 HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n", lan_ip, "tok", &mut dummy_dispatch);
        assert_eq!(st_batch, 200);
        assert!(batch_body.contains("\"0x10\":") && batch_body.contains("\"0x60\":"));

        for stub_req in ["GET /usb HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n", "POST /kvm/start HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n", "POST /audio/stop HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n"] {
            let (st_stub, stub_body) = handle_http_request(stub_req, lan_ip, "tok", &mut dummy_dispatch);
            assert_eq!(st_stub, 501);
            assert!(stub_body.contains("not_implemented_in_rust_relay"));
        }

        let (st_ok, ok_body) = handle_http_request("POST /vcp HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n{\"code\":\"0x10\",\"value\":75}", lan_ip, "tok", &mut dummy_dispatch);
        assert_eq!(st_ok, 200);
        assert!(ok_body.contains("\"ok\":true"));
    }

    #[test]
    fn relay_http_enforces_wol_policy_and_power_opt_in() {
        let mut dummy_dispatch = |args: &[String]| format!(r#"{{"ok":true,"args":{:?}}}"#, args);
        let lan_ip = IpAddr::V4(Ipv4Addr::new(192, 168, 50, 10));

        let (st_wol_ok, wol_body) = handle_http_request(
            "POST /wol HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n{\"mac\":\"02:11:22:33:44:55\",\"broadcast\":\"192.168.50.255\",\"port\":9,\"burst\":2}",
            lan_ip,
            "tok",
            &mut dummy_dispatch,
        );
        assert_eq!(st_wol_ok, 200);
        assert!(wol_body.contains("192.168.50.255"));
        assert_eq!(handle_http_request("POST /wol HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n{\"mac\":\"02:11:22:33:44:55\",\"broadcast\":\"8.8.8.8\"}", lan_ip, "tok", &mut dummy_dispatch).0, 400);
        assert_eq!(handle_http_request("POST /wol HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n{\"mac\":\"02:11:22:33:44:55\",\"port\":53}", lan_ip, "tok", &mut dummy_dispatch).0, 400);

        let (st_pwr_off, pwr_off_body) = handle_http_request("POST /power HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n{\"action\":\"lock\"}", lan_ip, "tok", &mut dummy_dispatch);
        assert_eq!(st_pwr_off, 403);
        assert!(pwr_off_body.contains("power_disabled"));

        let allow_pol = RelayPolicy { wol_only: false, allow_power: true };
        let (st_pwr_on, pwr_on_body) = handle_http_request_with_policy("POST /power HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n{\"action\":\"sleep\",\"delaySec\":2}", lan_ip, "tok", allow_pol, &mut dummy_dispatch);
        assert_eq!(st_pwr_on, 200);
        assert!(pwr_on_body.contains("\"scheduled\":true"));

        let wol_only_pol = RelayPolicy { wol_only: true, allow_power: false };
        let (st_wo_vcp, wo_body) = handle_http_request_with_policy("GET /vcp?code=0x10 HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n", lan_ip, "tok", wol_only_pol, &mut dummy_dispatch);
        assert_eq!(st_wo_vcp, 403);
        assert!(wo_body.contains("wol_only_mode"));
        assert_eq!(handle_http_request_with_policy("POST /wol HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n{\"mac\":\"02:11:22:33:44:55\"}", lan_ip, "tok", wol_only_pol, &mut dummy_dispatch).0, 200);
        // Optional null fields & serviceIndex forwarding
        let (st_null_wol, _) = handle_http_request("POST /wol HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n{\"mac\":\"02:11:22:33:44:55\",\"broadcast\":null,\"port\":null}", lan_ip, "tok", &mut dummy_dispatch);
        assert_eq!(st_null_wol, 200);
        let (st_svc, svc_body) = handle_http_request("POST /vcp HTTP/1.1\r\nX-Relay-Token: tok\r\n\r\n{\"code\":\"0x10\",\"value\":80,\"serviceIndex\":2}", lan_ip, "tok", &mut dummy_dispatch);
        assert_eq!(st_svc, 200);
        assert!(svc_body.contains("--service") && svc_body.contains("\"2\""), "{svc_body}");
    }

    #[test]
    fn framing_rejects_overflow_duplicate_cl_and_chunked_and_rate_limiter_triggers() {
        assert_eq!(
            parse_headers_framing("POST /vcp HTTP/1.1\r\nTransfer-Encoding: chunked"),
            Err(HttpReadError::UnsupportedEncoding)
        );
        assert_eq!(
            parse_headers_framing("POST /vcp HTTP/1.1\r\nContent-Length: 10\r\nContent-Length: 20"),
            Err(HttpReadError::BadRequest)
        );
        let huge = parse_headers_framing("POST /vcp HTTP/1.1\r\nContent-Length: 18446744073709551615").unwrap();
        assert!(100usize.checked_add(4).and_then(|v| v.checked_add(huge)).is_none());

        let mut rl = AuthRateLimiter::default();
        let ip = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 5));
        let now = Instant::now();
        for _ in 0..AUTH_FAIL_LIMIT {
            assert!(!rl.is_limited(ip, now));
            rl.record_failure(ip, now);
        }
        assert!(rl.is_limited(ip, now));
        rl.reset(ip);
        assert!(!rl.is_limited(ip, now));
    }
}
