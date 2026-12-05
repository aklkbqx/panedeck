import { DANGEROUS_VCP_CODES, parseIntStrict, toHexByte, type MonitorConfig } from "../../config";
import type { DisplaySummary } from "../../ddc";
import type { AppContext } from "../context";
import { buildSplitFailureResponse, staleAbortPayload } from "./responses";
import type { ModeStepEntry, ModeVcpDispatcher, ModeWakeGuard } from "./vcp-dispatch";

export interface SplitPhase1Input {
  ctx: AppContext;
  config: MonitorConfig;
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
): Promise<{ usbBounced: boolean; inputOk: boolean }> {
  const { ctx, config, startedAt, wake, dispatcher } = input;
  const targetInput = config.modes.mac.inputVcp;
  const bounceVcp = config.modes.mac.usbBounceInputVcp;
  let usbBounced = false;
  let inputOk = true;

  let usbBefore = await ctx.checkUsb();
  if (input.isStale()) return { usbBounced, inputOk: false };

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
    if (input.isStale()) return { usbBounced, inputOk: false };
    if (uRes.ok) {
      await dispatcher.waitUntil(150, 250, 6, async () => {
        usbBefore = await ctx.checkUsb();
        return usbBefore.hubAttachedToMac;
      });
      if (input.isStale()) return { usbBounced, inputOk: false };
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
    if (input.isStale()) return { usbBounced, inputOk: false };
    const dpStep = await dispatcher.runStep(
      "0x60",
      targetInput,
      !isSecondary && ctx.isPeerRelayFastAvailable(config) && bounceStep.via === "windows-relay" && ctx.isLocalDdcSilentFast(config)
    );
    inputOk = dpStep.ok;
    if (dpStep.ok && !input.isStale()) {
      if (wake.isHeld()) await ctx.ddc.run(["wake"]);
      await dispatcher.waitFor(1200);
    }
    return { usbBounced, inputOk };
  }

  const probe = await ctx.readBestVcp(config, "0x60", {
    timeoutMs: 900,
    ...(!isSecondary && ctx.isPeerRelayFastAvailable(config) ? { preferPeer: true } : {}),
    ...(typeof input.serviceIndex === "number" ? { serviceIndex: input.serviceIndex } : {}),
  });
  if (input.isStale()) return { usbBounced, inputOk: false };
  const curIn = typeof probe.current === "number" ? probe.current : null;
  const localPhantomWinInPbp =
    usbBefore.hubAttachedToMac &&
    probe.ok &&
    probe.via === "local" &&
    curIn === config.modes.windows.inputVcp &&
    (await ctx.checkDisplay()).pbpDetected;
  if (input.isStale()) return { usbBounced, inputOk: false };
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
      if (!(await dispatcher.waitFor(250))) return { usbBounced, inputOk: false };
    }
    const dpStep = await dispatcher.runStep("0x60", targetInput, preferPeer);
    inputOk = dpStep.ok;
    if (dpStep.ok && !input.isStale()) {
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
    const isSecondary = typeof input.serviceIndex === "number" && input.serviceIndex > 0;
    const preferPeerPbp =
      !isSecondary &&
      ctx.isPeerRelayFastAvailable(config) &&
      ctx.isLocalDdcSilentFast(config);
    const pbpStep = await dispatcher.runStep(
      config.split.pbpOnVcp,
      config.split.pbpOnValue,
      preferPeerPbp
    );
    pbpVcpSent = pbpStep.ok;
    if (pbpStep.ok && !isStale()) {
      notifyTransition();
      await dispatcher.waitUntil(750, 350, 8, async () => (await ctx.checkDisplay()).pbpDetected);
    }
  }
  return { displayBefore, pbpVcpSent };
}

const DEFAULT_SPLIT_SUBTITLES = new Set([
  "",
  "Primary Left · Peer Right + LAN KVM",
  "Peer Left · Primary Right + LAN KVM",
  "Mac Left · Windows Right + Deskflow",
  "Windows Left · Mac Right + Deskflow",
]);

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
  let physicalLayout: MonitorConfig["split"]["layout"] | null = null;
  if (
    leftInput === config.modes.mac.inputVcp ||
    (typeof config.modes.mac.usbBounceInputVcp === "number" &&
      leftInput === config.modes.mac.usbBounceInputVcp)
  ) {
    physicalLayout = "mac-left";
  } else if (leftInput === config.modes.windows.inputVcp) {
    // Apple Silicon USB-C DDC returns phantom 0x60=17 in Split PBP even when Primary owns Left + USB hub;
    // never flip to mac-right from a local-only read when monitor USB hub is still attached to Primary.
    physicalLayout = post60.via === "local" && usbAfter.hubAttachedToMac ? "mac-left" : "mac-right";
  }
  if (physicalLayout && physicalLayout !== activeSplit.layout) {
    const synced = ctx.store.update((latest) => {
      const keepCustomSubtitle = !DEFAULT_SPLIT_SUBTITLES.has((latest.split.subtitle ?? "").trim());
      return {
        split: {
          ...latest.split,
          layout: physicalLayout,
          subtitle: keepCustomSubtitle
            ? latest.split.subtitle
            : physicalLayout === "mac-left"
              ? "Primary Left · Peer Right + LAN KVM"
              : "Peer Left · Primary Right + LAN KVM",
        },
      };
    });
    activeSplit = synced.split;
  }
  return activeSplit;
}

async function prepareSplitPrimaryDisplay(
  input: SplitPhase1Input
): Promise<{ ok: boolean; primaryAsleepOrMissing: boolean }> {
  const { ctx, config, wake, dispatcher, isStale } = input;
  const initDisp = await ctx.checkDisplay();
  if (isStale()) return { ok: false, primaryAsleepOrMissing: false };
  const primaryAsleepOrMissing =
    initDisp.asleep || initDisp.physicalCount === 0 || Boolean(initDisp.edidMissing);
  if (primaryAsleepOrMissing) {
    ctx.armLocalDdcQuietWindow(5500);
    if (!ctx.isPeerRelayFastAvailable(config)) {
      wake.acquire(16);
      await ctx.ddc.run(["wake"]);
      if (!(await dispatcher.waitFor(250))) return { ok: false, primaryAsleepOrMissing };
    }
  }
  return { ok: !isStale(), primaryAsleepOrMissing };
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

  const tUsb = Date.now();
  const { usbBounced, inputOk } = await ensureSplitUsbAndInput(input, prep.primaryAsleepOrMissing);
  timings.usbAndInputMs = Date.now() - tUsb;
  if (isStale()) return aborted();

  let notified = false;
  const notifyTransition = () => {
    if (!isPrimaryMonitor || notified) return;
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

  const displayAfterPhase1 = await ctx.checkDisplay();
  if (isStale()) return aborted();
  const activeSplit = isPrimaryMonitor
    ? await syncPhysicalSplitLayout(ctx, config, displayAfterPhase1, input.serviceIndex)
    : config.split;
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
