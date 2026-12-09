import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  normalizeAllowedPeerUrl,
  type getDeskflowPaths,
  type PeerRelayConfig,
  type SplitModeConfig,
} from "./config";

export type CursorLockMode = "on" | "off" | "toggle" | "auto";

export interface KvmGameLockStatus {
  enabled: boolean;
  locked: boolean;
  reason: string | null;
  processName: string | null;
  manualOverride: "on" | "off" | null;
  activeScreen: string | null;
}

export interface KvmGameLockDeps {
  paths: ReturnType<typeof getDeskflowPaths>;
  applyLockState: (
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

/** Parses the currently active screen from Deskflow server log tail (`switch from "..." to "..."`). */
export function parseDeskflowActiveScreen(logContent: string | null | undefined, fallback: string): string {
  if (!logContent) return fallback;
  const lines = logContent.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    const m = line.match(/switch from "[^"]+" to "([^"]+)"/);
    if (m?.[1]) return m[1];
    if (
      line.includes("started server, waiting for clients") ||
      line.includes("accepted client connection") ||
      line.includes("stopped server")
    ) {
      return fallback;
    }
  }
  return fallback;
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
    lastGameSeenAt = 0;
    lastFailedApplyAt = 0;
    if (clearManual) manualOverride = null;
  };

  const getStatus = (): KvmGameLockStatus => ({
    enabled: lastSplit ? lastSplit.autoGameLock !== false : true,
    locked,
    reason,
    processName,
    manualOverride,
    activeScreen,
  });

  const tickOnce = async (opts?: {
    forceImmediateUnlock?: boolean;
  }): Promise<"ok" | "apply_failed" | "skipped"> => {
    const split = lastSplit;
    const peerRelay = lastPeerRelay;
    if (!split || !serverRunning) return "skipped";

    activeScreen = parseDeskflowActiveScreen(readTail(logFilePath), split.macScreenName);

    if (manualOverride !== null) return "skipped";
    if (split.autoGameLock === false || !windowsClientConnected || !peerRelay?.enabled) {
      return "skipped";
    }
    const baseUrl = normalizeAllowedPeerUrl(peerRelay.windowsUrl);
    if (!baseUrl) return "skipped";

    let gs: WinGameStateResponse | null = null;
    try {
      const headers: Record<string, string> = {};
      if (peerRelay.token?.trim()) headers["X-Relay-Token"] = peerRelay.token.trim();
      const res = await fetchImpl(`${baseUrl}/kvm/game-state`, {
        headers,
        signal: AbortSignal.timeout(450),
      });
      if (!res.ok) return "skipped";
      gs = (await res.json()) as WinGameStateResponse;
    } catch {
      return "skipped";
    }

    if (!gs || gs.ok === false) return "skipped";

    if (gs.shouldLock) {
      lastGameSeenAt = now();
      const nextReason = typeof gs.reason === "string" && gs.reason && gs.reason !== "none" ? gs.reason : "game";
      const nextProc = typeof gs.processName === "string" && gs.processName.trim() ? gs.processName.trim() : null;
      if (!locked) {
        if (!opts?.forceImmediateUnlock && lastFailedApplyAt > 0 && now() - lastFailedApplyAt < retryBackoffMs) {
          return "skipped";
        }
        const ok = await deps.applyLockState(true, split, peerRelay);
        if (ok) {
          lastFailedApplyAt = 0;
          locked = true;
          reason = nextReason;
          processName = nextProc;
          return "ok";
        }
        lastFailedApplyAt = now();
        return "apply_failed";
      }
      reason = nextReason;
      processName = nextProc;
      return "ok";
    }

    if (locked && (opts?.forceImmediateUnlock || now() - lastGameSeenAt >= unlockDebounceMs)) {
      if (!opts?.forceImmediateUnlock && lastFailedApplyAt > 0 && now() - lastFailedApplyAt < retryBackoffMs) {
        return "skipped";
      }
      const ok = await deps.applyLockState(false, split, peerRelay);
      if (ok) {
        lastFailedApplyAt = 0;
        locked = false;
        reason = null;
        processName = null;
        return "ok";
      }
      lastFailedApplyAt = now();
      return "apply_failed";
    }

    return "ok";
  };

  const ensureTimer = () => {
    const shouldPoll =
      serverRunning &&
      windowsClientConnected &&
      Boolean(lastSplit && lastSplit.autoGameLock !== false) &&
      Boolean(lastPeerRelay?.enabled && normalizeAllowedPeerUrl(lastPeerRelay.windowsUrl));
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
      if (wasRunning || locked || manualOverride !== null) {
        resetState(true);
      }
      return;
    }

    activeScreen = parseDeskflowActiveScreen(readTail(logFilePath), ctx.split.macScreenName);
    if (!windowsClientConnected && locked && manualOverride === null) {
      locked = false;
      reason = null;
      processName = null;
    }
    if (ctx.split.autoGameLock === false && locked && manualOverride === null) {
      const targetSplit = ctx.split;
      const targetPeer = ctx.peerRelay;
      void enqueue(async () => {
        const ok = await deps.applyLockState(false, targetSplit, targetPeer);
        if (ok) {
          locked = false;
          reason = null;
          processName = null;
        }
      });
    }
    ensureTimer();
  };

  const setManualLock = (
    mode: CursorLockMode,
    split?: SplitModeConfig,
    peerRelay?: PeerRelayConfig
  ): Promise<{ ok: boolean; gameLock: KvmGameLockStatus; error?: string }> =>
    enqueue(async () => {
      if (split) lastSplit = split;
      if (peerRelay !== undefined) lastPeerRelay = peerRelay;
      const effSplit = lastSplit;
      if (!effSplit) {
        return { ok: false, gameLock: getStatus(), error: "split_config_missing" };
      }
      if (mode === "auto") {
        manualOverride = null;
        lastFailedApplyAt = 0;
        const canAutoPoll =
          serverRunning &&
          windowsClientConnected &&
          effSplit.autoGameLock !== false &&
          Boolean(lastPeerRelay?.enabled && normalizeAllowedPeerUrl(lastPeerRelay.windowsUrl));
        if (canAutoPoll) {
          const outcome = await tickOnce({ forceImmediateUnlock: true });
          if (outcome === "apply_failed") {
            return { ok: false, gameLock: getStatus(), error: "cursor_lock_apply_failed" };
          }
          if (outcome === "skipped" && locked && reason === "manual") {
            const ok = await deps.applyLockState(false, effSplit, lastPeerRelay);
            if (!ok) {
              return { ok: false, gameLock: getStatus(), error: "cursor_lock_apply_failed" };
            }
            locked = false;
            reason = null;
            processName = null;
          }
        } else if (locked) {
          const ok = await deps.applyLockState(false, effSplit, lastPeerRelay);
          if (!ok) {
            return { ok: false, gameLock: getStatus(), error: "cursor_lock_apply_failed" };
          }
          locked = false;
          reason = null;
          processName = null;
        }
        ensureTimer();
        return { ok: true, gameLock: getStatus() };
      }
      const targetLocked = mode === "toggle" ? !locked : mode === "on";
      const ok = await deps.applyLockState(targetLocked, effSplit, lastPeerRelay);
      if (!ok) {
        return { ok: false, gameLock: getStatus(), error: "cursor_lock_apply_failed" };
      }
      lastFailedApplyAt = 0;
      manualOverride = targetLocked ? "on" : "off";
      locked = targetLocked;
      reason = targetLocked ? "manual" : null;
      processName = null;
      ensureTimer();
      return { ok: true, gameLock: getStatus() };
    });

  const tick = async (): Promise<void> => {
    await enqueue(() => tickOnce());
  };

  const stop = () => {
    stopTimer();
    resetState(true);
  };

  return {
    syncContext,
    setManualLock,
    getStatus,
    tick,
    stop,
  };
}

export type KvmGameLockController = ReturnType<typeof createKvmGameLockController>;
