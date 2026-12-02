use std::net::IpAddr;

/// Constant-time string comparison to prevent timing side-channels on X-Relay-Token.
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    let max_len = ab.len().max(bb.len());
    let mut diff: usize = ab.len() ^ bb.len();
    for i in 0..max_len {
        let x = ab.get(i).copied().unwrap_or(0) as usize;
        let y = bb.get(i).copied().unwrap_or(0) as usize;
        diff |= std::hint::black_box(x ^ y);
    }
    std::hint::black_box(diff) == 0
}

/// Restricts relay access to loopback, RFC1918 LAN, RFC6598 CGNAT/Tailscale, and link-local IPs.
pub fn is_private_lan_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, _, _] = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || (a == 100 && (64..=127).contains(&b))
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_private_lan_ip(IpAddr::V4(mapped));
            }
            let seg0 = v6.segments()[0];
            v6.is_loopback()
                || (seg0 & 0xfe00) == 0xfc00 // ULA fc00::/7
                || (seg0 & 0xffc0) == 0xfe80 // Link-local fe80::/10
        }
    }
}

#[cfg(unix)]
fn fill_os_random(buf: &mut [u8]) -> bool {
    use std::fs::File;
    use std::io::Read;
    let Ok(mut f) = File::open("/dev/urandom") else {
        return false;
    };
    f.read_exact(buf).is_ok()
}

#[cfg(windows)]
fn fill_os_random(buf: &mut [u8]) -> bool {
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            h_algorithm: *mut core::ffi::c_void,
            pb_buffer: *mut u8,
            cb_buffer: u32,
            dw_flags: u32,
        ) -> i32;
    }
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x00000002;
    let status = unsafe {
        BCryptGenRandom(
            core::ptr::null_mut(),
            buf.as_mut_ptr(),
            buf.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    status == 0
}

#[cfg(not(any(unix, windows)))]
fn fill_os_random(_buf: &mut [u8]) -> bool {
    false
}

/// Generates a 256-bit (64 hex chars) CSPRNG pairing token using OS randomness.
pub fn generate_pairing_token() -> String {
    let mut bytes = [0u8; 32];
    if !fill_os_random(&mut bytes) {
        panic!("OS CSPRNG unavailable for relay token generation");
    }
    let mut out = String::with_capacity(64);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    #[test]
    fn constant_time_eq_works() {
        assert!(constant_time_eq("secret-123", "secret-123"));
        assert!(!constant_time_eq("secret-123", "secret-124"));
        assert!(!constant_time_eq("short", "longer"));
    }

    #[test]
    fn private_lan_ip_guard_blocks_public_ips() {
        assert!(is_private_lan_ip(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1))));
        assert!(is_private_lan_ip(IpAddr::V4(Ipv4Addr::new(192, 168, 50, 10))));
        assert!(is_private_lan_ip(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5))));
        assert!(is_private_lan_ip(IpAddr::V4(Ipv4Addr::new(100, 64, 1, 2))));
        assert!(is_private_lan_ip(IpAddr::V6(Ipv6Addr::LOCALHOST)));
        assert!(!is_private_lan_ip(IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8))));
        assert!(!is_private_lan_ip(IpAddr::V4(Ipv4Addr::new(203, 0, 113, 5))));
    }

    #[test]
    fn generates_256_bit_unique_csprng_tokens() {
        let t1 = generate_pairing_token();
        let t2 = generate_pairing_token();
        assert_eq!(t1.len(), 64);
        assert_eq!(t2.len(), 64);
        assert!(t1.bytes().all(|b| b.is_ascii_hexdigit()));
        assert!(t2.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(t1, t2);
    }
}
