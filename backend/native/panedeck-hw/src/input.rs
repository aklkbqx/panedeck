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
    MouseAbs { x: u16, y: u16, display_id: u16 },
    Wheel { dx: i16, dy: i16 },
    MouseBtn { button: u8, down: bool },
    MouseBtnMods { button: u8, mods: u8, down: bool },
    Key { hid: u16, mods: u8, down: bool },
    TextUtf8(String),
    ReleaseAll,
}

/// Maps HID modifier usage codes (`0xE0..=0xE7`) to the protocol `mods` bitmask.
pub fn modifier_bit_for_hid(hid: u16) -> u8 {
    if (0xE0..=0xE7).contains(&hid) {
        1u8 << (hid - 0xE0)
    } else {
        0
    }
}

#[derive(Debug, Default)]
pub struct DeadmanState {
    pub held_keys: Vec<u16>,
    pub held_buttons: Vec<u8>,
    pub held_mods: u8,
    pub last_activity: Option<Instant>,
    key_mods: Vec<(u16, u8)>,
    button_mods: Vec<(u8, u8)>,
}

impl DeadmanState {
    fn recompute_held_mods(&mut self) {
        let mut mask = 0u8;
        for &hid in &self.held_keys {
            mask |= modifier_bit_for_hid(hid);
        }
        for &(_, m) in &self.key_mods {
            mask |= m;
        }
        for &(_, m) in &self.button_mods {
            mask |= m;
        }
        self.held_mods = mask;
    }

    fn upsert_key_mod(&mut self, hid: u16, mods: u8) {
        if let Some(entry) = self.key_mods.iter_mut().find(|(k, _)| *k == hid) {
            entry.1 = mods;
        } else if self.key_mods.len() < 32 {
            self.key_mods.push((hid, mods));
        }
    }

    fn upsert_button_mod(&mut self, button: u8, mods: u8) {
        if let Some(entry) = self.button_mods.iter_mut().find(|(b, _)| *b == button) {
            entry.1 = mods;
        } else if self.button_mods.len() < 8 {
            self.button_mods.push((button, mods));
        }
    }

    pub fn record(&mut self, cmd: &InputCommand, now: Instant) {
        match cmd {
            InputCommand::Key { hid, mods, down } => {
                if *down {
                    if !self.held_keys.contains(hid) && self.held_keys.len() < 32 {
                        self.held_keys.push(*hid);
                    }
                    let mod_bit = modifier_bit_for_hid(*hid);
                    self.upsert_key_mod(*hid, *mods | mod_bit);
                    self.recompute_held_mods();
                    self.last_activity = Some(now);
                } else {
                    self.held_keys.retain(|k| k != hid);
                    self.key_mods.retain(|(k, _)| k != hid);
                    self.recompute_held_mods();
                    if self.has_held() {
                        self.last_activity = Some(now);
                    } else {
                        self.last_activity = None;
                    }
                }
            }
            InputCommand::MouseBtn { button, down } => {
                self.record_mouse_btn(*button, 0, *down, now);
            }
            InputCommand::MouseBtnMods { button, mods, down } => {
                self.record_mouse_btn(*button, *mods, *down, now);
            }
            InputCommand::ReleaseAll => {
                self.held_keys.clear();
                self.held_buttons.clear();
                self.key_mods.clear();
                self.button_mods.clear();
                self.held_mods = 0;
                self.last_activity = None;
            }
            _ => {
                if self.has_held() {
                    self.last_activity = Some(now);
                }
            }
        }
    }

    fn record_mouse_btn(&mut self, button: u8, mods: u8, down: bool, now: Instant) {
        if down {
            if !self.held_buttons.contains(&button) && self.held_buttons.len() < 8 {
                self.held_buttons.push(button);
            }
            self.upsert_button_mod(button, mods);
            self.recompute_held_mods();
            self.last_activity = Some(now);
        } else {
            self.held_buttons.retain(|b| *b != button);
            self.button_mods.retain(|(b, _)| *b != button);
            self.recompute_held_mods();
            if self.has_held() {
                self.last_activity = Some(now);
            } else {
                self.last_activity = None;
            }
        }
    }

    pub fn has_held(&self) -> bool {
        !self.held_keys.is_empty() || !self.held_buttons.is_empty() || self.held_mods != 0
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
        self.key_mods.clear();
        self.button_mods.clear();
        self.held_mods = 0;
        self.last_activity = None;
        (keys, buttons)
    }
}

pub fn global_deadman() -> &'static Mutex<DeadmanState> {
    static STATE: OnceLock<Mutex<DeadmanState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(DeadmanState::default()))
}

fn parse_mouse_abs_display_id(raw: Option<&str>) -> Result<u16, &'static str> {
    let Some(s) = raw.map(|v| v.trim()).filter(|v| !v.is_empty()) else {
        return Ok(0);
    };
    if let Ok(id) = s.parse::<u16>() {
        return Ok(id);
    }
    if let Some(rest) = s.strip_prefix("win-").or_else(|| s.strip_prefix("drm-")) {
        return rest.parse::<u16>().map_err(|_| "invalid_display_id");
    }
    if let Some(rest) = s.strip_prefix("cg-") {
        if rest.parse::<u32>().is_ok_and(|id| id > 0) {
            return Ok(0);
        }
        return Err("invalid_display_id");
    }
    Err("invalid_display_id")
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
            let display_id = parse_mouse_abs_display_id(args.get(4).map(|s| s.as_str()))?;
            Ok(InputCommand::MouseAbs { x, y, display_id })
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
            let mods = match args.get(4).map(|s| s.trim()).filter(|s| !s.is_empty()) {
                Some(raw) => raw.parse::<u8>().map_err(|_| "invalid_mouse_mods")?,
                None => 0,
            };
            if mods == 0 {
                Ok(InputCommand::MouseBtn { button, down })
            } else {
                Ok(InputCommand::MouseBtnMods { button, mods, down })
            }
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
        assert_eq!(st.held_mods, 0);
        assert!(!st.has_held());
        assert!(!st.is_expired(t0 + Duration::from_secs(5)));
    }

    #[test]
    fn parses_mouse_abs_display_id_and_mouse_btn_mods() {
        assert_eq!(
            parse_input_args(&["input".into(), "mouse-abs".into(), "32000".into(), "16000".into()]),
            Ok(InputCommand::MouseAbs { x: 32000, y: 16000, display_id: 0 })
        );
        assert_eq!(
            parse_input_args(&[
                "input".into(),
                "mouse-abs".into(),
                "100".into(),
                "200".into(),
                "2".into()
            ]),
            Ok(InputCommand::MouseAbs { x: 100, y: 200, display_id: 2 })
        );
        assert_eq!(
            parse_input_args(&[
                "input".into(),
                "mouse-abs".into(),
                "100".into(),
                "200".into(),
                "win-1".into()
            ]),
            Ok(InputCommand::MouseAbs { x: 100, y: 200, display_id: 1 })
        );
        assert_eq!(
            parse_input_args(&[
                "input".into(),
                "mouse-abs".into(),
                "100".into(),
                "200".into(),
                "cg-69734400".into()
            ]),
            Ok(InputCommand::MouseAbs { x: 100, y: 200, display_id: 0 })
        );
        assert_eq!(
            parse_input_args(&[
                "input".into(),
                "mouse-abs".into(),
                "100".into(),
                "200".into(),
                "bad-disp".into()
            ]),
            Err("invalid_display_id")
        );

        assert_eq!(
            parse_input_args(&[
                "input".into(),
                "mouse-btn".into(),
                "3".into(),
                "1".into(),
                "0".into()
            ]),
            Ok(InputCommand::MouseBtn { button: 3, down: true })
        );
        assert_eq!(
            parse_input_args(&[
                "input".into(),
                "mouse-btn".into(),
                "3".into(),
                "1".into(),
                "8".into()
            ]),
            Ok(InputCommand::MouseBtnMods { button: 3, mods: 8, down: true })
        );
        assert_eq!(
            parse_input_args(&[
                "input".into(),
                "mouse-btn".into(),
                "2".into(),
                "0".into(),
                "300".into()
            ]),
            Err("invalid_mouse_mods")
        );
    }

    #[test]
    fn deadman_tracks_held_mods_and_clears_on_release_or_expiry() {
        let mut st = DeadmanState::default();
        let t0 = Instant::now();

        // Synthetic modifier on Key down is tracked even if Key up passes mods=0
        st.record(&InputCommand::Key { hid: 0x06, mods: 0x01, down: true }, t0);
        assert_eq!(st.held_mods, 0x01);
        assert!(st.has_held());
        st.record(&InputCommand::Key { hid: 0x06, mods: 0, down: false }, t0 + Duration::from_millis(20));
        assert_eq!(st.held_mods, 0);
        assert!(!st.has_held());

        // Explicit modifier key stays tracked after modified key releases
        st.record(&InputCommand::Key { hid: 0xE1, mods: 0, down: true }, t0);
        st.record(&InputCommand::Key { hid: 0x06, mods: 0x02, down: true }, t0);
        st.record(&InputCommand::Key { hid: 0x06, mods: 0x02, down: false }, t0);
        assert_eq!(st.held_mods, 0x02);
        assert!(st.has_held());
        st.record(&InputCommand::Key { hid: 0xE1, mods: 0, down: false }, t0);
        assert_eq!(st.held_mods, 0);
        assert!(!st.has_held());

        // MouseBtnMods sets and clears held_mods
        st.record(&InputCommand::MouseBtnMods { button: 3, mods: 0x04, down: true }, t0);
        assert_eq!(st.held_mods, 0x04);
        assert!(st.has_held());
        st.record(&InputCommand::MouseBtn { button: 3, down: false }, t0);
        assert_eq!(st.held_mods, 0);
        assert!(!st.has_held());

        // Standalone held_mods triggers has_held(), deadman expiry, and ReleaseAll clear
        st.held_mods = 0x08;
        st.last_activity = Some(t0);
        assert!(st.has_held());
        assert!(st.is_expired(t0 + DEADMAN_TIMEOUT));
        st.record(&InputCommand::ReleaseAll, t0 + Duration::from_secs(3));
        assert_eq!(st.held_mods, 0);
        assert!(!st.has_held());
    }
}
