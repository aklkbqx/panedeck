use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::time::{Duration, Instant};

use super::mdns_wire::query_wants_panedeck_unicast;

pub use super::mdns_wire::{
    build_mdns_announcement, build_mdns_announcement_with_wol, build_mdns_query, parse_mdns_packet,
    DiscoveredPeer, MDNS_SERVICE_TYPE,
};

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
    let mut consecutive_errs = 0u32;
    while Instant::now() < deadline {
        match sock.recv_from(&mut buf) {
            Ok((len, addr)) => {
                consecutive_errs = 0;
                if let Some(peer) = parse_mdns_packet(&buf[..len], addr.ip()) {
                    if !found.iter().any(|p| p.url == peer.url) {
                        found.push(peer);
                    }
                }
            }
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                if !found.is_empty() {
                    break;
                }
                continue;
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => {
                consecutive_errs += 1;
                if consecutive_errs >= 8 {
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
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
    spawn_mdns_responder_with_wol(instance, port, os, None, None);
}

pub fn spawn_mdns_responder_with_wol(
    instance: String,
    port: u16,
    os: String,
    mac: Option<String>,
    bcast: Option<String>,
) {
    std::thread::spawn(move || {
        let Some(sock) = bind_mdns_socket(5353) else {
            return;
        };
        let mcast = Ipv4Addr::new(224, 0, 0, 251);
        let _ = sock.join_multicast_v4(&mcast, &Ipv4Addr::UNSPECIFIED);
        let ann = build_mdns_announcement_with_wol(
            &instance,
            port,
            &os,
            mac.as_deref(),
            bcast.as_deref(),
        );
        let _ = sock.send_to(&ann, (mcast, 5353));
        let mut buf = [0u8; 1500];
        loop {
            match sock.recv_from(&mut buf) {
                Ok((len, addr)) => {
                    if let Some(unicast) = query_wants_panedeck_unicast(&buf[..len]) {
                        let target: SocketAddr = if unicast {
                            addr
                        } else {
                            SocketAddr::from((mcast, 5353))
                        };
                        let _ = sock.send_to(&ann, target);
                    }
                }
                Err(e)
                    if e.kind() == std::io::ErrorKind::Interrupted
                        || e.kind() == std::io::ErrorKind::WouldBlock
                        || e.kind() == std::io::ErrorKind::ConnectionReset =>
                {
                    continue;
                }
                Err(_) => {
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::IpAddr;

    #[test]
    fn mdns_announcement_round_trips_through_parser() {
        let pkt = build_mdns_announcement_with_wol(
            "Workstation-Win",
            3850,
            "windows",
            Some("02:42:ac:11:00:20"),
            Some("192.168.50.255"),
        );
        let parsed = parse_mdns_packet(&pkt, IpAddr::V4(Ipv4Addr::new(192, 168, 50, 20)))
            .expect("should parse own mDNS announcement");
        assert_eq!(parsed.name, "Workstation-Win");
        assert_eq!(parsed.port, 3850);
        assert_eq!(parsed.os, "windows");
        assert_eq!(parsed.url, "http://192.168.50.20:3850");
        assert_eq!(parsed.mac.as_deref(), Some("02:42:AC:11:00:20"));
        assert_eq!(parsed.broadcast_ip.as_deref(), Some("192.168.50.255"));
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
