import type { DdcRunner } from "./ddc";

const AGENT_HID_MIN = 0x04;
const AGENT_HID_MAX = 0xe7;
const AGENT_MAX_COMBO_KEYS = 6;
const AGENT_MAX_TEXT_BYTES = 256;
const AGENT_MAX_INPUT_QUEUE = 64;

function parseStrictInt(raw: unknown, min: number, max: number): number | null {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) return null;
  return raw;
}

function parseStrictFinite(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return raw;
}

function parseStrictDownFlag(raw: unknown): "0" | "1" | null {
  if (typeof raw === "boolean") return raw ? "1" : "0";
  if (raw === 1) return "1";
  if (raw === 0) return "0";
  return null;
}

export function hasDisallowedControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) {
      return true;
    }
  }
  return false;
}

function modifierMaskForHid(hid: number): number {
  if (hid >= 0xe0 && hid <= 0xe7) return 1 << (hid - 0xe0);
  return 0;
}

function expandComboHids(hids: number[]): string[][] {
  let heldMods = 0;
  const downs: string[][] = [];
  for (const hid of hids) {
    const bit = modifierMaskForHid(hid);
    heldMods |= bit;
    downs.push(["input", "key", String(hid), String(bit ? 0 : heldMods), "1"]);
  }
  const ups: string[][] = [];
  for (const hid of [...hids].reverse()) {
    const bit = modifierMaskForHid(hid);
    const modsForKey = bit ? 0 : heldMods;
    ups.push(["input", "key", String(hid), String(modsForKey), "0"]);
    heldMods &= ~bit;
  }
  return [...downs, ...ups];
}

function decodeBinaryInputFrame(bytes: Uint8Array): string[][] | null {
  if (bytes.byteLength === 0 || bytes.byteLength > 4096) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const op = bytes[0];
  if (op === 0x01 && bytes.byteLength === 9) {
    const dx = Math.max(-4096, Math.min(4096, view.getInt16(3, true)));
    const dy = Math.max(-4096, Math.min(4096, view.getInt16(5, true)));
    return [["input", "mouse-rel", String(dx), String(dy)]];
  }
  if (op === 0x02 && bytes.byteLength === 11) {
    const x = view.getUint16(3, true);
    const y = view.getUint16(5, true);
    const displayId = view.getUint16(7, true);
    return [["input", "mouse-abs", String(x), String(y), String(displayId)]];
  }
  if (op === 0x03 && bytes.byteLength === 9) {
    const dx = Math.max(-2048, Math.min(2048, view.getInt16(3, true)));
    const dy = Math.max(-2048, Math.min(2048, view.getInt16(5, true)));
    return [["input", "wheel", String(dx), String(dy)]];
  }
  if (op === 0x10 && bytes.byteLength === 5) {
    const btn = bytes[1]!;
    const down = bytes[2]!;
    const mods = view.getUint16(3, true) & 0xff;
    if (btn < 1 || btn > 5 || (down !== 0 && down !== 1)) return null;
    return [["input", "mouse-btn", String(btn), String(down), String(mods)]];
  }
  if (op === 0x11 && bytes.byteLength === 7) {
    const hid = view.getUint16(1, true);
    const down = bytes[3]!;
    const mods = view.getUint16(5, true) & 0xff;
    if (hid < AGENT_HID_MIN || hid > AGENT_HID_MAX || (down !== 0 && down !== 1)) return null;
    return [["input", "key", String(hid), String(mods), String(down)]];
  }
  if (op === 0x12 && bytes.byteLength >= 3) {
    const len = view.getUint16(1, true);
    if (len === 0 || len > AGENT_MAX_TEXT_BYTES || bytes.byteLength !== 3 + len) return null;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(3, 3 + len));
      if (hasDisallowedControlChars(text)) return null;
      return [["input", "text-utf8", text]];
    } catch {
      // Invalid UTF-8 byte sequence in binary text frame; fail-closed by dropping frame
      return null;
    }
  }
  if (op === 0x13 && bytes.byteLength >= 2) {
    const count = bytes[1]!;
    if (count < 1 || count > AGENT_MAX_COMBO_KEYS || bytes.byteLength !== 2 + count * 2) return null;
    const hids: number[] = [];
    for (let i = 0; i < count; i++) {
      const hid = view.getUint16(2 + i * 2, true);
      if (hid < AGENT_HID_MIN || hid > AGENT_HID_MAX) return null;
      hids.push(hid);
    }
    return expandComboHids(hids);
  }
  if (op === 0x14 && bytes.byteLength === 1) return [["input", "release-all"]];
  if (op === 0x30 && bytes.byteLength === 1) return [["input", "ping"]];
  return null;
}

function decodeJsonInputFrame(m: Record<string, unknown>): string[][] | null {
  if (m.type === "ping" || m.type === "keepalive") return [["input", "ping"]];
  if (m.type === "mouse_rel") {
    const rawDx = parseStrictFinite(m.dx);
    const rawDy = parseStrictFinite(m.dy);
    if (rawDx === null || rawDy === null) return null;
    const dx = Math.max(-4096, Math.min(4096, Math.round(rawDx)));
    const dy = Math.max(-4096, Math.min(4096, Math.round(rawDy)));
    return [["input", "mouse-rel", String(dx), String(dy)]];
  }
  if (m.type === "mouse_abs") {
    const rawX = parseStrictFinite(m.x);
    const rawY = parseStrictFinite(m.y);
    if (rawX === null || rawY === null) return null;
    const x = Math.max(0, Math.min(65535, Math.round(rawX)));
    const y = Math.max(0, Math.min(65535, Math.round(rawY)));
    let disp: string;
    if (m.displayId === undefined) {
      disp = "0";
    } else if (typeof m.displayId === "string" && m.displayId.trim()) {
      disp = m.displayId.trim().slice(0, 32);
    } else {
      const dispInt = parseStrictInt(m.displayId, 0, 65535);
      if (dispInt === null) return null;
      disp = String(dispInt);
    }
    return [["input", "mouse-abs", String(x), String(y), disp]];
  }
  if (m.type === "wheel") {
    const rawDx = parseStrictFinite(m.dx);
    const rawDy = parseStrictFinite(m.dy);
    if (rawDx === null || rawDy === null) return null;
    const dx = Math.max(-2048, Math.min(2048, Math.round(rawDx)));
    const dy = Math.max(-2048, Math.min(2048, Math.round(rawDy)));
    return [["input", "wheel", String(dx), String(dy)]];
  }
  if (m.type === "mouse_btn") {
    const btn = parseStrictInt(m.button, 1, 5);
    const mods = m.mods === undefined ? 0 : parseStrictInt(m.mods, 0, 255);
    const down = parseStrictDownFlag(m.down);
    if (btn === null || mods === null || down === null) return null;
    return [["input", "mouse-btn", String(btn), down, String(mods)]];
  }
  if (m.type === "key") {
    const hid = parseStrictInt(m.hid, AGENT_HID_MIN, AGENT_HID_MAX);
    const mods = m.mods === undefined ? 0 : parseStrictInt(m.mods, 0, 255);
    const down = parseStrictDownFlag(m.down);
    if (hid === null || mods === null || down === null) return null;
    return [["input", "key", String(hid), String(mods), down]];
  }
  if (m.type === "text_utf8" && typeof m.text === "string") {
    const encoded = new TextEncoder().encode(m.text);
    if (encoded.byteLength === 0 || encoded.byteLength > AGENT_MAX_TEXT_BYTES) return null;
    if (hasDisallowedControlChars(m.text)) return null;
    return [["input", "text-utf8", m.text]];
  }
  if (m.type === "combo" && Array.isArray(m.hids)) {
    if (m.hids.length < 1 || m.hids.length > AGENT_MAX_COMBO_KEYS) return null;
    const hids: number[] = [];
    for (const item of m.hids) {
      const hid = parseStrictInt(item, AGENT_HID_MIN, AGENT_HID_MAX);
      if (hid === null) return null;
      hids.push(hid);
    }
    return expandComboHids(hids);
  }
  if (m.type === "release_all") return [["input", "release-all"]];
  return null;
}

export function decodeAgentInputFrame(raw: unknown): string[][] | null {
  if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) {
    return decodeBinaryInputFrame(raw instanceof Uint8Array ? raw : new Uint8Array(raw));
  }
  if (raw && typeof raw === "object") {
    return decodeJsonInputFrame(raw as Record<string, unknown>);
  }
  return null;
}

function tryCoalesceTail(queue: string[][], cmd: string[]): boolean {
  const tail = queue[queue.length - 1];
  if (!tail || tail[0] !== "input" || cmd[0] !== "input" || tail[1] !== cmd[1]) return false;
  if (cmd[1] === "mouse-rel") {
    const dx = Math.max(-4096, Math.min(4096, Number(tail[2]) + Number(cmd[2])));
    const dy = Math.max(-4096, Math.min(4096, Number(tail[3]) + Number(cmd[3])));
    tail[2] = String(dx);
    tail[3] = String(dy);
    return true;
  }
  if (cmd[1] === "wheel") {
    const dx = Math.max(-2048, Math.min(2048, Number(tail[2]) + Number(cmd[2])));
    const dy = Math.max(-2048, Math.min(2048, Number(tail[3]) + Number(cmd[3])));
    tail[2] = String(dx);
    tail[3] = String(dy);
    return true;
  }
  if (cmd[1] === "mouse-abs") {
    tail[2] = cmd[2]!;
    tail[3] = cmd[3]!;
    tail[4] = cmd[4] ?? "0";
    return true;
  }
  if (cmd[1] === "ping") return true;
  return false;
}

function isCoalescablePointer(cmd: string[]): boolean {
  return cmd[0] === "input" && (cmd[1] === "mouse-rel" || cmd[1] === "mouse-abs" || cmd[1] === "wheel" || cmd[1] === "ping");
}

function isReleaseCommand(cmd: string[]): boolean {
  if (cmd[0] !== "input") return false;
  if (cmd[1] === "release-all") return true;
  if (cmd[1] === "key" && cmd[4] === "0") return true;
  if (cmd[1] === "mouse-btn" && cmd[3] === "0") return true;
  return false;
}

function pushBoundedCommand(
  queue: string[][],
  cmd: string[],
  onEvict?: (evicted: string[]) => void
): boolean {
  if (tryCoalesceTail(queue, cmd)) return true;
  if (queue.length >= AGENT_MAX_INPUT_QUEUE) {
    if (isCoalescablePointer(cmd)) {
      const idx = queue.findIndex((entry) => isCoalescablePointer(entry));
      if (idx >= 0) queue.splice(idx, 1);
      else return false;
    } else {
      let idx = queue.findIndex((entry) => isCoalescablePointer(entry));
      if (idx < 0) idx = queue.findIndex((entry) => !isReleaseCommand(entry));
      if (idx >= 0) {
        const [evicted] = queue.splice(idx, 1);
        if (evicted) onEvict?.(evicted);
      } else if (!isReleaseCommand(cmd)) {
        return false;
      } else {
        const evicted = queue.shift();
        if (evicted) onEvict?.(evicted);
      }
    }
  }
  queue.push(cmd);
  return true;
}

export function createAgentInputStreamController(
  ddc: DdcRunner,
  opts?: { deadmanMs?: number }
) {
  const deadmanMs = opts?.deadmanMs ?? 2000;
  const deadmanTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();
  const heldInputs = new Set<string>();
  let activeWs: { key: object; close: () => void } | null = null;
  let pendingQueue: string[][] = [];
  let draining = false;
  let drainWaiters: Array<() => void> = [];

  const updateHeldInputs = (cmd: string[]) => {
    if (cmd[0] !== "input") return;
    if (cmd[1] === "release-all") {
      heldInputs.clear();
    } else if (cmd[1] === "key" && cmd[2]) {
      const k = `key:${cmd[2]}`;
      if (cmd[4] === "1") heldInputs.add(k);
      else heldInputs.delete(k);
    } else if (cmd[1] === "mouse-btn" && cmd[2]) {
      const k = `btn:${cmd[2]}`;
      if (cmd[3] === "1") heldInputs.add(k);
      else heldInputs.delete(k);
    }
  };

  const clearTimer = (key: object) => {
    const tmr = deadmanTimers.get(key);
    if (tmr) clearTimeout(tmr);
    deadmanTimers.delete(key);
  };

  const armDeadman = (key: object) => {
    clearTimer(key);
    if (heldInputs.size === 0) return;
    deadmanTimers.set(
      key,
      setTimeout(() => {
        deadmanTimers.delete(key);
        if (activeWs?.key !== key || heldInputs.size === 0) return;
        heldInputs.clear();
        pendingQueue = [];
        pushBoundedCommand(pendingQueue, ["input", "release-all"]);
        void kickDrain();
      }, deadmanMs)
    );
  };

  const kickDrain = (): Promise<void> => {
    if (draining) {
      return new Promise((resolve) => drainWaiters.push(resolve));
    }
    draining = true;
    return (async () => {
      try {
        while (pendingQueue.length > 0) {
          const next = pendingQueue.shift()!;
          const wsAtStart = activeWs?.key;
          await ddc.run(next).catch(() => undefined);
          if (wsAtStart && activeWs?.key === wsAtStart) {
            if (next[1] !== "release-all" && heldInputs.size > 0) {
              armDeadman(wsAtStart);
            } else {
              clearTimer(wsAtStart);
            }
          }
        }
      } finally {
        draining = false;
        const waiters = drainWaiters;
        drainWaiters = [];
        for (const w of waiters) w();
      }
    })();
  };

  return {
    open(key: object, closeFn: () => void) {
      if (activeWs && activeWs.key !== key) {
        clearTimer(activeWs.key);
        const prior = activeWs;
        heldInputs.clear();
        activeWs = { key, close: closeFn };
        pendingQueue = [["input", "release-all"]];
        prior.close();
        void kickDrain();
        return;
      }
      activeWs = { key, close: closeFn };
    },
    async message(key: object, msg: unknown) {
      if (!activeWs || activeWs.key !== key) return;
      const cmds = decodeAgentInputFrame(msg);
      if (!cmds || cmds.length === 0) return;
      clearTimer(key);
      for (const cmd of cmds) {
        const queued = pushBoundedCommand(pendingQueue, cmd, (evicted) => {
          if (evicted[0] === "input" && evicted[1] === "key" && evicted[2] && evicted[4] === "1") {
            heldInputs.delete(`key:${evicted[2]}`);
          } else if (evicted[0] === "input" && evicted[1] === "mouse-btn" && evicted[2] && evicted[3] === "1") {
            heldInputs.delete(`btn:${evicted[2]}`);
          }
        });
        if (queued) updateHeldInputs(cmd);
      }
      await kickDrain();
    },
    closeSocket(key: object) {
      clearTimer(key);
      if (activeWs?.key !== key) return;
      heldInputs.clear();
      activeWs = null;
      pendingQueue = [["input", "release-all"]];
      void kickDrain();
    },
    shutdown() {
      if (!activeWs) return;
      clearTimer(activeWs.key);
      const prior = activeWs;
      const needsRelease = heldInputs.size > 0 || pendingQueue.length > 0 || draining;
      heldInputs.clear();
      activeWs = null;
      if (needsRelease) {
        pendingQueue = [["input", "release-all"]];
        prior.close();
        void kickDrain();
      } else {
        pendingQueue = [];
        prior.close();
      }
    },
  };
}
