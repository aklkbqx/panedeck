use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::process::Child;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvError, TryRecvError};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::curl::kill_child_slot;
use super::{
    connect_with_timeout_cancellable, is_private_or_loopback_host, parse_http_url,
    parse_response_headers, validate_header_token, validate_request_path, MAX_HTTP_HEADER_BYTES,
    MAX_SSE_BUFFER_BYTES,
};

const SSE_HEADER_TIMEOUT_SECS: u64 = 3;
const SSE_IDLE_TIMEOUT_SECS: u64 = 65;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SseMessage {
    Connected,
    Event { event: String, data: String },
    Disconnected,
    FatalError(String),
}

/// Owned SSE listener handle that kills any active `curl` child immediately on `stop()`/`Drop`.
pub struct SseSubscription {
    rx: Receiver<SseMessage>,
    stop_flag: Arc<AtomicBool>,
    active_child: Arc<Mutex<Option<Child>>>,
    handle: Option<JoinHandle<()>>,
}

impl SseSubscription {
    pub fn try_recv(&self) -> Result<SseMessage, TryRecvError> {
        self.rx.try_recv()
    }

    pub fn recv(&self) -> Result<SseMessage, RecvError> {
        self.rx.recv()
    }

    #[cfg(test)]
    pub fn recv_timeout(
        &self,
        timeout: Duration,
    ) -> Result<SseMessage, std::sync::mpsc::RecvTimeoutError> {
        self.rx.recv_timeout(timeout)
    }

    pub fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
        kill_child_slot(&self.active_child);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }

    /// Signals stop and waits up to `max_wait` for the SSE thread before detaching so TUI exit
    /// never blocks for an unresponsive `connect_timeout` or DNS lookup.
    pub fn stop_bounded(&mut self, max_wait: Duration) {
        self.stop_flag.store(true, Ordering::Relaxed);
        kill_child_slot(&self.active_child);
        let Some(h) = self.handle.take() else {
            return;
        };
        let deadline = Instant::now() + max_wait;
        while !h.is_finished() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        if h.is_finished() {
            let _ = h.join();
        }
    }
}

impl Drop for SseSubscription {
    fn drop(&mut self) {
        self.stop();
    }
}

fn read_bounded_line<R: Read>(
    reader: &mut BufReader<R>,
    stop: &AtomicBool,
    max_len: usize,
    idle_limit: Duration,
    hard_deadline: Option<Instant>,
) -> Result<Option<String>, String> {
    let mut bytes = Vec::new();
    let mut last_activity = Instant::now();
    loop {
        if stop.load(Ordering::Relaxed) {
            return Ok(None);
        }
        if let Some(dl) = hard_deadline {
            if Instant::now() >= dl {
                return Err("sse_header_timeout".to_string());
            }
        }
        if last_activity.elapsed() >= idle_limit {
            return Err("sse_idle_timeout".to_string());
        }
        match reader.fill_buf() {
            Ok([]) => {
                if bytes.is_empty() {
                    return Ok(None);
                }
                return Ok(Some(
                    String::from_utf8_lossy(&bytes)
                        .trim_end_matches(&['\r', '\n'][..])
                        .to_string(),
                ));
            }
            Ok(avail) => {
                last_activity = Instant::now();
                if let Some(nl) = avail.iter().position(|&b| b == b'\n') {
                    let take = nl + 1;
                    if bytes.len() + take > max_len {
                        return Err("sse_line_too_large".to_string());
                    }
                    bytes.extend_from_slice(&avail[..take]);
                    reader.consume(take);
                    return Ok(Some(
                        String::from_utf8_lossy(&bytes)
                            .trim_end_matches(&['\r', '\n'][..])
                            .to_string(),
                    ));
                }
                let n = avail.len();
                if bytes.len() + n > max_len {
                    return Err("sse_line_too_large".to_string());
                }
                bytes.extend_from_slice(avail);
                reader.consume(n);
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

/// Incrementally reads lines from either a raw SSE TCP stream or a chunked stream with timeout-safe CRLF handling.
struct SseLineReader<R: Read> {
    reader: BufReader<R>,
    chunked: bool,
    chunk_remaining: usize,
    expect_chunk_eol: bool,
    chunk_eof: bool,
    raw_buf: Vec<u8>,
}

impl<R: Read> SseLineReader<R> {
    fn new(reader: BufReader<R>, chunked: bool) -> Self {
        Self {
            reader,
            chunked,
            chunk_remaining: 0,
            expect_chunk_eol: false,
            chunk_eof: false,
            raw_buf: Vec::new(),
        }
    }

    fn pop_buffered_line(&mut self) -> Option<String> {
        let pos = self.raw_buf.iter().position(|&b| b == b'\n')?;
        let slice: Vec<u8> = self.raw_buf.drain(..=pos).collect();
        let s = String::from_utf8_lossy(&slice);
        Some(s.trim_end_matches(&['\r', '\n'][..]).to_string())
    }

    fn drain_remaining_line(&mut self) -> Option<String> {
        if self.raw_buf.is_empty() {
            return None;
        }
        let rest = std::mem::take(&mut self.raw_buf);
        let s = String::from_utf8_lossy(&rest);
        Some(s.trim_end_matches(&['\r', '\n'][..]).to_string())
    }

    fn ensure_chunk_ready(
        &mut self,
        stop: &AtomicBool,
        idle_limit: Duration,
        last_activity: &mut Instant,
    ) -> Result<bool, String> {
        if self.expect_chunk_eol {
            match read_bounded_line(&mut self.reader, stop, 64, idle_limit, None)? {
                Some(line) if line.is_empty() => {
                    self.expect_chunk_eol = false;
                    *last_activity = Instant::now();
                }
                Some(_) => return Err("malformed_sse_chunk_eol".to_string()),
                None => return Ok(false),
            }
        }
        while self.chunk_remaining == 0 {
            let Some(size_line) =
                read_bounded_line(&mut self.reader, stop, 1024, idle_limit, None)?
            else {
                return Ok(false);
            };
            *last_activity = Instant::now();
            let trimmed = size_line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let hex_part = trimmed.split(';').next().unwrap_or("").trim();
            let sz = usize::from_str_radix(hex_part, 16)
                .map_err(|_| format!("invalid_sse_chunk_size: {hex_part}"))?;
            if sz == 0 {
                self.chunk_eof = true;
                return Ok(false);
            }
            self.chunk_remaining = sz;
        }
        Ok(true)
    }

    fn next_line(&mut self, stop: &AtomicBool) -> Result<Option<String>, String> {
        let idle_limit = Duration::from_secs(SSE_IDLE_TIMEOUT_SECS);
        if !self.chunked {
            return read_bounded_line(
                &mut self.reader,
                stop,
                MAX_SSE_BUFFER_BYTES,
                idle_limit,
                None,
            );
        }

        let mut last_activity = Instant::now();
        loop {
            if let Some(line) = self.pop_buffered_line() {
                return Ok(Some(line));
            }
            if stop.load(Ordering::Relaxed) || self.chunk_eof {
                return Ok(self.drain_remaining_line());
            }
            if last_activity.elapsed() >= idle_limit {
                return Err("sse_idle_timeout".to_string());
            }
            if !self.ensure_chunk_ready(stop, idle_limit, &mut last_activity)? {
                if self.chunk_eof {
                    continue;
                }
                return Ok(self.drain_remaining_line());
            }
            let to_read = self.chunk_remaining.min(4096);
            let mut tmp = vec![0u8; to_read];
            match self.reader.read(&mut tmp) {
                Ok(0) => self.chunk_eof = true,
                Ok(n) => {
                    last_activity = Instant::now();
                    if self.raw_buf.len() + n > MAX_SSE_BUFFER_BYTES {
                        return Err("sse_buffer_overflow".to_string());
                    }
                    self.raw_buf.extend_from_slice(&tmp[..n]);
                    self.chunk_remaining -= n;
                    if self.chunk_remaining == 0 {
                        self.expect_chunk_eol = true;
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

pub fn is_terminal_sse_error(err: &str) -> bool {
    if let Some(code_str) = err.strip_prefix("sse_http_") {
        if let Ok(code) = code_str.parse::<u16>() {
            return (400..=499).contains(&code) && !matches!(code, 408 | 429);
        }
    }
    matches!(
        err,
        "refused_plaintext_bearer_on_public_http"
            | "invalid_http_path_characters"
            | "invalid_bearer_token_characters"
            | "empty_bearer_token"
            | "empty_http_url"
            | "invalid_http_url_characters"
            | "base_url_must_not_contain_query_or_fragment"
            | "missing_host_in_url"
            | "url_userinfo_not_allowed"
            | "unclosed_ipv6_host"
            | "invalid_port"
            | "invalid_host"
            | "invalid_ipv6_authority"
            | "invalid_ca_cert_path"
    ) || err.starts_with("invalid_http_url:")
}

pub(crate) struct SseParserState {
    cur_event: String,
    cur_data: Vec<String>,
    cur_data_bytes: usize,
}

impl SseParserState {
    pub(crate) fn new() -> Self {
        Self {
            cur_event: String::from("message"),
            cur_data: Vec::new(),
            cur_data_bytes: 0,
        }
    }

    pub(crate) fn push_line(
        &mut self,
        line: &str,
        tx: &mpsc::Sender<SseMessage>,
    ) -> Result<(), String> {
        if line.is_empty() {
            if !self.cur_data.is_empty() {
                let payload = self.cur_data.join("\n");
                let _ = tx.send(SseMessage::Event {
                    event: self.cur_event.clone(),
                    data: payload,
                });
                self.cur_data.clear();
                self.cur_data_bytes = 0;
            }
            // WHATWG SSE: always reset event type on blank line, even when data buffer is empty.
            self.cur_event = String::from("message");
            return Ok(());
        }
        if line.starts_with(':') {
            return Ok(());
        }
        if let Some(ev) = line.strip_prefix("event:") {
            self.cur_event = ev.trim().to_string();
        } else if let Some(dat) = line.strip_prefix("data:") {
            // WHATWG SSE: remove at most one single leading U+0020 SPACE after ':'.
            let trimmed = dat.strip_prefix(' ').unwrap_or(dat);
            self.cur_data_bytes += trimmed.len() + 1;
            if self.cur_data_bytes > MAX_SSE_BUFFER_BYTES {
                return Err("sse_event_payload_too_large".to_string());
            }
            self.cur_data.push(trimmed.to_string());
        }
        Ok(())
    }
}

pub fn spawn_sse_listener(
    base_url: String,
    token: Option<String>,
    stop_flag: Arc<AtomicBool>,
) -> SseSubscription {
    let (tx, rx) = mpsc::channel();
    let active_child: Arc<Mutex<Option<Child>>> = Arc::new(Mutex::new(None));
    let stop_bg = stop_flag.clone();
    let child_bg = active_child.clone();
    let handle = thread::Builder::new()
        .name("panedeck-sse".to_string())
        .spawn(move || {
            let mut backoff_ms = 1000u64;
            while !stop_bg.load(Ordering::Relaxed) {
                let res = run_sse_once(&base_url, token.as_deref(), &stop_bg, &child_bg, &tx);
                if stop_bg.load(Ordering::Relaxed) {
                    break;
                }
                if let Err(ref err) = res {
                    if is_terminal_sse_error(err) {
                        let _ = tx.send(SseMessage::FatalError(err.clone()));
                        break;
                    }
                }
                let _ = tx.send(SseMessage::Disconnected);
                let healthy_duration = res
                    .ok()
                    .map(|connected_at| connected_at.elapsed() >= Duration::from_secs(10))
                    .unwrap_or(false);
                if healthy_duration {
                    backoff_ms = 1000;
                }
                let mut waited = 0u64;
                while waited < backoff_ms && !stop_bg.load(Ordering::Relaxed) {
                    thread::sleep(Duration::from_millis(50));
                    waited += 50;
                }
                if !healthy_duration {
                    backoff_ms = (backoff_ms.saturating_mul(2)).min(15_000);
                }
            }
        })
        .ok();
    SseSubscription {
        rx,
        stop_flag,
        active_child,
        handle,
    }
}

fn open_sse_stream(
    parsed: &super::ParsedHttpUrl,
    validated_token: Option<&str>,
    stop_flag: &AtomicBool,
) -> Result<(BufReader<std::net::TcpStream>, bool), String> {
    if stop_flag.load(Ordering::Relaxed) {
        return Err("sse_stopped".to_string());
    }
    let mut stream =
        connect_with_timeout_cancellable(parsed, Duration::from_secs(2), Some(stop_flag))?;
    if stop_flag.load(Ordering::Relaxed) {
        return Err("sse_stopped".to_string());
    }
    let _ = stream.set_read_timeout(Some(Duration::from_millis(100)));
    let target = parsed.request_target("/api/events");
    validate_request_path(&target)?;
    let mut req = format!(
        "GET {target} HTTP/1.1\r\nHost: {}\r\nUser-Agent: panedeck-cli/{}\r\nAccept: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n",
        parsed.host_header(),
        env!("CARGO_PKG_VERSION")
    );
    if let Some(tok) = validated_token {
        req.push_str(&format!("Authorization: Bearer {tok}\r\n"));
    }
    req.push_str("\r\n");
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("sse_write_failed: {e}"))?;

    let mut reader = BufReader::new(stream);
    let mut header_raw = String::new();
    let hdr_timeout = Duration::from_secs(SSE_HEADER_TIMEOUT_SECS);
    let hdr_deadline = Some(Instant::now() + hdr_timeout);
    loop {
        let Some(line) = read_bounded_line(
            &mut reader,
            stop_flag,
            MAX_HTTP_HEADER_BYTES,
            hdr_timeout,
            hdr_deadline,
        )?
        else {
            return Err("sse_eof_before_headers".to_string());
        };
        if line.is_empty() {
            break;
        }
        if header_raw.len() + line.len() + 1 > MAX_HTTP_HEADER_BYTES {
            return Err("sse_headers_too_large".to_string());
        }
        header_raw.push_str(&line);
        header_raw.push('\n');
    }

    let hdrs = parse_response_headers(&header_raw)?;
    if hdrs.status != 200 {
        return Err(format!("sse_http_{}", hdrs.status));
    }
    Ok((reader, hdrs.chunked))
}

fn run_sse_once(
    base_url: &str,
    token: Option<&str>,
    stop_flag: &Arc<AtomicBool>,
    active_child: &Arc<Mutex<Option<Child>>>,
    tx: &mpsc::Sender<SseMessage>,
) -> Result<Instant, String> {
    let parsed = parse_http_url(base_url)?;
    validate_request_path(&parsed.request_target("/api/events"))?;
    let validated_token = match token.filter(|t| !t.trim().is_empty()) {
        Some(raw_tok) => {
            let clean = validate_header_token(raw_tok)?;
            if !parsed.is_https && !is_private_or_loopback_host(&parsed.host) {
                return Err("refused_plaintext_bearer_on_public_http".to_string());
            }
            Some(clean)
        }
        None => None,
    };
    if parsed.is_https {
        return super::curl::run_sse_https_once(
            &parsed.full_url("/api/events"),
            validated_token,
            stop_flag,
            active_child,
            tx,
        );
    }
    let (reader, chunked) = open_sse_stream(&parsed, validated_token, stop_flag)?;
    let connected_at = Instant::now();
    let _ = tx.send(SseMessage::Connected);

    let mut line_reader = SseLineReader::new(reader, chunked);
    let mut parser = SseParserState::new();

    while let Some(line) = line_reader.next_line(stop_flag)? {
        parser.push_line(&line, tx)?;
    }
    Ok(connected_at)
}
