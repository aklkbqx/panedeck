use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use super::client::HttpResponse;
use super::sse::{SseMessage, SseParserState};
use super::{parse_response_headers, MAX_HTTP_BODY_BYTES, MAX_HTTP_HEADER_BYTES, MAX_SSE_BUFFER_BYTES};

/// RAII child reaper: ensures early `?` errors never leave zombie `curl` children.
struct ChildKillGuard(Option<Child>);

impl ChildKillGuard {
    fn new(child: Child) -> Self {
        Self(Some(child))
    }

    fn as_mut(&mut self) -> Option<&mut Child> {
        self.0.as_mut()
    }

    fn take(&mut self) -> Option<Child> {
        self.0.take()
    }
}

impl Drop for ChildKillGuard {
    fn drop(&mut self) {
        if let Some(ref mut c) = self.0 {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

/// Args passed to every HTTPS `curl` invocation (`-q` MUST be first so `~/.curlrc` is ignored).
pub const CURL_JSON_ARGS: [&str; 5] = ["-q", "--silent", "--show-error", "--config", "-"];
pub const CURL_SSE_ARGS: [&str; 7] = [
    "-q",
    "--silent",
    "--show-error",
    "--include",
    "--no-buffer",
    "--config",
    "-",
];

/// Escapes a value for curl `-K -` double-quoted config syntax (never placed on argv).
pub fn escape_curl_config_value(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\r' => out.push_str("\\r"),
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out
}

pub fn resolve_ca_cert_path() -> Result<Option<String>, String> {
    let Ok(raw) = std::env::var("PANEDECK_CA_CERT") else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.bytes().any(|b| matches!(b, b'\0' | b'\r' | b'\n')) {
        return Err("invalid_ca_cert_path".to_string());
    }
    Ok(Some(trimmed.to_string()))
}

fn append_cacert_config(cfg: &mut String, ca_cert: Option<&str>) {
    if let Some(ca) = ca_cert
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.bytes().any(|b| matches!(b, b'\0' | b'\r' | b'\n')))
    {
        cfg.push_str(&format!(
            "cacert = \"{}\"\n",
            escape_curl_config_value(ca)
        ));
    }
}

#[cfg(test)]
pub fn build_curl_json_config(
    method: &str,
    url: &str,
    token: Option<&str>,
    body: Option<&str>,
    timeout: Duration,
) -> String {
    let ca = resolve_ca_cert_path().ok().flatten();
    build_curl_json_config_with_ca(method, url, token, body, timeout, ca.as_deref())
}

pub fn build_curl_json_config_with_ca(
    method: &str,
    url: &str,
    token: Option<&str>,
    body: Option<&str>,
    timeout: Duration,
    ca_cert: Option<&str>,
) -> String {
    let secs = format!("{:.3}", (timeout.as_millis().max(100) as f64) / 1000.0);
    let mut cfg = String::with_capacity(512);
    cfg.push_str(&format!("url = \"{}\"\n", escape_curl_config_value(url)));
    cfg.push_str(&format!(
        "request = \"{}\"\n",
        escape_curl_config_value(method)
    ));
    cfg.push_str(&format!(
        "user-agent = \"panedeck-cli/{}\"\n",
        env!("CARGO_PKG_VERSION")
    ));
    cfg.push_str("header = \"Accept: application/json\"\n");
    cfg.push_str(&format!("connect-timeout = \"{secs}\"\n"));
    cfg.push_str(&format!("max-time = \"{secs}\"\n"));
    cfg.push_str("write-out = \"\\n%{http_code}\"\n");
    append_cacert_config(&mut cfg, ca_cert);
    if let Some(tok) = token {
        cfg.push_str(&format!(
            "header = \"Authorization: Bearer {}\"\n",
            escape_curl_config_value(tok)
        ));
    }
    if let Some(payload) = body {
        cfg.push_str("header = \"Content-Type: application/json\"\n");
        cfg.push_str(&format!(
            "data-raw = \"{}\"\n",
            escape_curl_config_value(payload)
        ));
    } else if matches!(method, "POST" | "PUT" | "PATCH") {
        cfg.push_str("header = \"Content-Length: 0\"\n");
    }
    cfg
}

#[cfg(test)]
pub fn build_curl_sse_config(url: &str, token: Option<&str>) -> String {
    let ca = resolve_ca_cert_path().ok().flatten();
    build_curl_sse_config_with_ca(url, token, ca.as_deref())
}

pub fn build_curl_sse_config_with_ca(
    url: &str,
    token: Option<&str>,
    ca_cert: Option<&str>,
) -> String {
    let mut cfg = String::with_capacity(384);
    cfg.push_str(&format!("url = \"{}\"\n", escape_curl_config_value(url)));
    cfg.push_str(&format!(
        "user-agent = \"panedeck-cli/{}\"\n",
        env!("CARGO_PKG_VERSION")
    ));
    cfg.push_str("header = \"Accept: text/event-stream\"\n");
    cfg.push_str("header = \"Cache-Control: no-cache\"\n");
    cfg.push_str("connect-timeout = \"3\"\n");
    // Backend sends `: keepalive` every 25s; abort stalled TLS sockets after 65s of silence.
    cfg.push_str("speed-time = \"65\"\n");
    cfg.push_str("speed-limit = \"1\"\n");
    append_cacert_config(&mut cfg, ca_cert);
    if let Some(tok) = token {
        cfg.push_str(&format!(
            "header = \"Authorization: Bearer {}\"\n",
            escape_curl_config_value(tok)
        ));
    }
    cfg
}

fn read_bounded_stream<R: Read>(mut reader: R, limit: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if out.len().saturating_add(n) > limit {
                    return Err("response_body_too_large".to_string());
                }
                out.extend_from_slice(&chunk[..n]);
            }
            Err(e) => return Err(format!("read_failed: {e}")),
        }
    }
    Ok(out)
}

fn map_curl_exit_error(code: i32, stderr_text: &str) -> String {
    let detail = stderr_text.trim();
    match code {
        28 => "read_timeout".to_string(),
        6 | 7 => {
            if detail.is_empty() {
                "connect_failed: curl_connect_error".to_string()
            } else {
                format!("connect_failed: {detail}")
            }
        }
        35 | 51 | 58 | 60 | 77 => {
            if detail.is_empty() {
                format!("tls_error: curl exit {code}")
            } else {
                format!("tls_error: {detail}")
            }
        }
        _ => {
            if detail.is_empty() {
                format!("curl_failed ({code})")
            } else {
                format!("curl_failed ({code}): {detail}")
            }
        }
    }
}

pub fn parse_curl_writeout(raw: &[u8]) -> Result<HttpResponse, String> {
    let Some(split_idx) = raw.iter().rposition(|&b| b == b'\n') else {
        return Err("empty_or_incomplete_http_response".to_string());
    };
    let status_str = String::from_utf8_lossy(&raw[split_idx + 1..]);
    let status = status_str
        .trim()
        .parse::<u16>()
        .ok()
        .filter(|&s| (100..=599).contains(&s))
        .ok_or_else(|| format!("malformed_http_status: {}", status_str.trim()))?;
    let body = String::from_utf8_lossy(&raw[..split_idx]).to_string();
    Ok(HttpResponse { status, body })
}

pub fn request_json_https(
    method: &str,
    url: &str,
    token: Option<&str>,
    body: Option<&str>,
    timeout: Duration,
) -> Result<HttpResponse, String> {
    let ca_cert = resolve_ca_cert_path()?;
    let cfg = build_curl_json_config_with_ca(method, url, token, body, timeout, ca_cert.as_deref());
    let child = Command::new("curl")
        .args(CURL_JSON_ARGS)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("curl_spawn_failed: {e}"))?;
    let mut guard = ChildKillGuard::new(child);

    if let Some(mut stdin) = guard.as_mut().and_then(|c| c.stdin.take()) {
        stdin
            .write_all(cfg.as_bytes())
            .map_err(|e| format!("curl_config_write_failed: {e}"))?;
    }

    let stdout_pipe = guard
        .as_mut()
        .and_then(|c| c.stdout.take())
        .ok_or_else(|| "curl_stdout_unavailable".to_string())?;
    let stderr_pipe = guard
        .as_mut()
        .and_then(|c| c.stderr.take())
        .ok_or_else(|| "curl_stderr_unavailable".to_string())?;

    let stderr_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stderr_pipe.take(8192).read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).to_string()
    });

    let stdout_text = match read_bounded_stream(stdout_pipe, MAX_HTTP_BODY_BYTES + 32) {
        Ok(text) => text,
        Err(err) => {
            drop(guard);
            let _ = stderr_handle.join();
            return Err(err);
        }
    };

    let mut child = guard
        .take()
        .ok_or_else(|| "curl_child_missing".to_string())?;
    let status = child
        .wait()
        .map_err(|e| format!("curl_wait_failed: {e}"))?;
    let stderr_text = stderr_handle.join().unwrap_or_default();
    if !status.success() {
        let code = status.code().unwrap_or(-1);
        return Err(map_curl_exit_error(code, &stderr_text));
    }

    parse_curl_writeout(&stdout_text)
}

fn spawn_stop_reaper(
    child_slot: Arc<Mutex<Option<Child>>>,
    stop_flag: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        while !done.load(Ordering::Relaxed) {
            if stop_flag.load(Ordering::Relaxed) {
                kill_child_slot(&child_slot);
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
    })
}

pub(crate) fn kill_child_slot(child_slot: &Arc<Mutex<Option<Child>>>) {
    if let Ok(mut guard) = child_slot.lock() {
        if let Some(ref mut c) = *guard {
            let _ = c.kill();
            let _ = c.wait();
        }
        *guard = None;
    }
}

/// Parses HTTP response headers emitted by `curl --include` before reading SSE events.
/// Rejects non-200 status codes (e.g. 401/403/404/429/502/301) instead of emitting a fake `Connected`.
pub(crate) fn read_curl_sse_headers<R: Read>(
    reader: &mut BufReader<R>,
    stop_flag: &AtomicBool,
) -> Result<u16, String> {
    let mut line_buf = Vec::new();
    loop {
        let mut header_raw = String::new();
        loop {
            if stop_flag.load(Ordering::Relaxed) {
                return Err("sse_stopped".to_string());
            }
            line_buf.clear();
            let n = read_bounded_curl_line(reader, &mut line_buf, MAX_HTTP_HEADER_BYTES)?;
            if n == 0 {
                return Err("sse_eof_before_headers".to_string());
            }
            let line = String::from_utf8_lossy(&line_buf)
                .trim_end_matches(&['\r', '\n'][..])
                .to_string();
            if line.is_empty() {
                if header_raw.is_empty() {
                    continue;
                }
                break;
            }
            if header_raw.len() + line.len() + 1 > MAX_HTTP_HEADER_BYTES {
                return Err("sse_headers_too_large".to_string());
            }
            header_raw.push_str(&line);
            header_raw.push('\n');
        }
        let hdrs = parse_response_headers(&header_raw)?;
        if (100..200).contains(&hdrs.status) {
            continue;
        }
        if hdrs.status != 200 {
            return Err(format!("sse_http_{}", hdrs.status));
        }
        return Ok(hdrs.status);
    }
}

pub(crate) fn read_sse_lines_from_curl<R: Read>(
    stdout: R,
    stop_flag: &AtomicBool,
    tx: &mpsc::Sender<SseMessage>,
) -> Result<Instant, String> {
    let mut reader = BufReader::new(stdout);
    read_curl_sse_headers(&mut reader, stop_flag)?;
    let connected_at = Instant::now();
    let _ = tx.send(SseMessage::Connected);

    let mut parser = SseParserState::new();
    let mut line_buf = Vec::new();

    while !stop_flag.load(Ordering::Relaxed) {
        line_buf.clear();
        let n = read_bounded_curl_line(&mut reader, &mut line_buf, MAX_SSE_BUFFER_BYTES)?;
        if n == 0 {
            break;
        }
        let line = String::from_utf8_lossy(&line_buf)
            .trim_end_matches(&['\r', '\n'][..])
            .to_string();
        parser.push_line(&line, tx)?;
    }
    Ok(connected_at)
}

fn read_bounded_curl_line<R: Read>(
    reader: &mut BufReader<R>,
    out: &mut Vec<u8>,
    max_len: usize,
) -> Result<usize, String> {
    loop {
        let avail = reader.fill_buf().map_err(|e| e.to_string())?;
        if avail.is_empty() {
            return Ok(out.len());
        }
        if let Some(nl) = avail.iter().position(|&b| b == b'\n') {
            let take = nl + 1;
            if out.len() + take > max_len {
                return Err("sse_line_too_large".to_string());
            }
            out.extend_from_slice(&avail[..take]);
            reader.consume(take);
            return Ok(out.len());
        }
        let n = avail.len();
        if out.len() + n > max_len {
            return Err("sse_line_too_large".to_string());
        }
        out.extend_from_slice(avail);
        reader.consume(n);
    }
}

pub fn run_sse_https_once(
    url: &str,
    token: Option<&str>,
    stop_flag: &Arc<AtomicBool>,
    child_slot: &Arc<Mutex<Option<Child>>>,
    tx: &mpsc::Sender<SseMessage>,
) -> Result<Instant, String> {
    let ca_cert = resolve_ca_cert_path()?;
    let cfg = build_curl_sse_config_with_ca(url, token, ca_cert.as_deref());
    let child = Command::new("curl")
        .args(CURL_SSE_ARGS)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("curl_sse_spawn_failed: {e}"))?;
    let mut guard = ChildKillGuard::new(child);

    if let Some(mut stdin) = guard.as_mut().and_then(|c| c.stdin.take()) {
        stdin
            .write_all(cfg.as_bytes())
            .map_err(|e| format!("curl_sse_config_write_failed: {e}"))?;
    }
    let stdout = guard
        .as_mut()
        .and_then(|c| c.stdout.take())
        .ok_or_else(|| "curl_sse_stdout_unavailable".to_string())?;

    if let Ok(mut slot) = child_slot.lock() {
        *slot = guard.take();
    }
    if stop_flag.load(Ordering::Relaxed) {
        kill_child_slot(child_slot);
        return Err("sse_stopped".to_string());
    }

    let done = Arc::new(AtomicBool::new(false));
    let reaper = spawn_stop_reaper(child_slot.clone(), stop_flag.clone(), done.clone());

    let res = read_sse_lines_from_curl(stdout, stop_flag, tx);

    done.store(true, Ordering::Relaxed);
    let mut exit_err: Option<String> = None;
    if let Ok(mut slot) = child_slot.lock() {
        if let Some(ref mut c) = *slot {
            if stop_flag.load(Ordering::Relaxed) || res.is_err() {
                let _ = c.kill();
                let _ = c.wait();
            } else if let Ok(st) = c.wait() {
                if !st.success() {
                    exit_err = Some(format!("curl_sse_exit_{}", st.code().unwrap_or(-1)));
                }
            }
        }
        *slot = None;
    }
    let _ = reaper.join();

    let connected_at = res?;
    if let Some(err) = exit_err {
        return Err(err);
    }
    Ok(connected_at)
}
