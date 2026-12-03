use std::io::{ErrorKind, Read, Write};
use std::time::{Duration, Instant};

use super::{
    connect_with_timeout, is_private_or_loopback_host, parse_http_url, parse_response_headers,
    validate_header_token, validate_request_path, ResponseHeaders, MAX_HTTP_BODY_BYTES,
    MAX_HTTP_HEADER_BYTES,
};

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub body: String,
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

fn find_line_end(slice: &[u8]) -> Option<(usize, usize)> {
    if let Some(rel) = slice.windows(2).position(|w| w == b"\r\n") {
        return Some((rel, 2));
    }
    slice.iter().position(|&b| b == b'\n').map(|rel| (rel, 1))
}

#[derive(Debug)]
enum ChunkState {
    SizeLine,
    Data(usize),
    DataEol,
    Trailers,
    Complete,
}

/// O(N) stateful RFC 9112 incremental chunked transfer decoder (immune to body payloads containing `0\r\n\r\n`).
struct IncrementalChunkDecoder {
    pos: usize,
    state: ChunkState,
    out: Vec<u8>,
    max_bytes: usize,
}

impl IncrementalChunkDecoder {
    fn new(max_bytes: usize) -> Self {
        Self {
            pos: 0,
            state: ChunkState::SizeLine,
            out: Vec::new(),
            max_bytes,
        }
    }

    fn advance(&mut self, raw: &[u8]) -> Result<bool, String> {
        loop {
            match self.state {
                ChunkState::Complete => return Ok(true),
                ChunkState::SizeLine => {
                    if self.pos >= raw.len() {
                        return Ok(false);
                    }
                    let Some((rel, eol_len)) = find_line_end(&raw[self.pos..]) else {
                        return Ok(false);
                    };
                    let size_line = String::from_utf8_lossy(&raw[self.pos..self.pos + rel]);
                    let size_hex = size_line.split(';').next().unwrap_or("").trim();
                    if size_hex.is_empty() {
                        return Err("invalid_chunk_size".to_string());
                    }
                    let size = usize::from_str_radix(size_hex, 16)
                        .map_err(|_| "invalid_chunk_size".to_string())?;
                    self.pos += rel + eol_len;
                    if size == 0 {
                        self.state = ChunkState::Trailers;
                    } else {
                        if self.out.len().saturating_add(size) > self.max_bytes {
                            return Err("response_body_too_large".to_string());
                        }
                        self.state = ChunkState::Data(size);
                    }
                }
                ChunkState::Data(rem) => {
                    let avail = raw.len().saturating_sub(self.pos);
                    if avail == 0 {
                        return Ok(false);
                    }
                    let take = rem.min(avail);
                    self.out.extend_from_slice(&raw[self.pos..self.pos + take]);
                    self.pos += take;
                    let left = rem - take;
                    if left == 0 {
                        self.state = ChunkState::DataEol;
                    } else {
                        self.state = ChunkState::Data(left);
                        return Ok(false);
                    }
                }
                ChunkState::DataEol => {
                    if self.pos >= raw.len() {
                        return Ok(false);
                    }
                    if raw[self.pos..].starts_with(b"\r\n") {
                        self.pos += 2;
                        self.state = ChunkState::SizeLine;
                    } else if raw[self.pos] == b'\n' {
                        self.pos += 1;
                        self.state = ChunkState::SizeLine;
                    } else if raw[self.pos] == b'\r' && self.pos + 1 == raw.len() {
                        return Ok(false);
                    } else {
                        return Err("malformed_chunk_terminator".to_string());
                    }
                }
                ChunkState::Trailers => {
                    if self.pos >= raw.len() {
                        return Ok(false);
                    }
                    let Some((t_rel, t_eol)) = find_line_end(&raw[self.pos..]) else {
                        return Ok(false);
                    };
                    self.pos += t_rel + t_eol;
                    if t_rel == 0 {
                        self.state = ChunkState::Complete;
                        return Ok(true);
                    }
                }
            }
        }
    }

    fn into_bytes(self) -> Vec<u8> {
        self.out
    }
}

#[cfg(test)]
pub fn decode_chunked(raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut dec = IncrementalChunkDecoder::new(MAX_HTTP_BODY_BYTES);
    if dec.advance(raw)? {
        Ok(dec.into_bytes())
    } else {
        Err("truncated_chunk_payload".to_string())
    }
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
    validate_request_path(path)?;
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
        return super::curl::request_json_https(
            method,
            &parsed.full_url(path),
            validated_token,
            body,
            timeout,
        );
    }

    let deadline = Instant::now() + timeout;
    let mut stream = connect_with_timeout(&parsed, timeout)?;
    let _ = stream.set_write_timeout(Some(timeout));

    let target = parsed.request_target(path);
    let body_str = body.unwrap_or("");
    let mut req = format!(
        "{method} {target} HTTP/1.1\r\nHost: {}\r\nUser-Agent: panedeck-cli/{}\r\nAccept: application/json\r\nConnection: close\r\n",
        parsed.host_header(),
        env!("CARGO_PKG_VERSION")
    );
    if let Some(tok) = validated_token {
        req.push_str(&format!("Authorization: Bearer {tok}\r\n"));
    }
    if body.is_some() {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", body_str.len()));
    } else if matches!(method, "POST" | "PUT" | "PATCH") {
        req.push_str("Content-Length: 0\r\n");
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
    let mut chunk_decoder: Option<IncrementalChunkDecoder> = None;

    loop {
        if let Some((hend, sep_len, ref hdrs)) = header_split {
            if matches!(hdrs.status, 204 | 304) || method.eq_ignore_ascii_case("HEAD") {
                break;
            }
            let raw_body = &buf[hend + sep_len..];
            if hdrs.chunked {
                let dec = chunk_decoder
                    .get_or_insert_with(|| IncrementalChunkDecoder::new(MAX_HTTP_BODY_BYTES));
                if dec.advance(raw_body)? {
                    break;
                }
            } else if let Some(expected) = hdrs.content_length {
                if expected > MAX_HTTP_BODY_BYTES {
                    return Err("response_body_too_large".to_string());
                }
                if raw_body.len() >= expected {
                    break;
                }
            }
            if raw_body.len() > MAX_HTTP_BODY_BYTES + 64 * 1024 {
                return Err("response_body_too_large".to_string());
            }
        } else if buf.len() > MAX_HTTP_HEADER_BYTES {
            return Err("response_headers_too_large".to_string());
        }

        let now = Instant::now();
        if now >= deadline {
            return Err("read_timeout".to_string());
        }
        let rem = deadline.saturating_duration_since(now);
        let _ = stream.set_read_timeout(Some(rem));

        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if header_split.is_none() {
                    if let Some((hend, sep_len)) = find_header_end(&buf) {
                        if hend > MAX_HTTP_HEADER_BYTES {
                            return Err("response_headers_too_large".to_string());
                        }
                        let head_str = String::from_utf8_lossy(&buf[..hend]).to_string();
                        let hdrs = parse_response_headers(&head_str)?;
                        header_split = Some((hend, sep_len, hdrs));
                    }
                }
            }
            Err(ref e)
                if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::TimedOut =>
            {
                return Err("read_timeout".to_string());
            }
            Err(e) => return Err(format!("read_failed: {e}")),
        }
    }

    let (hend, sep_len, hdrs) =
        header_split.ok_or_else(|| "empty_or_incomplete_http_response".to_string())?;
    let raw_body = &buf[hend + sep_len..];
    let body_bytes = if matches!(hdrs.status, 204 | 304) || method.eq_ignore_ascii_case("HEAD") {
        Vec::new()
    } else if hdrs.chunked {
        let mut dec = chunk_decoder
            .unwrap_or_else(|| IncrementalChunkDecoder::new(MAX_HTTP_BODY_BYTES));
        if dec.advance(raw_body)? {
            dec.into_bytes()
        } else {
            return Err("truncated_chunk_payload".to_string());
        }
    } else if let Some(len) = hdrs.content_length {
        if raw_body.len() < len {
            return Err("truncated_http_body".to_string());
        }
        raw_body[..len].to_vec()
    } else {
        if raw_body.len() > MAX_HTTP_BODY_BYTES {
            return Err("response_body_too_large".to_string());
        }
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
