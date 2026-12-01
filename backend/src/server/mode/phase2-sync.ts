import type { MonitorConfig } from "../../config";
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

/** Releases wake lock, clears active Phase 2 controller & sync state, and refreshes caches. */
export function finalizePhase2(
  ctx: AppContext,
  modeId: ModeId,
  myGen: number,
  monitorKey: string,
  controller: AbortController,
  wake: ModeWakeGuard,
  isStale: () => boolean
) {
  wake.release();
  clearPhase2Controller(ctx.runtime, monitorKey, controller);
  if (!isStale() && ctx.runtime.activeSyncState.active && ctx.runtime.activeSyncState.syncId === myGen) {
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
  ctx.deps.onModeTransitionEnd?.(modeId, !isStale());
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

export { runSplitPhase2, type SplitPhase2Result } from "./phase2-split";
export { runSinglePhase2, type SinglePhase2Result } from "./phase2-single";
