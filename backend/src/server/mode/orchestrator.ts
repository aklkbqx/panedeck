import { parseIntStrict, type MonitorConfig } from "../../config";
import type { AppContext } from "../context";
import { invalidateStateProbeCaches } from "../state-snapshot-service";
import { computeModeBridgePolicy } from "./diagnostics";
import { runSinglePhase1, type SingleModeId } from "./phase1-single";
import { runSplitPhase1 } from "./phase1-split";
import {
  clearStaleActiveSyncForMonitor,
  markActiveSyncMonitor,
  runSinglePhase2,
  runSplitPhase2,
} from "./phase2-sync";
import {
  buildSinglePhase1FastResponse,
  buildSingleSyncResponse,
  buildSplitPhase1FastResponse,
  buildSplitSyncResponse,
  staleAbortPayload,
} from "./responses";
import {
  acquirePhase1Lock,
  cancelPhase2,
  createModeVcpDispatcher,
  createWakeGuard,
  isMonitorGenStale,
  monitorKeyFor,
  nextMonitorGen,
  registerPhase2Controller,
  type ModeId,
  type ModeStepEntry,
  type ModeSwitchOptions,
  type ModeVcpDispatcher,
  type ModeWakeGuard,
} from "./vcp-dispatch";

interface RunContext {
  ctx: AppContext;
  config: MonitorConfig;
  opts: ModeSwitchOptions;
  set: { status?: number | string };
  startedAt: number;
  myGen: number;
  monitorKey: string;
  waitForSync: boolean;
  isStale: () => boolean;
  wake: ModeWakeGuard;
  steps: ModeStepEntry[];
  timings: Record<string, number>;
  phase1Dispatcher: ModeVcpDispatcher;
  releaseLock: () => void;
  markSucceeded: () => void;
  markHandedOff: () => void;
}

async function coordinateSplitMode(rc: RunContext) {
  let splitP1;
  try {
    splitP1 = await runSplitPhase1({
      ctx: rc.ctx, config: rc.config, startedAt: rc.startedAt, myGen: rc.myGen,
      isStale: rc.isStale, wake: rc.wake, dispatcher: rc.phase1Dispatcher,
      timings: rc.timings, steps: rc.steps, set: rc.set, serviceIndex: rc.opts.serviceIndex,
      repairSources: rc.opts.repairSources,
    });
  } finally {
    rc.releaseLock();
  }
  if (splitP1.status !== "ok") return splitP1.response;
  if (rc.isStale()) return staleAbortPayload("split", rc.myGen, rc.startedAt, rc.timings, rc.steps);

  rc.markSucceeded();
  const policy = computeModeBridgePolicy(rc.config, "split", splitP1.activeSplit);
  const p2Ctrl = registerPhase2Controller(rc.ctx.runtime, rc.monitorKey);
  const p2Stale = () => rc.isStale() || p2Ctrl.signal.aborted;
  const p2Dispatcher = createModeVcpDispatcher({
    ctx: rc.ctx, config: rc.config, isStale: p2Stale, signal: p2Ctrl.signal,
    steps: rc.steps, serviceIndex: rc.opts.serviceIndex,
  });

  rc.markHandedOff();
  markActiveSyncMonitor(rc.ctx.runtime, rc.myGen, rc.monitorKey);
  const phase2Promise = runSplitPhase2({
    ctx: rc.ctx, config: rc.config, activeSplit: splitP1.activeSplit, myGen: rc.myGen,
    monitorKey: rc.monitorKey, phase1DisplayMs: splitP1.phase1DisplayMs, isStale: p2Stale,
    controller: p2Ctrl, wake: rc.wake, dispatcher: p2Dispatcher, policy, timings: rc.timings,
  });

  if (!rc.waitForSync) {
    void phase2Promise.catch((err) => {
      rc.ctx.logger.error("mode", "mode.sync_error", `Split Phase 2 sync failed: ${String(err instanceof Error ? err.message : err)}`, {
        ok: false,
        meta: { mode: "split", syncId: rc.myGen },
      });
    });
    rc.ctx.emitEvent("state_changed", { reason: "mode_phase1", mode: "split", ok: true });
    return buildSplitPhase1FastResponse(splitP1, {
      myGen: rc.myGen, syncTargets: policy.syncTargets, usedRelay: rc.phase1Dispatcher.usedRelay(),
      timings: rc.timings, steps: rc.steps,
    });
  }
  const p2 = await phase2Promise;
  if (!p2) return staleAbortPayload("split", rc.myGen, rc.startedAt, rc.timings, rc.steps);
  return buildSplitSyncResponse(splitP1, p2, {
    myGen: rc.myGen, startedAt: rc.startedAt, usedRelay: rc.phase1Dispatcher.usedRelay(),
    timings: rc.timings, steps: rc.steps,
  });
}

async function coordinateSingleMode(rc: RunContext, modeId: SingleModeId, targetInput: number) {
  let singleP1;
  try {
    singleP1 = await runSinglePhase1({
      ctx: rc.ctx, config: rc.config, modeId, targetInput, startedAt: rc.startedAt,
      myGen: rc.myGen, isStale: rc.isStale, wake: rc.wake, dispatcher: rc.phase1Dispatcher,
      timings: rc.timings, steps: rc.steps, set: rc.set, serviceIndex: rc.opts.serviceIndex,
    });
  } finally {
    rc.releaseLock();
  }
  if (singleP1.status !== "ok") return singleP1.response;
  if (rc.isStale()) return staleAbortPayload(modeId, rc.myGen, rc.startedAt, rc.timings, rc.steps);

  rc.markSucceeded();
  const policy = computeModeBridgePolicy(rc.config, modeId);
  const p2Ctrl = registerPhase2Controller(rc.ctx.runtime, rc.monitorKey);
  const p2Stale = () => rc.isStale() || p2Ctrl.signal.aborted;
  const p2Dispatcher = createModeVcpDispatcher({
    ctx: rc.ctx, config: rc.config, isStale: p2Stale, signal: p2Ctrl.signal,
    steps: rc.steps, serviceIndex: rc.opts.serviceIndex,
  });

  rc.markHandedOff();
  markActiveSyncMonitor(rc.ctx.runtime, rc.myGen, rc.monitorKey);
  const phase2Promise = runSinglePhase2({
    ctx: rc.ctx, config: rc.config, modeId,
    usbVcpConfigured: singleP1.usbVcpConfigured, usbVcpSent: singleP1.usbVcpSent,
    usbCodeNum: singleP1.usbCodeNum, deferredPicturePresets: singleP1.deferredPicturePresets,
    myGen: rc.myGen, monitorKey: rc.monitorKey,
    phase1DisplayMs: singleP1.phase1DisplayMs, isStale: p2Stale, controller: p2Ctrl,
    wake: rc.wake, dispatcher: p2Dispatcher, policy, timings: rc.timings,
  });

  if (!rc.waitForSync) {
    void phase2Promise.catch((err) => {
      rc.ctx.logger.error("mode", "mode.sync_error", `${modeId} Phase 2 sync failed: ${String(err instanceof Error ? err.message : err)}`, {
        ok: false,
        meta: { mode: modeId, syncId: rc.myGen },
      });
    });
    rc.ctx.emitEvent("state_changed", { reason: "mode_phase1", mode: modeId, ok: true });
    return buildSinglePhase1FastResponse(modeId, singleP1, {
      myGen: rc.myGen, syncTargets: policy.syncTargets, usedRelay: rc.phase1Dispatcher.usedRelay(),
      timings: rc.timings, steps: rc.steps,
    });
  }
  const p2 = await phase2Promise;
  if (!p2) return staleAbortPayload(modeId, rc.myGen, rc.startedAt, rc.timings, rc.steps);
  return buildSingleSyncResponse(modeId, singleP1, p2, {
    myGen: rc.myGen, startedAt: rc.startedAt, usedRelay: rc.phase1Dispatcher.usedRelay(),
    timings: rc.timings, steps: rc.steps,
  });
}

/** Executes the 2-phase hardware mode switch with per-monitor Phase 1 mutex and cancelable Phase 2 sync. */
export async function executeModeSwitch(
  ctx: AppContext,
  modeId: string,
  opts: ModeSwitchOptions,
  set: { status?: number | string }
) {
  const startedAt = Date.now();
  if (modeId !== "mac" && modeId !== "split" && modeId !== "windows") {
    set.status = 400;
    return { ok: false, error: "invalid_mode" };
  }

  const config = ctx.store.read();
  let singleTargetInput: number | null = null;
  if (modeId !== "split") {
    singleTargetInput =
      opts.inputVcp !== undefined ? parseIntStrict(opts.inputVcp, 0, 255) : config.modes[modeId].inputVcp;
    if (singleTargetInput === null) {
      set.status = 400;
      return { ok: false, error: "invalid_input_vcp" };
    }
  }

  const waitForSync = opts.syncQuery === "1" || opts.syncBody === true;
  const monitorKey = monitorKeyFor(opts.serviceIndex);
  ctx.invalidateDdcCache();
  invalidateStateProbeCaches(ctx.runtime);

  const myGen = nextMonitorGen(ctx.runtime, monitorKey);
  const isStale = () => isMonitorGenStale(ctx.runtime, monitorKey, myGen);
  cancelPhase2(ctx.runtime, monitorKey);

  let transitionSucceeded = false;
  let handedOffToPhase2 = false;
  const isPrimaryMonitor = monitorKey === "svc:0";
  const wake = createWakeGuard(ctx.holdWake);
  const steps: ModeStepEntry[] = [];
  const timings: Record<string, number> = {};
  if (isPrimaryMonitor) {
    ctx.deps.onModeTransitionStart?.(modeId);
  }

  try {
    const rawReleaseLock = await acquirePhase1Lock(ctx.runtime, monitorKey);
    let lockReleased = false;
    const releaseLock = () => {
      if (lockReleased) return;
      lockReleased = true;
      rawReleaseLock();
    };
    try {
      if (isStale()) {
        return staleAbortPayload(modeId as ModeId, myGen, startedAt, timings, steps);
      }

      const rc: RunContext = {
        ctx, config, opts, set, startedAt, myGen, monitorKey, waitForSync, isStale, wake, steps, timings,
        phase1Dispatcher: createModeVcpDispatcher({ ctx, config, isStale, steps, serviceIndex: opts.serviceIndex }),
        releaseLock,
        markSucceeded: () => { transitionSucceeded = true; },
        markHandedOff: () => { handedOffToPhase2 = true; },
      };

      return modeId === "split"
        ? await coordinateSplitMode(rc)
        : await coordinateSingleMode(rc, modeId, singleTargetInput!);
    } finally {
      releaseLock();
    }
  } finally {
    if (!handedOffToPhase2) {
      wake.release();
      if (!isStale()) {
        clearStaleActiveSyncForMonitor(ctx, monitorKey, myGen);
      }
      if (isPrimaryMonitor) {
        ctx.deps.onModeTransitionEnd?.(modeId, transitionSucceeded);
      }
    }
    ctx.invalidateDdcCache();
    invalidateStateProbeCaches(ctx.runtime);
  }
}
