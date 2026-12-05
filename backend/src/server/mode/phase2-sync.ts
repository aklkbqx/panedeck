import type { MonitorConfig } from "../../config";
import type { DisplaySummary } from "../../ddc";
import type { AppContext } from "../context";
import { invalidateStateProbeCaches } from "../state-snapshot-service";
import type { ModeBridgePolicy } from "./diagnostics";
import {
  clearPhase2Controller,
  type ModeId,
  type ModeVcpDispatcher,
  type ModeWakeGuard,
} from "./vcp-dispatch";

export interface Phase2SharedParams {
  ctx: AppContext;
  config: MonitorConfig;
  myGen: number;
  monitorKey: string;
  phase1DisplayMs: number;
  isStale: () => boolean;
  controller: AbortController;
  wake: ModeWakeGuard;
  dispatcher: ModeVcpDispatcher;
  policy: ModeBridgePolicy;
  timings: Record<string, number>;
}

const activeSyncMonitors = new WeakMap<AppContext["runtime"], Map<string, number>>();

function getActiveSyncMap(runtime: AppContext["runtime"]): Map<string, number> {
  let map = activeSyncMonitors.get(runtime);
  if (!map) {
    map = new Map();
    activeSyncMonitors.set(runtime, map);
  }
  return map;
}

/** Records which monitor owns the active Phase 2 sync slot so superseded Phase 1 failures can clean it safely. */
export function markActiveSyncMonitor(
  runtime: AppContext["runtime"],
  syncId: number,
  monitorKey: string
): void {
  getActiveSyncMap(runtime).set(monitorKey, syncId);
}

/** Clears stale activeSyncState when a superseding transition on the same monitor fails or aborts before Phase 2. */
export function clearStaleActiveSyncForMonitor(
  ctx: AppContext,
  monitorKey: string,
  myGen: number
): void {
  if (!ctx.runtime.activeSyncState.active) return;
  const map = activeSyncMonitors.get(ctx.runtime);
  const trackedSyncId = map?.get(monitorKey);
  if (trackedSyncId === undefined || trackedSyncId > myGen) return;
  map!.delete(monitorKey);
  if (monitorKey === "svc:0" && map!.size === 0 && ctx.runtime.activeSyncState.syncId <= myGen) {
    ctx.emitSyncStatus({
      active: false,
      syncId: myGen,
      mode: null,
      phase: null,
      startedAt: null,
      targets: { usb: false, kvm: false, audio: false },
    });
  }
}

/** Releases wake lock, clears active Phase 2 controller & sync state, and refreshes caches. */
export function finalizePhase2(
  ctx: AppContext,
  modeId: ModeId,
  myGen: number,
  monitorKey: string,
  controller: AbortController,
  wake: ModeWakeGuard,
  isStale: () => boolean,
  completedOk: boolean
) {
  wake.release();
  clearPhase2Controller(ctx.runtime, monitorKey, controller);
  const map = activeSyncMonitors.get(ctx.runtime);
  if (map?.get(monitorKey) === myGen) {
    map.delete(monitorKey);
  }
  if (
    monitorKey === "svc:0" &&
    !isStale() &&
    ctx.runtime.activeSyncState.active &&
    ctx.runtime.activeSyncState.syncId === myGen
  ) {
    ctx.emitSyncStatus({
      active: false,
      syncId: myGen,
      mode: null,
      phase: null,
      startedAt: null,
      targets: { usb: false, kvm: false, audio: false },
    });
  }
  ctx.invalidateDdcCache();
  invalidateStateProbeCaches(ctx.runtime);
  if (monitorKey === "svc:0") {
    ctx.deps.onModeTransitionEnd?.(modeId, completedOk && !isStale());
  }
}

/** Retries restoring the preferred macOS USB DAC output after USB hub re-enumeration. */
export async function restoreMacAudioOutput(
  ctx: AppContext,
  config: MonitorConfig,
  dispatcher: ModeVcpDispatcher,
  isStale: () => boolean,
  maxAttempts: number,
  delayMs: number
): Promise<void> {
  if (!ctx.audio.ensureMacOutput || !config.audio.outputDevice || config.audio.outputDevice === "System Default") {
    return;
  }
  for (let i = 0; i < maxAttempts; i++) {
    if (isStale()) break;
    const restored = await ctx.audio.ensureMacOutput(config.audio);
    if (restored.ok) break;
    if (i + 1 < maxAttempts && !(await dispatcher.waitFor(delayMs))) break;
  }
}

/**
 * Ensures the primary host display wakes cleanly with a valid EDID after switching to Mac / Split PBP.
 * - Keeps local DP AUX DDC silent until EDID settles.
 * - If macOS falls back to a zero-vendor 800x600 display (`edidMissing`), performs one automatic
 *   silent `retrain-display` cycle to force a fresh DP Alt-Mode HPD/EDID handshake.
 */
export async function ensurePrimaryDisplayHealthy(
  ctx: AppContext,
  modeId: "mac" | "split",
  wake: ModeWakeGuard,
  dispatcher: ModeVcpDispatcher,
  isStale: () => boolean
): Promise<DisplaySummary | null> {
  if (isStale()) return null;
  const isHealthy = (d: DisplaySummary) => !d.asleep && d.physicalCount > 0 && !d.edidMissing;
  let current = await ctx.checkDisplay();
  if (isStale()) return null;

  if (!isHealthy(current) && !current.edidMissing) {
    wake.acquire(12);
    if (!(await dispatcher.waitFor(600))) return null;
    await ctx.ddc.run(["wake"]);
    await dispatcher.waitUntil(250, 300, 12, async () => {
      current = await ctx.checkDisplay();
      return isHealthy(current) || Boolean(current.edidMissing);
    });
    if (isStale()) return null;
  }

  if (current.edidMissing) {
    const startedAt = Date.now();
    const beforeRes = current.resolution;
    ctx.armLocalDdcQuietWindow(6500);
    ctx.logger.warn(
      "ddc",
      "display.edid_fallback_detected",
      `Primary display fell back to zero-EDID mode (${beforeRes}); running automatic DP link re-train`,
      { ok: false, meta: { mode: modeId, before: current } }
    );
    wake.release();
    const retrainRes = await ctx.ddc.run(["retrain-display"]);
    if (isStale()) return null;
    wake.acquire(12);
    await dispatcher.waitUntil(450, 300, 16, async () => {
      current = await ctx.checkDisplay();
      return isHealthy(current);
    });
    if (isStale()) return null;
    const recovered = isHealthy(current);
    ctx.logger.record({
      level: recovered ? "info" : "warn",
      category: "ddc",
      action: "display.edid_retrain",
      ok: recovered,
      durationMs: Date.now() - startedAt,
      message: recovered
        ? `Primary display EDID recovered (${current.resolution})`
        : `Primary display remained in zero-EDID fallback (${current.resolution}) after auto re-train`,
      meta: { mode: modeId, beforeRes, after: current, retrainRes },
    });
  } else if (wake.isHeld() && isHealthy(current)) {
    await ctx.ddc.run(["wake"]);
  }

  if (isHealthy(current) && ctx.isLocalDdcQuiet()) {
    if (!(await dispatcher.waitFor(400))) return null;
    ctx.clearLocalDdcQuietWindow();
  }
  return current;
}

export { runSplitPhase2, type SplitPhase2Result } from "./phase2-split";
export { runSinglePhase2, type SinglePhase2Result } from "./phase2-single";
