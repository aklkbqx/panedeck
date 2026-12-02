//! Input command validation and 2-second deadman key/button release guard for `panedeck-hw`.

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const MIN_HID_USAGE: u16 = 0x04;
pub const MAX_HID_USAGE: u16 = 0xE7;
pub const MAX_TEXT_UTF8_BYTES: usize = 256;
pub const DEADMAN_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InputCommand {
    MouseRel { dx: i16, dy: i16 },
    MouseAbs { x: u16, y: u16 },
    Wheel { dx: i16, dy: i16 },
    MouseBtn { button: u8, down: bool },
    Key { hid: u16, mods: u8, down: bool },
    TextUtf8(String),
    ReleaseAll,
}

#[derive(Debug, Default)]
pub struct DeadmanState {
    pub held_keys: Vec<u16>,
    pub held_buttons: Vec<u8>,
    pub last_activity: Option<Instant>,
}

impl DeadmanState {
    pub fn record(&mut self, cmd: &InputCommand, now: Instant) {
        match cmd {
            InputCommand::Key { hid, down, .. } => {
                if *down {
                    if !self.held_keys.contains(hid) && self.held_keys.len() < 32 {
                        self.held_keys.push(*hid);
                    }
                    self.last_activity = Some(now);
                } else {
                    self.held_keys.retain(|k| k != hid);
                    if self.held_keys.is_empty() && self.held_buttons.is_empty() {
                        self.last_activity = None;
                    } else {
                        self.last_activity = Some(now);
                    }
                }
            }
            InputCommand::MouseBtn { button, down } => {
                if *down {
                    if !self.held_buttons.contains(button) && self.held_buttons.len() < 8 {
                        self.held_buttons.push(*button);
                    }
                    self.last_activity = Some(now);
                } else {
                    self.held_buttons.retain(|b| b != button);
                    if self.held_keys.is_empty() && self.held_buttons.is_empty() {
                        self.last_activity = None;
                    } else {
                        self.last_activity = Some(now);
                    }
                }
            }
            InputCommand::ReleaseAll => {
                self.held_keys.clear();
                self.held_buttons.clear();
                self.last_activity = None;
            }
            _ => {
                if !self.held_keys.is_empty() || !self.held_buttons.is_empty() {
                    self.last_activity = Some(now);
                }
            }
        }
    }

    pub fn has_held(&self) -> bool {
        !self.held_keys.is_empty() || !self.held_buttons.is_empty()
    }

    pub fn is_expired(&self, now: Instant) -> bool {
        if !self.has_held() {
            return false;
        }
        self.last_activity
            .map(|t| now.saturating_duration_since(t) >= DEADMAN_TIMEOUT)
            .unwrap_or(false)
    }

    pub fn take_release_all(&mut self) -> (Vec<u16>, Vec<u8>) {
        let keys = std::mem::take(&mut self.held_keys);
        let buttons = std::mem::take(&mut self.held_buttons);
        self.last_activity = None;
        (keys, buttons)
    }
}

pub fn global_deadman() -> &'static Mutex<DeadmanState> {
    static STATE: OnceLock<Mutex<DeadmanState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(DeadmanState::default()))
}

/// Validates and parses `["input", subcmd, ...]` arguments with strict HID and UTF-8 bounds.
pub fn parse_input_args(args: &[String]) -> Result<InputCommand, &'static str> {
    let sub = args.get(1).map(|s| s.as_str()).unwrap_or("");
    match sub {
        "mouse-rel" => {
            let dx = args
                .get(2)
                .and_then(|s| s.parse::<i32>().ok())
                .ok_or("invalid_mouse_delta")?;
            let dy = args
                .get(3)
                .and_then(|s| s.parse::<i32>().ok())
                .ok_or("invalid_mouse_delta")?;
            Ok(InputCommand::MouseRel {
                dx: dx.clamp(-4096, 4096) as i16,
                dy: dy.clamp(-4096, 4096) as i16,
            })
        }
        "mouse-abs" => {
            let x = args
                .get(2)
                .and_then(|s| s.parse::<u16>().ok())
                .ok_or("invalid_mouse_abs")?;
            let y = args
                .get(3)
                .and_then(|s| s.parse::<u16>().ok())
                .ok_or("invalid_mouse_abs")?;
            Ok(InputCommand::MouseAbs { x, y })
        }
        "wheel" => {
            let dx = args
                .get(2)
                .and_then(|s| s.parse::<i32>().ok())
                .ok_or("invalid_wheel_delta")?;
            let dy = args
                .get(3)
                .and_then(|s| s.parse::<i32>().ok())
                .ok_or("invalid_wheel_delta")?;
            Ok(InputCommand::Wheel {
                dx: dx.clamp(-2048, 2048) as i16,
                dy: dy.clamp(-2048, 2048) as i16,
            })
        }
        "mouse-btn" => {
            let button = args
                .get(2)
                .and_then(|s| s.parse::<u8>().ok())
                .filter(|&b| (1..=5).contains(&b))
                .ok_or("invalid_mouse_button")?;
            let down = match args.get(3).map(|s| s.as_str()) {
                Some("1") | Some("true") => true,
                Some("0") | Some("false") => false,
                _ => return Err("invalid_button_state"),
            };
            Ok(InputCommand::MouseBtn { button, down })
        }
        "key" => {
            let hid = args
                .get(2)
                .and_then(|s| s.parse::<u16>().ok())
                .filter(|&h| (MIN_HID_USAGE..=MAX_HID_USAGE).contains(&h))
                .ok_or("invalid_hid_code")?;
            let mods = args
                .get(3)
                .and_then(|s| s.parse::<u8>().ok())
                .ok_or("invalid_key_mods")?;
            let down = match args.get(4).map(|s| s.as_str()) {
                Some("1") | Some("true") => true,
                Some("0") | Some("false") => false,
                _ => return Err("invalid_key_state"),
            };
            Ok(InputCommand::Key { hid, mods, down })
        }
        "text-utf8" => {
            let Some(text) = args.get(2) else {
                return Err("missing_text_utf8");
            };
            if text.is_empty() {
                return Err("empty_text_utf8");
            }
            if text.len() > MAX_TEXT_UTF8_BYTES {
                return Err("text_utf8_too_long");
            }
            if text.chars().any(|c| {
                let cp = c as u32;
                cp == 0x7F || (cp < 0x20 && c != '\t' && c != '\n' && c != '\r')
            }) {
                return Err("invalid_text_control_char");
            }
            Ok(InputCommand::TextUtf8(text.clone()))
        }
        "release-all" => Ok(InputCommand::ReleaseAll),
        _ => Err("unknown_input_command"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_hid_bounds_and_utf8_cap() {
        let ok_key = parse_input_args(&[
            "input".into(),
            "key".into(),
            "4".into(),
            "0".into(),
            "1".into(),
        ]);
        assert!(ok_key.is_ok());

        let low_hid = parse_input_args(&[
            "input".into(),
            "key".into(),
            "3".into(),
            "0".into(),
            "1".into(),
        ]);
        assert_eq!(low_hid, Err("invalid_hid_code"));

        let high_hid = parse_input_args(&[
            "input".into(),
            "key".into(),
            "232".into(),
            "0".into(),
            "1".into(),
        ]);
        assert_eq!(high_hid, Err("invalid_hid_code"));

        let ok_text = parse_input_args(&["input".into(), "text-utf8".into(), "hello\t\r\nworld".into()]);
        assert_eq!(ok_text, Ok(InputCommand::TextUtf8("hello\t\r\nworld".into())));

        let ctrl_text = parse_input_args(&["input".into(), "text-utf8".into(), "bad\x07bell".into()]);
        assert_eq!(ctrl_text, Err("invalid_text_control_char"));

        let del_text = parse_input_args(&["input".into(), "text-utf8".into(), "bad\x7fdel".into()]);
        assert_eq!(del_text, Err("invalid_text_control_char"));

        let oversized = "a".repeat(MAX_TEXT_UTF8_BYTES + 1);
        let bad_text = parse_input_args(&["input".into(), "text-utf8".into(), oversized]);
        assert_eq!(bad_text, Err("text_utf8_too_long"));

        let zero_btn = parse_input_args(&["input".into(), "mouse-btn".into(), "0".into(), "1".into()]);
        assert_eq!(zero_btn, Err("invalid_mouse_button"));

        let bad_btn = parse_input_args(&["input".into(), "mouse-btn".into(), "9".into(), "1".into()]);
        assert_eq!(bad_btn, Err("invalid_mouse_button"));

        let ok_btn = parse_input_args(&["input".into(), "mouse-btn".into(), "1".into(), "1".into()]);
        assert_eq!(ok_btn, Ok(InputCommand::MouseBtn { button: 1, down: true }));
    }

    #[test]
    fn deadman_expires_after_2s_and_releases_all() {
        let mut st = DeadmanState::default();
        let t0 = Instant::now();
        st.record(&InputCommand::Key { hid: 0xE1, mods: 2, down: true }, t0);
        st.record(&InputCommand::MouseBtn { button: 1, down: true }, t0);
        assert!(st.has_held());
        assert!(!st.is_expired(t0 + Duration::from_millis(1500)));
        assert!(st.is_expired(t0 + Duration::from_millis(2000)));
        let (keys, btns) = st.take_release_all();
        assert_eq!(keys, vec![0xE1]);
        assert_eq!(btns, vec![1]);
        assert!(!st.has_held());
        assert!(!st.is_expired(t0 + Duration::from_secs(5)));
    }
}
