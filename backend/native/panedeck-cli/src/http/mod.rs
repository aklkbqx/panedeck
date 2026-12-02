pub mod client;
pub mod curl;
pub mod sse;

#[cfg(test)]
mod tests;

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

#[cfg(test)]
pub use client::decode_chunked;
pub use client::{delete_json, get_json, post_json, put_json, HttpResponse};
pub use sse::{spawn_sse_listener, SseMessage, SseSubscription};

pub const MAX_HTTP_HEADER_BYTES: usize = 32 * 1024;
pub const MAX_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_SSE_BUFFER_BYTES: usize = 256 * 1024;

pub fn percent_encode(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

pub(crate) fn has_ctl_or_whitespace(s: &str) -> bool {
    s.bytes()
        .any(|b| b <= 0x20 || b == 0x7F || b == b'\r' || b == b'\n')
}

pub fn validate_header_token(tok: &str) -> Result<&str, String> {
    let trimmed = tok.trim();
    if trimmed.is_empty() {
        return Err("empty_bearer_token".to_string());
    }
    if has_ctl_or_whitespace(trimmed) {
        return Err("invalid_bearer_token_characters".to_string());
    }
    Ok(trimmed)
}

pub fn validate_request_path(path: &str) -> Result<(), String> {
    if has_ctl_or_whitespace(path) {
        return Err("invalid_http_path_characters".to_string());
    }
    Ok(())
}

/// Allows plaintext `Authorization: Bearer` over `http://` strictly for loopback and RFC1918 LAN.
pub fn is_private_or_loopback_host(host: &str) -> bool {
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    let Ok(ip) = host.parse::<IpAddr>() else {
        return false;
    };
    match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_private(),
        IpAddr::V6(v6) => {
            if v6.is_loopback() {
                return true;
            }
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return mapped.is_loopback() || mapped.is_private();
            }
            false
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedHttpUrl {
    pub is_https: bool,
    pub host: String,
    pub port: u16,
    pub base_path: String,
    pub is_ipv6: bool,
}

impl ParsedHttpUrl {
    pub fn default_port(&self) -> u16 {
        if self.is_https {
            443
        } else {
            80
        }
    }

    pub fn host_header(&self) -> String {
        let def_port = self.default_port();
        if self.is_ipv6 {
            if self.port == def_port {
                format!("[{}]", self.host)
            } else {
                format!("[{}]:{}", self.host, self.port)
            }
        } else if self.port == def_port {
            self.host.clone()
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }

    pub fn full_url(&self, path: &str) -> String {
        let scheme = if self.is_https { "https" } else { "http" };
        format!("{scheme}://{}{}", self.host_header(), self.request_target(path))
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
    if trimmed.is_empty() {
        return Err("empty_http_url".to_string());
    }
    if has_ctl_or_whitespace(trimmed) {
        return Err("invalid_http_url_characters".to_string());
    }
    let (is_https, rest) = if trimmed
        .get(..8)
        .map(|p| p.eq_ignore_ascii_case("https://"))
        .unwrap_or(false)
    {
        (true, &trimmed[8..])
    } else if trimmed
        .get(..7)
        .map(|p| p.eq_ignore_ascii_case("http://"))
        .unwrap_or(false)
    {
        (false, &trimmed[7..])
    } else {
        return Err(format!(
            "invalid_http_url: {trimmed} (expected http:// or https://)"
        ));
    };
    let default_port: u16 = if is_https { 443 } else { 80 };
    if rest.contains('?') || rest.contains('#') {
        return Err("base_url_must_not_contain_query_or_fragment".to_string());
    }
    let (authority, path_part) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if authority.is_empty() {
        return Err("missing_host_in_url".to_string());
    }
    if authority.contains('@') {
        return Err("url_userinfo_not_allowed".to_string());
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
            default_port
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
        (authority.to_string(), default_port, false)
    };
    if host.is_empty() || host.contains(':') && !is_ipv6 {
        return Err("invalid_host".to_string());
    }
    if port == 0 {
        return Err("invalid_port".to_string());
    }
    Ok(ParsedHttpUrl {
        is_https,
        host,
        port,
        base_path: path_part.trim_end_matches('/').to_string(),
        is_ipv6,
    })
}

fn resolve_addrs_bounded(host: &str, port: u16, timeout: Duration) -> Result<Vec<SocketAddr>, String> {
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Ok(vec![SocketAddr::new(ip, port)]);
    }
    if host.eq_ignore_ascii_case("localhost") {
        return Ok(vec![
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port),
            SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port),
        ]);
    }
    let host_owned = host.to_string();
    let (tx, rx) = mpsc::channel();
    thread::Builder::new()
        .name("panedeck-dns".to_string())
        .spawn(move || {
            let res = (host_owned.as_str(), port)
                .to_socket_addrs()
                .map(|it| it.collect::<Vec<_>>())
                .map_err(|e| format!("resolve_failed: {e}"));
            let _ = tx.send(res);
        })
        .map_err(|e| format!("resolve_spawn_failed: {e}"))?;
    match rx.recv_timeout(timeout) {
        Ok(res) => res,
        Err(_) => Err("resolve_timeout".to_string()),
    }
}

pub(crate) fn connect_with_timeout(
    parsed: &ParsedHttpUrl,
    timeout: Duration,
) -> Result<TcpStream, String> {
    let deadline = Instant::now() + timeout;
    let addrs = resolve_addrs_bounded(&parsed.host, parsed.port, timeout)?;
    if addrs.is_empty() {
        return Err("connect_failed: no_resolved_address".to_string());
    }
    let mut last_err = "no_resolved_address".to_string();
    for addr in addrs {
        let now = Instant::now();
        if now >= deadline {
            last_err = "timed out".to_string();
            break;
        }
        let rem = deadline.saturating_duration_since(now);
        match TcpStream::connect_timeout(&addr, rem) {
            Ok(stream) => return Ok(stream),
            Err(e) => last_err = e.to_string(),
        }
    }
    Err(format!("connect_failed: {last_err}"))
}

#[derive(Debug, Default)]
pub(crate) struct ResponseHeaders {
    pub status: u16,
    pub chunked: bool,
    pub content_length: Option<usize>,
}

pub(crate) fn parse_response_headers(head: &str) -> Result<ResponseHeaders, String> {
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
