import { DANGEROUS_VCP_CODES, parseIntStrict, toHexByte, type MonitorConfig } from "../../config";
import { callPeerRelayAction, type DisplaySummary } from "../../ddc";
import type { AppContext } from "../context";
import { buildSingleFailureResponse, staleAbortPayload } from "./responses";
import { applySyncedSplitLayout } from "./split-layout";
import type { ModeStepEntry, ModeVcpDispatcher, ModeWakeGuard } from "./vcp-dispatch";

export type SingleModeId = "mac" | "windows";

export interface SinglePhase1Input {
  ctx: AppContext;
  config: MonitorConfig;
  modeId: SingleModeId;
  targetInput: number;
  serviceIndex?: number;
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
  deferredPicturePresets: boolean;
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

  const primaryAsleepOrMissing =
    displayBefore.asleep || displayBefore.physicalCount === 0 || Boolean(displayBefore.edidMissing);
  let shouldExitPbp = displayBefore.pbpDetected;
  if (!shouldExitPbp) {
    const pbpCheck = await ctx.readBestVcp(config, config.split.pbpOffVcp, {
      timeoutMs: 900,
      ...(typeof input.serviceIndex === "number" ? { serviceIndex: input.serviceIndex } : {}),
      ...(primaryAsleepOrMissing && ctx.isPeerRelayFastAvailable(config) ? { preferPeer: true } : {}),
    });
    if (input.isStale()) return { pbpExited, localDdcSilent };
    if (!pbpCheck.ok) {
      if (ctx.isPeerRelayFastAvailable(config)) localDdcSilent = true;
    } else {
      if (pbpCheck.via === "windows-relay") localDdcSilent = true;
      if (typeof pbpCheck.current === "number") {
        const isPhilipsA5 = config.split.pbpOffVcp.trim().toUpperCase() === "0XA5";
        shouldExitPbp = isPhilipsA5
          ? pbpCheck.current > 0
          : pbpCheck.current !== config.split.pbpOffValue;
      }
    }
  }
  if (!shouldExitPbp || input.isStale()) return { pbpExited, localDdcSilent };

  // Philips 499P9H retains the inactive Sub input in NVRAM on 0xA5=0; if Main was Windows (mac-right),
  // swap Mac into Main via 0xF6=1 before exiting PBP so SavedSub stores Windows instead of colliding with Main.
  const isSecondary = typeof input.serviceIndex === "number" && input.serviceIndex > 0;
  const osdKvmAuto =
    !config.modes.mac.usbVcp &&
    !config.modes.windows.usbVcp &&
    config.modes.mac.usbBounceInputVcp == null;
  const usbBeforeExit =
    !isSecondary && osdKvmAuto && config.split.layout !== "mac-right"
      ? await ctx.checkUsb()
      : null;
  if (input.isStale()) return { pbpExited, localDdcSilent };
  const physicallyMacRight =
    config.split.layout === "mac-right" ||
    (usbBeforeExit !== null && !usbBeforeExit.hubAttachedToMac);
  const swapCodeNum =
    config.split.pbpSwapVcp && config.split.pbpSwapValue !== null && config.split.pbpSwapValue !== undefined
      ? parseIntStrict(config.split.pbpSwapVcp, 0, 255)
      : null;
  const canSwapBeforeExit =
    !isSecondary &&
    modeId === "mac" &&
    physicallyMacRight &&
    swapCodeNum !== null &&
    config.split.pbpSwapValue !== null &&
    config.split.pbpSwapValue !== undefined &&
    !DANGEROUS_VCP_CODES.has(swapCodeNum);
  if (canSwapBeforeExit && swapCodeNum !== null && config.split.pbpSwapValue !== null && config.split.pbpSwapValue !== undefined) {
    ctx.emitProgress("mode:mac", "swapping_pbp_before_exit", startedAt);
    const swapRes = await dispatcher.runStep(toHexByte(swapCodeNum), config.split.pbpSwapValue, localDdcSilent);
    if (input.isStale()) return { pbpExited, localDdcSilent };
    if (swapRes.ok) {
      if (swapRes.via === "windows-relay") localDdcSilent = true;
      applySyncedSplitLayout(ctx, "mac-left");
      ctx.runtime.pbpSubRepairNeeded = false;
      if (!(await dispatcher.waitFor(900))) return { pbpExited, localDdcSilent };
    }
  }

  ctx.emitProgress(`mode:${modeId}`, "exiting_pbp", startedAt);
  const offRes = await dispatcher.runStep(config.split.pbpOffVcp, config.split.pbpOffValue, localDdcSilent);
  if (offRes.ok && !input.isStale()) {
    pbpExited = true;
    if (!isSecondary && modeId === "windows" && physicallyMacRight) {
      ctx.runtime.pbpSubRepairNeeded = true;
    }
    if (offRes.via === "windows-relay") localDdcSilent = true;
    notifyTransition();
    if (modeId === "windows" || (modeId === "mac" && physicallyMacRight)) {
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
  localDdcSilent: boolean,
  primaryAsleepOrMissing: boolean,
  serviceIndex?: number
): Promise<boolean> {
  if (typeof serviceIndex === "number" && serviceIndex > 0) return false;
  if (!ctx.isPeerRelayFastAvailable(config)) return false;
  if (localDdcSilent || primaryAsleepOrMissing || ctx.isLocalDdcSilentFast(config)) return true;
  if (modeId !== "mac") return false;
  const probe = await ctx.readBestVcp(config, "0x60", {
    timeoutMs: 900,
    ...(typeof serviceIndex === "number" ? { serviceIndex } : {}),
  });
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

async function runUsbBounceIfConfigured(
  input: SinglePhase1Input,
  preferPeer: boolean
): Promise<{ usbBounced: boolean; bounceUsedRelay: boolean }> {
  const { ctx, config, modeId, targetInput, startedAt, dispatcher } = input;
  const bounceVcp = config.modes[modeId].usbBounceInputVcp;
  if (typeof bounceVcp !== "number" || bounceVcp === targetInput) {
    return { usbBounced: false, bounceUsedRelay: false };
  }

  if (modeId === "mac") {
    const usbBefore = await ctx.checkUsb();
    if (input.isStale() || usbBefore.hubAttachedToMac) {
      return { usbBounced: false, bounceUsedRelay: false };
    }
    ctx.emitProgress("mode:mac", "usb_bounce", startedAt);
    const bounceStep = await dispatcher.runStep("0x60", bounceVcp, preferPeer);
    if (!bounceStep.ok || input.isStale()) {
      return { usbBounced: false, bounceUsedRelay: bounceStep.via === "windows-relay" };
    }
    await dispatcher.waitUntil(700, 320, 14, async () => (await ctx.checkUsb()).hubAttachedToMac);
    return { usbBounced: true, bounceUsedRelay: bounceStep.via === "windows-relay" };
  }
  ctx.emitProgress("mode:windows", "usb_bounce", startedAt);
  const bounceStep = await dispatcher.runStep("0x60", bounceVcp, preferPeer);
  if (!bounceStep.ok || input.isStale()) {
    return { usbBounced: false, bounceUsedRelay: bounceStep.via === "windows-relay" };
  }
  await dispatcher.waitFor(600);
  return { usbBounced: true, bounceUsedRelay: bounceStep.via === "windows-relay" };
}

export function collectModePictureSteps(config: MonitorConfig, modeId: SingleModeId): Array<[string, number]> {
  const mode = config.modes[modeId];
  const pictureSteps: Array<[string, number]> = [];
  if (typeof mode.brightness === "number") pictureSteps.push(["0x10", mode.brightness]);
  if (typeof mode.contrast === "number") pictureSteps.push(["0x12", mode.contrast]);
  if (typeof mode.smartImage === "number") pictureSteps.push(["0xDC", mode.smartImage]);
  if (typeof mode.colorTemp === "number") pictureSteps.push(["0x14", mode.colorTemp]);
  return pictureSteps;
}

async function applyPicturePresets(input: SinglePhase1Input, usbBounced: boolean): Promise<boolean> {
  const pictureSteps = collectModePictureSteps(input.config, input.modeId);
  if (pictureSteps.length === 0) return false;

  const peerAvailable = input.ctx.isPeerRelayFastAvailable(input.config);
  const localQuiet = input.ctx.isLocalDdcQuiet();
  const isSecondary = typeof input.serviceIndex === "number" && input.serviceIndex > 0;
  if (localQuiet && (isSecondary || !peerAvailable)) {
    // Defer picture presets until Phase 2 confirms healthy EDID and clears the DP AUX quiet window.
    return true;
  }

  const preferPeerForPicture =
    !isSecondary &&
    peerAvailable &&
    (input.modeId === "windows" || localQuiet || input.ctx.isLocalDdcSilentFast(input.config) || input.dispatcher.usedRelay());
  if (input.dispatcher.usedRelay() || preferPeerForPicture || usbBounced) {
    if (!(await input.dispatcher.waitFor(350))) return false;
  }
  let deferred = false;
  for (const [vcpHex, val] of pictureSteps) {
    if (input.isStale()) return false;
    const res = await input.dispatcher.runStep(vcpHex, val, preferPeerForPicture, {
      respectQuietWindow: true,
    });
    if (!res.ok && res.error === "local_ddc_quiet_window") {
      deferred = true;
      break;
    }
  }
  return deferred;
}

async function verifyAsleepLocalFallback(
  input: SinglePhase1Input,
  displayBefore: DisplaySummary,
  inputStep: { ok: boolean; via: "local" | "windows-relay"; peerError?: string }
): Promise<{ ok: boolean; aborted: boolean; error?: string }> {
  const { ctx, config, modeId, dispatcher, isStale } = input;
  const peerFailedOrBackedOff =
    Boolean(inputStep.peerError) || (ctx.isPeerRelayConfigured(config) && !ctx.isPeerRelayFastAvailable(config));
  const primaryAsleepBefore = displayBefore.asleep || displayBefore.physicalCount === 0;
  if (!inputStep.ok) {
    if (modeId === "mac" && primaryAsleepBefore && peerFailedOrBackedOff) {
      return { ok: false, aborted: false, error: "peer_relay_unreachable_while_asleep" };
    }
    return { ok: false, aborted: false };
  }
  if (modeId !== "mac" || inputStep.via !== "local" || !peerFailedOrBackedOff || !primaryAsleepBefore) {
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

async function tryRevivePeerAndRetryMacSwitch(
  input: SinglePhase1Input,
  needsPrimaryWake: boolean
): Promise<{ ok: boolean; aborted: boolean }> {
  const { ctx, config, targetInput, startedAt, wake, dispatcher, isStale } = input;
  if (!ctx.revivePeerRelay || !ctx.isPeerRelayConfigured(config)) {
    return { ok: false, aborted: false };
  }
  ctx.emitProgress("mode:mac", "reviving_peer_relay", startedAt);
  const revived = await ctx.revivePeerRelay(config);
  if (isStale()) return { ok: false, aborted: true };
  if (!revived.ok) return { ok: false, aborted: false };

  let peerReady = false;
  for (let i = 0; i < 8; i++) {
    if (isStale()) return { ok: false, aborted: true };
    const health = await callPeerRelayAction(config.peerRelay, "/health", {
      method: "GET",
      timeoutMs: 800,
      fetchImpl: ctx.fetchImpl,
    });
    if (health.ok) {
      peerReady = true;
      break;
    }
    if (i < 7 && !(await dispatcher.waitFor(450))) return { ok: false, aborted: true };
  }
  if (!peerReady || isStale()) return { ok: false, aborted: isStale() };

  ctx.markPeerAlive();
  const retryStep = await dispatcher.runStep("0x60", targetInput, true);
  if (isStale()) return { ok: false, aborted: true };
  if (!retryStep.ok) return { ok: false, aborted: false };

  if (needsPrimaryWake) {
    if (!(await dispatcher.waitFor(450))) return { ok: false, aborted: true };
    wake.acquire(16);
    await ctx.ddc.run(["wake"]);
  }
  ctx.logger.info("relay", "relay.peer_revived", "Auto-revived Windows Peer Relay via SSH and recovered Mac display switch", {
    ok: true,
    meta: { via: revived.via, targetInput },
  });
  return { ok: true, aborted: false };
}

async function switchSingleInputWithWake(
  input: SinglePhase1Input,
  opts: { preferPeer: boolean; usbBounced: boolean; bounceUsedRelay: boolean; needsPrimaryWake: boolean }
) {
  const { ctx, config, modeId, targetInput, startedAt, wake, dispatcher, timings } = input;
  if (modeId === "mac") {
    // Shield Apple Silicon DP AUX I2C bus from DDC polling while monitor switches mux & serves EDID
    ctx.armLocalDdcQuietWindow(5500);
  }
  ctx.emitProgress(`mode:${modeId}`, "switching_input", startedAt);
  const tSwitch = Date.now();
  const isSecondary = typeof input.serviceIndex === "number" && input.serviceIndex > 0;
  const usePeerForTarget =
    opts.preferPeer && (!opts.usbBounced || opts.needsPrimaryWake || opts.bounceUsedRelay);
  let inputStep = await dispatcher.runStep("0x60", targetInput, usePeerForTarget);
  if (!inputStep.ok && !input.isStale() && opts.usbBounced) {
    // Best-effort rollback out of bounceVcp so a failed bounce does not leave the monitor stranded.
    if (!usePeerForTarget && !isSecondary && ctx.isPeerRelayFastAvailable(config)) {
      inputStep = await dispatcher.runStep("0x60", targetInput, true);
    } else if (usePeerForTarget) {
      if (await dispatcher.waitFor(250)) {
        inputStep = await dispatcher.runStep("0x60", targetInput, false);
      }
    }
  }
  timings.inputSwitchMs = Date.now() - tSwitch;
  if (input.isStale()) return { aborted: true as const, inputStep };

  if (inputStep.ok && opts.needsPrimaryWake && usePeerForTarget) {
    // Give monitor USB-C mux & HPD line time to switch before waking macOS DCP
    if (!(await dispatcher.waitFor(450))) return { aborted: true as const, inputStep };
    wake.acquire(16);
    await ctx.ddc.run(["wake"]);
  }
  return { aborted: false as const, inputStep };
}

/** Executes Single-Host (`mac` or `windows`) Phase 1: wake, PBP exit, USB routing/bounce, input switch, picture presets. */
export async function runSinglePhase1(input: SinglePhase1Input): Promise<SinglePhase1Outcome> {
  const { ctx, config, modeId, targetInput, startedAt, myGen, isStale, wake, dispatcher, timings, steps, set } = input;
  const isPrimaryMonitor = !(typeof input.serviceIndex === "number" && input.serviceIndex > 0);
  const aborted = () => ({
    status: "aborted" as const,
    response: staleAbortPayload(modeId, myGen, startedAt, timings, steps),
  });

  ctx.emitProgress(`mode:${modeId}`, "checking_display", startedAt);

  const tPbpExit = Date.now();
  const displayBefore = await ctx.checkDisplay();
  if (isStale()) return aborted();
  const needsPrimaryWake =
    modeId === "mac" && (displayBefore.asleep || displayBefore.physicalCount === 0 || Boolean(displayBefore.edidMissing));

  let notified = false;
  const notifyTransition = () => {
    if (!isPrimaryMonitor || notified) return;
    notified = true;
    ctx.deps.onModeTransition?.(modeId);
  };

  const { pbpExited, localDdcSilent } = await exitPbpIfActive(input, displayBefore, notifyTransition);
  timings.pbpExitMs = Date.now() - tPbpExit;
  if (isStale()) return aborted();

  const preferPeer = await resolvePreferPeer(
    ctx,
    config,
    modeId,
    localDdcSilent,
    displayBefore.asleep || displayBefore.physicalCount === 0 || Boolean(displayBefore.edidMissing),
    input.serviceIndex
  );
  if (isStale()) return aborted();

  if (needsPrimaryWake) {
    // Hold display wake & arm Agent DP AUX quiet window BEFORE HPD switch;
    // only send immediate user-activity wake before 0x60 if we must use local DDC (no peer relay).
    wake.acquire(16);
    if (!preferPeer) {
      await ctx.ddc.run(["wake"]);
      if (!(await dispatcher.waitFor(250))) return aborted();
    }
  }

  const { usbCodeNum, usbVcpConfigured, usbVcpSent } = await sendOptionalUsbVcp(input, preferPeer);
  if (isStale()) return aborted();

  const tUsbBounce = Date.now();
  const { usbBounced, bounceUsedRelay } = await runUsbBounceIfConfigured(input, preferPeer);
  timings.usbBounceMs = Date.now() - tUsbBounce;
  if (isStale()) return aborted();

  const switched = await switchSingleInputWithWake(input, {
    preferPeer,
    usbBounced,
    bounceUsedRelay,
    needsPrimaryWake,
  });
  if (switched.aborted || isStale()) return aborted();
  const { inputStep } = switched;

  const verified = await verifyAsleepLocalFallback(input, displayBefore, inputStep);
  if (verified.aborted) return aborted();
  let switchVerifiedOk = verified.ok;
  let failureError = verified.error;
  if (!switchVerifiedOk && failureError === "peer_relay_unreachable_while_asleep") {
    const recovered = await tryRevivePeerAndRetryMacSwitch(input, needsPrimaryWake);
    if (recovered.aborted) return aborted();
    if (recovered.ok) {
      switchVerifiedOk = true;
      failureError = undefined;
    }
  }

  let deferredPicturePresets = false;
  if (switchVerifiedOk) {
    if (isPrimaryMonitor) {
      ctx.kvm.clearManualOverride();
      ctx.audio.clearManualOverride();
      ctx.runtime.lastConfirmedMode = modeId;
      notifyTransition();
    }
    deferredPicturePresets = await applyPicturePresets(input, usbBounced);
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
      ...(failureError
        ? {
            error: failureError,
            peerError:
              inputStep.peerError ??
              (ctx.isPeerRelayConfigured(config) && !ctx.isPeerRelayFastAvailable(config)
                ? "peer_unreachable"
                : undefined),
          }
        : {}),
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
  return {
    status: "ok",
    targetInput,
    pbpExited,
    usbBounced,
    usbVcpConfigured,
    usbVcpSent,
    usbCodeNum,
    deferredPicturePresets,
    phase1DisplayMs,
  };
}
