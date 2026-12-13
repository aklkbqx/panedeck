use std::net::{Ipv4Addr, UdpSocket};
use std::time::Duration;

/// Build a standard 102-byte Wake-on-LAN magic packet from a MAC address string.
/// Rejects malformed MACs, all-zeros (`00:..`), broadcast (`FF:..`), and multicast MACs (`first_byte & 1 == 1`).
pub fn build_wol_packet(mac_str: &str) -> Result<[u8; 102], String> {
    let trimmed = mac_str.trim();
    let sep_ok = trimmed.len() == 17
        && trimmed
            .bytes()
            .enumerate()
            .all(|(i, b)| if i % 3 == 2 { b == b':' || b == b'-' } else { b.is_ascii_hexdigit() });
    let bare_ok = trimmed.len() == 12 && trimmed.bytes().all(|b| b.is_ascii_hexdigit());
    if !sep_ok && !bare_ok {
        return Err("invalid_mac_address".to_string());
    }
    let clean: String = trimmed
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .collect();
    let mut mac = [0u8; 6];
    for i in 0..6 {
        mac[i] = u8::from_str_radix(&clean[i * 2..i * 2 + 2], 16)
            .map_err(|_| "invalid_mac_hex".to_string())?;
    }
    if mac == [0x00; 6] || mac == [0xFF; 6] || mac == [0x02, 0x00, 0x00, 0x00, 0x00, 0x00] || (mac[0] & 0x01) == 1 {
        return Err("invalid_mac_address".to_string());
    }
    let mut pkt = [0u8; 102];
    for b in &mut pkt[0..6] {
        *b = 0xFF;
    }
    for i in 0..16 {
        let start = 6 + i * 6;
        pkt[start..start + 6].copy_from_slice(&mac);
    }
    Ok(pkt)
}

/// Validates a WoL broadcast IPv4 target strictly as literal `255.255.255.255` or RFC1918 only.
/// Rejects DNS hostnames, `:port` injection, loopback (`127/8`), link-local (`169.254/16`),
/// RFC6598 (`100.64/10`), multicast (`224/4`), `0.0.0.0`, and public IPs.
pub fn validate_wol_broadcast(raw: &str) -> Result<Ipv4Addr, String> {
    let trimmed = raw.trim();
    if trimmed.contains(':') {
        return Err("invalid_broadcast_ip".to_string());
    }
    let addr: Ipv4Addr = trimmed
        .parse()
        .map_err(|_| "invalid_broadcast_ip".to_string())?;
    if addr == Ipv4Addr::BROADCAST {
        return Ok(addr);
    }
    let [a, b, _, _] = addr.octets();
    let is_rfc1918 = a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168);
    if is_rfc1918 {
        Ok(addr)
    } else {
        Err("invalid_broadcast_ip".to_string())
    }
}

pub fn send_wol_opts(mac_str: &str, broadcast: &str, port: u16, burst: u8) -> Result<(), String> {
    if port != 7 && port != 9 {
        return Err("invalid_wol_port".to_string());
    }
    let addr = validate_wol_broadcast(broadcast)?;
    let pkt = build_wol_packet(mac_str)?;
    let sock = UdpSocket::bind("0.0.0.0:0").map_err(|e| format!("wol_bind_failed: {e}"))?;
    sock.set_broadcast(true)
        .map_err(|e| format!("wol_broadcast_failed: {e}"))?;
    let count = burst.clamp(1, 5);
    let delays_ms = [0u64, 150, 200, 250, 300];
    for i in 0..count as usize {
        let d = delays_ms.get(i).copied().unwrap_or(200);
        if d > 0 {
            std::thread::sleep(Duration::from_millis(d));
        }
        sock.send_to(&pkt, (addr, port))
            .map_err(|e| format!("wol_send_failed: {e}"))?;
    }
    Ok(())
}

pub fn send_wol(mac_str: &str, broadcast: &str) -> Result<(), String> {
    send_wol_opts(mac_str, broadcast, 9, 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_valid_102_byte_wol_magic_packet() {
        let pkt = build_wol_packet("02:bb:cc:dd:ee:ff").expect("valid unicast mac");
        assert_eq!(&pkt[0..6], &[0xFF; 6]);
        for i in 0..16 {
            let start = 6 + i * 6;
            assert_eq!(&pkt[start..start + 6], &[0x02, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF]);
        }
        assert!(build_wol_packet("invalid").is_err());
        assert!(build_wol_packet("00:00:00:00:00:00").is_err());
        assert!(build_wol_packet("02:00:00:00:00:00").is_err());
        assert!(build_wol_packet("FF:FF:FF:FF:FF:FF").is_err());
        assert!(build_wol_packet("01:00:5e:00:00:01").is_err());
        assert!(build_wol_packet("33:33:00:00:00:01").is_err());
    }

    #[test]
    fn wol_broadcast_validation_enforces_literal_rfc1918_or_255_and_port_7_or_9() {
        assert_eq!(validate_wol_broadcast("255.255.255.255").unwrap(), Ipv4Addr::BROADCAST);
        assert_eq!(
            validate_wol_broadcast("192.168.8.255").unwrap(),
            Ipv4Addr::new(192, 168, 8, 255)
        );
        assert_eq!(
            validate_wol_broadcast("10.0.0.255").unwrap(),
            Ipv4Addr::new(10, 0, 0, 255)
        );
        assert_eq!(
            validate_wol_broadcast("172.16.5.255").unwrap(),
            Ipv4Addr::new(172, 16, 5, 255)
        );
        for bad in [
            "evil.com",
            "evil.com:53",
            "192.168.1.255:53",
            "127.0.0.1",
            "127.255.255.255",
            "169.254.255.255",
            "100.64.0.255",
            "224.0.0.251",
            "8.8.8.8",
            "0.0.0.0",
        ] {
            assert!(validate_wol_broadcast(bad).is_err(), "must reject {bad}");
        }
        assert_eq!(
            send_wol_opts("02:bb:cc:dd:ee:ff", "192.168.8.255", 53, 1).unwrap_err(),
            "invalid_wol_port"
        );
    }
}
