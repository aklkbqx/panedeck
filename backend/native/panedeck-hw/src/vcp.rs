/// Kernel/IPC-enforced hard blocklist for factory-reset & NVRAM-destructive VCP codes.
/// Writes to these codes are unconditionally rejected by panedeck-hw.
pub const HARD_BLOCKED_VCP: &[u8] = &[
    0x04, // Restore Factory Defaults
    0x05, // Restore Factory Luminance/Contrast
    0x06, // Restore Factory Geometry
    0x08, // Restore Factory Color Defaults
    0x0A, // Restore Factory TV Defaults
    0xB0, // Store/Restore Settings
];

/// Safe read-only codes for Tier-1 "Teach Your Monitor" snapshots.
pub const SAFE_SNAPSHOT_CODES: &[u8] = &[
    0x10, 0x12, 0x14, 0x60, 0x62, 0x8D, 0xA5, 0xD6, 0xDC, 0xE0, 0xE1, 0xE2, 0xE3, 0xE4, 0xE5,
    0xE6, 0xE7, 0xE8, 0xE9, 0xEB, 0xF0, 0xF1, 0xF4, 0xF5, 0xF6,
];

pub fn is_hard_blocked(code: u8) -> bool {
    HARD_BLOCKED_VCP.contains(&code)
}

pub fn parse_vcp_u16(raw: &str) -> Option<u16> {
    let s = raw.trim();
    if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        u16::from_str_radix(hex, 16).ok()
    } else {
        s.parse::<u16>().ok()
    }
}

pub fn parse_vcp_code(raw: &str) -> Option<u8> {
    let v = parse_vcp_u16(raw)?;
    if v <= 0xFF {
        Some(v as u8)
    } else {
        None
    }
}

pub fn hex_byte(code: u8) -> String {
    format!("0x{:02X}", code)
}

/// Extract safe 2-digit hex VCP codes from an MCCS 0xF3 capabilities string.
pub fn parse_mccs_vcp_list(caps: &str) -> Vec<u8> {
    let lower = caps.to_ascii_lowercase();
    let Some(idx) = lower.find("vcp(") else {
        return Vec::new();
    };
    let bytes = caps.as_bytes();
    let mut depth = 0i32;
    let mut body = String::new();
    for &b in &bytes[idx + 4..] {
        let ch = b as char;
        if ch == '(' {
            if depth == 0 {
                body.push(' ');
            }
            depth += 1;
            continue;
        }
        if ch == ')' {
            if depth == 0 {
                break;
            }
            depth -= 1;
            if depth == 0 {
                body.push(' ');
            }
            continue;
        }
        if depth == 0 {
            body.push(ch);
        }
    }
    let mut out = Vec::new();
    for tok in body.split_whitespace() {
        if tok.len() == 2 {
            if let Ok(code) = u8::from_str_radix(tok, 16) {
                if !is_hard_blocked(code) && !out.contains(&code) {
                    out.push(code);
                }
            }
        }
    }
    out
}

pub fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_mccs_capabilities_and_filters_blocklist() {
        let caps = "(prot(monitor)vcp(04 06 10 12 60(0F 10 11) A5 B0 F6))";
        let codes = parse_mccs_vcp_list(caps);
        assert!(!codes.contains(&0x04));
        assert!(!codes.contains(&0x06));
        assert!(!codes.contains(&0xB0));
        assert!(codes.contains(&0x10));
        assert!(codes.contains(&0x60));
        assert!(codes.contains(&0xA5));
        assert!(codes.contains(&0xF6));

        let tight = "(prot(monitor)vcp(10 14(05 06)60(0F 10)62 8D))";
        let tight_codes = parse_mccs_vcp_list(tight);
        assert_eq!(tight_codes, vec![0x10, 0x14, 0x60, 0x62, 0x8D]);
    }

    #[test]
    fn safe_snapshot_codes_never_overlap_hard_blocklist() {
        for &c in SAFE_SNAPSHOT_CODES {
            assert!(!is_hard_blocked(c));
        }
    }
}
