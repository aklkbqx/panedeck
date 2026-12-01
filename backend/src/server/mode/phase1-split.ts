import type { MonitorConfig } from "../../config";
import type { DisplaySummary } from "../../ddc";
import type { AppContext } from "../context";
import { buildSplitFailureResponse, staleAbortPayload } from "./responses";
import type { ModeStepEntry, ModeVcpDispatcher, ModeWakeGuard } from "./vcp-dispatch";

export interface SplitPhase1Input {
  ctx: AppContext;
  config: MonitorConfig;
  startedAt: number;
  myGen: number;
  isStale: () => boolean;
  wake: ModeWakeGuard;
  dispatcher: ModeVcpDispatcher;
  timings: Record<string, number>;
  steps: ModeStepEntry[];
  set: { status?: number | string };
}

export interface SplitPhase1Ok {
  status: "ok";
  activeSplit: MonitorConfig["split"];
  targetInput: number;
  usbBounced: boolean;
  pbpVcpSent: boolean;
  mirroredFixed: boolean;
  displayAfterPhase1: DisplaySummary;
  phase1DisplayMs: number;
}

export type SplitPhase1Outcome =
  | { status: "aborted"; response: Record<string, unknown> }
  | { status: "failed"; response: Record<string, unknown> }
  | SplitPhase1Ok;

async function ensureSplitUsbAndInput(
  input: SplitPhase1Input
): Promise<{ usbBounced: boolean; inputOk: boolean }> {
  const { ctx, config, startedAt, wake, dispatcher } = input;
  const targetInput = config.modes.mac.inputVcp;
  const bounceVcp = config.modes.mac.usbBounceInputVcp;
  let usbBounced = false;
  let inputOk = true;

  const usbBefore = await ctx.checkUsb();
  if (input.isStale()) return { usbBounced, inputOk: false };

  if (!usbBefore.hubAttachedToMac && typeof bounceVcp === "number" && bounceVcp !== targetInput) {
    ctx.emitProgress("mode:split", "usb_bounce", startedAt);
    const bounceStep = await dispatcher.runStep("0x60", bounceVcp, false);
    if (bounceStep.ok && !input.isStale()) {
      usbBounced = true;
      await dispatcher.waitUntil(700, 320, 14, async () => (await ctx.checkUsb()).hubAttachedToMac);
    }
    if (input.isStale()) return { usbBounced, inputOk: false };
    const dpStep = await dispatcher.runStep("0x60", targetInput, false);
    inputOk = dpStep.ok;
    if (dpStep.ok && !input.isStale()) {
      if (wake.isHeld()) await ctx.ddc.run(["wake"]);
      await dispatcher.waitFor(1200);
    }
    return { usbBounced, inputOk };
  }

  const probe = await ctx.readBestVcp(config, "0x60", { timeoutMs: 900 });
  if (input.isStale()) return { usbBounced, inputOk: false };
  const curIn = typeof probe.current === "number" ? probe.current : null;
  if (!usbBefore.hubAttachedToMac || !probe.ok || (curIn !== null && curIn !== targetInput)) {
    ctx.emitProgress("mode:split", "switching_input", startedAt);
    const preferPeer =
      (!probe.ok ||
        probe.via === "windows-relay" ||
        curIn === config.modes.windows.inputVcp ||
        ctx.isLocalDdcSilentFast(config)) &&
      ctx.isPeerRelayConfigured(config);
    const dpStep = await dispatcher.runStep("0x60", targetInput, preferPeer);
    inputOk = dpStep.ok;
    if (dpStep.ok && !input.isStale()) {
      ctx.armLocalDdcQuietWindow(5500);
      if (!wake.isHeld()) wake.acquire(16);
      await dispatcher.waitFor(350);
      await ctx.ddc.run(["wake"]);
      if (!usbBefore.hubAttachedToMac) {
        await dispatcher.waitUntil(400, 350, 18, async () => (await ctx.checkUsb()).hubAttachedToMac);
      } else if (curIn !== targetInput) {
        await dispatcher.waitFor(900);
      }
    }
  }
  return { usbBounced, inputOk };
}

async function enablePbpIfNeeded(
  input: SplitPhase1Input,
  notifyTransition: () => void
): Promise<{ displayBefore: DisplaySummary; pbpVcpSent: boolean }> {
  const { ctx, config, startedAt, dispatcher, isStale } = input;
  const displayBefore = await ctx.checkDisplay();
  let pbpVcpSent = false;
  if (!isStale() && !displayBefore.pbpDetected && config.split.pbpOnVcp && config.split.pbpOnValue !== null) {
    ctx.emitProgress("mode:split", "enabling_pbp", startedAt);
    const pbpStep = await dispatcher.runStep(
      config.split.pbpOnVcp,
      config.split.pbpOnValue,
      ctx.isLocalDdcSilentFast(config)
    );
    pbpVcpSent = pbpStep.ok;
    if (pbpStep.ok && !isStale()) {
      notifyTransition();
      await dispatcher.waitUntil(750, 350, 8, async () => (await ctx.checkDisplay()).pbpDetected);
    }
  }
  return { displayBefore, pbpVcpSent };
}

async function syncPhysicalSplitLayout(
  ctx: AppContext,
  config: MonitorConfig
): Promise<MonitorConfig["split"]> {
  let activeSplit = config.split;
  const post60 = await ctx.readBestVcp(config, "0x60", { timeoutMs: 900 });
  const leftInput = typeof post60.current === "number" ? post60.current : null;
  const physicalLayout =
    leftInput === config.modes.windows.inputVcp
      ? "mac-right"
      : leftInput === config.modes.mac.inputVcp ||
          (typeof config.modes.mac.usbBounceInputVcp === "number" &&
            leftInput === config.modes.mac.usbBounceInputVcp)
        ? "mac-left"
        : null;
  if (physicalLayout && physicalLayout !== activeSplit.layout) {
    const synced = ctx.store.patch({
      split: {
        ...activeSplit,
        layout: physicalLayout,
        subtitle:
          physicalLayout === "mac-left"
            ? "Primary Left · Peer Right + LAN KVM"
            : "Peer Left · Primary Right + LAN KVM",
      },
    });
    activeSplit = synced.split;
  }
  return activeSplit;
}

async function prepareSplitPrimaryDisplay(input: SplitPhase1Input): Promise<boolean> {
  const { ctx, config, wake, dispatcher, isStale } = input;
  const initDisp = await ctx.checkDisplay();
  if (isStale()) return false;
  if (initDisp.asleep || initDisp.physicalCount === 0 || initDisp.edidMissing) {
    ctx.armLocalDdcQuietWindow(5500);
    if (!ctx.isPeerRelayConfigured(config)) {
      wake.acquire(16);
      await ctx.ddc.run(["wake"]);
      if (!(await dispatcher.waitFor(250))) return false;
    }
  }
  return !isStale();
}

/** Executes Split PBP Phase 1: wake, USB attachment/bounce, PBP VCP enable, mirror fix, and layout sync. */
export async function runSplitPhase1(input: SplitPhase1Input): Promise<SplitPhase1Outcome> {
  const { ctx, config, startedAt, myGen, isStale, dispatcher, timings, steps, set } = input;
  const targetInput = config.modes.mac.inputVcp;
  const aborted = () => ({
    status: "aborted" as const,
    response: staleAbortPayload("split", myGen, startedAt, timings, steps),
  });

  ctx.emitProgress("mode:split", "checking_usb", startedAt);
  ctx.kvm.clearManualOverride();
  ctx.audio.clearManualOverride();

  if (!(await prepareSplitPrimaryDisplay(input))) return aborted();

  const tUsb = Date.now();
  const { usbBounced, inputOk } = await ensureSplitUsbAndInput(input);
  timings.usbAndInputMs = Date.now() - tUsb;
  if (isStale()) return aborted();

  let notified = false;
  const notifyTransition = () => {
    if (notified) return;
    notified = true;
    ctx.deps.onModeTransition?.("split");
  };

  const tPbp = Date.now();
  const { displayBefore, pbpVcpSent } = await enablePbpIfNeeded(input, notifyTransition);
  timings.pbpMs = Date.now() - tPbp;
  if (isStale()) return aborted();

  ctx.emitProgress("mode:split", "aligning_mirror", startedAt);
  const mirrorRes = await ctx.ddc.run(["mirror"]);
  const mirroredFixed = mirrorRes.ok !== false && Number(mirrorRes.mirroredCount ?? 0) > 0;
  if (mirroredFixed && !(await dispatcher.waitFor(400))) return aborted();
  if (isStale()) return aborted();

  const activeSplit = await syncPhysicalSplitLayout(ctx, config);
  const displayAfterPhase1 = await ctx.checkDisplay();
  if (isStale()) return aborted();

  const splitDisplayOk =
    inputOk &&
    (pbpVcpSent || displayBefore.pbpDetected || displayAfterPhase1.pbpDetected || !activeSplit.pbpOnVcp);
  const phase1DisplayMs = Date.now() - startedAt;
  timings.phase1DisplayMs = phase1DisplayMs;

  if (splitDisplayOk) {
    ctx.runtime.lastConfirmedMode = "split";
    notifyTransition();
  }
  ctx.logger.record({
    level: splitDisplayOk ? "info" : "error",
    category: "mode",
    action: "mode.switch",
    ok: splitDisplayOk,
    durationMs: phase1DisplayMs,
    message: splitDisplayOk
      ? `Display switched to Split PBP 50:50 (${activeSplit.layout}, Phase 1)`
      : "Split PBP display switch failed",
    meta: {
      phase: 1, mode: "split", layout: activeSplit.layout, phase1DisplayMs,
      pbpVcpSent, pbpDetected: displayAfterPhase1.pbpDetected, usbBounced,
      mirroredFixed, usedRelay: dispatcher.usedRelay(), timings, steps,
    },
  });

  if (!splitDisplayOk) {
    return {
      status: "failed",
      response: await buildSplitFailureResponse({
        ctx, config, activeSplit, targetInput, myGen, phase1DisplayMs,
        usbBounced, pbpVcpSent, mirroredFixed, usedRelay: dispatcher.usedRelay(),
        displayAfterPhase1, timings, steps, set,
      }),
    };
  }
  return { status: "ok", activeSplit, targetInput, usbBounced, pbpVcpSent, mirroredFixed, displayAfterPhase1, phase1DisplayMs };
}
