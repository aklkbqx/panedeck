import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { parseDeskflowCursorState } from "./kvm-cursor-control";

export const LOG_TAIL_BYTES = 32_768;

/** Reads the tail of a Deskflow server log file synchronously without buffering the whole log. */
export function readDeskflowLogTail(logFilePath: string, maxBytes = LOG_TAIL_BYTES): string | null {
  try {
    if (!existsSync(logFilePath)) return null;
    const size = statSync(logFilePath).size;
    if (size <= 0) return "";
    const len = Math.min(size, maxBytes);
    const offset = size - len;
    const buf = Buffer.allocUnsafe(len);
    const fd = openSync(logFilePath, "r");
    try {
      const readBytes = readSync(fd, buf, 0, len, offset);
      return buf.subarray(0, readBytes).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    // Missing or temporarily unreadable log returns null so callers retain seeded state
    return null;
  }
}

/** Parses the currently active screen from Deskflow server log tail. */
export function parseDeskflowActiveScreen(logContent: string | null | undefined, fallback: string): string {
  return parseDeskflowCursorState(logContent, fallback).activeScreen;
}

/** Returns the most recent cursor lock/unlock log line since the last server start/stop boundary. */
export function findLastLockLineSignature(logContent: string | null | undefined): string | null {
  if (!logContent) return null;
  const lines = logContent.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    if (
      line.includes("cursor locked to current computer") ||
      line.includes("default computer lock is on") ||
      line.includes("cursor unlocked from current computer")
    ) {
      return line;
    }
    if (line.includes("started server, waiting for clients") || line.includes("stopped server")) {
      return null;
    }
  }
  return null;
}

export interface LogReconcileInput {
  tail: string | null;
  fallbackScreen: string;
  activeScreen: string | null;
  locked: boolean;
  lockedScreen: string | null;
  reason: string | null;
  processName: string | null;
  manualOverride: "on" | "off" | null;
  lastObservedLockSig: string | null;
  initializedFromLog: boolean;
}

/** Reconciles controller lock/screen state with Deskflow log events, including physical hotkey toggles. */
export function reconcileDeskflowLogState(state: LogReconcileInput): LogReconcileInput {
  const parsed = parseDeskflowCursorState(state.tail, state.fallbackScreen, {
    activeScreen: state.activeScreen,
    locked: state.locked,
  });
  let { locked, lockedScreen, reason, processName, manualOverride, lastObservedLockSig } = state;
  const activeScreen = parsed.activeScreen;
  const sig = findLastLockLineSignature(state.tail);
  if (sig === null) {
    if (!parsed.locked && locked && lastObservedLockSig !== null) {
      lastObservedLockSig = null;
      locked = false;
      lockedScreen = null;
      reason = null;
      processName = null;
      if (state.initializedFromLog && manualOverride === "on") {
        manualOverride = null;
      }
    }
  } else if (sig !== lastObservedLockSig) {
    const nextLocked =
      sig.includes("cursor locked to current computer") ||
      sig.includes("default computer lock is on");
    lastObservedLockSig = sig;
    locked = nextLocked;
    lockedScreen = locked ? activeScreen : null;
    if (!nextLocked) {
      reason = null;
      processName = null;
      if (state.initializedFromLog && manualOverride === "on") {
        manualOverride = null;
      }
    } else if (state.initializedFromLog && manualOverride === null) {
      manualOverride = "on";
      reason = "manual";
      processName = null;
    }
  }
  return {
    ...state,
    activeScreen,
    locked,
    lockedScreen,
    reason,
    processName,
    manualOverride,
    lastObservedLockSig,
    initializedFromLog: true,
  };
}
