//! Pure-MIT Linux display transport:
//! - Direct /dev/i2c-* ioctl DDC/CI engine
//! - /sys/class/drm/card*-* EDID + mode + I2C bus discovery
//! - /sys/class/backlight/* laptop brightness
//! - Optional out-of-process `ddcutil` CLI fallback when /dev/i2c-* is EACCES

use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::os::raw::c_int;
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::thread::sleep;
use std::time::Duration;

use super::{parse_service_flag, parse_str_flag, SAFE_SNAPSHOT_VCP, STATUS_FAST_VCP, STATUS_FULL_VCP};
use crate::edid::{derive_aspect_ratio, make_display_fingerprint, parse_edid, EdidInfo};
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

fn gamma_map() -> &'static Mutex<Vec<(String, i32)>> {
    static MAP: OnceLock<Mutex<Vec<(String, i32)>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(Vec::new()))
}

enum I2cOpenError {
    PermissionDenied,
    Unavailable,
}

fn open_i2c_bus(bus_num: u32) -> Result<File, I2cOpenError> {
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

fn i2c_read_vcp(file: &mut File, vcp: u8, retries: usize) -> Result<Option<(u16, u16, u8)>, ()> {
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
            if rn < 6 || recv[2] != 0xE3 {
                sleep(Duration::from_millis(40));
                continue;
            }
            let roff = u16::from_be_bytes([recv[3], recv[4]]);
            if roff != offset {
                sleep(Duration::from_millis(40));
                continue;
            }
            let len = (recv[1] & 0x7F) as isize;
            let data_len = len - 3;
            if data_len <= 0 {
                eof = true;
                break;
            }
            let take = (data_len as usize).min(recv.len().saturating_sub(5));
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

struct LinuxDisplayEntry {
    index: usize,
    connector: String,
    name: String,
    builtin: bool,
    i2c_bus: Option<u32>,
    backlight_dir: Option<PathBuf>,
    width: u32,
    height: u32,
    refresh_hz: u32,
    edid: Option<EdidInfo>,
}

fn find_i2c_bus_in_connector(conn_dir: &Path) -> Option<u32> {
    let candidates = [conn_dir.join("ddc").join("i2c-dev"), conn_dir.to_path_buf()];
    for base in candidates {
        if let Ok(rd) = fs::read_dir(&base) {
            for ent in rd.flatten() {
                let name = ent.file_name().to_string_lossy().to_string();
                if let Some(rest) = name.strip_prefix("i2c-") {
                    if let Ok(n) = rest.parse::<u32>() {
                        return Some(n);
                    }
                }
            }
        }
    }
    None
}

fn backlight_priority(name: &str) -> u8 {
    if name.starts_with("intel_backlight") || name.starts_with("amdgpu_bl") {
        0
    } else if name.starts_with("apple") || name.starts_with("gmux") {
        1
    } else if name.starts_with("nvidia") || name.starts_with("nouveau") {
        2
    } else if name.starts_with("acpi_video") {
        4
    } else {
        3
    }
}

fn find_backlight_dir() -> Option<PathBuf> {
    let rd = fs::read_dir("/sys/class/backlight").ok()?;
    let mut dirs: Vec<(u8, String, PathBuf)> = rd
        .flatten()
        .filter_map(|ent| {
            let p = ent.path();
            if p.join("brightness").exists() && p.join("max_brightness").exists() {
                let name = ent.file_name().to_string_lossy().to_string();
                Some((backlight_priority(&name), name, p))
            } else {
                None
            }
        })
        .collect();
    dirs.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    dirs.into_iter().next().map(|(_, _, p)| p)
}

fn parse_drm_mode(raw: &str) -> (u32, u32, u32) {
    let first = raw.lines().next().unwrap_or("").trim();
    let (wh, hz) = first.split_once('@').unwrap_or((first, "60"));
    let (w, h) = wh.split_once('x').unwrap_or(("0", "0"));
    (
        w.parse().unwrap_or(0),
        h.parse().unwrap_or(0),
        hz.parse::<f64>().map(|v| v.round() as u32).unwrap_or(60),
    )
}

fn enumerate_drm_displays() -> Vec<LinuxDisplayEntry> {
    let mut out = Vec::new();
    let Ok(rd) = fs::read_dir("/sys/class/drm") else {
        return out;
    };
    let mut dirs: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    dirs.sort();

    let backlight = find_backlight_dir();

    for dir in dirs {
        let Some(fname) = dir.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !fname.starts_with("card") || !fname.contains('-') {
            continue;
        }
        let status = fs::read_to_string(dir.join("status")).unwrap_or_default();
        if status.trim() != "connected" {
            continue;
        }
        let connector = fname.split_once('-').map(|(_, c)| c).unwrap_or(fname).to_string();
        let builtin = connector.starts_with("eDP")
            || connector.starts_with("LVDS")
            || connector.starts_with("DSI");
        let edid = fs::read(dir.join("edid")).ok().and_then(|b| parse_edid(&b));
        let modes_raw = fs::read_to_string(dir.join("modes")).unwrap_or_default();
        let (mw, mh, hz) = parse_drm_mode(&modes_raw);
        let width = if mw > 0 {
            mw
        } else {
            edid.as_ref().and_then(|e| e.native_width).unwrap_or(0)
        };
        let height = if mh > 0 {
            mh
        } else {
            edid.as_ref().and_then(|e| e.native_height).unwrap_or(0)
        };
        let i2c_bus = if builtin {
            None
        } else {
            find_i2c_bus_in_connector(&dir)
        };
        let name = if builtin {
            edid.as_ref()
                .and_then(|e| e.name.clone())
                .unwrap_or_else(|| format!("Built-in ({connector})"))
        } else if let Some(ref e) = edid {
            e.name
                .clone()
                .unwrap_or_else(|| format!("{} {:04X}", e.pnp_id, e.product_code))
        } else {
            connector.clone()
        };

        out.push(LinuxDisplayEntry {
            index: out.len(),
            connector,
            name,
            builtin,
            i2c_bus,
            backlight_dir: if builtin { backlight.clone() } else { None },
            width,
            height,
            refresh_hz: hz,
            edid,
        });
    }
    out
}

pub fn parse_ddcutil_terse(text: &str) -> Option<(u16, u16)> {
    // Terse formats: "VCP 10 C 65 100" or "VCP 60 SNC x11"
    for line in text.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() >= 5 && parts[2] == "C" {
            if let (Ok(cur), Ok(maxv)) = (parts[3].parse::<u16>(), parts[4].parse::<u16>()) {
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

fn ddcutil_get(bus: u32, code: u8) -> Option<(u16, u16)> {
    let hex = format!("0x{code:02X}");
    let out = Command::new("ddcutil")
        .args(["--bus", &bus.to_string(), "--terse", "getvcp", &hex])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    parse_ddcutil_terse(&text)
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

fn handle_gamma(args: &[String], displays: &[LinuxDisplayEntry]) -> String {
    let cmd = args.first().map(|s| s.as_str()).unwrap_or("");
    let did_arg = parse_str_flag(args, "--display");
    let target = did_arg
        .and_then(|id| {
            displays
                .iter()
                .find(|d| format!("drm-{}", d.index) == id || d.connector == id)
        })
        .or_else(|| displays.first());
    let id_str = target
        .map(|d| format!("drm-{}", d.index))
        .unwrap_or_else(|| "drm-0".to_string());

    if cmd == "gamma-get" {
        if let Some(bl_dir) = target.and_then(|d| d.backlight_dir.as_ref()) {
            let cur: f64 = fs::read_to_string(bl_dir.join("brightness"))
                .ok()
                .and_then(|s| s.trim().parse().ok())
                .unwrap_or(0.0);
            let max: f64 = fs::read_to_string(bl_dir.join("max_brightness"))
                .ok()
                .and_then(|s| s.trim().parse().ok())
                .unwrap_or(100.0);
            let pct = if max > 0.0 {
                ((cur / max) * 100.0).round() as i32
            } else {
                100
            };
            return format!(
                "{{\"ok\":true,\"displayId\":{},\"brightness\":{},\"transport\":\"linux-backlight\"}}",
                json_escape(&id_str),
                pct.clamp(0, 100)
            );
        }
        let pct = gamma_map()
            .lock()
            .ok()
            .and_then(|m| m.iter().find(|(k, _)| k == &id_str).map(|(_, v)| *v))
            .unwrap_or(100);
        return format!(
            "{{\"ok\":true,\"displayId\":{},\"brightness\":{},\"transport\":\"software-gamma\"}}",
            json_escape(&id_str),
            pct
        );
    }

    let Some(pct) = args.get(1).and_then(|s| s.parse::<i32>().ok()) else {
        return "{\"ok\":false,\"error\":\"missing_brightness\"}".to_string();
    };
    let clamped = pct.clamp(0, 100);

    if let Some(bl_dir) = target.and_then(|d| d.backlight_dir.as_ref()) {
        let max_val: f64 = fs::read_to_string(bl_dir.join("max_brightness"))
            .ok()
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(100.0);
        let raw = ((clamped as f64 / 100.0) * max_val)
            .round()
            .max(1.0)
            .min(max_val) as u32;
        if fs::write(bl_dir.join("brightness"), raw.to_string()).is_ok() {
            return format!(
                "{{\"ok\":true,\"displayId\":{},\"brightness\":{},\"transport\":\"linux-backlight\"}}",
                json_escape(&id_str),
                clamped
            );
        }
    }

    let scale = 0.15 + 0.85 * (clamped as f64 / 100.0);
    if let Some(conn) = target.map(|d| d.connector.as_str()) {
        for cand in drm_to_xrandr_candidates(conn) {
            if Command::new("xrandr")
                .args([
                    "--output",
                    &cand,
                    "--brightness",
                    &format!("{scale:.2}"),
                ])
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
            {
                if let Ok(mut map) = gamma_map().lock() {
                    if let Some(entry) = map.iter_mut().find(|(k, _)| k == &id_str) {
                        entry.1 = clamped;
                    } else {
                        map.push((id_str.clone(), clamped));
                    }
                }
                return format!(
                    "{{\"ok\":true,\"displayId\":{},\"brightness\":{},\"transport\":\"software-gamma\"}}",
                    json_escape(&id_str),
                    clamped
                );
            }
        }
    }

    "{\"ok\":false,\"error\":\"linux_dimming_unavailable\"}".to_string()
}

pub fn drm_to_xrandr_candidates(conn: &str) -> Vec<String> {
    let mut cands = Vec::new();
    let push_uniq = |list: &mut Vec<String>, s: String| {
        if !s.is_empty() && !list.contains(&s) {
            list.push(s);
        }
    };
    push_uniq(&mut cands, conn.to_string());
    if let Some(suffix) = conn.strip_prefix("HDMI-A-") {
        push_uniq(&mut cands, format!("HDMI-{suffix}"));
    } else if let Some(suffix) = conn.strip_prefix("HDMI-B-") {
        push_uniq(&mut cands, format!("HDMI-{suffix}"));
    } else if let Some(suffix) = conn.strip_prefix("DisplayPort-") {
        push_uniq(&mut cands, format!("DP-{suffix}"));
    }
    if let Some((head, num)) = conn.rsplit_once('-') {
        if num.chars().all(|c| c.is_ascii_digit()) {
            push_uniq(&mut cands, format!("{head}{num}"));
        }
    }
    cands
}

pub fn dispatch(args: &[String]) -> String {
    let cmd = args.first().map(|s| s.as_str()).unwrap_or("");
    let no_ddc_probe = args.iter().any(|a| a == "--no-ddc-probe" || a == "--fast");
    let displays = enumerate_drm_displays();

    if cmd == "gamma-set" || cmd == "gamma-get" {
        return handle_gamma(args, &displays);
    }

    if cmd == "wake" {
        let _ = Command::new("xset").args(["dpms", "force", "on"]).status();
        return "{\"ok\":true,\"via\":\"linux-dpms\"}".to_string();
    }

    if cmd == "displays" {
        let mut items = Vec::new();
        for d in &displays {
            let pnp = d.edid.as_ref().map(|e| e.pnp_id.clone()).unwrap_or_default();
            let model_hex = d
                .edid
                .as_ref()
                .map(|e| format!("0x{:04X}", e.product_code))
                .unwrap_or_else(|| "0x0000".to_string());
            let mut ddc_ok = false;
            if !no_ddc_probe {
                if let Some(bus) = d.i2c_bus {
                    match open_i2c_bus(bus) {
                        Ok(mut fd) => {
                            ddc_ok = matches!(i2c_read_vcp(&mut fd, 0x10, 1), Ok(Some(_)))
                                || matches!(i2c_read_vcp(&mut fd, 0x60, 1), Ok(Some(_)));
                        }
                        Err(I2cOpenError::PermissionDenied) => {
                            ddc_ok = ddcutil_get(bus, 0x10).is_some();
                        }
                        Err(I2cOpenError::Unavailable) => {}
                    }
                }
            }
            let transport = if ddc_ok {
                "linux-i2c"
            } else if d.backlight_dir.is_some() {
                "linux-backlight"
            } else {
                "software-gamma"
            };
            let aspect = derive_aspect_ratio(d.width, d.height);
            let id = format!("drm-{}", d.index);
            let fp = make_display_fingerprint(
                &pnp,
                d.edid.as_ref().map(|e| e.product_code).unwrap_or(0),
                d.index,
            );
            items.push(format!(
                "{{\"id\":{},\"fingerprint\":{},\"index\":{},\"serviceIndex\":{},\"name\":{},\"connector\":{},\"edidPnp\":{},\"modelHex\":{},\"pixelWidth\":{},\"pixelHeight\":{},\"refreshHz\":{},\"aspectRatio\":{},\"builtin\":{},\"isMain\":{},\"asleep\":false,\"mirrored\":false,\"ddcSupported\":{},\"transport\":{}}}",
                json_escape(&id),
                json_escape(&fp),
                d.index,
                d.index,
                json_escape(&d.name),
                json_escape(&d.connector),
                json_escape(&pnp),
                json_escape(&model_hex),
                d.width,
                d.height,
                d.refresh_hz,
                json_escape(aspect),
                d.builtin,
                d.index == 0,
                ddc_ok,
                json_escape(transport)
            ));
        }
        return format!("{{\"ok\":true,\"displays\":[{}]}}", items.join(","));
    }

    if cmd == "display" {
        let primary = displays.iter().find(|d| !d.builtin).or_else(|| displays.first());
        let Some(d) = primary else {
            return "{\"ok\":true,\"asleep\":true,\"physicalCount\":0,\"mirrored\":false,\"ghostExtendedRisk\":false}".to_string();
        };
        let pnp = d.edid.as_ref().map(|e| e.pnp_id.as_str()).unwrap_or("");
        let model_hex = d
            .edid
            .as_ref()
            .map(|e| format!("0x{:04X}", e.product_code))
            .unwrap_or_else(|| "0x0000".to_string());
        return format!(
            "{{\"ok\":true,\"name\":{},\"pixelWidth\":{},\"pixelHeight\":{},\"refreshHz\":{},\"asleep\":false,\"physicalCount\":{},\"mirrored\":false,\"ghostExtendedRisk\":false,\"edidPnp\":{},\"modelHex\":{}}}",
            json_escape(&d.name),
            d.width,
            d.height,
            d.refresh_hz,
            displays.len(),
            json_escape(pnp),
            json_escape(&model_hex)
        );
    }

    if cmd == "list" {
        let mut eps = Vec::new();
        for d in &displays {
            let Some(bus) = d.i2c_bus else { continue };
            let mut responsive = false;
            let mut bright = 0u16;
            let mut input_val = 0u16;
            if let Ok(mut fd) = open_i2c_bus(bus) {
                if let Ok(Some((b, _, _))) = i2c_read_vcp(&mut fd, 0x10, 2) {
                    responsive = true;
                    bright = b;
                    if let Ok(Some((iv, _, _))) = i2c_read_vcp(&mut fd, 0x60, 2) {
                        input_val = iv;
                    }
                }
            }
            eps.push(format!(
                "{{\"index\":{},\"location\":{},\"bus\":{},\"responsive\":{},\"brightness\":{},\"input\":{}}}",
                d.index,
                json_escape(&d.name),
                bus,
                responsive,
                bright,
                input_val
            ));
        }
        return format!("{{\"ok\":true,\"endpoints\":[{}]}}", eps.join(","));
    }

    let req_idx = parse_service_flag(args);
    let target = req_idx
        .and_then(|idx| displays.get(idx))
        .or_else(|| displays.iter().find(|d| d.i2c_bus.is_some()));

    let Some(target_disp) = target else {
        return "{\"ok\":false,\"error\":\"No responsive external DDC endpoint available\"}"
            .to_string();
    };
    let Some(bus) = target_disp.i2c_bus else {
        return "{\"ok\":false,\"error\":\"display_has_no_i2c_bus\"}".to_string();
    };

    let fd_res = open_i2c_bus(bus);
    match fd_res {
        Ok(mut fd) => dispatch_i2c(cmd, args, target_disp.index, &mut fd),
        Err(I2cOpenError::PermissionDenied) => dispatch_ddcutil_fallback(cmd, args, target_disp.index, bus),
        Err(I2cOpenError::Unavailable) => {
            "{\"ok\":false,\"error\":\"i2c_device_unavailable\"}".to_string()
        }
    }
}

fn dispatch_i2c(cmd: &str, args: &[String], resolved_idx: usize, fd: &mut File) -> String {
    match cmd {
        "status" | "safe-snapshot" => {
            let codes = if cmd == "safe-snapshot" {
                SAFE_SNAPSHOT_VCP
            } else if args.iter().any(|a| a == "--fast") {
                STATUS_FAST_VCP
            } else {
                STATUS_FULL_VCP
            };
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
            let responsive = !entries.is_empty();
            format!(
                "{{\"ok\":true,\"serviceIndex\":{},\"transport\":\"linux-i2c\",\"responsive\":{},\"values\":{{{}}}}}",
                resolved_idx,
                responsive,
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
            let mut entries = Vec::new();
            for code in 0u8..=255u8 {
                if is_hard_blocked(code) {
                    continue;
                }
                if let Ok(Some((cur, maxv, vtype))) = i2c_read_vcp(fd, code, 2) {
                    entries.push(format!(
                        "{}:{{\"code\":{},\"current\":{},\"max\":{},\"type\":{}}}",
                        json_escape(&hex_byte(code)),
                        code,
                        cur,
                        maxv,
                        vtype
                    ));
                }
            }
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

fn dispatch_ddcutil_fallback(cmd: &str, args: &[String], resolved_idx: usize, bus: u32) -> String {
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
                    "{{\"ok\":true,\"serviceIndex\":{},\"vcp\":{},\"written\":{},\"verified\":false,\"current\":{},\"max\":100}}",
                    resolved_idx,
                    json_escape(&hex_byte(code)),
                    val,
                    val
                );
            }
        }
        "status" => {
            let mut entries = Vec::new();
            for &c in STATUS_FAST_VCP {
                if let Some((cur, maxv)) = ddcutil_get(bus, c) {
                    entries.push(format!(
                        "{}:{{\"code\":{},\"current\":{},\"max\":{},\"type\":0}}",
                        json_escape(&hex_byte(c)),
                        c,
                        cur,
                        maxv
                    ));
                }
            }
            if !entries.is_empty() {
                return format!(
                    "{{\"ok\":true,\"serviceIndex\":{},\"transport\":\"ddcutil\",\"responsive\":true,\"values\":{{{}}}}}",
                    resolved_idx,
                    entries.join(",")
                );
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

    #[test]
    fn maps_drm_connectors_to_xrandr_candidates() {
        assert_eq!(
            drm_to_xrandr_candidates("HDMI-A-1"),
            vec!["HDMI-A-1", "HDMI-1", "HDMI-A1"]
        );
        assert!(drm_to_xrandr_candidates("eDP-1").contains(&"eDP1".to_string()));
    }
}
