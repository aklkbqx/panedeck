import { DANGEROUS_VCP_CODES, parseIntStrict, toHexByte, type MonitorConfig } from "../../config";
import type { DisplaySummary } from "../../ddc";
import type { AppContext } from "../context";
import { buildSplitFailureResponse, staleAbortPayload } from "./responses";
import { applySyncedSplitLayout, inferPhysicalSplitLayout } from "./split-layout";
import type { ModeStepEntry, ModeVcpDispatcher, ModeWakeGuard } from "./vcp-dispatch";

export interface SplitPhase1Input {
  ctx: AppContext;
  config: MonitorConfig;
  serviceIndex?: number;
  repairSources?: boolean;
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
  input: SplitPhase1Input,
  primaryAsleepOrMissing: boolean
): Promise<{ usbBounced: boolean; inputOk: boolean; inputSwitched: boolean }> {
  const { ctx, config, startedAt, wake, dispatcher } = input;
  const targetInput = config.modes.mac.inputVcp;
  const bounceVcp = config.modes.mac.usbBounceInputVcp;
  let usbBounced = false;
  let inputOk = true;
  let inputSwitched = false;

  let usbBefore = await ctx.checkUsb();
  if (input.isStale()) return { usbBounced, inputOk: false, inputSwitched };

  const isSecondary = typeof input.serviceIndex === "number" && input.serviceIndex > 0;
  const preferPeerHint =
    !isSecondary &&
    ctx.isPeerRelayFastAvailable(config) &&
    (primaryAsleepOrMissing || ctx.isLocalDdcSilentFast(config) || ctx.isLocalDdcQuiet());

  const macMode = config.modes.mac;
  const usbCodeNum =
    macMode.usbVcp && macMode.usbValue !== null && macMode.usbValue !== undefined
      ? parseIntStrict(macMode.usbVcp, 0, 255)
      : null;
  const usbVcpConfigured =
    usbCodeNum !== null &&
    macMode.usbValue !== null &&
    macMode.usbValue !== undefined &&
    !DANGEROUS_VCP_CODES.has(usbCodeNum);

  if (
    !usbBefore.hubAttachedToMac &&
    usbVcpConfigured &&
    usbCodeNum !== null &&
    macMode.usbValue !== null &&
    macMode.usbValue !== undefined
  ) {
    ctx.emitProgress("mode:split", "routing_usb_vcp", startedAt);
    const uRes = await dispatcher.runStep(toHexByte(usbCodeNum), macMode.usbValue, preferPeerHint);
    if (input.isStale()) return { usbBounced, inputOk: false, inputSwitched };
    if (uRes.ok) {
      await dispatcher.waitUntil(150, 250, 6, async () => {
        usbBefore = await ctx.checkUsb();
        return usbBefore.hubAttachedToMac;
      });
      if (input.isStale()) return { usbBounced, inputOk: false, inputSwitched };
    }
  }

  if (!usbBefore.hubAttachedToMac && typeof bounceVcp === "number" && bounceVcp !== targetInput) {
    ctx.armLocalDdcQuietWindow(5500);
    if (!preferPeerHint && !wake.isHeld()) wake.acquire(16);
    ctx.emitProgress("mode:split", "usb_bounce", startedAt);
    const bounceStep = await dispatcher.runStep("0x60", bounceVcp, preferPeerHint);
    if (bounceStep.ok && !input.isStale()) {
      usbBounced = true;
      await dispatcher.waitUntil(700, 320, 14, async () => (await ctx.checkUsb()).hubAttachedToMac);
    }
    if (input.isStale()) return { usbBounced, inputOk: false, inputSwitched };
    const dpStep = await dispatcher.runStep(
      "0x60",
      targetInput,
      !isSecondary && ctx.isPeerRelayFastAvailable(config) && bounceStep.via === "windows-relay" && ctx.isLocalDdcSilentFast(config)
    );
    inputOk = dpStep.ok;
    inputSwitched = dpStep.ok;
    if (dpStep.ok && !input.isStale()) {
      if (wake.isHeld()) await ctx.ddc.run(["wake"]);
      await dispatcher.waitFor(1200);
    }
    return { usbBounced, inputOk, inputSwitched };
  }

  const probe = await ctx.readBestVcp(config, "0x60", {
    timeoutMs: 900,
    ...(!isSecondary && ctx.isPeerRelayFastAvailable(config) ? { preferPeer: true } : {}),
    ...(typeof input.serviceIndex === "number" ? { serviceIndex: input.serviceIndex } : {}),
  });
  if (input.isStale()) return { usbBounced, inputOk: false, inputSwitched };
  const curIn = typeof probe.current === "number" ? probe.current : null;
  const localPhantomWinInPbp =
    usbBefore.hubAttachedToMac &&
    probe.ok &&
    probe.via === "local" &&
    curIn === config.modes.windows.inputVcp &&
    (await ctx.checkDisplay()).pbpDetected;
  if (input.isStale()) return { usbBounced, inputOk: false, inputSwitched };
  if (!usbBefore.hubAttachedToMac || !probe.ok || (curIn !== null && curIn !== targetInput && !localPhantomWinInPbp)) {
    ctx.emitProgress("mode:split", "switching_input", startedAt);
    const preferPeer =
      !isSecondary &&
      (!probe.ok ||
        probe.via === "windows-relay" ||
        curIn === config.modes.windows.inputVcp ||
        primaryAsleepOrMissing ||
        ctx.isLocalDdcSilentFast(config) ||
        ctx.isLocalDdcQuiet()) &&
      ctx.isPeerRelayFastAvailable(config);
    ctx.armLocalDdcQuietWindow(5500);
    if (!preferPeer && !wake.isHeld()) {
      wake.acquire(16);
      await ctx.ddc.run(["wake"]);
      if (!(await dispatcher.waitFor(250))) return { usbBounced, inputOk: false, inputSwitched };
    }
    const dpStep = await dispatcher.runStep("0x60", targetInput, preferPeer);
    inputOk = dpStep.ok;
    inputSwitched = dpStep.ok;
    if (dpStep.ok && !input.isStale()) {
      if (!wake.isHeld()) wake.acquire(16);
      await dispatcher.waitFor(350);
      await ctx.ddc.run(["wake"]);
      if (!usbBefore.hubAttachedToMac) {
        await dispatcher.waitUntil(400, 350, 18, async () => (await ctx.checkUsb()).hubAttachedToMac);
      } else if (curIn !== targetInput) {
        await dispatcher.waitFor(1200);
      }
    }
  }
  return { usbBounced, inputOk, inputSwitched };
}

async function sendOptionalPbpSubInput(input: SplitPhase1Input, preferPeer: boolean): Promise<void> {
  const { config, dispatcher, isStale } = input;
  const rawCode = config.split.pbpSubInputVcp?.trim() ?? "";
  const rawVal = config.split.pbpSubInputValue;
  if (!rawCode || rawVal === null || rawVal === undefined || isStale()) return;
  const codeNum = parseIntStrict(rawCode, 0, 255);
  if (codeNum === null || DANGEROUS_VCP_CODES.has(codeNum)) return;
  await dispatcher.runStep(toHexByte(codeNum), rawVal, preferPeer);
}

function canUseReverseSwapSplit(config: MonitorConfig): boolean {
  const swapCodeNum =
    config.split.pbpSwapVcp && config.split.pbpSwapValue !== null && config.split.pbpSwapValue !== undefined
      ? parseIntStrict(config.split.pbpSwapVcp, 0, 255)
      : null;
  const onCodeNum =
    config.split.pbpOnVcp && config.split.pbpOnValue !== null && config.split.pbpOnValue !== undefined
      ? parseIntStrict(config.split.pbpOnVcp, 0, 255)
      : null;
  return (
    swapCodeNum !== null &&
    !DANGEROUS_VCP_CODES.has(swapCodeNum) &&
    onCodeNum !== null &&
    !DANGEROUS_VCP_CODES.has(onCodeNum) &&
    config.modes.windows.inputVcp !== config.modes.mac.inputVcp
  );
}

function isOsdKvmAuto(config: MonitorConfig): boolean {
  return !config.modes.mac.usbVcp && !config.modes.windows.usbVcp && config.modes.mac.usbBounceInputVcp == null;
}

async function waitForReverseSwitchSettle(
  input: SplitPhase1Input,
  winInput: number,
  winStepVia: "local" | "windows-relay",
  osdAuto: boolean
): Promise<void> {
  const { ctx, config, dispatcher, isStale } = input;
  if (osdAuto) {
    const isHubMovedToPeer = async () => !(await ctx.checkUsb()).hubAttachedToMac;
    if (winStepVia === "local" && ctx.isPeerRelayFastAvailable(config)) {
      const movedQuick = await dispatcher.waitUntil(1000, 500, 6, isHubMovedToPeer);
      if (!movedQuick && !isStale() && ctx.isPeerRelayFastAvailable(config)) {
        await dispatcher.runStep("0x60", winInput, true);
        if (!isStale()) await dispatcher.waitUntil(500, 500, 8, isHubMovedToPeer);
      }
      return;
    }
    await dispatcher.waitUntil(1000, 500, 14, isHubMovedToPeer);
    return;
  }

  const confirmed = await dispatcher.waitUntil(900, 400, 6, async () => {
    const p = await ctx.readBestVcp(config, "0x60", {
      timeoutMs: 900,
      ...(ctx.isPeerRelayFastAvailable(config) ? { preferPeer: true } : {}),
    });
    return p.ok && p.current === winInput;
  });
  if (!confirmed && !isStale()) await dispatcher.waitFor(300);
}

async function enableReversePbpAndSwap(
  input: SplitPhase1Input,
  notifyTransition: () => void,
  primaryAsleepOrMissing = false
): Promise<{ aborted: boolean; pbpVcpSent: boolean; swappedToMacLeft: boolean }> {
  const { ctx, config, startedAt, dispatcher, isStale } = input;
  if (isStale() || !config.split.pbpOnVcp || config.split.pbpOnValue === null) {
    return { aborted: isStale(), pbpVcpSent: false, swappedToMacLeft: false };
  }

  ctx.emitProgress("mode:split", "enabling_pbp", startedAt);
  const runPbp = () =>
    dispatcher.runStep(
      config.split.pbpOnVcp!,
      config.split.pbpOnValue!,
      ctx.isPeerRelayFastAvailable(config)
    );
  const isPbpActiveNow = async () => (await ctx.checkDisplay()).pbpDetected;

  let pbpStep = await runPbp();
  if (!pbpStep.ok && !isStale()) {
    if (!(await dispatcher.waitFor(900))) return { aborted: true, pbpVcpSent: false, swappedToMacLeft: false };
    pbpStep = await runPbp();
  }
  let pbpVcpSent = pbpStep.ok;
  if (!pbpStep.ok || isStale()) {
    return { aborted: isStale(), pbpVcpSent, swappedToMacLeft: false };
  }

  if (primaryAsleepOrMissing) {
    input.wake.acquire(16);
    await ctx.ddc.run(["wake"]);
    if (isStale()) return { aborted: true, pbpVcpSent, swappedToMacLeft: false };
  }

  notifyTransition();
  const activeAfterFirst = await dispatcher.waitUntil(1500, 500, 14, isPbpActiveNow);
  if (isStale()) return { aborted: true, pbpVcpSent, swappedToMacLeft: false };

  let pbpConfirmed = activeAfterFirst || (await isPbpActiveNow());
  if (!pbpConfirmed) {
    input.wake.acquire(16);
    await ctx.ddc.run(["wake"]);
    if (isStale()) return { aborted: true, pbpVcpSent, swappedToMacLeft: false };
    const retryStep = await runPbp();
    pbpVcpSent = pbpVcpSent || retryStep.ok;
    if (retryStep.ok && !isStale()) {
      const activeAfterRetry = await dispatcher.waitUntil(1500, 500, 10, isPbpActiveNow);
      if (isStale()) return { aborted: true, pbpVcpSent, swappedToMacLeft: false };
      pbpConfirmed = activeAfterRetry || (await isPbpActiveNow());
    }
  }

  let swappedToMacLeft = false;
  if (pbpVcpSent && pbpConfirmed && !isStale() && config.split.pbpSwapVcp && config.split.pbpSwapValue !== null) {
    const swapStep = await dispatcher.runStep(
      config.split.pbpSwapVcp,
      config.split.pbpSwapValue,
      ctx.isPeerRelayFastAvailable(config)
    );
    if (isStale()) return { aborted: true, pbpVcpSent, swappedToMacLeft: false };
    if (swapStep.ok) {
      swappedToMacLeft = true;
      applySyncedSplitLayout(ctx, "mac-left");
      await dispatcher.waitUntil(700, 400, 10, async () => (await ctx.checkUsb()).hubAttachedToMac);
      if (!isStale()) ctx.runtime.pbpSubRepairNeeded = false;
    }
    await sendOptionalPbpSubInput(input, ctx.isPeerRelayFastAvailable(config));
  }
  return { aborted: isStale(), pbpVcpSent, swappedToMacLeft };
}

async function runReverseOrRepairSplitEntry(
  input: SplitPhase1Input,
  initDisp: DisplaySummary,
  notifyTransition: () => void,
  primaryAsleepOrMissing = false
): Promise<{
  aborted: boolean;
  inputOk: boolean;
  pbpVcpSent: boolean;
  swappedToMacLeft: boolean;
  displayBefore: DisplaySummary;
}> {
  const { ctx, config, startedAt, dispatcher, timings, isStale } = input;
  const winInput = config.modes.windows.inputVcp;
  const peerFast = ctx.isPeerRelayFastAvailable(config);
  const osdAuto = isOsdKvmAuto(config);
  const earlyAbort = (d: DisplaySummary) => ({
    aborted: true,
    inputOk: false,
    pbpVcpSent: false,
    swappedToMacLeft: false,
    displayBefore: d,
  });

  const tStart = Date.now();
  if (input.repairSources && initDisp.pbpDetected && config.split.pbpOffVcp && config.split.pbpOffValue !== null) {
    ctx.emitProgress("mode:split", "exiting_pbp", startedAt);
    const offRes = await dispatcher.runStep(
      config.split.pbpOffVcp,
      config.split.pbpOffValue,
      peerFast || ctx.isLocalDdcSilentFast(config)
    );
    if (isStale()) return earlyAbort(initDisp);
    if (offRes.ok) {
      await dispatcher.waitUntil(900, 400, 10, async () => !(await ctx.checkDisplay()).pbpDetected);
      if (isStale()) return earlyAbort(initDisp);
    }
  }

  let inputOk = true;
  const usbBeforeSwitch = await ctx.checkUsb();
  if (isStale()) return earlyAbort(initDisp);
  const probe = await ctx.readBestVcp(config, "0x60", {
    timeoutMs: 1200,
    ...(peerFast ? { preferPeer: true } : {}),
  });
  if (isStale()) return earlyAbort(initDisp);
  const curIn = typeof probe.current === "number" ? probe.current : null;
  const needsSwitch = !probe.ok || curIn !== winInput || (osdAuto && usbBeforeSwitch.hubAttachedToMac);
  if (needsSwitch) {
    ctx.armLocalDdcQuietWindow(5500);
    ctx.emitProgress("mode:split", "switching_input", startedAt);
    const preferPeerSwitch =
      peerFast &&
      (!probe.ok ||
        probe.via === "windows-relay" ||
        curIn === config.modes.mac.inputVcp ||
        ctx.isLocalDdcSilentFast(config) ||
        ctx.isLocalDdcQuiet());
    const winStep = await dispatcher.runStep("0x60", winInput, preferPeerSwitch);
    inputOk = winStep.ok;
    if (isStale()) return earlyAbort(initDisp);
    if (winStep.ok) {
      await waitForReverseSwitchSettle(input, winInput, winStep.via, osdAuto);
      if (isStale()) return earlyAbort(initDisp);
    }
  }
  timings.usbAndInputMs = Date.now() - tStart;

  const tPbp = Date.now();
  const displayBefore = await ctx.checkDisplay();
  const pbpRes = inputOk
    ? await enableReversePbpAndSwap(input, notifyTransition, primaryAsleepOrMissing)
    : { aborted: isStale(), pbpVcpSent: false, swappedToMacLeft: false };
  timings.pbpMs = Date.now() - tPbp;
  return { aborted: pbpRes.aborted, inputOk, pbpVcpSent: pbpRes.pbpVcpSent, swappedToMacLeft: pbpRes.swappedToMacLeft, displayBefore };
}

async function enablePbpIfNeeded(
  input: SplitPhase1Input,
  notifyTransition: () => void,
  inputSwitched = false
): Promise<{ displayBefore: DisplaySummary; pbpVcpSent: boolean }> {
  const { ctx, config, startedAt, dispatcher, isStale } = input;
  const displayBefore = await ctx.checkDisplay();
  let pbpVcpSent = false;
  const isSecondary = typeof input.serviceIndex === "number" && input.serviceIndex > 0;
  const preferPeerPbp =
    !isSecondary &&
    ctx.isPeerRelayFastAvailable(config) &&
    ctx.isLocalDdcSilentFast(config);
  if (!isStale() && !displayBefore.pbpDetected && config.split.pbpOnVcp && config.split.pbpOnValue !== null) {
    ctx.emitProgress("mode:split", "enabling_pbp", startedAt);
    const pbpStep = await dispatcher.runStep(
      config.split.pbpOnVcp,
      config.split.pbpOnValue,
      preferPeerPbp
    );
    pbpVcpSent = pbpStep.ok;
    if (pbpStep.ok && !isStale()) {
      notifyTransition();
      const activeAfterFirst = await dispatcher.waitUntil(
        750,
        350,
        8,
        async () => (await ctx.checkDisplay()).pbpDetected
      );
      if (!isStale() && inputSwitched && !activeAfterFirst && !(await ctx.checkDisplay()).pbpDetected) {
        const retryStep = await dispatcher.runStep(
          config.split.pbpOnVcp,
          config.split.pbpOnValue,
          preferPeerPbp
        );
        pbpVcpSent = pbpVcpSent || retryStep.ok;
        if (retryStep.ok && !isStale()) {
          await dispatcher.waitUntil(750, 350, 6, async () => (await ctx.checkDisplay()).pbpDetected);
        }
      }
    }
  }
  if (!isStale() && (pbpVcpSent || displayBefore.pbpDetected)) {
    await sendOptionalPbpSubInput(input, preferPeerPbp);
  }
  return { displayBefore, pbpVcpSent };
}

async function syncPhysicalSplitLayout(
  ctx: AppContext,
  config: MonitorConfig,
  displayAfterPhase1: DisplaySummary,
  serviceIndex?: number
): Promise<MonitorConfig["split"]> {
  let activeSplit = config.split;
  const localHealthy = !displayAfterPhase1.asleep && displayAfterPhase1.physicalCount > 0 && !displayAfterPhase1.edidMissing;
  const peerFast = ctx.isPeerRelayFastAvailable(config);
  const [usbAfter, post60] = await Promise.all([
    ctx.checkUsb(),
    ctx.readBestVcp(config, "0x60", {
      timeoutMs: 900,
      ...(typeof serviceIndex === "number" ? { serviceIndex } : {}),
      ...(peerFast ? { preferPeer: true } : {}),
      ...(localHealthy && !peerFast ? { forceLocalFirst: true } : {}),
    }),
  ]);
  const leftInput = typeof post60.current === "number" ? post60.current : null;
  const physicalLayout = inferPhysicalSplitLayout({
    config,
    mainInput: leftInput,
    via: post60.via,
    hubAttachedToMac: usbAfter.hubAttachedToMac,
  });
  if (physicalLayout && physicalLayout !== activeSplit.layout) {
    activeSplit = applySyncedSplitLayout(ctx, physicalLayout).split;
  }
  return activeSplit;
}

async function prepareSplitPrimaryDisplay(
  input: SplitPhase1Input
): Promise<{ ok: boolean; primaryAsleepOrMissing: boolean; displayBefore: DisplaySummary }> {
  const { ctx, config, wake, dispatcher, isStale } = input;
  const initDisp = await ctx.checkDisplay();
  if (isStale()) return { ok: false, primaryAsleepOrMissing: false, displayBefore: initDisp };
  const primaryAsleepOrMissing =
    initDisp.asleep || initDisp.physicalCount === 0 || Boolean(initDisp.edidMissing);
  if (primaryAsleepOrMissing) {
    ctx.armLocalDdcQuietWindow(5500);
    if (!ctx.isPeerRelayFastAvailable(config)) {
      wake.acquire(16);
      await ctx.ddc.run(["wake"]);
      if (!(await dispatcher.waitFor(250))) return { ok: false, primaryAsleepOrMissing, displayBefore: initDisp };
    }
  }
  return { ok: !isStale(), primaryAsleepOrMissing, displayBefore: initDisp };
}

/** Executes Split PBP Phase 1: wake, USB attachment/bounce, PBP VCP enable, mirror fix, and layout sync. */
export async function runSplitPhase1(input: SplitPhase1Input): Promise<SplitPhase1Outcome> {
  const { ctx, config, startedAt, myGen, isStale, dispatcher, timings, steps, set } = input;
  const targetInput = config.modes.mac.inputVcp;
  const isPrimaryMonitor = !(typeof input.serviceIndex === "number" && input.serviceIndex > 0);
  const aborted = () => ({
    status: "aborted" as const,
    response: staleAbortPayload("split", myGen, startedAt, timings, steps),
  });

  ctx.emitProgress("mode:split", "checking_usb", startedAt);

  const prep = await prepareSplitPrimaryDisplay(input);
  if (!prep.ok) return aborted();

  let notified = false;
  const notifyTransition = () => {
    if (!isPrimaryMonitor || notified) return;
    notified = true;
    ctx.deps.onModeTransition?.("split");
  };

  const useReverseOrRepair =
    isPrimaryMonitor &&
    canUseReverseSwapSplit(config) &&
    (Boolean(input.repairSources) ||
      (!prep.displayBefore.pbpDetected &&
        (Boolean(ctx.runtime.pbpSubRepairNeeded) ||
          (config.split.layout === "mac-right" && config.modes.mac.usbBounceInputVcp == null))));

  let usbBounced = false;
  let inputOk = true;
  let pbpVcpSent = false;
  let swappedToMacLeft = false;
  let displayBefore = prep.displayBefore;

  if (useReverseOrRepair) {
    const rev = await runReverseOrRepairSplitEntry(
      input,
      prep.displayBefore,
      notifyTransition,
      prep.primaryAsleepOrMissing
    );
    if (rev.aborted || isStale()) return aborted();
    inputOk = rev.inputOk;
    pbpVcpSent = rev.pbpVcpSent;
    swappedToMacLeft = rev.swappedToMacLeft;
    displayBefore = rev.displayBefore;
  } else {
    const tUsb = Date.now();
    const usbRes = await ensureSplitUsbAndInput(input, prep.primaryAsleepOrMissing);
    timings.usbAndInputMs = Date.now() - tUsb;
    if (isStale()) return aborted();
    usbBounced = usbRes.usbBounced;
    inputOk = usbRes.inputOk;

    const tPbp = Date.now();
    const pbpRes = await enablePbpIfNeeded(input, notifyTransition, usbRes.inputSwitched);
    timings.pbpMs = Date.now() - tPbp;
    if (isStale()) return aborted();
    displayBefore = pbpRes.displayBefore;
    pbpVcpSent = pbpRes.pbpVcpSent;
  }

  ctx.emitProgress("mode:split", "aligning_mirror", startedAt);
  const mirrorRes = await ctx.ddc.run(["mirror"]);
  const mirroredFixed = mirrorRes.ok !== false && Number(mirrorRes.mirroredCount ?? 0) > 0;
  if (mirroredFixed && !(await dispatcher.waitFor(400))) return aborted();
  if (isStale()) return aborted();

  const displayAfterPhase1 = await ctx.checkDisplay();
  if (isStale()) return aborted();
  const latestConfig = swappedToMacLeft ? ctx.store.read() : config;
  const activeSplit =
    isPrimaryMonitor && !(swappedToMacLeft && ctx.isLocalDdcQuiet())
      ? await syncPhysicalSplitLayout(ctx, latestConfig, displayAfterPhase1, input.serviceIndex)
      : latestConfig.split;
  if (isStale()) return aborted();

  const splitDisplayOk =
    inputOk &&
    (pbpVcpSent || displayBefore.pbpDetected || displayAfterPhase1.pbpDetected || !activeSplit.pbpOnVcp);
  const phase1DisplayMs = Date.now() - startedAt;
  timings.phase1DisplayMs = phase1DisplayMs;

  if (splitDisplayOk && isPrimaryMonitor) {
    ctx.kvm.clearManualOverride();
    ctx.audio.clearManualOverride();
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
