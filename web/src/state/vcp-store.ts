import type { MonitorStatePayload } from "../lib/api";

export type SliderVcpCode = "0x10" | "0x12" | "0x62";

export const DEFAULT_VCP_VALUES: Record<SliderVcpCode, number> = {
  "0x10": 72,
  "0x12": 50,
  "0x62": 40,
};

const SLIDER_CODE_SET = new Set<string>(["0x10", "0x12", "0x62"]);

export function normalizeVcpKey(raw: string): string {
  const trimmed = raw.trim();
  if (/^0x[0-9a-f]+$/i.test(trimmed)) {
    return `0x${trimmed.slice(2).toUpperCase().padStart(2, "0")}`;
  }
  if (/^\d+$/.test(trimmed)) {
    const n = Number.parseInt(trimmed, 10);
    if (Number.isInteger(n) && n >= 0 && n <= 0xff) {
      return `0x${n.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return trimmed;
}

export interface VcpStore {
  getValue(code: string, fallback?: number): number;
  getConfirmed(code: string): number | null;
  isPending(code: string): boolean;
  getPendingSnapshot(): Record<string, boolean>;
  setLiveValue(code: string, value: number): void;
  setPending(code: string, pending: boolean): void;
  replacePending(updater: (cur: Record<string, boolean>) => Record<string, boolean>): void;
  setConfirmed(code: string, value: number | null): void;
  hasActiveTimer(code: string): boolean;
  getTimerMap(): Map<string, ReturnType<typeof setTimeout>>;
  clearAllTimers(): void;
  getDisplayEpoch(): number;
  resetForDisplaySwitch(): void;
  beginWrite(code: string): number;
  completeWrite(code: string, seq: number, confirmedValue: number | null): boolean;
  syncFromState(data: MonitorStatePayload): void;
  applyConfirmedVcp(code: string, value: number): void;
  subscribeCode(code: string, listener: () => void): () => void;
  subscribePending(listener: () => void): () => void;
}

class VcpStoreImpl implements VcpStore {
  private readonly liveValues = new Map<string, number>(Object.entries(DEFAULT_VCP_VALUES));
  private readonly confirmedValues = new Map<string, number | null>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly writeSeq = new Map<string, number>();
  private readonly codeListeners = new Map<string, Set<() => void>>();
  private readonly pendingListeners = new Set<() => void>();
  private pendingSnapshot: Record<string, boolean> = {};
  private displayEpoch = 0;

  private emitCode(code: string) {
    const listeners = this.codeListeners.get(code);
    if (!listeners) return;
    for (const fn of listeners) fn();
  }

  private emitPending() {
    for (const fn of this.pendingListeners) fn();
  }

  private isEditing(code: string): boolean {
    return this.timers.has(code) || Boolean(this.pendingSnapshot[code]);
  }

  getValue(code: string, fallback = 0): number {
    return this.liveValues.get(normalizeVcpKey(code)) ?? fallback;
  }

  getConfirmed(code: string): number | null {
    return this.confirmedValues.get(normalizeVcpKey(code)) ?? null;
  }

  isPending(code: string): boolean {
    return Boolean(this.pendingSnapshot[normalizeVcpKey(code)]);
  }

  getPendingSnapshot(): Record<string, boolean> {
    return this.pendingSnapshot;
  }

  setLiveValue(code: string, value: number) {
    const key = normalizeVcpKey(code);
    if (this.liveValues.get(key) === value) return;
    this.liveValues.set(key, value);
    this.emitCode(key);
  }

  setPending(code: string, pending: boolean) {
    const key = normalizeVcpKey(code);
    if (Boolean(this.pendingSnapshot[key]) === pending) return;
    this.pendingSnapshot = { ...this.pendingSnapshot, [key]: pending };
    this.emitCode(key);
    this.emitPending();
  }

  replacePending(updater: (cur: Record<string, boolean>) => Record<string, boolean>) {
    const prev = this.pendingSnapshot;
    const next = updater(prev);
    if (next === prev) return;
    this.pendingSnapshot = next;
    const touched = new Set([...Object.keys(prev), ...Object.keys(next)]);
    for (const k of touched) {
      if (Boolean(prev[k]) !== Boolean(next[k])) {
        this.emitCode(normalizeVcpKey(k));
      }
    }
    this.emitPending();
  }

  setConfirmed(code: string, value: number | null) {
    const key = normalizeVcpKey(code);
    if (this.confirmedValues.get(key) === value) return;
    this.confirmedValues.set(key, value);
    this.emitCode(key);
  }

  hasActiveTimer(code: string): boolean {
    return this.timers.has(normalizeVcpKey(code));
  }

  getTimerMap(): Map<string, ReturnType<typeof setTimeout>> {
    return this.timers;
  }

  clearAllTimers() {
    for (const tmr of this.timers.values()) clearTimeout(tmr);
    this.timers.clear();
  }

  getDisplayEpoch(): number {
    return this.displayEpoch;
  }

  resetForDisplaySwitch() {
    this.displayEpoch += 1;
    this.clearAllTimers();
    this.writeSeq.clear();
    const touched = new Set<string>([
      ...Object.keys(this.pendingSnapshot),
      ...this.confirmedValues.keys(),
      ...this.liveValues.keys(),
    ]);
    this.pendingSnapshot = {};
    this.confirmedValues.clear();
    this.liveValues.clear();
    for (const [k, v] of Object.entries(DEFAULT_VCP_VALUES)) {
      this.liveValues.set(k, v);
    }
    for (const k of touched) {
      this.emitCode(normalizeVcpKey(k));
    }
    this.emitPending();
  }

  beginWrite(code: string): number {
    const key = normalizeVcpKey(code);
    const seq = (this.writeSeq.get(key) ?? 0) + 1;
    this.writeSeq.set(key, seq);
    this.setPending(key, true);
    return seq;
  }

  completeWrite(code: string, seq: number, confirmedValue: number | null): boolean {
    const key = normalizeVcpKey(code);
    if ((this.writeSeq.get(key) ?? 0) !== seq) {
      return false;
    }
    if (!this.timers.has(key)) {
      this.setPending(key, false);
    }
    if (confirmedValue !== null) {
      this.setConfirmed(key, confirmedValue);
    }
    return true;
  }

  syncFromState(data: MonitorStatePayload) {
    const values = data.ddc?.values;
    if (!values) return;
    for (const [rawCode, entry] of Object.entries(values)) {
      if (typeof entry?.current !== "number") continue;
      const key = normalizeVcpKey(rawCode);
      let changed = false;
      if (this.confirmedValues.get(key) !== entry.current) {
        this.confirmedValues.set(key, entry.current);
        changed = true;
      }
      if (SLIDER_CODE_SET.has(key) && !this.isEditing(key) && this.liveValues.get(key) !== entry.current) {
        this.liveValues.set(key, entry.current);
        changed = true;
      }
      if (changed) this.emitCode(key);
    }
  }

  applyConfirmedVcp(code: string, value: number) {
    const key = normalizeVcpKey(code);
    let changed = false;
    if (this.confirmedValues.get(key) !== value) {
      this.confirmedValues.set(key, value);
      changed = true;
    }
    if (!this.isEditing(key) && this.liveValues.get(key) !== value) {
      this.liveValues.set(key, value);
      changed = true;
    }
    if (changed) this.emitCode(key);
  }

  subscribeCode(code: string, listener: () => void): () => void {
    const key = normalizeVcpKey(code);
    let set = this.codeListeners.get(key);
    if (!set) {
      set = new Set();
      this.codeListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.codeListeners.delete(key);
    };
  }

  subscribePending(listener: () => void): () => void {
    this.pendingListeners.add(listener);
    return () => {
      this.pendingListeners.delete(listener);
    };
  }
}

export function createVcpStore(): VcpStore {
  return new VcpStoreImpl();
}

export function shouldApplyVcpConfirmedEvent(
  evServiceIndex: unknown,
  selectedServiceIndex: number | null,
  activeServiceIndex?: number | null
): boolean {
  if (typeof evServiceIndex !== "number") return true;
  const effectiveCur = selectedServiceIndex ?? activeServiceIndex ?? 0;
  return evServiceIndex === effectiveCur;
}
