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
