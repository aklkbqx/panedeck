use std::ffi::CString;
use std::os::raw::{c_char, c_int};

extern "C" {
    fn panedeck_macos_dispatch(
        argc: c_int,
        argv: *const *const c_char,
        out_buf: *mut c_char,
        out_cap: usize,
    ) -> c_int;
}

pub fn dispatch(args: &[String]) -> String {
    let mut cstrings = Vec::with_capacity(args.len());
    for a in args {
        cstrings.push(CString::new(a.as_str()).unwrap_or_else(|_| CString::new("").unwrap()));
    }
    let ptrs: Vec<*const c_char> = cstrings.iter().map(|s| s.as_ptr()).collect();
    let mut buf = vec![0u8; 65_536];
    let _rc = unsafe {
        panedeck_macos_dispatch(
            ptrs.len() as c_int,
            if ptrs.is_empty() {
                std::ptr::null()
            } else {
                ptrs.as_ptr()
            },
            buf.as_mut_ptr() as *mut c_char,
            buf.len(),
        )
    };
    let nul_pos = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    let text = String::from_utf8_lossy(&buf[..nul_pos]).trim().to_string();
    if text.starts_with('{') {
        text
    } else {
        "{\"ok\":false,\"error\":\"macos_shim_empty_output\"}".to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn extract_refresh_hz_token(json: &str) -> Option<&str> {
        let pos = json.find("\"refreshHz\":")?;
        let rest = &json[pos + "\"refreshHz\":".len()..];
        let end = rest.find([',', '}']).unwrap_or(rest.len());
        Some(rest[..end].trim())
    }

    #[test]
    fn macos_displays_and_display_emit_integer_refresh_hz_and_normalized_vendor_hex() {
        let disps = dispatch(&["displays".into(), "--no-ddc-probe".into()]);
        assert!(disps.contains("\"ok\":true"), "displays failed: {disps}");
        if let Some(hz) = extract_refresh_hz_token(&disps) {
            assert!(
                hz == "null" || hz.parse::<u32>().is_ok(),
                "expected integer or null refreshHz, got `{hz}` in {disps}"
            );
        }
        if let Some(pos) = disps.find("\"vendorHex\":\"") {
            let val = &disps[pos + "\"vendorHex\":\"".len()..];
            let end = val.find('"').unwrap_or(0);
            let hex = &val[..end];
            assert!(hex.starts_with("0x") && hex.len() == 6, "bad vendorHex `{hex}` in {disps}");
        }

        let disp = dispatch(&["display".into()]);
        assert!(disp.contains("\"ok\":true"), "display failed: {disp}");
        if let Some(hz) = extract_refresh_hz_token(&disp) {
            assert!(
                hz == "null" || hz.parse::<u32>().is_ok(),
                "expected integer or null refreshHz in display, got `{hz}` in {disp}"
            );
        }
        if !disp.contains("\"asleep\":true") {
            assert!(disp.contains("\"name\":\""), "display missing name field: {disp}");
        }
    }

    #[test]
    fn macos_gamma_get_is_non_mutating_and_returns_valid_percentage() {
        let out = dispatch(&["gamma-get".into()]);
        assert!(out.contains("\"ok\":true"), "gamma-get failed: {out}");
        assert!(out.contains("\"transport\":\"software-gamma\""), "missing transport: {out}");
        let pos = out.find("\"brightness\":").expect("missing brightness");
        let rest = &out[pos + "\"brightness\":".len()..];
        let end = rest.find([',', '}']).unwrap_or(rest.len());
        let pct: i32 = rest[..end].trim().parse().expect("brightness must be integer");
        assert!((0..=100).contains(&pct), "out of range brightness {pct}");
    }

    #[test]
    fn macos_shim_reports_clean_json_error_on_buffer_overflow() {
        let c_cmd = CString::new("gamma-get").unwrap();
        let ptrs = [c_cmd.as_ptr()];
        let mut tiny = vec![0u8; 64];
        let rc = unsafe {
            panedeck_macos_dispatch(
                ptrs.len() as c_int,
                ptrs.as_ptr(),
                tiny.as_mut_ptr() as *mut c_char,
                tiny.len(),
            )
        };
        let nul = tiny.iter().position(|&b| b == 0).unwrap_or(tiny.len());
        let text = String::from_utf8_lossy(&tiny[..nul]).to_string();
        assert_ne!(rc, 0, "expected overflow rc!=0, got: {text}");
        assert_eq!(text, "{\"ok\":false,\"error\":\"macos_shim_output_overflow\"}");
    }

    #[test]
    fn macos_shim_validates_no_ddc_probe_and_strict_args() {
        let disps = dispatch(&["displays".into(), "--no-ddc-probe".into()]);
        assert!(disps.contains("\"ok\":true"), "{disps}");
        if disps.contains("\"serviceIndex\":0") {
            assert!(disps.contains("\"ddcProbed\":false"), "{disps}");
            assert!(disps.contains("\"ddcSupported\":null"), "{disps}");
            assert!(disps.contains("\"transport\":\"ddc-unprobed\""), "{disps}");
        }

        let bad_gamma = dispatch(&["gamma-get".into(), "--display".into(), "cg-999999999".into()]);
        assert!(bad_gamma.contains("display_not_found"), "{bad_gamma}");

        let bad_bright = dispatch(&["gamma-set".into(), "abc".into()]);
        assert!(bad_bright.contains("invalid_brightness"), "{bad_bright}");

        let bad_svc = dispatch(&["get".into(), "0x10".into(), "--service".into(), "bad".into()]);
        assert!(bad_svc.contains("invalid_service_index"), "{bad_svc}");

        let bad_vcp = dispatch(&["get".into(), "xyz".into()]);
        assert!(bad_vcp.contains("invalid_vcp_code"), "{bad_vcp}");
    }

    #[test]
    fn macos_net_ports_returns_valid_libproc_json() {
        let out = dispatch(&[
            "net-ports".into(),
            "--ports".into(),
            "24800,10999,10997".into(),
        ]);
        assert!(out.contains("\"ok\":true"), "net-ports failed: {out}");
        assert!(out.contains("\"via\":\"libproc\""), "missing libproc via: {out}");
        assert!(out.contains("\"tcp\":["), "missing tcp array: {out}");
        assert!(out.contains("\"udp\":["), "missing udp array: {out}");
    }
}
