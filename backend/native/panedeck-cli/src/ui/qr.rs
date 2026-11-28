use qrcode::{Color as QrColor, EcLevel, QrCode};

/// Render a high-contrast terminal QR code with a 2-module quiet zone using Unicode half-blocks.
pub fn render_terminal_qr(payload: &str) -> Result<String, String> {
    let code = QrCode::with_error_correction_level(payload.as_bytes(), EcLevel::M)
        .map_err(|e| format!("qr_encode_failed: {e}"))?;
    let w = code.width();
    let border = 2usize;
    let total = w + border * 2;

    // On dark terminals, render light quiet-zone/modules with filled blocks so contrast matches paper.
    let is_light = |x: usize, y: usize| -> bool {
        if x < border || y < border || x >= border + w || y >= border + w {
            return true;
        }
        code[(x - border, y - border)] == QrColor::Light
    };

    let mut lines = Vec::new();
    let mut y = 0usize;
    while y < total {
        let mut line = String::from("  ");
        for x in 0..total {
            let top = is_light(x, y);
            let bot = if y + 1 < total {
                is_light(x, y + 1)
            } else {
                true
            };
            let ch = match (top, bot) {
                (true, true) => '█',
                (true, false) => '▀',
                (false, true) => '▄',
                (false, false) => ' ',
            };
            line.push(ch);
        }
        lines.push(line);
        y += 2;
    }
    Ok(lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_non_empty_half_block_qr_matrix() {
        let out = render_terminal_qr("https://panedeck.aklkbqx.com/#pair=ABCD-EFGH-JKLM").unwrap();
        let line_count = out.lines().count();
        assert!(line_count >= 14, "expected QR matrix lines, got {line_count}");
        assert!(out.contains('█'));
        assert!(out.contains('▀') || out.contains('▄'));
    }
}
