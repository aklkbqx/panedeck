//! Pure-Rust VESA EDID 1.4 binary parser and PNP vendor ID math.

const EDID_HEADER: [u8; 8] = [0x00, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x00];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EdidInfo {
    pub pnp_id: String,
    pub product_code: u16,
    pub serial_number: u32,
    pub name: Option<String>,
    pub serial_text: Option<String>,
    pub native_width: Option<u32>,
    pub native_height: Option<u32>,
}

/// Decodes a 2-byte big-endian compressed VESA PNP ID into a 3-letter uppercase ASCII code.
/// Examples: (0x41, 0x0C) -> "PHL", (0x10, 0xAC) -> "DEL", (0x4C, 0x2D) -> "SAM".
pub fn decode_pnp_id(b0: u8, b1: u8) -> Option<String> {
    let raw = ((b0 as u16) << 8) | (b1 as u16);
    decode_pnp_from_u16(raw)
}

pub fn decode_pnp_from_u16(raw: u16) -> Option<String> {
    if raw == 0 {
        return None;
    }
    let c1 = ((raw >> 10) & 0x1F) as u8;
    let c2 = ((raw >> 5) & 0x1F) as u8;
    let c3 = (raw & 0x1F) as u8;
    if !(1..=26).contains(&c1) || !(1..=26).contains(&c2) || !(1..=26).contains(&c3) {
        return None;
    }
    Some(format!(
        "{}{}{}",
        (b'A' + c1 - 1) as char,
        (b'A' + c2 - 1) as char,
        (b'A' + c3 - 1) as char
    ))
}

fn parse_descriptor_ascii(slice: &[u8]) -> Option<String> {
    let mut s = String::new();
    for &b in slice {
        if b == 0x0A || b == 0x0D || b == 0x00 {
            break;
        }
        if (0x20..=0x7E).contains(&b) {
            s.push(b as char);
        }
    }
    let trimmed = s.trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// Parses a standard 128+ byte VESA EDID block (with VESA base-block checksum verification).
pub fn parse_edid(bytes: &[u8]) -> Option<EdidInfo> {
    if bytes.len() < 128 || bytes[0..8] != EDID_HEADER {
        return None;
    }
    let checksum = bytes[..128]
        .iter()
        .fold(0u8, |acc, &b| acc.wrapping_add(b));
    if checksum != 0 {
        return None;
    }
    let pnp_id = decode_pnp_id(bytes[8], bytes[9])?;
    let product_code = u16::from_le_bytes([bytes[10], bytes[11]]);
    let serial_number = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);

    let mut name = None;
    let mut serial_text = None;
    let mut native_width = None;
    let mut native_height = None;

    for idx in 0..4 {
        let off = 54 + idx * 18;
        let blk = &bytes[off..off + 18];
        if blk[0] == 0 && blk[1] == 0 {
            // Monitor descriptor
            if blk[2] == 0 && blk[4] == 0 {
                match blk[3] {
                    0xFC if name.is_none() => name = parse_descriptor_ascii(&blk[5..18]),
                    0xFF if serial_text.is_none() => {
                        serial_text = parse_descriptor_ascii(&blk[5..18])
                    }
                    _ => {}
                }
            }
        } else if native_width.is_none() {
            // Detailed Timing Descriptor (first one is preferred native timing)
            let w = (blk[2] as u32) | (((blk[4] as u32) & 0xF0) << 4);
            let h = (blk[5] as u32) | (((blk[7] as u32) & 0xF0) << 4);
            if w > 0 && h > 0 {
                native_width = Some(w);
                native_height = Some(h);
            }
        }
    }

    Some(EdidInfo {
        pnp_id,
        product_code,
        serial_number,
        name,
        serial_text,
        native_width,
        native_height,
    })
}

#[allow(dead_code)]
pub fn make_display_fingerprint(pnp: &str, product_code: u16, index: usize) -> String {
    let clean = pnp.trim().to_ascii_uppercase();
    let tag = if clean.is_empty() {
        "UNK"
    } else {
        clean.as_str()
    };
    format!("{tag}:{product_code:04X}:{index}")
}

pub fn derive_aspect_ratio(w: u32, h: u32) -> &'static str {
    if w == 0 || h == 0 {
        return "16:9";
    }
    let ratio = w as f64 / h as f64;
    if ratio >= 3.1 {
        "32:9"
    } else if ratio >= 2.1 {
        "21:9"
    } else if ratio >= 1.55 {
        "16:9"
    } else {
        "16:10"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_standard_vesa_pnp_ids() {
        assert_eq!(decode_pnp_from_u16(0x410C).as_deref(), Some("PHL"));
        assert_eq!(decode_pnp_from_u16(0x10AC).as_deref(), Some("DEL"));
        assert_eq!(decode_pnp_from_u16(0x4C2D).as_deref(), Some("SAM"));
        assert_eq!(decode_pnp_from_u16(0x1E6D).as_deref(), Some("GSM"));
        assert_eq!(decode_pnp_from_u16(0x0610).as_deref(), Some("APP"));
        assert_eq!(decode_pnp_from_u16(0x0000), None);
    }

    #[test]
    fn parses_valid_edid_block_and_rejects_bad_header() {
        assert!(parse_edid(&[0u8; 64]).is_none());
        assert!(parse_edid(&[0u8; 128]).is_none());

        let mut edid = [0u8; 128];
        edid[0..8].copy_from_slice(&EDID_HEADER);
        edid[8] = 0x10;
        edid[9] = 0xAC; // DEL
        edid[10] = 0x38;
        edid[11] = 0x42; // 0x4238 LE

        // DTD 3840x2160 at offset 54
        edid[54] = 0x02;
        edid[55] = 0x3A;
        edid[56] = (3840 & 0xFF) as u8;
        edid[58] = (((3840 >> 8) & 0x0F) << 4) as u8;
        edid[59] = (2160 & 0xFF) as u8;
        edid[61] = (((2160 >> 8) & 0x0F) << 4) as u8;

        // Monitor name descriptor at offset 72
        edid[72..77].copy_from_slice(&[0x00, 0x00, 0x00, 0xFC, 0x00]);
        let label = b"DELL U4025QW\n";
        edid[77..77 + label.len()].copy_from_slice(label);
        let sum = edid[..127].iter().fold(0u8, |acc, &b| acc.wrapping_add(b));
        edid[127] = 0u8.wrapping_sub(sum);

        let parsed = parse_edid(&edid).expect("expected valid EDID");
        assert_eq!(parsed.pnp_id, "DEL");
        assert_eq!(parsed.product_code, 0x4238);
        assert_eq!(parsed.native_width, Some(3840));
        assert_eq!(parsed.native_height, Some(2160));
        assert_eq!(parsed.name.as_deref(), Some("DELL U4025QW"));
        assert_eq!(derive_aspect_ratio(5120, 1440), "32:9");
        assert_eq!(derive_aspect_ratio(5120, 2160), "21:9");

        edid[127] ^= 0x01;
        assert!(parse_edid(&edid).is_none(), "must reject bad EDID checksum");
    }
}
