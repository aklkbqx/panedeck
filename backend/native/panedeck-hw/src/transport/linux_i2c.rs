use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::os::raw::c_int;
use std::os::unix::io::AsRawFd;
use std::process::Command;
use std::thread::sleep;
use std::time::Duration;

use super::{SAFE_SNAPSHOT_VCP, STATUS_FAST_VCP, STATUS_FULL_VCP};
use crate::{hex_byte, is_hard_blocked, json_escape, parse_vcp_code, parse_vcp_u16};

#[cfg(not(target_env = "musl"))]
type IoctlReq = std::os::raw::c_ulong;
#[cfg(target_env = "musl")]
type IoctlReq = std::os::raw::c_int;

const I2C_SLAVE: IoctlReq = 0x0703;
const DDC_CHIP_ADDR: c_int = 0x37;

#[link(name = "c")]
extern "C" {
    fn ioctl(fd: c_int, request: IoctlReq, ...) -> c_int;
}

pub(crate) enum I2cOpenError {
    PermissionDenied,
    Unavailable,
}

pub(crate) fn open_i2c_bus(bus_num: u32) -> Result<File, I2cOpenError> {
    let dev = format!("/dev/i2c-{bus_num}");
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(&dev)
        .map_err(|e| match e.kind() {
            ErrorKind::PermissionDenied => I2cOpenError::PermissionDenied,
            _ => I2cOpenError::Unavailable,
        })?;
    if unsafe { ioctl(file.as_raw_fd(), I2C_SLAVE, DDC_CHIP_ADDR) } < 0 {
        return Err(I2cOpenError::Unavailable);
    }
    Ok(file)
}

pub fn verify_ddc_reply_checksum(pkt: &[u8]) -> bool {
    if pkt.len() < 4 {
        return false;
    }
    let len = (pkt[1] & 0x7F) as usize;
    if len == 0 || pkt.len() < 3 + len {
        return false;
    }
    let mut chk = 0x50u8;
    for &b in &pkt[..2 + len] {
        chk ^= b;
    }
    chk == pkt[2 + len]
}

pub(crate) fn i2c_read_vcp(file: &mut File, vcp: u8, retries: usize) -> Result<Option<(u16, u16, u8)>, ()> {
    for _ in 0..retries {
        let mut send = [0x51u8, 0x82, 0x01, vcp, 0x00];
        send[4] = 0x6E ^ send[0] ^ send[1] ^ send[2] ^ send[3];
        if file.write_all(&send).is_err() {
            sleep(Duration::from_millis(35));
            continue;
        }
        sleep(Duration::from_millis(45));
        let mut recv = [0u8; 12];
        let Ok(rn) = file.read(&mut recv) else {
            sleep(Duration::from_millis(35));
            continue;
        };
        if rn < 11 || !verify_ddc_reply_checksum(&recv[..rn]) {
            sleep(Duration::from_millis(35));
            continue;
        }
        if recv[2] == 0x02 && recv[3] == 0x00 && recv[4] == vcp {
            let vtype = recv[5];
            let maxv = u16::from_be_bytes([recv[6], recv[7]]);
            let cur = u16::from_be_bytes([recv[8], recv[9]]);
            return Ok(Some((cur, maxv, vtype)));
        }
        if recv[2] == 0x02 && recv[3] == 0x01 && recv[4] == vcp {
            return Ok(None);
        }
        sleep(Duration::from_millis(35));
    }
    Err(())
}

fn i2c_write_vcp(file: &mut File, vcp: u8, val: u16, retries: usize) -> bool {
    if is_hard_blocked(vcp) {
        return false;
    }
    let hi = (val >> 8) as u8;
    let lo = (val & 0xFF) as u8;
    let mut send = [0x51u8, 0x84, 0x03, vcp, hi, lo, 0x00];
    send[6] = 0x6E ^ send[0] ^ send[1] ^ send[2] ^ send[3] ^ send[4] ^ send[5];
    for _ in 0..retries {
        if file.write_all(&send).is_ok() {
            sleep(Duration::from_millis(55));
            return true;
        }
        sleep(Duration::from_millis(45));
    }
    false
}

fn i2c_read_caps(file: &mut File) -> Option<String> {
    let mut total = Vec::new();
    let mut offset: u16 = 0;
    for _ in 0..128 {
        let mut got_chunk = false;
        let mut eof = false;
        for _ in 0..3 {
            let oh = (offset >> 8) as u8;
            let ol = (offset & 0xFF) as u8;
            let mut send = [0x51u8, 0x83, 0xF3, oh, ol, 0x00];
            send[5] = 0x6E ^ send[0] ^ send[1] ^ send[2] ^ send[3] ^ send[4];
            if file.write_all(&send).is_err() {
                sleep(Duration::from_millis(40));
                continue;
            }
            sleep(Duration::from_millis(50));
            let mut recv = [0u8; 40];
            let Ok(rn) = file.read(&mut recv) else {
                sleep(Duration::from_millis(40));
                continue;
            };
            if rn < 6
                || !verify_ddc_reply_checksum(&recv[..rn])
                || recv[2] != 0xE3
                || u16::from_be_bytes([recv[3], recv[4]]) != offset
            {
                sleep(Duration::from_millis(40));
                continue;
            }
            let data_len = (recv[1] & 0x7F) as isize - 3;
            if data_len <= 0 {
                eof = true;
                break;
            }
            let avail = rn.saturating_sub(6);
            let take = (data_len as usize).min(avail);
            if take == 0 {
                eof = true;
                break;
            }
            total.extend_from_slice(&recv[5..5 + take]);
            offset = offset.saturating_add(take as u16);
            got_chunk = true;
            break;
        }
        if eof || !got_chunk {
            break;
        }
    }
    if total.is_empty() {
        None
    } else {
        Some(String::from_utf8_lossy(&total).to_string())
    }
}

fn parse_terse_byte(tok: &str) -> Option<u8> {
    let s = tok.trim();
    let hex = s
        .strip_prefix("0x")
        .or_else(|| s.strip_prefix("0X"))
        .or_else(|| s.strip_prefix('x'))
        .or_else(|| s.strip_prefix('X'));
    if let Some(h) = hex {
        u8::from_str_radix(h, 16).ok()
    } else {
        s.parse::<u8>().ok()
    }
}

pub fn parse_ddcutil_terse(text: &str) -> Option<(u16, u16)> {
    for line in text.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() >= 5 && parts[2] == "C" {
            if let (Ok(cur), Ok(maxv)) = (parts[3].parse::<u16>(), parts[4].parse::<u16>()) {
                return Some((cur, maxv));
            }
        }
        if parts.len() >= 7 && parts[2] == "CNC" {
            if let (Some(mh), Some(ml), Some(sh), Some(sl)) = (
                parse_terse_byte(parts[3]),
                parse_terse_byte(parts[4]),
                parse_terse_byte(parts[5]),
                parse_terse_byte(parts[6]),
            ) {
                let maxv = u16::from_be_bytes([mh, ml]);
                let cur = u16::from_be_bytes([sh, sl]);
                return Some((cur, maxv));
            }
        }
        if parts.len() >= 4 && parts[2] == "SNC" {
            let tok = parts[3].trim();
            let hex = tok
                .strip_prefix("0x")
                .or_else(|| tok.strip_prefix("0X"))
                .or_else(|| tok.strip_prefix('x'))
                .or_else(|| tok.strip_prefix('X'));
            let cur = if let Some(h) = hex {
                u16::from_str_radix(h, 16).ok()
            } else {
                tok.parse::<u16>().ok()
            };
            if let Some(c) = cur {
                return Some((c, 255));
            }
        }
    }
    None
}

pub(crate) fn ddcutil_get(bus: u32, code: u8) -> Option<(u16, u16)> {
    let hex = format!("0x{code:02X}");
    let out = Command::new("ddcutil")
        .args(["--bus", &bus.to_string(), "--terse", "getvcp", &hex])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    parse_ddcutil_terse(&String::from_utf8_lossy(&out.stdout))
}

fn ddcutil_set(bus: u32, code: u8, val: u16) -> bool {
    if is_hard_blocked(code) {
        return false;
    }
    let hex = format!("0x{code:02X}");
    Command::new("ddcutil")
        .args(["--bus", &bus.to_string(), "setvcp", &hex, &val.to_string()])
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn format_vcp_batch(fd: &mut File, codes: &[u8]) -> Vec<String> {
    let mut entries = Vec::new();
    for &c in codes {
        if is_hard_blocked(c) {
            continue;
        }
        if let Ok(Some((cur, maxv, vtype))) = i2c_read_vcp(fd, c, 2) {
            entries.push(format!(
                "{}:{{\"code\":{},\"current\":{},\"max\":{},\"type\":{}}}",
                json_escape(&hex_byte(c)),
                c,
                cur,
                maxv,
                vtype
            ));
        }
    }
    entries
}

fn dispatch_i2c_set(args: &[String], resolved_idx: usize, fd: &mut File) -> String {
    let Some(code) = args.get(1).and_then(|s| parse_vcp_code(s)) else {
        return "{\"ok\":false,\"error\":\"invalid_vcp_code\"}".to_string();
    };
    if is_hard_blocked(code) {
        return format!(
            "{{\"ok\":false,\"error\":\"blocked_factory_reset_vcp\",\"code\":{}}}",
            json_escape(&hex_byte(code))
        );
    }
    let Some(val) = args.get(2).and_then(|s| parse_vcp_u16(s)) else {
        return "{\"ok\":false,\"error\":\"invalid_vcp_value\"}".to_string();
    };
    if !i2c_write_vcp(fd, code, val, 3) {
        return format!(
            "{{\"ok\":false,\"serviceIndex\":{},\"vcp\":{},\"error\":\"write_failed\"}}",
            resolved_idx,
            json_escape(&hex_byte(code))
        );
    }
    let (verified, cur, maxv) = if code != 0xD6 && code != 0x60 {
        sleep(Duration::from_millis(40));
        match i2c_read_vcp(fd, code, 2) {
            Ok(Some((c, m, _))) => (true, c, m),
            _ => (false, val, 0),
        }
    } else {
        (false, val, 0)
    };
    format!(
        "{{\"ok\":true,\"serviceIndex\":{},\"vcp\":{},\"written\":{},\"verified\":{},\"current\":{},\"max\":{}}}",
        resolved_idx,
        json_escape(&hex_byte(code)),
        val,
        verified,
        cur,
        maxv
    )
}

pub(crate) fn dispatch_i2c(cmd: &str, args: &[String], resolved_idx: usize, fd: &mut File) -> String {
    match cmd {
        "status" | "safe-snapshot" => {
            let codes = if cmd == "safe-snapshot" {
                SAFE_SNAPSHOT_VCP
            } else if args.iter().any(|a| a == "--fast") {
                STATUS_FAST_VCP
            } else {
                STATUS_FULL_VCP
            };
            let entries = format_vcp_batch(fd, codes);
            format!(
                "{{\"ok\":true,\"serviceIndex\":{},\"transport\":\"linux-i2c\",\"responsive\":{},\"values\":{{{}}}}}",
                resolved_idx,
                !entries.is_empty(),
                entries.join(",")
            )
        }
        "get" => {
            let Some(code) = args.get(1).and_then(|s| parse_vcp_code(s)) else {
                return "{\"ok\":false,\"error\":\"invalid_vcp_code\"}".to_string();
            };
            match i2c_read_vcp(fd, code, 3) {
                Ok(Some((cur, maxv, vtype))) => format!(
                    "{{\"ok\":true,\"serviceIndex\":{},\"vcp\":{},\"code\":{},\"current\":{},\"max\":{},\"type\":{}}}",
                    resolved_idx,
                    json_escape(&hex_byte(code)),
                    code,
                    cur,
                    maxv,
                    vtype
                ),
                Ok(None) => format!(
                    "{{\"ok\":false,\"serviceIndex\":{},\"vcp\":{},\"error\":\"unsupported\"}}",
                    resolved_idx,
                    json_escape(&hex_byte(code))
                ),
                Err(()) => format!(
                    "{{\"ok\":false,\"serviceIndex\":{},\"vcp\":{},\"error\":\"no_response\"}}",
                    resolved_idx,
                    json_escape(&hex_byte(code))
                ),
            }
        }
        "set" => dispatch_i2c_set(args, resolved_idx, fd),
        "caps" => {
            let caps = i2c_read_caps(fd).unwrap_or_default();
            format!(
                "{{\"ok\":{},\"serviceIndex\":{},\"length\":{},\"capabilities\":{}}}",
                !caps.is_empty(),
                resolved_idx,
                caps.len(),
                json_escape(&caps)
            )
        }
        "scan" => {
            let all_codes: Vec<u8> = (0u8..=255u8).collect();
            let entries = format_vcp_batch(fd, &all_codes);
            format!(
                "{{\"ok\":true,\"serviceIndex\":{},\"values\":{{{}}}}}",
                resolved_idx,
                entries.join(",")
            )
        }
        "mirror" => "{\"ok\":true,\"mirrored\":false,\"reason\":\"not_applicable_linux\"}".to_string(),
        _ => "{\"ok\":false,\"error\":\"invalid_arguments\"}".to_string(),
    }
}

pub(crate) fn dispatch_ddcutil_fallback(cmd: &str, args: &[String], resolved_idx: usize, bus: u32) -> String {
    match cmd {
        "get" => {
            let Some(code) = args.get(1).and_then(|s| parse_vcp_code(s)) else {
                return "{\"ok\":false,\"error\":\"invalid_vcp_code\"}".to_string();
            };
            if let Some((cur, maxv)) = ddcutil_get(bus, code) {
                return format!(
                    "{{\"ok\":true,\"serviceIndex\":{},\"vcp\":{},\"code\":{},\"current\":{},\"max\":{},\"type\":0}}",
                    resolved_idx,
                    json_escape(&hex_byte(code)),
                    code,
                    cur,
                    maxv
                );
            }
        }
        "set" => {
            let Some(code) = args.get(1).and_then(|s| parse_vcp_code(s)) else {
                return "{\"ok\":false,\"error\":\"invalid_vcp_code\"}".to_string();
            };
            if is_hard_blocked(code) {
                return format!(
                    "{{\"ok\":false,\"error\":\"blocked_factory_reset_vcp\",\"code\":{}}}",
                    json_escape(&hex_byte(code))
                );
            }
            let Some(val) = args.get(2).and_then(|s| parse_vcp_u16(s)) else {
                return "{\"ok\":false,\"error\":\"invalid_vcp_value\"}".to_string();
            };
            if ddcutil_set(bus, code, val) {
                return format!(
                    "{{\"ok\":true,\"serviceIndex\":{},\"vcp\":{},\"written\":{},\"verified\":false,\"current\":{},\"max\":0}}",
                    resolved_idx,
                    json_escape(&hex_byte(code)),
                    val,
                    val
                );
            }
        }
        "status" | "safe-snapshot" => {
            let codes = if cmd == "safe-snapshot" {
                SAFE_SNAPSHOT_VCP
            } else {
                STATUS_FAST_VCP
            };
            let entries: Vec<String> = codes
                .iter()
                .filter_map(|&c| {
                    ddcutil_get(bus, c).map(|(cur, maxv)| {
                        format!(
                            "{}:{{\"code\":{},\"current\":{},\"max\":{},\"type\":0}}",
                            json_escape(&hex_byte(c)),
                            c,
                            cur,
                            maxv
                        )
                    })
                })
                .collect();
            if !entries.is_empty() {
                return format!(
                    "{{\"ok\":true,\"serviceIndex\":{},\"transport\":\"ddcutil\",\"responsive\":true,\"values\":{{{}}}}}",
                    resolved_idx,
                    entries.join(",")
                );
            }
        }
        "caps" => {
            if let Ok(out) = Command::new("ddcutil")
                .args(["--bus", &bus.to_string(), "capabilities"])
                .output()
            {
                if out.status.success() {
                    let caps = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !caps.is_empty() {
                        return format!(
                            "{{\"ok\":true,\"serviceIndex\":{},\"length\":{},\"capabilities\":{}}}",
                            resolved_idx,
                            caps.len(),
                            json_escape(&caps)
                        );
                    }
                }
            }
        }
        _ => {}
    }
    format!(
        "{{\"ok\":false,\"error\":\"i2c_permission_denied\",\"permissionHint\":\"Grant access to /dev/i2c-{bus}: sudo usermod -aG i2c $USER or install udev rule\"}}"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ddcutil_terse_continuous_and_snc() {
        assert_eq!(parse_ddcutil_terse("VCP 10 C 65 100\n"), Some((65, 100)));
        assert_eq!(parse_ddcutil_terse("VCP 60 SNC x11\n"), Some((0x11, 255)));
        assert_eq!(parse_ddcutil_terse("VCP 60 SNC 0x0F\n"), Some((0x0F, 255)));
        assert_eq!(parse_ddcutil_terse("VCP A5 CNC x02 x00 x02 x00\n"), Some((512, 512)));
        assert_eq!(parse_ddcutil_terse("VCP A5 CNC x02 x00 x00 x00\n"), Some((0, 512)));
        assert_eq!(parse_ddcutil_terse("ERR something"), None);
    }

    #[test]
    fn verifies_ddc_reply_xor_checksum() {
        let mut pkt = [0x6E, 0x88, 0x02, 0x00, 0x10, 0x00, 0x00, 0x64, 0x00, 0x48, 0x00];
        let mut chk = 0x50u8;
        for &b in &pkt[..10] {
            chk ^= b;
        }
        pkt[10] = chk;
        assert!(verify_ddc_reply_checksum(&pkt));
        pkt[10] ^= 0x01;
        assert!(!verify_ddc_reply_checksum(&pkt));
    }
}
