use std::net::IpAddr;

pub const MDNS_SERVICE_TYPE: &str = "_panedeck-peer._tcp.local.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredPeer {
    pub name: String,
    pub host: String,
    pub port: u16,
    pub url: String,
    pub os: String,
    pub mac: Option<String>,
    pub broadcast_ip: Option<String>,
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
    pkt.extend_from_slice(&[0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    encode_dns_name(MDNS_SERVICE_TYPE, &mut pkt);
    pkt.extend_from_slice(&[0x00, 0x0c, 0x80, 0x01]);
    pkt
}

/// Builds a compliant mDNS response advertising PTR, SRV, and TXT records for the relay.
pub fn build_mdns_announcement(instance: &str, port: u16, os: &str) -> Vec<u8> {
    build_mdns_announcement_with_wol(instance, port, os, None, None)
}

/// Builds a compliant mDNS response with optional sanitized `mac=` and `bcast=` TXT entries.
pub fn build_mdns_announcement_with_wol(
    instance: &str,
    port: u16,
    os: &str,
    mac: Option<&str>,
    bcast: Option<&str>,
) -> Vec<u8> {
    let instance_label = sanitize_label(instance);
    let fq_instance = format!("{instance_label}.{MDNS_SERVICE_TYPE}");
    let target_host = format!("{instance_label}.local.");

    let mut pkt = Vec::with_capacity(256);
    pkt.extend_from_slice(&[0x00, 0x00, 0x84, 0x00, 0x00, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00]);

    let mut ptr_rdata = Vec::new();
    encode_dns_name(&fq_instance, &mut ptr_rdata);
    push_rr_header(&mut pkt, MDNS_SERVICE_TYPE, 12, 0x0001, 120, &ptr_rdata);

    let mut srv_rdata = Vec::new();
    srv_rdata.extend_from_slice(&0u16.to_be_bytes());
    srv_rdata.extend_from_slice(&0u16.to_be_bytes());
    srv_rdata.extend_from_slice(&port.to_be_bytes());
    encode_dns_name(&target_host, &mut srv_rdata);
    push_rr_header(&mut pkt, &fq_instance, 33, 0x8001, 120, &srv_rdata);

    let mut txt_items = vec![
        format!("name={instance}"),
        format!("port={port}"),
        format!("os={os}"),
        "proto=panedeck-v3".to_string(),
    ];
    if let Some(raw_mac) = mac {
        if crate::build_wol_packet(raw_mac).is_ok() {
            txt_items.push(format!("mac={}", raw_mac.trim().replace('-', ":").to_ascii_uppercase()));
        }
    }
    if let Some(raw_bcast) = bcast {
        if let Ok(ip) = crate::validate_wol_broadcast(raw_bcast) {
            txt_items.push(format!("bcast={ip}"));
        }
    }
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
        let start = off + 1;
        let end = start + len_byte as usize;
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

pub(crate) fn query_wants_panedeck_unicast(pkt: &[u8]) -> Option<bool> {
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

struct ParsedPeerAcc {
    instance_key: Option<String>,
    has_proto: bool,
    name: String,
    txt_port: Option<u16>,
    srv_port: Option<u16>,
    os: String,
    mac: Option<String>,
    broadcast_ip: Option<String>,
}

fn apply_txt_kv(acc: &mut ParsedPeerAcc, kv: &str) {
    if kv == "proto=panedeck-v3" {
        acc.has_proto = true;
    } else if let Some(v) = kv.strip_prefix("name=") {
        if !v.is_empty() {
            acc.name = v.to_string();
        }
    } else if let Some(v) = kv.strip_prefix("port=") {
        if let Ok(p) = v.parse::<u16>() {
            if p > 0 {
                acc.txt_port = Some(p);
            }
        }
    } else if let Some(v) = kv.strip_prefix("os=") {
        if !v.is_empty() {
            acc.os = v.to_string();
        }
    } else if let Some(v) = kv.strip_prefix("mac=") {
        if crate::build_wol_packet(v).is_ok() {
            acc.mac = Some(v.trim().replace('-', ":").to_ascii_uppercase());
        }
    } else if let Some(v) = kv.strip_prefix("bcast=") {
        if let Ok(ip) = crate::validate_wol_broadcast(v) {
            acc.broadcast_ip = Some(ip.to_string());
        }
    }
}

/// Parses DNS question/answer sections to extract a `DiscoveredPeer` from mDNS TXT/SRV records.
pub fn parse_mdns_packet(packet: &[u8], src_ip: IpAddr) -> Option<DiscoveredPeer> {
    if packet.len() < 12 {
        return None;
    }
    let qdcount = read_u16_be(packet, 4)? as usize;
    let total_rr = (read_u16_be(packet, 6)? as usize)
        .saturating_add(read_u16_be(packet, 8)? as usize)
        .saturating_add(read_u16_be(packet, 10)? as usize);

    let mut off = 12usize;
    for _ in 0..qdcount {
        let (_qname, next) = read_dns_name(packet, off)?;
        off = next.checked_add(4)?;
        if off > packet.len() {
            return None;
        }
    }

    let mut acc = ParsedPeerAcc {
        instance_key: None,
        has_proto: false,
        name: format!("PaneDeck Peer ({src_ip})"),
        txt_port: None,
        srv_port: None,
        os: "unknown".to_string(),
        mac: None,
        broadcast_ip: None,
    };

    for _ in 0..total_rr {
        let Some((rr_name, next)) = read_dns_name(packet, off) else {
            break;
        };
        let Some(rtype) = read_u16_be(packet, next) else {
            break;
        };
        let Some(rdlength) = read_u16_be(packet, next + 8).map(|v| v as usize) else {
            break;
        };
        let Some(rdata_start) = next.checked_add(10) else {
            break;
        };
        let Some(rdata_end) = rdata_start.checked_add(rdlength) else {
            break;
        };
        let Some(rdata) = packet.get(rdata_start..rdata_end) else {
            break;
        };
        off = rdata_end;

        let rr_lc = rr_name.to_ascii_lowercase();
        if !rr_lc.contains("_panedeck-peer._tcp.local.") || rr_lc == MDNS_SERVICE_TYPE {
            continue;
        }
        if rtype == 33 || rtype == 16 {
            if let Some(ref pinned) = acc.instance_key {
                if pinned != &rr_lc {
                    continue;
                }
            } else {
                acc.instance_key = Some(rr_lc);
            }
        }
        if rtype == 33 && rdata.len() >= 6 {
            if let Some(p) = read_u16_be(rdata, 4).filter(|&p| p > 0) {
                acc.srv_port = Some(p);
            }
        } else if rtype == 16 {
            for kv in parse_txt_rdata(rdata) {
                apply_txt_kv(&mut acc, &kv);
            }
        }
    }

    if !acc.has_proto {
        return None;
    }
    let port = acc.srv_port.or(acc.txt_port).unwrap_or(3850);

    let host = src_ip.to_string();
    let url = match src_ip {
        IpAddr::V4(_) => format!("http://{host}:{port}"),
        IpAddr::V6(_) => format!("http://[{host}]:{port}"),
    };
    Some(DiscoveredPeer {
        name: acc.name,
        host,
        port,
        url,
        os: acc.os,
        mac: acc.mac,
        broadcast_ip: acc.broadcast_ip,
    })
}
