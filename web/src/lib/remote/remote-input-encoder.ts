/**
 * Little-endian binary input frame encoder matching PaneDeck Remote Protocol (#9):
 * - Channel 1 (unreliable / unordered, maxRetransmits=0):
 *     0x01 mouse_rel (9B) | 0x02 mouse_abs (11B) | 0x03 wheel (9B) | 0x04 touch (4 + 10*N B)
 * - Channel 2 (reliable / ordered):
 *     0x10 mouse_btn (5B) | 0x11 key (7B) | 0x12 text_utf8 (3 + N B)
 *     0x13 combo (2 + 2*N B) | 0x14 release_all (1B)
 */
export { domCodeToHid, HID_KEY, MOD_BIT, modMaskFromEvent } from "./remote-hid-codes";
import { domCodeToHid, HID_KEY, MOD_BIT } from "./remote-hid-codes";

export const INPUT_SENTINEL = "\u200B";

const SOFT_CHAR_HID_MAP: Record<string, { hid: number; shift?: boolean }> = {
  " ": { hid: HID_KEY.SPACE },
  "-": { hid: HID_KEY.MINUS },
  "=": { hid: HID_KEY.EQUAL },
  "[": { hid: HID_KEY.BRACKET_LEFT },
  "]": { hid: HID_KEY.BRACKET_RIGHT },
  "\\": { hid: HID_KEY.BACKSLASH },
  ";": { hid: HID_KEY.SEMICOLON },
  "'": { hid: HID_KEY.QUOTE },
  "`": { hid: HID_KEY.BACKQUOTE },
  ",": { hid: HID_KEY.COMMA },
  ".": { hid: HID_KEY.PERIOD },
  "/": { hid: HID_KEY.SLASH },
  "!": { hid: HID_KEY.DIGIT1, shift: true },
  "@": { hid: HID_KEY.DIGIT2, shift: true },
  "#": { hid: HID_KEY.DIGIT3, shift: true },
  "$": { hid: HID_KEY.DIGIT4, shift: true },
  "%": { hid: HID_KEY.DIGIT5, shift: true },
  "^": { hid: HID_KEY.DIGIT6, shift: true },
  "&": { hid: HID_KEY.DIGIT7, shift: true },
  "*": { hid: HID_KEY.DIGIT8, shift: true },
  "(": { hid: HID_KEY.DIGIT9, shift: true },
  ")": { hid: HID_KEY.DIGIT0, shift: true },
  "_": { hid: HID_KEY.MINUS, shift: true },
  "+": { hid: HID_KEY.EQUAL, shift: true },
  "{": { hid: HID_KEY.BRACKET_LEFT, shift: true },
  "}": { hid: HID_KEY.BRACKET_RIGHT, shift: true },
  "|": { hid: HID_KEY.BACKSLASH, shift: true },
  ":": { hid: HID_KEY.SEMICOLON, shift: true },
  '"': { hid: HID_KEY.QUOTE, shift: true },
  "~": { hid: HID_KEY.BACKQUOTE, shift: true },
  "<": { hid: HID_KEY.COMMA, shift: true },
  ">": { hid: HID_KEY.PERIOD, shift: true },
  "?": { hid: HID_KEY.SLASH, shift: true },
};

export function resolveSoftCharHid(ch: string): { hid: number; extraMods: number } | null {
  if (ch.length !== 1) return null;
  if (/^[a-zA-Z]$/.test(ch)) {
    const hid = domCodeToHid(`Key${ch.toUpperCase()}`);
    return hid !== null ? { hid, extraMods: 0 } : null;
  }
  if (/^[0-9]$/.test(ch)) {
    const hid = domCodeToHid(`Digit${ch}`);
    return hid !== null ? { hid, extraMods: 0 } : null;
  }
  const punct = SOFT_CHAR_HID_MAP[ch];
  if (!punct) return null;
  return { hid: punct.hid, extraMods: punct.shift ? MOD_BIT.SHIFT : 0 };
}

export function extractComposedText(data: string | null | undefined, inputValue: string): string {
  const raw = data || inputValue;
  return raw.replaceAll(INPUT_SENTINEL, "");
}

export const REMOTE_OPCODE = {
  MOUSE_REL: 0x01,
  MOUSE_ABS: 0x02,
  WHEEL: 0x03,
  TOUCH: 0x04,
  MOUSE_BTN: 0x10,
  KEY: 0x11,
  TEXT_UTF8: 0x12,
  COMBO: 0x13,
  RELEASE_ALL: 0x14,
  RESIZE_DISPLAY: 0x20,
  CLIPBOARD: 0x21,
  QUALITY_HINT: 0x22,
  TELEMETRY_PING: 0x30,
  TELEMETRY_PONG: 0x31,
  VIDEO_CHUNK: 0x50,
  AUDIO_CHUNK: 0x51,
} as const;

export const MAX_CLIPBOARD_BYTES = 65_536;
export const MAX_TEXT_UTF8_BYTES = 256;
export const MAX_COMBO_KEYS = 6;
export const MIN_HID_CODE = 0x04;
export const MAX_HID_CODE = 0xe7;

const textEncoder = new TextEncoder();

export interface TouchWirePoint {
  id: number;
  /** 0=down, 1=move, 2=up, 3=cancel */
  state: number;
  xNorm: number;
  yNorm: number;
  pressure?: number;
  flags?: number;
}

function clampI16(v: number): number {
  return Math.max(-32768, Math.min(32767, Math.round(v)));
}

function clampU16(v: number): number {
  return Math.max(0, Math.min(65535, Math.round(v)));
}

export function encodeMouseRel(seq: number, dx: number, dy: number, flags = 0): ArrayBuffer {
  const buf = new ArrayBuffer(9);
  const dv = new DataView(buf);
  dv.setUint8(0, REMOTE_OPCODE.MOUSE_REL);
  dv.setUint16(1, seq & 0xffff, true);
  dv.setInt16(3, clampI16(dx), true);
  dv.setInt16(5, clampI16(dy), true);
  dv.setUint16(7, flags & 0xffff, true);
  return buf;
}

export function encodeMouseAbs(
  seq: number,
  xNorm01: number,
  yNorm01: number,
  displayId = 0,
  flags = 0
): ArrayBuffer {
  const buf = new ArrayBuffer(11);
  const dv = new DataView(buf);
  dv.setUint8(0, REMOTE_OPCODE.MOUSE_ABS);
  dv.setUint16(1, seq & 0xffff, true);
  dv.setUint16(3, clampU16(xNorm01 * 65535), true);
  dv.setUint16(5, clampU16(yNorm01 * 65535), true);
  dv.setUint16(7, displayId & 0xffff, true);
  dv.setUint16(9, flags & 0xffff, true);
  return buf;
}

export function encodeWheel(seq: number, dx: number, dy: number, flags = 0): ArrayBuffer {
  const buf = new ArrayBuffer(9);
  const dv = new DataView(buf);
  dv.setUint8(0, REMOTE_OPCODE.WHEEL);
  dv.setUint16(1, seq & 0xffff, true);
  dv.setInt16(3, clampI16(dx), true);
  dv.setInt16(5, clampI16(dy), true);
  dv.setUint16(7, flags & 0xffff, true);
  return buf;
}

export function encodeTouch(seq: number, points: TouchWirePoint[]): ArrayBuffer {
  const count = Math.min(10, points.length);
  const buf = new ArrayBuffer(4 + count * 10);
  const dv = new DataView(buf);
  dv.setUint8(0, REMOTE_OPCODE.TOUCH);
  dv.setUint16(1, seq & 0xffff, true);
  dv.setUint8(3, count);
  let off = 4;
  for (let i = 0; i < count; i++) {
    const p = points[i]!;
    dv.setUint8(off, p.id & 0xff);
    dv.setUint8(off + 1, p.state & 0xff);
    dv.setUint16(off + 2, clampU16(p.xNorm * 65535), true);
    dv.setUint16(off + 4, clampU16(p.yNorm * 65535), true);
    dv.setUint16(off + 6, clampU16((p.pressure ?? 0.5) * 65535), true);
    dv.setUint16(off + 8, (p.flags ?? 0) & 0xffff, true);
    off += 10;
  }
  return buf;
}

export function encodeMouseBtn(btn: number, down: boolean, mods = 0): ArrayBuffer {
  const buf = new ArrayBuffer(5);
  const dv = new DataView(buf);
  dv.setUint8(0, REMOTE_OPCODE.MOUSE_BTN);
  dv.setUint8(1, Math.max(1, Math.min(5, btn)));
  dv.setUint8(2, down ? 1 : 0);
  dv.setUint16(3, mods & 0xffff, true);
  return buf;
}

export function encodeKey(
  hidCode: number,
  down: boolean,
  repeat = false,
  mods = 0
): ArrayBuffer {
  const buf = new ArrayBuffer(7);
  const dv = new DataView(buf);
  dv.setUint8(0, REMOTE_OPCODE.KEY);
  dv.setUint16(1, hidCode & 0xffff, true);
  dv.setUint8(3, down ? 1 : 0);
  dv.setUint8(4, repeat ? 1 : 0);
  dv.setUint16(5, mods & 0xffff, true);
  return buf;
}

function isAllowedTextCodePoint(code: number): boolean {
  if (code === 0x09 || code === 0x0a || code === 0x0d) return true;
  if (code < 0x20 || code === 0x7f) return false;
  return true;
}

export function sanitizeUtf8InputText(text: string): string {
  if (!text) return "";
  let out = "";
  let used = 0;
  for (const cp of text) {
    const code = cp.codePointAt(0);
    if (code === undefined || !isAllowedTextCodePoint(code)) continue;
    const b = textEncoder.encode(cp).byteLength;
    if (used + b > MAX_TEXT_UTF8_BYTES) break;
    out += cp;
    used += b;
  }
  return out;
}

export function encodeTextUtf8(text: string): ArrayBuffer | null {
  const sanitized = sanitizeUtf8InputText(text);
  if (!sanitized) return null;
  const bytes = textEncoder.encode(sanitized);
  const len = bytes.byteLength;
  if (len === 0 || len > MAX_TEXT_UTF8_BYTES) return null;
  const buf = new ArrayBuffer(3 + len);
  const dv = new DataView(buf);
  dv.setUint8(0, REMOTE_OPCODE.TEXT_UTF8);
  dv.setUint16(1, len, true);
  new Uint8Array(buf, 3).set(bytes);
  return buf;
}

export function encodeCombo(hidCodes: number[]): ArrayBuffer {
  const valid: number[] = [];
  for (const raw of hidCodes) {
    if (Number.isInteger(raw) && raw >= MIN_HID_CODE && raw <= MAX_HID_CODE) {
      valid.push(raw);
      if (valid.length >= MAX_COMBO_KEYS) break;
    }
  }
  const count = valid.length;
  const buf = new ArrayBuffer(2 + count * 2);
  const dv = new DataView(buf);
  dv.setUint8(0, REMOTE_OPCODE.COMBO);
  dv.setUint8(1, count);
  for (let i = 0; i < count; i++) {
    dv.setUint16(2 + i * 2, valid[i]!, true);
  }
  return buf;
}

export function encodeReleaseAll(): ArrayBuffer {
  const buf = new ArrayBuffer(1);
  new DataView(buf).setUint8(0, REMOTE_OPCODE.RELEASE_ALL);
  return buf;
}

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}
