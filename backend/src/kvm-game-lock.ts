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
import {
  findLastLockLineSignature,
  parseDeskflowActiveScreen,
  readDeskflowLogTail,
  reconcileDeskflowLogState,
} from "./kvm-game-lock-log";

export {
  parseDeskflowActiveScreen,
  parseDeskflowCursorState,
  readDeskflowLogTail,
  type CursorTargetScreen,
};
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
  lockAcquireDebounceMs?: number;
  retryBackoffMs?: number;
}

interface WinGameStateResponse {
  ok?: boolean;
  shouldLock?: boolean;
  reason?: string;
  processName?: string;
}

type CursorLockResult = { ok: boolean; gameLock: KvmGameLockStatus; error?: string };

interface GameLockState {
  timer: ReturnType<typeof setInterval> | null;
  queue: Promise<unknown>;
  lastSplit: SplitModeConfig | null;
  lastPeerRelay: PeerRelayConfig | undefined;
  serverRunning: boolean;
  windowsClientConnected: boolean;
  locked: boolean;
  reason: string | null;
  processName: string | null;
  manualOverride: "on" | "off" | null;
  activeScreen: string | null;
  lockedScreen: string | null;
  lastObservedLockSig: string | null;
  initializedFromLog: boolean;
  lastGameSeenAt: number;
  lastFailedApplyAt: number;
  cursorHiddenSince: number;
  cursorHiddenStreak: number;
}

interface GameLockCtx {
  deps: KvmGameLockDeps;
  fetchImpl: typeof fetch;
  now: () => number;
  pollIntervalMs: number;
  unlockDebounceMs: number;
  lockAcquireDebounceMs: number;
  retryBackoffMs: number;
  logFilePath: string;
  readTail: (logFilePath: string) => string | null;
  state: GameLockState;
  enqueue: <T>(fn: () => Promise<T>) => Promise<T>;
  ensureTimer: () => void;
  stopTimer: () => void;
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
      redirect: "error",
      signal: AbortSignal.timeout(450),
    });
    if (!res.ok) return null;
    const gs = (await res.json()) as WinGameStateResponse;
    return gs && gs.ok !== false ? gs : null;
  } catch {
    return null;
  }
}

function createInitialState(): GameLockState {
  return {
    timer: null,
    queue: Promise.resolve(),
    lastSplit: null,
    lastPeerRelay: undefined,
    serverRunning: false,
    windowsClientConnected: false,
    locked: false,
    reason: null,
    processName: null,
    manualOverride: null,
    activeScreen: null,
    lockedScreen: null,
    lastObservedLockSig: null,
    initializedFromLog: false,
    lastGameSeenAt: 0,
    lastFailedApplyAt: 0,
    cursorHiddenSince: 0,
    cursorHiddenStreak: 0,
  };
}

function getGameLockStatus(state: GameLockState): KvmGameLockStatus {
  return {
    enabled: state.lastSplit ? state.lastSplit.autoGameLock !== false : true,
    locked: state.locked,
    reason: state.reason,
    processName: state.processName,
    manualOverride: state.manualOverride,
    activeScreen: state.activeScreen,
    lockedScreen: state.lockedScreen,
  };
}

function resetCursorHiddenDebounce(state: GameLockState): void {
  state.cursorHiddenSince = 0;
  state.cursorHiddenStreak = 0;
}

function clearUnlockedFields(state: GameLockState): void {
  state.locked = false;
  state.lockedScreen = null;
  state.reason = null;
  state.processName = null;
  resetCursorHiddenDebounce(state);
}

function resetGameLockState(state: GameLockState, clearManual: boolean): void {
  clearUnlockedFields(state);
  state.activeScreen = null;
  state.lastObservedLockSig = null;
  state.initializedFromLog = false;
  state.lastGameSeenAt = 0;
  state.lastFailedApplyAt = 0;
  if (clearManual) state.manualOverride = null;
}

function canPollAuto(state: GameLockState, split: SplitModeConfig, peerRelay?: PeerRelayConfig): boolean {
  return (
    state.serverRunning &&
    state.windowsClientConnected &&
    split.autoGameLock !== false &&
    Boolean(peerRelay?.enabled && normalizeAllowedPeerUrl(peerRelay.windowsUrl))
  );
}

function refreshGameLockLogState(ctx: GameLockCtx, fallbackScreen: string): void {
  const { state } = ctx;
  const wasLocked = state.locked;
  const next = reconcileDeskflowLogState({
    tail: ctx.readTail(ctx.logFilePath),
    fallbackScreen,
    activeScreen: state.activeScreen,
    locked: state.locked,
    lockedScreen: state.lockedScreen,
    reason: state.reason,
    processName: state.processName,
    manualOverride: state.manualOverride,
    lastObservedLockSig: state.lastObservedLockSig,
    initializedFromLog: state.initializedFromLog,
  });
  state.activeScreen = next.activeScreen;
  state.locked = next.locked;
  state.lockedScreen = next.lockedScreen;
  state.reason = next.reason;
  state.processName = next.processName;
  state.manualOverride = next.manualOverride;
  state.lastObservedLockSig = next.lastObservedLockSig;
  state.initializedFromLog = next.initializedFromLog;
  if (!wasLocked && next.locked && state.lastGameSeenAt === 0) {
    state.lastGameSeenAt = ctx.now();
  }
}

async function invokeCursorControl(
  deps: KvmGameLockDeps,
  targetLocked: boolean,
  target: CursorTargetScreen,
  split: SplitModeConfig,
  peerRelay?: PeerRelayConfig
): Promise<KvmCursorControlResult> {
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
}

async function tryApplyAutoLock(
  ctx: GameLockCtx,
  nextLocked: boolean,
  split: SplitModeConfig,
  peerRelay: PeerRelayConfig | undefined,
  forceImmediateUnlock: boolean
): Promise<boolean> {
  const { state } = ctx;
  if (!forceImmediateUnlock && state.lastFailedApplyAt > 0 && ctx.now() - state.lastFailedApplyAt < ctx.retryBackoffMs) {
    return false;
  }
  const res = await invokeCursorControl(ctx.deps, nextLocked, "current", split, peerRelay);
  if (!res.ok) {
    state.lastFailedApplyAt = ctx.now();
    return false;
  }
  state.lastFailedApplyAt = 0;
  state.lastObservedLockSig = findLastLockLineSignature(ctx.readTail(ctx.logFilePath));
  return true;
}

async function runAutoLockTick(
  ctx: GameLockCtx,
  opts?: { forceImmediateUnlock?: boolean }
): Promise<"ok" | "apply_failed" | "skipped"> {
  const { state } = ctx;
  const split = state.lastSplit;
  const peerRelay = state.lastPeerRelay;
  if (!split || !state.serverRunning) return "skipped";

  refreshGameLockLogState(ctx, split.macScreenName);
  if (state.manualOverride !== null || !canPollAuto(state, split, peerRelay) || !peerRelay) return "skipped";

  const gs = await fetchWindowsGameState(peerRelay, ctx.fetchImpl);
  if (!gs) return "skipped";

  if (gs.shouldLock) {
    const nextReason = typeof gs.reason === "string" && gs.reason && gs.reason !== "none" ? gs.reason : "game";
    const nextProc = typeof gs.processName === "string" && gs.processName.trim() ? gs.processName.trim() : null;
    if (nextReason !== "cursor_hidden") {
      resetCursorHiddenDebounce(state);
    }
    if (state.activeScreen !== split.windowsScreenName) {
      resetCursorHiddenDebounce(state);
      if (!state.locked) return "ok";
      if (!(await tryApplyAutoLock(ctx, false, split, peerRelay, true))) return "apply_failed";
      clearUnlockedFields(state);
      return "ok";
    }
    if (!state.locked && nextReason === "cursor_hidden") {
      if (state.cursorHiddenSince === 0) state.cursorHiddenSince = ctx.now();
      state.cursorHiddenStreak += 1;
      if (state.cursorHiddenStreak < 2 || ctx.now() - state.cursorHiddenSince < ctx.lockAcquireDebounceMs) {
        return "ok";
      }
    }
    state.lastGameSeenAt = ctx.now();
    if (!state.locked) {
      if (!(await tryApplyAutoLock(ctx, true, split, peerRelay, Boolean(opts?.forceImmediateUnlock)))) {
        return state.lastFailedApplyAt > 0 ? "apply_failed" : "skipped";
      }
      state.locked = true;
    }
    state.lockedScreen = split.windowsScreenName;
    state.reason = nextReason;
    state.processName = nextProc;
    return "ok";
  }

  resetCursorHiddenDebounce(state);

  if (state.locked && (opts?.forceImmediateUnlock || ctx.now() - state.lastGameSeenAt >= ctx.unlockDebounceMs)) {
    if (!(await tryApplyAutoLock(ctx, false, split, peerRelay, Boolean(opts?.forceImmediateUnlock)))) {
      return state.lastFailedApplyAt > 0 ? "apply_failed" : "skipped";
    }
    clearUnlockedFields(state);
  }
  return "ok";
}

function syncGameLockContext(
  ctx: GameLockCtx,
  next: {
    split: SplitModeConfig;
    peerRelay?: PeerRelayConfig;
    serverRunning: boolean;
    windowsClientConnected: boolean;
  }
): void {
  const { state } = ctx;
  state.lastSplit = next.split;
  state.lastPeerRelay = next.peerRelay;
  const wasRunning = state.serverRunning;
  state.serverRunning = next.serverRunning;
  state.windowsClientConnected = next.windowsClientConnected;

  if (!state.serverRunning) {
    ctx.stopTimer();
    if (wasRunning || state.locked || state.manualOverride !== null) resetGameLockState(state, true);
    return;
  }

  refreshGameLockLogState(ctx, next.split.macScreenName);
  if (!state.windowsClientConnected && state.locked && state.manualOverride === null) {
    if (ctx.deps.applyCursorControl) {
      const targetSplit = next.split;
      const targetPeer = next.peerRelay;
      void ctx.enqueue(async () => {
        if (state.serverRunning && !state.windowsClientConnected && state.locked && state.manualOverride === null) {
          const res = await invokeCursorControl(ctx.deps, false, "current", targetSplit, targetPeer);
          if (res.ok) state.lastObservedLockSig = findLastLockLineSignature(ctx.readTail(ctx.logFilePath));
        }
        if (!state.windowsClientConnected && state.manualOverride === null) clearUnlockedFields(state);
      });
    } else {
      clearUnlockedFields(state);
    }
  }
  if (next.split.autoGameLock === false && state.locked && state.manualOverride === null) {
    const targetSplit = next.split;
    const targetPeer = next.peerRelay;
    void ctx.enqueue(async () => {
      if (
        state.serverRunning &&
        state.locked &&
        state.manualOverride === null &&
        state.lastSplit?.autoGameLock === false
      ) {
        const res = await invokeCursorControl(ctx.deps, false, "current", targetSplit, targetPeer);
        if (res.ok) {
          state.lastObservedLockSig = findLastLockLineSignature(ctx.readTail(ctx.logFilePath));
          clearUnlockedFields(state);
        }
      }
    });
  }
  ctx.ensureTimer();
}

function resolveScreenName(state: GameLockState, target: CursorTargetScreen, split: SplitModeConfig): string {
  return target === "mac"
    ? split.macScreenName
    : target === "windows"
      ? split.windowsScreenName
      : (state.activeScreen ?? split.macScreenName);
}

async function applyKeepLockMode(
  ctx: GameLockCtx,
  target: CursorTargetScreen,
  effSplit: SplitModeConfig,
  nextScreen: string
): Promise<CursorLockResult> {
  const { state } = ctx;
  const desiredLocked = state.manualOverride === "on";
  const res = await invokeCursorControl(ctx.deps, desiredLocked, target, effSplit, state.lastPeerRelay);
  if (!res.ok) return { ok: false, gameLock: getGameLockStatus(state), error: res.error ?? "cursor_control_failed" };
  state.lastObservedLockSig = findLastLockLineSignature(ctx.readTail(ctx.logFilePath));
  state.activeScreen = res.activeScreen ?? nextScreen;
  state.locked = res.locked ?? desiredLocked;
  state.lockedScreen = state.locked ? state.activeScreen : null;
  if (!state.locked) {
    state.reason = null;
    state.processName = null;
    if (state.manualOverride === null && target === "windows" && canPollAuto(state, effSplit, state.lastPeerRelay)) {
      await runAutoLockTick(ctx);
    }
  }
  ctx.ensureTimer();
  return { ok: true, gameLock: getGameLockStatus(state) };
}

async function applyAutoLockMode(
  ctx: GameLockCtx,
  target: CursorTargetScreen,
  effSplit: SplitModeConfig,
  nextScreen: string
): Promise<CursorLockResult> {
  const { state } = ctx;
  const prevManualOverride = state.manualOverride;
  state.manualOverride = null;
  state.lastFailedApplyAt = 0;
  const fail = (error: string): CursorLockResult => {
    state.manualOverride = prevManualOverride;
    return { ok: false, gameLock: getGameLockStatus(state), error };
  };

  if (target !== "current") {
    const sw = await invokeCursorControl(ctx.deps, false, target, effSplit, state.lastPeerRelay);
    if (!sw.ok) return fail(sw.error ?? "cursor_control_failed");
    state.activeScreen = sw.activeScreen ?? nextScreen;
    clearUnlockedFields(state);
    state.lastObservedLockSig = findLastLockLineSignature(ctx.readTail(ctx.logFilePath));
  }
  if (canPollAuto(state, effSplit, state.lastPeerRelay)) {
    const outcome = await runAutoLockTick(ctx, { forceImmediateUnlock: true });
    if (outcome === "apply_failed") return fail("cursor_lock_apply_failed");
    if (outcome === "skipped" && state.locked && state.reason === "manual") {
      const un = await invokeCursorControl(ctx.deps, false, "current", effSplit, state.lastPeerRelay);
      if (!un.ok) return fail(un.error ?? "cursor_lock_apply_failed");
      clearUnlockedFields(state);
    }
  } else if (state.locked) {
    const un = await invokeCursorControl(ctx.deps, false, "current", effSplit, state.lastPeerRelay);
    if (!un.ok) return fail(un.error ?? "cursor_lock_apply_failed");
    clearUnlockedFields(state);
  }
  state.lastObservedLockSig = findLastLockLineSignature(ctx.readTail(ctx.logFilePath));
  ctx.ensureTimer();
  return { ok: true, gameLock: getGameLockStatus(state) };
}

async function applyManualLockMode(
  ctx: GameLockCtx,
  mode: "on" | "off" | "toggle",
  target: CursorTargetScreen,
  effSplit: SplitModeConfig,
  nextScreen: string
): Promise<CursorLockResult> {
  const { state } = ctx;
  const targetLocked = mode === "toggle" ? !state.locked : mode === "on";
  const res = await invokeCursorControl(ctx.deps, targetLocked, target, effSplit, state.lastPeerRelay);
  if (!res.ok) return { ok: false, gameLock: getGameLockStatus(state), error: res.error ?? "cursor_lock_apply_failed" };
  state.lastFailedApplyAt = 0;
  state.lastObservedLockSig = findLastLockLineSignature(ctx.readTail(ctx.logFilePath));
  state.manualOverride = targetLocked ? "on" : "off";
  state.locked = targetLocked;
  state.activeScreen = res.activeScreen ?? nextScreen;
  state.lockedScreen = targetLocked ? state.activeScreen : null;
  state.reason = targetLocked ? "manual" : null;
  state.processName = null;
  ctx.ensureTimer();
  return { ok: true, gameLock: getGameLockStatus(state) };
}

/** Creates the Split KVM cursor-lock & Windows auto game-lock controller. */
export function createKvmGameLockController(deps: KvmGameLockDeps) {
  const state = createInitialState();
  const pollIntervalMs = deps.pollIntervalMs ?? 750;
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = state.queue.then(fn, fn);
    state.queue = next.catch(() => {});
    return next;
  };
  const stopTimer = () => {
    if (!state.timer) return;
    clearInterval(state.timer);
    state.timer = null;
  };
  const ensureTimer = () => {
    if (!state.lastSplit || !canPollAuto(state, state.lastSplit, state.lastPeerRelay)) {
      stopTimer();
      return;
    }
    if (state.timer) return;
    state.timer = setInterval(() => {
      void enqueue(() => runAutoLockTick(ctx));
    }, pollIntervalMs);
    if (typeof (state.timer as { unref?: () => void }).unref === "function") {
      (state.timer as { unref: () => void }).unref();
    }
  };
  const ctx: GameLockCtx = {
    deps,
    fetchImpl: deps.fetchImpl ?? fetch,
    now: deps.now ?? (() => Date.now()),
    pollIntervalMs,
    unlockDebounceMs: deps.unlockDebounceMs ?? 4000,
    lockAcquireDebounceMs: deps.lockAcquireDebounceMs ?? 1200,
    retryBackoffMs: deps.retryBackoffMs ?? 3000,
    logFilePath: join(deps.paths.dir, "deskflow-server.log"),
    readTail: deps.readLogTail ?? ((p: string) => readDeskflowLogTail(p)),
    state,
    enqueue,
    ensureTimer,
    stopTimer,
  };
  const setManualLock = (
    mode: CursorLockMode,
    split?: SplitModeConfig,
    peerRelay?: PeerRelayConfig,
    target: CursorTargetScreen = "current"
  ): Promise<CursorLockResult> =>
    enqueue(async () => {
      if (split) state.lastSplit = split;
      if (peerRelay !== undefined) state.lastPeerRelay = peerRelay;
      const effSplit = state.lastSplit;
      if (!effSplit) return { ok: false, gameLock: getGameLockStatus(state), error: "split_config_missing" };
      if (state.serverRunning) refreshGameLockLogState(ctx, effSplit.macScreenName);
      if (target === "windows" && !state.windowsClientConnected) {
        return { ok: false, gameLock: getGameLockStatus(state), error: "windows_client_disconnected" };
      }
      const nextScreen = resolveScreenName(state, target, effSplit);
      if (mode === "keep") return applyKeepLockMode(ctx, target, effSplit, nextScreen);
      if (mode === "auto") return applyAutoLockMode(ctx, target, effSplit, nextScreen);
      return applyManualLockMode(ctx, mode, target, effSplit, nextScreen);
    });

  return {
    syncContext: (next: {
      split: SplitModeConfig;
      peerRelay?: PeerRelayConfig;
      serverRunning: boolean;
      windowsClientConnected: boolean;
    }) => syncGameLockContext(ctx, next),
    setManualLock,
    getStatus: () => getGameLockStatus(state),
    tick: () => enqueue(() => runAutoLockTick(ctx)).then(() => undefined),
    stop: () => {
      stopTimer();
      resetGameLockState(state, true);
    },
  };
}
