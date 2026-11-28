use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::time::{Duration, Instant};

pub const MDNS_SERVICE_TYPE: &str = "_panedeck-peer._tcp.local.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredPeer {
    pub name: String,
    pub host: String,
    pub port: u16,
    pub url: String,
    pub os: String,
}

fn encode_dns_name(name: &str, out: &mut Vec<u8>) {
    for label in name.trim_end_matches('.').split('.') {
        let bytes = label.as_bytes();
        if bytes.is_empty() || bytes.len() > 63 {
            continue;
        }
        out.push(bytes.len() as u8);
        out.extend_from_slice(bytes);
    }
    out.push(0);
}

fn push_rr_header(out: &mut Vec<u8>, name: &str, rtype: u16, rclass: u16, ttl: u32, rdata: &[u8]) {
    encode_dns_name(name, out);
    out.extend_from_slice(&rtype.to_be_bytes());
    out.extend_from_slice(&rclass.to_be_bytes());
    out.extend_from_slice(&ttl.to_be_bytes());
    out.extend_from_slice(&(rdata.len() as u16).to_be_bytes());
    out.extend_from_slice(rdata);
}

fn sanitize_label(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect();
    let trimmed = cleaned.trim_matches('-');
    if trimmed.is_empty() {
        "panedeck-peer".to_string()
    } else {
        trimmed.chars().take(63).collect()
    }
}

/// Builds an mDNS PTR query packet for `_panedeck-peer._tcp.local.` with the QU bit (`0x8001`).
pub fn build_mdns_query() -> Vec<u8> {
    let mut pkt = Vec::with_capacity(64);
    // Transaction ID (0), Flags (0), QDCOUNT=1, ANCOUNT=0, NSCOUNT=0, ARCOUNT=0
    pkt.extend_from_slice(&[0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    encode_dns_name(MDNS_SERVICE_TYPE, &mut pkt);
    // QTYPE = PTR (12), QCLASS = IN | QU (0x8001)
    pkt.extend_from_slice(&[0x00, 0x0c, 0x80, 0x01]);
    pkt
}

/// Builds a compliant mDNS response advertising PTR, SRV, and TXT records for the relay.
pub fn build_mdns_announcement(instance: &str, port: u16, os: &str) -> Vec<u8> {
    let instance_label = sanitize_label(instance);
    let fq_instance = format!("{instance_label}.{MDNS_SERVICE_TYPE}");
    let target_host = format!("{instance_label}.local.");

    let mut pkt = Vec::with_capacity(256);
    // Flags = 0x8400 (Response, Authoritative), QDCOUNT=0, ANCOUNT=3, NSCOUNT=0, ARCOUNT=0
    pkt.extend_from_slice(&[0x00, 0x00, 0x84, 0x00, 0x00, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00]);

    // PTR: _panedeck-peer._tcp.local. -> <instance>._panedeck-peer._tcp.local.
    let mut ptr_rdata = Vec::new();
    encode_dns_name(&fq_instance, &mut ptr_rdata);
    push_rr_header(&mut pkt, MDNS_SERVICE_TYPE, 12, 0x0001, 120, &ptr_rdata);

    // SRV: <instance>._panedeck-peer._tcp.local. -> target <instance>.local.:port
    let mut srv_rdata = Vec::new();
    srv_rdata.extend_from_slice(&0u16.to_be_bytes()); // priority
    srv_rdata.extend_from_slice(&0u16.to_be_bytes()); // weight
    srv_rdata.extend_from_slice(&port.to_be_bytes());
    encode_dns_name(&target_host, &mut srv_rdata);
    push_rr_header(&mut pkt, &fq_instance, 33, 0x8001, 120, &srv_rdata);

    // TXT: <instance>._panedeck-peer._tcp.local. -> key=value metadata
    let txt_items = [
        format!("name={instance}"),
        format!("port={port}"),
        format!("os={os}"),
        "proto=panedeck-v3".to_string(),
    ];
    let mut txt_rdata = Vec::new();
    for item in &txt_items {
        let b = item.as_bytes();
        if b.len() <= 255 {
            txt_rdata.push(b.len() as u8);
            txt_rdata.extend_from_slice(b);
        }
    }
    push_rr_header(&mut pkt, &fq_instance, 16, 0x8001, 120, &txt_rdata);

    pkt
}

fn read_u16_be(pkt: &[u8], off: usize) -> Option<u16> {
    let slice = pkt.get(off..off + 2)?;
    Some(u16::from_be_bytes([slice[0], slice[1]]))
}

/// Walks a DNS name (handling compression pointers safely) and returns `(decoded, next_offset)`.
fn read_dns_name(pkt: &[u8], mut off: usize) -> Option<(String, usize)> {
    let mut labels: Vec<String> = Vec::new();
    let mut jumped = false;
    let mut return_off = 0usize;
    let mut hops = 0usize;

    loop {
        if off >= pkt.len() || hops > 64 {
            return None;
        }
        hops += 1;
        let len_byte = pkt[off];
        if len_byte == 0 {
            if !jumped {
                return_off = off + 1;
            }
            break;
        }
        if (len_byte & 0xC0) == 0xC0 {
            let ptr = read_u16_be(pkt, off)? & 0x3FFF;
            if !jumped {
                return_off = off + 2;
                jumped = true;
            }
            off = ptr as usize;
            continue;
        }
        if (len_byte & 0xC0) != 0 {
            return None;
        }
        let label_len = len_byte as usize;
        let start = off + 1;
        let end = start + label_len;
        let bytes = pkt.get(start..end)?;
        labels.push(String::from_utf8_lossy(bytes).into_owned());
        off = end;
    }

    Some((format!("{}.", labels.join(".")), return_off))
}

fn parse_txt_rdata(rdata: &[u8]) -> Vec<String> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos < rdata.len() {
        let len = rdata[pos] as usize;
        pos += 1;
        if pos + len > rdata.len() {
            break;
        }
        if len > 0 {
            out.push(String::from_utf8_lossy(&rdata[pos..pos + len]).into_owned());
        }
        pos += len;
    }
    out
}

fn query_wants_panedeck_unicast(pkt: &[u8]) -> Option<bool> {
    if pkt.len() < 12 {
        return None;
    }
    let flags = read_u16_be(pkt, 2)?;
    if (flags & 0x8000) != 0 {
        return None;
    }
    let qdcount = read_u16_be(pkt, 4)? as usize;
    let mut off = 12usize;
    for _ in 0..qdcount {
        let (qname, next) = read_dns_name(pkt, off)?;
        let _qtype = read_u16_be(pkt, next)?;
        let qclass = read_u16_be(pkt, next + 2)?;
        off = next + 4;
        if qname.eq_ignore_ascii_case(MDNS_SERVICE_TYPE) {
            return Some((qclass & 0x8000) != 0);
        }
    }
    None
}

/// Parses DNS question/answer sections to extract a `DiscoveredPeer` from mDNS TXT/SRV records.
pub fn parse_mdns_packet(packet: &[u8], src_ip: IpAddr) -> Option<DiscoveredPeer> {
    if packet.len() < 12 {
        return None;
    }
    let qdcount = read_u16_be(packet, 4)? as usize;
    let ancount = read_u16_be(packet, 6)? as usize;
    let nscount = read_u16_be(packet, 8)? as usize;
    let arcount = read_u16_be(packet, 10)? as usize;

    let mut off = 12usize;
    for _ in 0..qdcount {
        let (_qname, next) = read_dns_name(packet, off)?;
        off = next.checked_add(4)?;
        if off > packet.len() {
            return None;
        }
    }

    let total_rr = ancount.saturating_add(nscount).saturating_add(arcount);
    let mut has_proto = false;
    let mut name = format!("PaneDeck Peer ({src_ip})");
    let mut port: u16 = 3850;
    let mut srv_port: Option<u16> = None;
    let mut os = "unknown".to_string();

    for _ in 0..total_rr {
        let (rr_name, next) = read_dns_name(packet, off)?;
        let rtype = read_u16_be(packet, next)?;
        let _rclass = read_u16_be(packet, next + 2)?;
        let rdlength = read_u16_be(packet, next + 8)? as usize;
        let rdata_start = next + 10;
        let rdata_end = rdata_start.checked_add(rdlength)?;
        let rdata = packet.get(rdata_start..rdata_end)?;
        off = rdata_end;

        if !rr_name.to_ascii_lowercase().contains("_panedeck-peer._tcp.local.") {
            continue;
        }

        if rtype == 33 && rdata.len() >= 6 {
            if let Some(p) = read_u16_be(rdata, 4) {
                if p > 0 {
                    srv_port = Some(p);
                }
            }
        } else if rtype == 16 {
            for kv in parse_txt_rdata(rdata) {
                if kv == "proto=panedeck-v3" {
                    has_proto = true;
                } else if let Some(v) = kv.strip_prefix("name=") {
                    if !v.is_empty() {
                        name = v.to_string();
                    }
                } else if let Some(v) = kv.strip_prefix("port=") {
                    if let Ok(p) = v.parse::<u16>() {
                        if p > 0 {
                            port = p;
                        }
                    }
                } else if let Some(v) = kv.strip_prefix("os=") {
                    if !v.is_empty() {
                        os = v.to_string();
                    }
                }
            }
        }
    }

    if !has_proto {
        return None;
    }
    if let Some(sp) = srv_port {
        if port == 3850 && sp != 3850 {
            port = sp;
        }
    }

    let host = src_ip.to_string();
    let url = match src_ip {
        IpAddr::V4(_) => format!("http://{host}:{port}"),
        IpAddr::V6(_) => format!("http://[{host}]:{port}"),
    };
    Some(DiscoveredPeer {
        name,
        host,
        port,
        url,
        os,
    })
}

/// Sends an mDNS PTR query to 224.0.0.251:5353 and collects responding PaneDeck peers.
pub fn discover_peers(timeout_ms: u64) -> Vec<DiscoveredPeer> {
    let mut found: Vec<DiscoveredPeer> = Vec::new();
    let Ok(sock) = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)) else {
        return found;
    };
    let _ = sock.set_read_timeout(Some(Duration::from_millis(120)));
    let query = build_mdns_query();
    let _ = sock.send_to(&query, (Ipv4Addr::new(224, 0, 0, 251), 5353));

    let deadline = Instant::now() + Duration::from_millis(timeout_ms.clamp(200, 3000));
    let mut buf = [0u8; 1500];
    while Instant::now() < deadline {
        match sock.recv_from(&mut buf) {
            Ok((len, addr)) => {
                if let Some(peer) = parse_mdns_packet(&buf[..len], addr.ip()) {
                    if !found.iter().any(|p| p.url == peer.url) {
                        found.push(peer);
                    }
                }
            }
            Err(_) => continue,
        }
    }
    found
}

#[cfg(unix)]
fn bind_mdns_socket(port: u16) -> Option<UdpSocket> {
    use std::os::unix::io::FromRawFd;

    #[repr(C)]
    struct SockAddrIn {
        #[cfg(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd",
            target_os = "dragonfly"
        ))]
        sin_len: u8,
        #[cfg(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd",
            target_os = "dragonfly"
        ))]
        sin_family: u8,
        #[cfg(not(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd",
            target_os = "dragonfly"
        )))]
        sin_family: u16,
        sin_port: u16,
        sin_addr: u32,
        sin_zero: [u8; 8],
    }

    extern "C" {
        fn socket(domain: i32, ty: i32, protocol: i32) -> i32;
        fn setsockopt(fd: i32, level: i32, name: i32, value: *const i32, len: u32) -> i32;
        fn bind(fd: i32, addr: *const SockAddrIn, len: u32) -> i32;
        fn close(fd: i32) -> i32;
    }

    const AF_INET: i32 = 2;
    const SOCK_DGRAM: i32 = 2;
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    ))]
    const SOL_SOCKET: i32 = 0xffff;
    #[cfg(target_os = "linux")]
    const SOL_SOCKET: i32 = 1;
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    ))]
    const SO_REUSEADDR: i32 = 0x0004;
    #[cfg(target_os = "linux")]
    const SO_REUSEADDR: i32 = 2;
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    ))]
    const SO_REUSEPORT: i32 = 0x0200;
    #[cfg(target_os = "linux")]
    const SO_REUSEPORT: i32 = 15;

    unsafe {
        let fd = socket(AF_INET, SOCK_DGRAM, 0);
        if fd < 0 {
            return None;
        }
        let yes: i32 = 1;
        let _ = setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, std::mem::size_of::<i32>() as u32);
        let _ = setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, &yes, std::mem::size_of::<i32>() as u32);

        let sa = SockAddrIn {
            #[cfg(any(
                target_os = "macos",
                target_os = "ios",
                target_os = "freebsd",
                target_os = "openbsd",
                target_os = "netbsd",
                target_os = "dragonfly"
            ))]
            sin_len: std::mem::size_of::<SockAddrIn>() as u8,
            sin_family: AF_INET as _,
            sin_port: port.to_be(),
            sin_addr: 0,
            sin_zero: [0; 8],
        };
        if bind(fd, &sa, std::mem::size_of::<SockAddrIn>() as u32) != 0 {
            close(fd);
            return UdpSocket::bind((Ipv4Addr::UNSPECIFIED, port)).ok();
        }
        Some(UdpSocket::from_raw_fd(fd))
    }
}

#[cfg(windows)]
fn bind_mdns_socket(port: u16) -> Option<UdpSocket> {
    use std::os::windows::io::FromRawSocket;

    #[repr(C)]
    struct SockAddrIn {
        sin_family: i16,
        sin_port: u16,
        sin_addr: u32,
        sin_zero: [u8; 8],
    }

    #[link(name = "ws2_32")]
    extern "system" {
        fn socket(af: i32, ty: i32, protocol: i32) -> usize;
        fn setsockopt(s: usize, level: i32, optname: i32, optval: *const i32, optlen: i32) -> i32;
        fn bind(s: usize, name: *const SockAddrIn, namelen: i32) -> i32;
        fn closesocket(s: usize) -> i32;
    }

    const INVALID_SOCKET: usize = !0usize;
    const AF_INET: i32 = 2;
    const SOCK_DGRAM: i32 = 2;
    const SOL_SOCKET: i32 = 0xffff;
    const SO_REUSEADDR: i32 = 0x0004;

    unsafe {
        let s = socket(AF_INET, SOCK_DGRAM, 0);
        if s == INVALID_SOCKET {
            return UdpSocket::bind((Ipv4Addr::UNSPECIFIED, port)).ok();
        }
        let yes: i32 = 1;
        let _ = setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &yes, std::mem::size_of::<i32>() as i32);
        let sa = SockAddrIn {
            sin_family: AF_INET as i16,
            sin_port: port.to_be(),
            sin_addr: 0,
            sin_zero: [0; 8],
        };
        if bind(s, &sa, std::mem::size_of::<SockAddrIn>() as i32) != 0 {
            closesocket(s);
            return UdpSocket::bind((Ipv4Addr::UNSPECIFIED, port)).ok();
        }
        Some(UdpSocket::from_raw_socket(s as _))
    }
}

/// Best-effort mDNS responder thread answering `_panedeck-peer._tcp.local.` queries.
pub fn spawn_mdns_responder(instance: String, port: u16, os: String) {
    std::thread::spawn(move || {
        let Some(sock) = bind_mdns_socket(5353) else {
            return;
        };
        let mcast = Ipv4Addr::new(224, 0, 0, 251);
        let _ = sock.join_multicast_v4(&mcast, &Ipv4Addr::UNSPECIFIED);
        let ann = build_mdns_announcement(&instance, port, &os);
        let _ = sock.send_to(&ann, (mcast, 5353));
        let mut buf = [0u8; 1500];
        while let Ok((len, addr)) = sock.recv_from(&mut buf) {
            if let Some(unicast) = query_wants_panedeck_unicast(&buf[..len]) {
                let target: SocketAddr = if unicast {
                    addr
                } else {
                    SocketAddr::from((mcast, 5353))
                };
                let _ = sock.send_to(&ann, target);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mdns_announcement_round_trips_through_parser() {
        let pkt = build_mdns_announcement("Workstation-Win", 3850, "windows");
        let parsed = parse_mdns_packet(&pkt, IpAddr::V4(Ipv4Addr::new(192, 168, 50, 20)))
            .expect("should parse own mDNS announcement");
        assert_eq!(parsed.name, "Workstation-Win");
        assert_eq!(parsed.port, 3850);
        assert_eq!(parsed.os, "windows");
        assert_eq!(parsed.url, "http://192.168.50.20:3850");
    }

    #[test]
    fn mdns_handles_long_instance_names_over_32_bytes() {
        let long_name = "Studio-Workstation-40Char-Display-Relay-Node";
        assert!(long_name.len() > 40);
        let pkt = build_mdns_announcement(long_name, 3910, "linux");
        let parsed = parse_mdns_packet(&pkt, IpAddr::V4(Ipv4Addr::new(10, 0, 0, 42)))
            .expect("should parse >40 char TXT name cleanly without control-char splitting");
        assert_eq!(parsed.name, long_name);
        assert_eq!(parsed.port, 3910);
        assert_eq!(parsed.os, "linux");
        assert_eq!(parsed.url, "http://10.0.0.42:3910");
    }
}
