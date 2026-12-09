import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  normalizeAllowedPeerUrl,
  type getDeskflowPaths,
  type PeerRelayConfig,
  type SplitModeConfig,
} from "./config";
import {
  parseDeskflowCursorState,
  type CursorTargetScreen,
} from "./kvm-cursor-control";

export { parseDeskflowCursorState, type CursorTargetScreen };
export type CursorLockMode = "on" | "off" | "toggle" | "auto" | "keep";

export interface KvmGameLockStatus {
  enabled: boolean;
  locked: boolean;
  reason: string | null;
  processName: string | null;
  manualOverride: "on" | "off" | null;
  activeScreen: string | null;
  lockedScreen: string | null;
}

export interface KvmCursorControlResult {
  ok: boolean;
  activeScreen?: string | null;
  locked?: boolean;
  error?: string;
}

export interface KvmGameLockDeps {
  paths: ReturnType<typeof getDeskflowPaths>;
  applyCursorControl?: (req: {
    locked: boolean;
    target: CursorTargetScreen;
    split: SplitModeConfig;
    peerRelay?: PeerRelayConfig;
  }) => Promise<KvmCursorControlResult>;
  applyLockState?: (
    locked: boolean,
    split: SplitModeConfig,
    peerRelay?: PeerRelayConfig
  ) => Promise<boolean>;
  fetchImpl?: typeof fetch;
  readLogTail?: (logFilePath: string) => string | null;
  now?: () => number;
  pollIntervalMs?: number;
  unlockDebounceMs?: number;
  retryBackoffMs?: number;
}

const LOG_TAIL_BYTES = 8192;

interface WinGameStateResponse {
  ok?: boolean;
  shouldLock?: boolean;
  reason?: string;
  processName?: string;
}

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
    return null;
  }
}

/** Parses the currently active screen from Deskflow server log tail. */
export function parseDeskflowActiveScreen(logContent: string | null | undefined, fallback: string): string {
  return parseDeskflowCursorState(logContent, fallback).activeScreen;
}

function findLastLockLineSignature(logContent: string | null | undefined): string | null {
  if (!logContent) return null;
  const lines = logContent.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    if (
      line.includes("cursor locked to current computer") ||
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

async function fetchWindowsGameState(
  peerRelay: PeerRelayConfig,
  fetchImpl: typeof fetch
): Promise<WinGameStateResponse | null> {
  const baseUrl = normalizeAllowedPeerUrl(peerRelay.windowsUrl);
  if (!baseUrl) return null;
  try {
    const headers: Record<string, string> = {};
    if (peerRelay.token?.trim()) headers["X-Relay-Token"] = peerRelay.token.trim();
    const res = await fetchImpl(`${baseUrl}/kvm/game-state`, {
      headers,
      signal: AbortSignal.timeout(450),
    });
    if (!res.ok) return null;
    const gs = (await res.json()) as WinGameStateResponse;
    return gs && gs.ok !== false ? gs : null;
  } catch {
    return null;
  }
}

export function createKvmGameLockController(deps: KvmGameLockDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const pollIntervalMs = deps.pollIntervalMs ?? 750;
  const unlockDebounceMs = deps.unlockDebounceMs ?? 4000;
  const retryBackoffMs = deps.retryBackoffMs ?? 3000;
  const logFilePath = join(deps.paths.dir, "deskflow-server.log");
  const readTail = deps.readLogTail ?? ((p: string) => readDeskflowLogTail(p));

  let timer: ReturnType<typeof setInterval> | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let lastSplit: SplitModeConfig | null = null;
  let lastPeerRelay: PeerRelayConfig | undefined;
  let serverRunning = false;
  let windowsClientConnected = false;
  let locked = false;
  let reason: string | null = null;
  let processName: string | null = null;
  let manualOverride: "on" | "off" | null = null;
  let activeScreen: string | null = null;
  let lockedScreen: string | null = null;
  let lastObservedLockSig: string | null = null;
  let lastGameSeenAt = 0;
  let lastFailedApplyAt = 0;

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };

  const stopTimer = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  };

  const resetState = (clearManual: boolean) => {
    locked = false;
    reason = null;
    processName = null;
    activeScreen = null;
    lockedScreen = null;
    lastObservedLockSig = null;
    lastGameSeenAt = 0;
    lastFailedApplyAt = 0;
    if (clearManual) manualOverride = null;
  };

  const refreshLogState = (fallbackScreen: string) => {
    const tail = readTail(logFilePath);
    const parsed = parseDeskflowCursorState(tail, fallbackScreen);
    activeScreen = parsed.activeScreen;
    const sig = findLastLockLineSignature(tail);
    if (sig && sig !== lastObservedLockSig) {
      lastObservedLockSig = sig;
      locked = sig.includes("cursor locked to current computer");
      lockedScreen = locked ? activeScreen : null;
    }
    return parsed;
  };

  const invokeControl = async (
    targetLocked: boolean,
    target: CursorTargetScreen,
    split: SplitModeConfig,
    peerRelay?: PeerRelayConfig
  ): Promise<KvmCursorControlResult> => {
    if (deps.applyCursorControl) {
      return deps.applyCursorControl({ locked: targetLocked, target, split, peerRelay });
    }
    if (!deps.applyLockState) {
      return { ok: false, error: "cursor_lock_unimplemented" };
    }
    if (target !== "current") {
      return { ok: false, error: "screen_switch_unsupported" };
    }
    const ok = await deps.applyLockState(targetLocked, split, peerRelay);
    return { ok };
  };

  const clearUnlockedFields = () => {
    locked = false;
    lockedScreen = null;
    reason = null;
    processName = null;
  };

  const getStatus = (): KvmGameLockStatus => ({
    enabled: lastSplit ? lastSplit.autoGameLock !== false : true,
    locked,
    reason,
    processName,
    manualOverride,
    activeScreen,
    lockedScreen,
  });

  const canPollAuto = (split: SplitModeConfig, peerRelay?: PeerRelayConfig) =>
    serverRunning &&
    windowsClientConnected &&
    split.autoGameLock !== false &&
    Boolean(peerRelay?.enabled && normalizeAllowedPeerUrl(peerRelay.windowsUrl));

  const tryApplyAutoLock = async (
    nextLocked: boolean,
    split: SplitModeConfig,
    peerRelay: PeerRelayConfig | undefined,
    forceImmediateUnlock: boolean
  ): Promise<boolean> => {
    if (!forceImmediateUnlock && lastFailedApplyAt > 0 && now() - lastFailedApplyAt < retryBackoffMs) {
      return false;
    }
    const res = await invokeControl(nextLocked, "current", split, peerRelay);
    if (!res.ok) {
      lastFailedApplyAt = now();
      return false;
    }
    lastFailedApplyAt = 0;
    lastObservedLockSig = findLastLockLineSignature(readTail(logFilePath));
    return true;
  };

  const tickOnce = async (opts?: { forceImmediateUnlock?: boolean }): Promise<"ok" | "apply_failed" | "skipped"> => {
    const split = lastSplit;
    const peerRelay = lastPeerRelay;
    if (!split || !serverRunning) return "skipped";

    refreshLogState(split.macScreenName);
    if (manualOverride !== null || !canPollAuto(split, peerRelay) || !peerRelay) return "skipped";

    const gs = await fetchWindowsGameState(peerRelay, fetchImpl);
    if (!gs) return "skipped";

    if (gs.shouldLock) {
      lastGameSeenAt = now();
      const nextReason = typeof gs.reason === "string" && gs.reason && gs.reason !== "none" ? gs.reason : "game";
      const nextProc = typeof gs.processName === "string" && gs.processName.trim() ? gs.processName.trim() : null;
      const cursorOnWindows = activeScreen === split.windowsScreenName;

      if (!cursorOnWindows) {
        if (!locked) return "ok";
        if (!await tryApplyAutoLock(false, split, peerRelay, true)) return "apply_failed";
        clearUnlockedFields();
        return "ok";
      }

      if (!locked) {
        if (!await tryApplyAutoLock(true, split, peerRelay, Boolean(opts?.forceImmediateUnlock))) {
          return lastFailedApplyAt > 0 ? "apply_failed" : "skipped";
        }
        locked = true;
      }
      lockedScreen = split.windowsScreenName;
      reason = nextReason;
      processName = nextProc;
      return "ok";
    }

    if (locked && (opts?.forceImmediateUnlock || now() - lastGameSeenAt >= unlockDebounceMs)) {
      if (!await tryApplyAutoLock(false, split, peerRelay, Boolean(opts?.forceImmediateUnlock))) {
        return lastFailedApplyAt > 0 ? "apply_failed" : "skipped";
      }
      clearUnlockedFields();
    }
    return "ok";
  };

  const ensureTimer = () => {
    const shouldPoll = Boolean(lastSplit && canPollAuto(lastSplit, lastPeerRelay));
    if (!shouldPoll) {
      stopTimer();
      return;
    }
    if (timer) return;
    timer = setInterval(() => {
      void enqueue(tickOnce);
    }, pollIntervalMs);
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
  };

  const syncContext = (ctx: {
    split: SplitModeConfig;
    peerRelay?: PeerRelayConfig;
    serverRunning: boolean;
    windowsClientConnected: boolean;
  }) => {
    lastSplit = ctx.split;
    lastPeerRelay = ctx.peerRelay;
    const wasRunning = serverRunning;
    serverRunning = ctx.serverRunning;
    windowsClientConnected = ctx.windowsClientConnected;

    if (!serverRunning) {
      stopTimer();
      if (wasRunning || locked || manualOverride !== null) resetState(true);
      return;
    }

    refreshLogState(ctx.split.macScreenName);
    if (!windowsClientConnected && locked && manualOverride === null) {
      clearUnlockedFields();
    }
    if (ctx.split.autoGameLock === false && locked && manualOverride === null) {
      const targetSplit = ctx.split;
      const targetPeer = ctx.peerRelay;
      void enqueue(async () => {
        const res = await invokeControl(false, "current", targetSplit, targetPeer);
        if (res.ok) clearUnlockedFields();
      });
    }
    ensureTimer();
  };

  const resolveScreenName = (target: CursorTargetScreen, split: SplitModeConfig) =>
    target === "mac" ? split.macScreenName : target === "windows" ? split.windowsScreenName : (activeScreen ?? split.macScreenName);

  const setManualLock = (
    mode: CursorLockMode,
    split?: SplitModeConfig,
    peerRelay?: PeerRelayConfig,
    target: CursorTargetScreen = "current"
  ): Promise<{ ok: boolean; gameLock: KvmGameLockStatus; error?: string }> =>
    enqueue(async () => {
      if (split) lastSplit = split;
      if (peerRelay !== undefined) lastPeerRelay = peerRelay;
      const effSplit = lastSplit;
      if (!effSplit) return { ok: false, gameLock: getStatus(), error: "split_config_missing" };
      if (serverRunning) refreshLogState(effSplit.macScreenName);
      if (target === "windows" && !windowsClientConnected) {
        return { ok: false, gameLock: getStatus(), error: "windows_client_disconnected" };
      }

      const nextScreen = resolveScreenName(target, effSplit);

      if (mode === "keep") {
        const desiredLocked = manualOverride === "on";
        const res = await invokeControl(desiredLocked, target, effSplit, lastPeerRelay);
        if (!res.ok) return { ok: false, gameLock: getStatus(), error: res.error ?? "cursor_control_failed" };
        lastObservedLockSig = findLastLockLineSignature(readTail(logFilePath));
        activeScreen = res.activeScreen ?? nextScreen;
        locked = res.locked ?? desiredLocked;
        lockedScreen = locked ? activeScreen : null;
        if (!locked) {
          reason = null;
          processName = null;
          if (manualOverride === null && target === "windows" && canPollAuto(effSplit, lastPeerRelay)) {
            await tickOnce();
          }
        }
        ensureTimer();
        return { ok: true, gameLock: getStatus() };
      }

      if (mode === "auto") {
        manualOverride = null;
        lastFailedApplyAt = 0;
        if (target !== "current") {
          const sw = await invokeControl(false, target, effSplit, lastPeerRelay);
          if (!sw.ok) return { ok: false, gameLock: getStatus(), error: sw.error ?? "cursor_control_failed" };
          activeScreen = sw.activeScreen ?? nextScreen;
          clearUnlockedFields();
        }
        if (canPollAuto(effSplit, lastPeerRelay)) {
          const outcome = await tickOnce({ forceImmediateUnlock: true });
          if (outcome === "apply_failed") return { ok: false, gameLock: getStatus(), error: "cursor_lock_apply_failed" };
          if (outcome === "skipped" && locked && reason === "manual") {
            const un = await invokeControl(false, "current", effSplit, lastPeerRelay);
            if (!un.ok) return { ok: false, gameLock: getStatus(), error: un.error ?? "cursor_lock_apply_failed" };
            clearUnlockedFields();
          }
        } else if (locked) {
          const un = await invokeControl(false, "current", effSplit, lastPeerRelay);
          if (!un.ok) return { ok: false, gameLock: getStatus(), error: un.error ?? "cursor_lock_apply_failed" };
          clearUnlockedFields();
        }
        lastObservedLockSig = findLastLockLineSignature(readTail(logFilePath));
        ensureTimer();
        return { ok: true, gameLock: getStatus() };
      }

      const targetLocked = mode === "toggle" ? !locked : mode === "on";
      const res = await invokeControl(targetLocked, target, effSplit, lastPeerRelay);
      if (!res.ok) return { ok: false, gameLock: getStatus(), error: res.error ?? "cursor_lock_apply_failed" };
      lastFailedApplyAt = 0;
      lastObservedLockSig = findLastLockLineSignature(readTail(logFilePath));
      manualOverride = targetLocked ? "on" : "off";
      locked = targetLocked;
      activeScreen = res.activeScreen ?? nextScreen;
      lockedScreen = targetLocked ? activeScreen : null;
      reason = targetLocked ? "manual" : null;
      processName = null;
      ensureTimer();
      return { ok: true, gameLock: getStatus() };
    });

  return {
    syncContext,
    setManualLock,
    getStatus,
    tick: () => enqueue(() => tickOnce()).then(() => undefined),
    stop: () => {
      stopTimer();
      resetState(true);
    },
  };
}
