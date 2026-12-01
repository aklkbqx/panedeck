import { DANGEROUS_VCP_CODES, parseIntStrict, toHexByte, type MonitorConfig } from "../../config";
import type { DisplaySummary } from "../../ddc";
import type { AppContext } from "../context";
import { buildSingleFailureResponse, staleAbortPayload } from "./responses";
import type { ModeStepEntry, ModeVcpDispatcher, ModeWakeGuard } from "./vcp-dispatch";

export type SingleModeId = "mac" | "windows";

export interface SinglePhase1Input {
  ctx: AppContext;
  config: MonitorConfig;
  modeId: SingleModeId;
  targetInput: number;
  startedAt: number;
  myGen: number;
  isStale: () => boolean;
  wake: ModeWakeGuard;
  dispatcher: ModeVcpDispatcher;
  timings: Record<string, number>;
  steps: ModeStepEntry[];
  set: { status?: number | string };
}

export interface SinglePhase1Ok {
  status: "ok";
  targetInput: number;
  pbpExited: boolean;
  usbBounced: boolean;
  usbVcpConfigured: boolean;
  usbVcpSent: boolean;
  usbCodeNum: number | null;
  phase1DisplayMs: number;
}

export type SinglePhase1Outcome =
  | { status: "aborted"; response: Record<string, unknown> }
  | { status: "failed"; response: Record<string, unknown> }
  | SinglePhase1Ok;

async function exitPbpIfActive(
  input: SinglePhase1Input,
  displayBefore: DisplaySummary,
  notifyTransition: () => void
): Promise<{ pbpExited: boolean; localDdcSilent: boolean }> {
  const { ctx, config, modeId, startedAt, dispatcher } = input;
  let pbpExited = false;
  let localDdcSilent = ctx.isLocalDdcSilentFast(config);
  if (!config.split.pbpOffVcp || config.split.pbpOffValue === null) {
    return { pbpExited, localDdcSilent };
  }

  let shouldExitPbp = displayBefore.pbpDetected;
  if (!shouldExitPbp) {
    const pbpCheck = await ctx.readBestVcp(config, config.split.pbpOffVcp, { timeoutMs: 900 });
    if (input.isStale()) return { pbpExited, localDdcSilent };
    if (!pbpCheck.ok) localDdcSilent = true;
    else {
      if (pbpCheck.via === "windows-relay") localDdcSilent = true;
      if (typeof pbpCheck.current === "number" && pbpCheck.current > 0) shouldExitPbp = true;
    }
  }
  if (!shouldExitPbp || input.isStale()) return { pbpExited, localDdcSilent };

  ctx.emitProgress(`mode:${modeId}`, "exiting_pbp", startedAt);
  const offRes = await dispatcher.runStep(config.split.pbpOffVcp, config.split.pbpOffValue, localDdcSilent);
  if (offRes.ok && !input.isStale()) {
    pbpExited = true;
    if (offRes.via === "windows-relay") localDdcSilent = true;
    notifyTransition();
    if (modeId === "windows" || (modeId === "mac" && config.split.layout === "mac-right")) {
      await dispatcher.waitFor(1100);
    } else {
      await dispatcher.waitUntil(750, 350, 7, async () => {
        const d = await ctx.checkDisplay();
        return !d.pbpDetected && d.physicalCount > 0 && !d.asleep;
      });
    }
  }
  return { pbpExited, localDdcSilent };
}

async function resolvePreferPeer(
  ctx: AppContext,
  config: MonitorConfig,
  modeId: SingleModeId,
  localDdcSilent: boolean
): Promise<boolean> {
  if (!ctx.isPeerRelayConfigured(config)) return false;
  if (localDdcSilent || ctx.isLocalDdcSilentFast(config)) return true;
  if (modeId !== "mac") return false;
  const probe = await ctx.readBestVcp(config, "0x60", { timeoutMs: 900 });
  const localCur = typeof probe.current === "number" ? probe.current : null;
  return !probe.ok || probe.via === "windows-relay" || localCur === config.modes.windows.inputVcp;
}

async function sendOptionalUsbVcp(input: SinglePhase1Input, preferPeer: boolean) {
  const mode = input.config.modes[input.modeId];
  const usbCodeNum =
    mode.usbVcp && mode.usbValue !== null && mode.usbValue !== undefined
      ? parseIntStrict(mode.usbVcp, 0, 255)
      : null;
  const usbVcpConfigured =
    usbCodeNum !== null && mode.usbValue !== null && mode.usbValue !== undefined && !DANGEROUS_VCP_CODES.has(usbCodeNum);
  let usbVcpSent = false;
  if (usbVcpConfigured && usbCodeNum !== null && mode.usbValue !== null && mode.usbValue !== undefined) {
    input.ctx.emitProgress(`mode:${input.modeId}`, "routing_usb_vcp", input.startedAt);
    const uRes = await input.dispatcher.runStep(toHexByte(usbCodeNum), mode.usbValue, preferPeer);
    usbVcpSent = uRes.ok;
    await input.dispatcher.waitFor(140);
  }
  return { usbCodeNum, usbVcpConfigured, usbVcpSent };
}

async function runUsbBounceIfConfigured(input: SinglePhase1Input, preferPeer: boolean): Promise<boolean> {
  const { ctx, config, modeId, targetInput, startedAt, dispatcher } = input;
  const bounceVcp = config.modes[modeId].usbBounceInputVcp;
  if (typeof bounceVcp !== "number" || bounceVcp === targetInput) return false;

  if (modeId === "mac") {
    const usbBefore = await ctx.checkUsb();
    if (input.isStale() || usbBefore.hubAttachedToMac) return false;
    ctx.emitProgress("mode:mac", "usb_bounce", startedAt);
    const bounceStep = await dispatcher.runStep("0x60", bounceVcp, preferPeer);
    if (!bounceStep.ok || input.isStale()) return false;
    await dispatcher.waitUntil(700, 320, 14, async () => (await ctx.checkUsb()).hubAttachedToMac);
    return true;
  }
  ctx.emitProgress("mode:windows", "usb_bounce", startedAt);
  const bounceStep = await dispatcher.runStep("0x60", bounceVcp, false);
  if (!bounceStep.ok || input.isStale()) return false;
  await dispatcher.waitFor(600);
  return true;
}

async function applyPicturePresets(input: SinglePhase1Input, usbBounced: boolean): Promise<void> {
  const mode = input.config.modes[input.modeId];
  const pictureSteps: Array<[string, number]> = [];
  if (typeof mode.brightness === "number") pictureSteps.push(["0x10", mode.brightness]);
  if (typeof mode.contrast === "number") pictureSteps.push(["0x12", mode.contrast]);
  if (typeof mode.smartImage === "number") pictureSteps.push(["0xDC", mode.smartImage]);
  if (typeof mode.colorTemp === "number") pictureSteps.push(["0x14", mode.colorTemp]);
  if (pictureSteps.length === 0) return;

  const preferPeerForPicture = input.modeId === "windows" && input.config.peerRelay.enabled;
  if (input.dispatcher.usedRelay() || preferPeerForPicture || usbBounced) {
    if (!(await input.dispatcher.waitFor(350))) return;
  }
  for (const [vcpHex, val] of pictureSteps) {
    if (input.isStale()) return;
    await input.dispatcher.runStep(vcpHex, val, preferPeerForPicture);
  }
}

async function verifyAsleepLocalFallback(
  input: SinglePhase1Input,
  displayBefore: DisplaySummary,
  inputStep: { ok: boolean; via: "local" | "windows-relay"; peerError?: string }
): Promise<{ ok: boolean; aborted: boolean; error?: string }> {
  const { ctx, modeId, dispatcher, isStale } = input;
  if (
    !inputStep.ok ||
    modeId !== "mac" ||
    inputStep.via !== "local" ||
    !inputStep.peerError ||
    (!displayBefore.asleep && displayBefore.physicalCount > 0)
  ) {
    return { ok: inputStep.ok, aborted: false };
  }
  if (!(await dispatcher.waitFor(900))) return { ok: false, aborted: true };
  const [displayAfter, usbAfter] = await Promise.all([ctx.checkDisplay(), ctx.checkUsb()]);
  if (isStale()) return { ok: false, aborted: true };
  const stillAsleep = displayAfter.asleep || displayAfter.physicalCount === 0;
  if (stillAsleep && !usbAfter.hubAttachedToMac) {
    return { ok: false, aborted: false, error: "peer_relay_unreachable_while_asleep" };
  }
  return { ok: true, aborted: false };
}

/** Executes Single-Host (`mac` or `windows`) Phase 1: wake, PBP exit, USB routing/bounce, input switch, picture presets. */
export async function runSinglePhase1(input: SinglePhase1Input): Promise<SinglePhase1Outcome> {
  const { ctx, config, modeId, targetInput, startedAt, myGen, isStale, wake, dispatcher, timings, steps, set } = input;
  const aborted = () => ({
    status: "aborted" as const,
    response: staleAbortPayload(modeId, myGen, startedAt, timings, steps),
  });

  ctx.emitProgress(`mode:${modeId}`, "checking_display", startedAt);
  ctx.kvm.clearManualOverride();
  ctx.audio.clearManualOverride();

  const tPbpExit = Date.now();
  const displayBefore = await ctx.checkDisplay();
  if (isStale()) return aborted();
  if (modeId === "mac" && (displayBefore.asleep || displayBefore.physicalCount === 0)) {
    wake.acquire(14);
    await ctx.ddc.run(["wake"]);
    if (!(await dispatcher.waitFor(250))) return aborted();
  }

  let notified = false;
  const notifyTransition = () => {
    if (notified) return;
    notified = true;
    ctx.deps.onModeTransition?.(modeId);
  };

  const { pbpExited, localDdcSilent } = await exitPbpIfActive(input, displayBefore, notifyTransition);
  timings.pbpExitMs = Date.now() - tPbpExit;
  if (isStale()) return aborted();

  const preferPeer = await resolvePreferPeer(ctx, config, modeId, localDdcSilent);
  if (isStale()) return aborted();

  const { usbCodeNum, usbVcpConfigured, usbVcpSent } = await sendOptionalUsbVcp(input, preferPeer);
  if (isStale()) return aborted();

  const tUsbBounce = Date.now();
  const usbBounced = await runUsbBounceIfConfigured(input, preferPeer);
  timings.usbBounceMs = Date.now() - tUsbBounce;
  if (isStale()) return aborted();

  ctx.emitProgress(`mode:${modeId}`, "switching_input", startedAt);
  const tSwitch = Date.now();
  const inputStep = await dispatcher.runStep("0x60", targetInput, usbBounced ? false : preferPeer);
  timings.inputSwitchMs = Date.now() - tSwitch;
  if (isStale()) return aborted();

  const verified = await verifyAsleepLocalFallback(input, displayBefore, inputStep);
  if (verified.aborted) return aborted();
  const switchVerifiedOk = verified.ok;
  const failureError = verified.error;

  if (switchVerifiedOk) {
    ctx.runtime.lastConfirmedMode = modeId;
    notifyTransition();
    await applyPicturePresets(input, usbBounced);
    if (isStale()) return aborted();
  }

  const phase1DisplayMs = Date.now() - startedAt;
  timings.phase1DisplayMs = phase1DisplayMs;

  ctx.logger.record({
    level: switchVerifiedOk ? "info" : "error",
    category: "mode",
    action: "mode.switch",
    ok: switchVerifiedOk,
    durationMs: phase1DisplayMs,
    message: switchVerifiedOk
      ? `Display switched to ${modeId} (${toHexByte(targetInput)}, Phase 1)`
      : failureError === "peer_relay_unreachable_while_asleep"
        ? "Cannot pull display back to Primary Host: Peer Relay unreachable while primary display is asleep"
        : `Failed switching display to ${modeId}`,
    meta: {
      phase: 1, mode: modeId, inputHex: toHexByte(targetInput), phase1DisplayMs,
      pbpExited, usbBounced, usbVcpConfigured, usbVcpSent, usedRelay: dispatcher.usedRelay(),
      ...(failureError ? { error: failureError, peerError: inputStep.peerError } : {}),
      timings, steps,
    },
  });

  if (!switchVerifiedOk) {
    return {
      status: "failed",
      response: await buildSingleFailureResponse({
        ctx, config, modeId, targetInput, myGen, phase1DisplayMs,
        pbpExited, usbBounced, usbVcpConfigured, usbVcpSent,
        usedRelay: dispatcher.usedRelay(),
        error: failureError,
        timings, steps, set,
      }),
    };
  }
  return { status: "ok", targetInput, pbpExited, usbBounced, usbVcpConfigured, usbVcpSent, usbCodeNum, phase1DisplayMs };
}
