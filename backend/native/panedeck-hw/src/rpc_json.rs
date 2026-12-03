//! Zero-dependency RFC-8259 JSON object/string/array helpers for `panedeck-hw` stdio RPC & LAN relay.

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JsonScalar {
    String(String),
    Number(String),
    Bool(bool),
    Null,
}

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    i
}

fn decode_hex4(bytes: &[u8], start: usize) -> Option<u16> {
    let slice = bytes.get(start..start + 4)?;
    let s = std::str::from_utf8(slice).ok()?;
    u16::from_str_radix(s, 16).ok()
}

/// Parses a JSON string starting at `pos` (which must point to `"`). Returns `(decoded, next_pos)`.
pub fn parse_json_string(src: &str, pos: usize) -> Option<(String, usize)> {
    let bytes = src.as_bytes();
    if *bytes.get(pos)? != b'"' {
        return None;
    }
    let mut i = pos + 1;
    let mut out = String::new();
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' {
            return Some((out, i + 1));
        }
        if b == b'\\' {
            i += 1;
            let esc = *bytes.get(i)?;
            match esc {
                b'"' => {
                    out.push('"');
                    i += 1;
                }
                b'\\' => {
                    out.push('\\');
                    i += 1;
                }
                b'/' => {
                    out.push('/');
                    i += 1;
                }
                b'b' => {
                    out.push('\u{0008}');
                    i += 1;
                }
                b'f' => {
                    out.push('\u{000C}');
                    i += 1;
                }
                b'n' => {
                    out.push('\n');
                    i += 1;
                }
                b'r' => {
                    out.push('\r');
                    i += 1;
                }
                b't' => {
                    out.push('\t');
                    i += 1;
                }
                b'u' => {
                    let u1 = decode_hex4(bytes, i + 1)?;
                    i += 5;
                    if (0xD800..=0xDBFF).contains(&u1) {
                        if bytes.get(i..i + 2) != Some(b"\\u") {
                            return None;
                        }
                        let u2 = decode_hex4(bytes, i + 2)?;
                        if !(0xDC00..=0xDFFF).contains(&u2) {
                            return None;
                        }
                        i += 6;
                        let cp = 0x10000 + (((u1 as u32 - 0xD800) << 10) | (u2 as u32 - 0xDC00));
                        out.push(char::from_u32(cp)?);
                    } else if (0xDC00..=0xDFFF).contains(&u1) {
                        return None;
                    } else {
                        out.push(char::from_u32(u1 as u32)?);
                    }
                }
                _ => return None,
            }
            continue;
        }
        if b < 0x20 {
            return None;
        }
        let ch = src[i..].chars().next()?;
        out.push(ch);
        i += ch.len_utf8();
    }
    None
}

const MAX_JSON_DEPTH: usize = 64;

fn skip_json_value(src: &str, pos: usize) -> Option<usize> {
    skip_json_value_depth(src, pos, 0)
}

fn skip_json_value_depth(src: &str, pos: usize, depth: usize) -> Option<usize> {
    if depth >= MAX_JSON_DEPTH {
        return None;
    }
    let bytes = src.as_bytes();
    let i = skip_ws(bytes, pos);
    let b = *bytes.get(i)?;
    match b {
        b'"' => parse_json_string(src, i).map(|(_, next)| next),
        b'{' => {
            let mut cur = skip_ws(bytes, i + 1);
            if bytes.get(cur) == Some(&b'}') {
                return Some(cur + 1);
            }
            loop {
                let (_, after_k) = parse_json_string(src, cur)?;
                cur = skip_ws(bytes, after_k);
                if bytes.get(cur) != Some(&b':') {
                    return None;
                }
                cur = skip_json_value_depth(src, cur + 1, depth + 1)?;
                cur = skip_ws(bytes, cur);
                match bytes.get(cur) {
                    Some(&b',') => cur = skip_ws(bytes, cur + 1),
                    Some(&b'}') => return Some(cur + 1),
                    _ => return None,
                }
            }
        }
        b'[' => {
            let mut cur = skip_ws(bytes, i + 1);
            if bytes.get(cur) == Some(&b']') {
                return Some(cur + 1);
            }
            loop {
                cur = skip_json_value_depth(src, cur, depth + 1)?;
                cur = skip_ws(bytes, cur);
                match bytes.get(cur) {
                    Some(&b',') => cur = skip_ws(bytes, cur + 1),
                    Some(&b']') => return Some(cur + 1),
                    _ => return None,
                }
            }
        }
        _ => {
            let mut cur = i;
            while cur < bytes.len()
                && !matches!(bytes[cur], b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n')
            {
                cur += 1;
            }
            if cur == i {
                None
            } else {
                Some(cur)
            }
        }
    }
}

fn parse_string_array(src: &str, pos: usize) -> Option<(Vec<String>, usize)> {
    let bytes = src.as_bytes();
    let mut cur = skip_ws(bytes, pos);
    if bytes.get(cur) != Some(&b'[') {
        return None;
    }
    cur = skip_ws(bytes, cur + 1);
    let mut out = Vec::new();
    if bytes.get(cur) == Some(&b']') {
        return Some((out, cur + 1));
    }
    loop {
        let (item, next) = parse_json_string(src, cur)?;
        out.push(item);
        cur = skip_ws(bytes, next);
        match bytes.get(cur) {
            Some(&b',') => cur = skip_ws(bytes, cur + 1),
            Some(&b']') => return Some((out, cur + 1)),
            _ => return None,
        }
    }
}

/// Parses a flat JSON-RPC line `{"id": 1, "args": ["status"]}` using proper JSON tokenization.
pub fn parse_rpc_line(line: &str) -> Option<(u64, Vec<String>)> {
    let src = line.trim();
    let bytes = src.as_bytes();
    if bytes.first() != Some(&b'{') {
        return None;
    }
    let mut cur = skip_ws(bytes, 1);
    let mut id: u64 = 0;
    let mut args: Option<Vec<String>> = None;
    if bytes.get(cur) == Some(&b'}') {
        return None;
    }
    loop {
        let (key, after_k) = parse_json_string(src, cur)?;
        cur = skip_ws(bytes, after_k);
        if bytes.get(cur) != Some(&b':') {
            return None;
        }
        cur = skip_ws(bytes, cur + 1);
        match key.as_str() {
            "id" => {
                let end = skip_json_value(src, cur)?;
                id = src[cur..end].trim().parse::<u64>().unwrap_or(0);
                cur = end;
            }
            "args" => {
                let (parsed_args, next) = parse_string_array(src, cur)?;
                args = Some(parsed_args);
                cur = next;
            }
            _ => {
                cur = skip_json_value(src, cur)?;
            }
        }
        cur = skip_ws(bytes, cur);
        match bytes.get(cur) {
            Some(&b',') => cur = skip_ws(bytes, cur + 1),
            Some(&b'}') => break,
            _ => return None,
        }
    }
    Some((id, args?))
}

/// Extracts a top-level scalar field from a JSON object without matching keys inside string values.
pub fn extract_json_scalar(body: &str, target_key: &str) -> Option<JsonScalar> {
    let src = body.trim();
    let bytes = src.as_bytes();
    if bytes.first() != Some(&b'{') {
        return None;
    }
    let mut cur = skip_ws(bytes, 1);
    if bytes.get(cur) == Some(&b'}') {
        return None;
    }
    loop {
        let (key, after_k) = parse_json_string(src, cur)?;
        cur = skip_ws(bytes, after_k);
        if bytes.get(cur) != Some(&b':') {
            return None;
        }
        cur = skip_ws(bytes, cur + 1);
        if key == target_key {
            let b = *bytes.get(cur)?;
            if b == b'"' {
                let (val, _) = parse_json_string(src, cur)?;
                return Some(JsonScalar::String(val));
            }
            if b == b'{' || b == b'[' {
                return None;
            }
            let end = skip_json_value(src, cur)?;
            let raw = src[cur..end].trim();
            return match raw {
                "null" => Some(JsonScalar::Null),
                "true" => Some(JsonScalar::Bool(true)),
                "false" => Some(JsonScalar::Bool(false)),
                "" => None,
                num => Some(JsonScalar::Number(num.to_string())),
            };
        }
        cur = skip_json_value(src, cur)?;
        cur = skip_ws(bytes, cur);
        match bytes.get(cur) {
            Some(&b',') => cur = skip_ws(bytes, cur + 1),
            Some(&b'}') => return None,
            _ => return None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_json_escapes_and_ignores_embedded_keys() {
        let line = r#"{"args":["input","text-utf8","line1\nline2\t\"id\":999\u0021\uD83D\uDE00"],"id":42}"#;
        let (id, args) = parse_rpc_line(line).expect("valid rpc line");
        assert_eq!(id, 42);
        assert_eq!(args, vec!["input", "text-utf8", "line1\nline2\t\"id\":999!😀"]);
    }

    #[test]
    fn extracts_top_level_scalars_distinguishing_null_and_embedded_keys() {
        let body = r#"{"note":"\"code\":\"0x04\"","code":"0x10","value":75,"broadcast":null,"serviceIndex":1}"#;
        assert_eq!(extract_json_scalar(body, "code"), Some(JsonScalar::String("0x10".into())));
        assert_eq!(extract_json_scalar(body, "value"), Some(JsonScalar::Number("75".into())));
        assert_eq!(extract_json_scalar(body, "broadcast"), Some(JsonScalar::Null));
        assert_eq!(extract_json_scalar(body, "serviceIndex"), Some(JsonScalar::Number("1".into())));
        assert_eq!(extract_json_scalar(body, "missing"), None);
    }

    #[test]
    fn rejects_deeply_nested_json_without_stack_overflow() {
        let nested_arr = format!("{{\"x\":{}{},\"code\":\"0x10\"}}", "[".repeat(128), "]".repeat(128));
        assert_eq!(extract_json_scalar(&nested_arr, "code"), None);
        assert_eq!(parse_rpc_line(&nested_arr), None);

        let nested_obj = format!("{{\"a\":{}\"z\":1{},\"code\":\"0x10\"}}", "{\"k\":".repeat(128), "}".repeat(128));
        assert_eq!(extract_json_scalar(&nested_obj, "code"), None);

        let ok_shallow = format!("{{\"x\":{}{},\"code\":\"0x10\"}}", "[".repeat(8), "]".repeat(8));
        assert_eq!(extract_json_scalar(&ok_shallow, "code"), Some(JsonScalar::String("0x10".into())));
    }
}
