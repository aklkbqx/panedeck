use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedHttpUrl {
    pub host: String,
    pub port: u16,
    pub base_path: String,
    pub is_ipv6: bool,
}

impl ParsedHttpUrl {
    pub fn host_header(&self) -> String {
        if self.is_ipv6 {
            if self.port == 80 {
                format!("[{}]", self.host)
            } else {
                format!("[{}]:{}", self.host, self.port)
            }
        } else if self.port == 80 {
            self.host.clone()
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }

    pub fn request_target(&self, path: &str) -> String {
        let clean = if path.starts_with('/') {
            path.to_string()
        } else {
            format!("/{path}")
        };
        if self.base_path.is_empty() || self.base_path == "/" {
            clean
        } else {
            format!("{}{}", self.base_path.trim_end_matches('/'), clean)
        }
    }
}

pub fn parse_http_url(raw: &str) -> Result<ParsedHttpUrl, String> {
    let trimmed = raw.trim();
    if trimmed.starts_with("https://") {
        return Err(
            "Direct CLI supports http:// loopback/LAN daemon endpoints (default http://127.0.0.1:3190)."
                .to_string(),
        );
    }
    let rest = trimmed
        .strip_prefix("http://")
        .ok_or_else(|| format!("invalid_http_url: {trimmed}"))?;
    let (authority, path_part) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if authority.is_empty() {
        return Err("missing_host_in_url".to_string());
    }
    let (host, port, is_ipv6) = if let Some(after_lb) = authority.strip_prefix('[') {
        let rb = after_lb
            .find(']')
            .ok_or_else(|| "unclosed_ipv6_host".to_string())?;
        let ipv6 = &after_lb[..rb];
        let rem = &after_lb[rb + 1..];
        let port = if let Some(p_str) = rem.strip_prefix(':') {
            p_str
                .parse::<u16>()
                .map_err(|_| "invalid_port".to_string())?
        } else if rem.is_empty() {
            80
        } else {
            return Err("invalid_ipv6_authority".to_string());
        };
        (ipv6.to_string(), port, true)
    } else if let Some((h, p_str)) = authority.rsplit_once(':') {
        let port = p_str
            .parse::<u16>()
            .map_err(|_| "invalid_port".to_string())?;
        (h.to_string(), port, false)
    } else {
        (authority.to_string(), 80, false)
    };
    if host.is_empty() {
        return Err("empty_host".to_string());
    }
    Ok(ParsedHttpUrl {
        host,
        port,
        base_path: path_part.trim_end_matches('/').to_string(),
        is_ipv6,
    })
}

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub body: String,
}

fn connect_with_timeout(parsed: &ParsedHttpUrl, timeout: Duration) -> Result<TcpStream, String> {
    let addrs = (parsed.host.as_str(), parsed.port)
        .to_socket_addrs()
        .map_err(|e| format!("resolve_failed: {e}"))?;
    let mut last_err = "no_resolved_address".to_string();
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, timeout) {
            Ok(stream) => return Ok(stream),
            Err(e) => last_err = e.to_string(),
        }
    }
    Err(format!("connect_failed: {last_err}"))
}

fn find_header_end(buf: &[u8]) -> Option<(usize, usize)> {
    for i in 0..buf.len() {
        if i + 4 <= buf.len() && &buf[i..i + 4] == b"\r\n\r\n" {
            return Some((i, 4));
        }
        if i + 2 <= buf.len() && &buf[i..i + 2] == b"\n\n" {
            return Some((i, 2));
        }
    }
    None
}

#[derive(Debug, Default)]
struct ResponseHeaders {
    status: u16,
    chunked: bool,
    content_length: Option<usize>,
}

fn parse_response_headers(head: &str) -> Result<ResponseHeaders, String> {
    let mut lines = head.lines();
    let status_line = lines.next().unwrap_or("");
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| format!("malformed_http_status: {status_line}"))?;
    let mut out = ResponseHeaders {
        status,
        ..Default::default()
    };
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if key == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked") {
                out.chunked = true;
            } else if key == "content-length" {
                if let Ok(len) = val.parse::<usize>() {
                    out.content_length = Some(len);
                }
            }
        }
    }
    Ok(out)
}

pub fn decode_chunked(raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    loop {
        if pos >= raw.len() {
            break;
        }
        let line_end = raw[pos..]
            .windows(2)
            .position(|w| w == b"\r\n")
            .map(|rel| (pos + rel, 2))
            .or_else(|| {
                raw[pos..]
                    .iter()
                    .position(|&b| b == b'\n')
                    .map(|rel| (pos + rel, 1))
            })
            .ok_or_else(|| "truncated_chunk_size".to_string())?;
        let size_line = String::from_utf8_lossy(&raw[pos..line_end.0]);
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let size =
            usize::from_str_radix(size_hex, 16).map_err(|_| "invalid_chunk_size".to_string())?;
        pos = line_end.0 + line_end.1;
        if size == 0 {
            break;
        }
        if pos + size > raw.len() {
            return Err("truncated_chunk_payload".to_string());
        }
        out.extend_from_slice(&raw[pos..pos + size]);
        pos += size;
        if pos + 2 <= raw.len() && &raw[pos..pos + 2] == b"\r\n" {
            pos += 2;
        } else if pos < raw.len() && raw[pos] == b'\n' {
            pos += 1;
        }
    }
    Ok(out)
}

pub fn request_json(
    method: &str,
    base_url: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&str>,
    timeout: Duration,
) -> Result<HttpResponse, String> {
    let parsed = parse_http_url(base_url)?;
    let mut stream = connect_with_timeout(&parsed, timeout)?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let target = parsed.request_target(path);
    let body_str = body.unwrap_or("");
    let mut req = format!(
        "{method} {target} HTTP/1.1\r\nHost: {}\r\nUser-Agent: panedeck-cli/{}\r\nAccept: application/json\r\nConnection: close\r\n",
        parsed.host_header(),
        env!("CARGO_PKG_VERSION")
    );
    if let Some(tok) = token.filter(|t| !t.trim().is_empty()) {
        req.push_str(&format!("Authorization: Bearer {}\r\n", tok.trim()));
    }
    if body.is_some() {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", body_str.len()));
    }
    req.push_str("\r\n");
    if body.is_some() {
        req.push_str(body_str);
    }

    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("write_failed: {e}"))?;

    let mut buf = Vec::with_capacity(8192);
    let mut chunk = [0u8; 4096];
    let mut header_split: Option<(usize, usize, ResponseHeaders)> = None;

    loop {
        if let Some((hend, sep_len, ref hdrs)) = header_split {
            let body_len = buf.len().saturating_sub(hend + sep_len);
            if let Some(expected) = hdrs.content_length {
                if body_len >= expected {
                    break;
                }
            }
            if hdrs.chunked
                && buf[hend + sep_len..]
                    .windows(5)
                    .any(|w| w == b"0\r\n\r\n")
            {
                break;
            }
        }
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if header_split.is_none() {
                    if let Some((hend, sep_len)) = find_header_end(&buf) {
                        let head_str = String::from_utf8_lossy(&buf[..hend]).to_string();
                        let hdrs = parse_response_headers(&head_str)?;
                        header_split = Some((hend, sep_len, hdrs));
                    }
                }
            }
            Err(ref e)
                if header_split.is_some()
                    && (e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::TimedOut) =>
            {
                break;
            }
            Err(e) => return Err(format!("read_failed: {e}")),
        }
    }

    let (hend, sep_len, hdrs) =
        header_split.ok_or_else(|| "empty_or_incomplete_http_response".to_string())?;
    let raw_body = &buf[hend + sep_len..];
    let body_bytes = if hdrs.chunked {
        decode_chunked(raw_body)?
    } else if let Some(len) = hdrs.content_length {
        raw_body[..raw_body.len().min(len)].to_vec()
    } else {
        raw_body.to_vec()
    };

    Ok(HttpResponse {
        status: hdrs.status,
        body: String::from_utf8_lossy(&body_bytes).to_string(),
    })
}

pub fn get_json(
    base_url: &str,
    path: &str,
    token: Option<&str>,
    timeout: Duration,
) -> Result<HttpResponse, String> {
    request_json("GET", base_url, path, token, None, timeout)
}

pub fn post_json(
    base_url: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&str>,
    timeout: Duration,
) -> Result<HttpResponse, String> {
    request_json("POST", base_url, path, token, body, timeout)
}

pub fn put_json(
    base_url: &str,
    path: &str,
    token: Option<&str>,
    body: &str,
    timeout: Duration,
) -> Result<HttpResponse, String> {
    request_json("PUT", base_url, path, token, Some(body), timeout)
}

pub fn delete_json(
    base_url: &str,
    path: &str,
    token: Option<&str>,
    timeout: Duration,
) -> Result<HttpResponse, String> {
    request_json("DELETE", base_url, path, token, None, timeout)
}

#[derive(Debug, Clone)]
pub enum SseMessage {
    Connected,
    Event { event: String, data: String },
    Disconnected,
}

/// Incrementally reads lines from either a raw SSE TCP stream or a Transfer-Encoding: chunked stream.
struct SseLineReader<R: Read> {
    reader: BufReader<R>,
    chunked: bool,
    chunk_remaining: usize,
    chunk_eof: bool,
    raw_buf: Vec<u8>,
}

impl<R: Read> SseLineReader<R> {
    fn new(reader: BufReader<R>, chunked: bool) -> Self {
        Self {
            reader,
            chunked,
            chunk_remaining: 0,
            chunk_eof: false,
            raw_buf: Vec::new(),
        }
    }

    fn next_line(&mut self, stop: &AtomicBool) -> Result<Option<String>, String> {
        if !self.chunked {
            loop {
                if stop.load(Ordering::Relaxed) {
                    return Ok(None);
                }
                let mut line = String::new();
                match self.reader.read_line(&mut line) {
                    Ok(0) => return Ok(None),
                    Ok(_) => return Ok(Some(line.trim_end_matches(&['\r', '\n'][..]).to_string())),
                    Err(ref e)
                        if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::TimedOut =>
                    {
                        continue;
                    }
                    Err(e) => return Err(e.to_string()),
                }
            }
        }

        loop {
            if let Some(pos) = self.raw_buf.iter().position(|&b| b == b'\n') {
                let slice: Vec<u8> = self.raw_buf.drain(..=pos).collect();
                let s = String::from_utf8_lossy(&slice);
                return Ok(Some(s.trim_end_matches(&['\r', '\n'][..]).to_string()));
            }
            if stop.load(Ordering::Relaxed) || self.chunk_eof {
                if self.raw_buf.is_empty() {
                    return Ok(None);
                }
                let rest = std::mem::take(&mut self.raw_buf);
                let s = String::from_utf8_lossy(&rest);
                return Ok(Some(s.trim_end_matches(&['\r', '\n'][..]).to_string()));
            }
            if self.chunk_remaining == 0 {
                let size_line = loop {
                    if stop.load(Ordering::Relaxed) {
                        return Ok(None);
                    }
                    let mut s = String::new();
                    match self.reader.read_line(&mut s) {
                        Ok(0) => return Ok(None),
                        Ok(_) => break s,
                        Err(ref e)
                            if e.kind() == ErrorKind::WouldBlock
                                || e.kind() == ErrorKind::TimedOut =>
                        {
                            continue;
                        }
                        Err(e) => return Err(e.to_string()),
                    }
                };
                let trimmed = size_line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let hex_part = trimmed.split(';').next().unwrap_or("").trim();
                let sz = usize::from_str_radix(hex_part, 16)
                    .map_err(|_| format!("invalid_sse_chunk_size: {hex_part}"))?;
                if sz == 0 {
                    self.chunk_eof = true;
                    continue;
                }
                self.chunk_remaining = sz;
            }
            let to_read = self.chunk_remaining.min(4096);
            let mut tmp = vec![0u8; to_read];
            match self.reader.read(&mut tmp) {
                Ok(0) => {
                    self.chunk_eof = true;
                }
                Ok(n) => {
                    self.raw_buf.extend_from_slice(&tmp[..n]);
                    self.chunk_remaining -= n;
                    if self.chunk_remaining == 0 {
                        // Consume trailing CRLF after each chunk
                        let mut crlf = [0u8; 2];
                        let _ = self.reader.read_exact(&mut crlf);
                    }
                }
                Err(ref e)
                    if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::TimedOut =>
                {
                    continue;
                }
                Err(e) => return Err(e.to_string()),
            }
        }
    }
}

pub fn spawn_sse_listener(
    base_url: String,
    token: Option<String>,
    stop_flag: Arc<AtomicBool>,
) -> Receiver<SseMessage> {
    let (tx, rx) = mpsc::channel();
    thread::Builder::new()
        .name("panedeck-sse".to_string())
        .spawn(move || {
            let mut backoff_ms = 1000u64;
            while !stop_flag.load(Ordering::Relaxed) {
                match run_sse_once(&base_url, token.as_deref(), &stop_flag, &tx) {
                    Ok(()) => {
                        backoff_ms = 1000;
                    }
                    Err(_reason) => {
                        let _ = tx.send(SseMessage::Disconnected);
                    }
                }
                let mut waited = 0u64;
                while waited < backoff_ms && !stop_flag.load(Ordering::Relaxed) {
                    thread::sleep(Duration::from_millis(100));
                    waited += 100;
                }
                backoff_ms = (backoff_ms + 1000).min(3000);
            }
        })
        .ok();
    rx
}

fn run_sse_once(
    base_url: &str,
    token: Option<&str>,
    stop_flag: &AtomicBool,
    tx: &mpsc::Sender<SseMessage>,
) -> Result<(), String> {
    let parsed = parse_http_url(base_url)?;
    let mut stream = connect_with_timeout(&parsed, Duration::from_secs(2))?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let target = parsed.request_target("/api/events");
    let mut req = format!(
        "GET {target} HTTP/1.1\r\nHost: {}\r\nUser-Agent: panedeck-cli/{}\r\nAccept: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n",
        parsed.host_header(),
        env!("CARGO_PKG_VERSION")
    );
    if let Some(tok) = token.filter(|t| !t.trim().is_empty()) {
        req.push_str(&format!("Authorization: Bearer {}\r\n", tok.trim()));
    }
    req.push_str("\r\n");
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("sse_write_failed: {e}"))?;

    let mut reader = BufReader::new(stream);
    let mut header_raw = String::new();
    loop {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => return Err("sse_eof_before_headers".to_string()),
            Ok(_) => {
                if line == "\r\n" || line == "\n" {
                    break;
                }
                header_raw.push_str(&line);
            }
            Err(ref e)
                if (e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::TimedOut)
                    && !stop_flag.load(Ordering::Relaxed) =>
            {
                continue;
            }
            Err(e) => return Err(format!("sse_header_read_failed: {e}")),
        }
    }

    let hdrs = parse_response_headers(&header_raw)?;
    if hdrs.status != 200 {
        return Err(format!("sse_http_{}", hdrs.status));
    }
    let _ = tx.send(SseMessage::Connected);

    let mut line_reader = SseLineReader::new(reader, hdrs.chunked);
    let mut cur_event = String::from("message");
    let mut cur_data: Vec<String> = Vec::new();

    while let Some(line) = line_reader.next_line(stop_flag)? {
        if line.is_empty() {
            if !cur_data.is_empty() {
                let payload = cur_data.join("\n");
                let _ = tx.send(SseMessage::Event {
                    event: cur_event.clone(),
                    data: payload,
                });
                cur_event = String::from("message");
                cur_data.clear();
            }
            continue;
        }
        if line.starts_with(':') {
            continue;
        }
        if let Some(ev) = line.strip_prefix("event:") {
            cur_event = ev.trim().to_string();
        } else if let Some(dat) = line.strip_prefix("data:") {
            cur_data.push(dat.trim_start().to_string());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn parses_urls_and_rejects_https() {
        let p = parse_http_url("http://127.0.0.1:3190/").unwrap();
        assert_eq!(p.host, "127.0.0.1");
        assert_eq!(p.port, 3190);
        assert_eq!(p.request_target("/api/state"), "/api/state");

        let v6 = parse_http_url("http://[::1]:3190/sub").unwrap();
        assert_eq!(v6.host, "::1");
        assert_eq!(v6.port, 3190);
        assert!(v6.is_ipv6);
        assert_eq!(v6.host_header(), "[::1]:3190");
        assert_eq!(v6.request_target("/api/health"), "/sub/api/health");

        assert!(parse_http_url("https://panedeck.example.com").is_err());
    }

    #[test]
    fn handles_content_length_chunked_and_bearer_auth() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            for (i, mut stream) in listener.incoming().flatten().take(2).enumerate() {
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
                } else {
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
                let payload = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n: keepalive\n\nevent: state_changed\ndata: {\"reason\":\"mode_switch\"}\n\n";
                let _ = stream.write_all(payload.as_bytes());
                thread::sleep(Duration::from_millis(200));
            }
        });

        let stop = Arc::new(AtomicBool::new(false));
        let rx = spawn_sse_listener(format!("http://127.0.0.1:{port}"), None, stop.clone());
        let first = rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(matches!(first, SseMessage::Connected));
        let second = rx.recv_timeout(Duration::from_secs(2)).unwrap();
        match second {
            SseMessage::Event { event, data } => {
                assert_eq!(event, "state_changed");
                assert!(data.contains("mode_switch"));
            }
            other => panic!("unexpected SSE message: {other:?}"),
        }
        stop.store(true, Ordering::Relaxed);
        let _ = handle.join();
    }
}
