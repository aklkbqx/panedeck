import type { AudioController } from "../../audio";
import {
  DANGEROUS_VCP_CODES,
  parseIntStrict,
  redactConfig,
  toHexByte,
  type MonitorConfig,
  type SplitLayout,
} from "../../config";
import type { UsbHubStatus } from "../../ddc";
import type { AppContext } from "../context";
import { cancelPhase2, withPhase1Lock } from "../mode/concurrency";
import { clearStaleActiveSyncForMonitor, restoreMacAudioOutput } from "../mode/phase2-sync";
import { createModeVcpDispatcher } from "../mode/vcp-dispatch";
import { invalidateStateProbeCaches } from "../state-probe-cache";

const DEFAULT_SPLIT_SUBTITLES = new Set([
  "",
  "Primary Left · Peer Right + LAN KVM",
  "Peer Left · Primary Right + LAN KVM",
  "Mac Left · Windows Right + Deskflow",
  "Windows Left · Mac Right + Deskflow",
]);

async function resolvePostSwapLayout(
  ctx: AppContext,
  cur: MonitorConfig,
  toggledLayout: SplitLayout,
  usbBefore: UsbHubStatus,
  usbAfter: UsbHubStatus
): Promise<SplitLayout> {
  // Ground truth #1: monitor USB-C KVM Auto follows the Left (Main) PBP source on Philips 499P9H
  if (usbAfter.hubAttachedToMac !== usbBefore.hubAttachedToMac) {
    return usbAfter.hubAttachedToMac ? "mac-left" : "mac-right";
  }
  // Ground truth #2: read 0x60 preferring Peer Relay so degraded Apple Silicon USB-C phantom 0x60=17 cannot lock mac-right
  const peerConfigured = ctx.isPeerRelayConfigured(cur);
  if (!peerConfigured && ctx.isLocalDdcSilentFast(cur)) {
    return toggledLayout;
  }
  const cur60 = await ctx.readBestVcp(cur, "0x60", {
    preferPeer: peerConfigured,
    timeoutMs: 900,
    learnSilent: true,
  });
  const mainInput = typeof cur60.current === "number" ? cur60.current : null;
  if (
    mainInput === cur.modes.mac.inputVcp ||
    (typeof cur.modes.mac.usbBounceInputVcp === "number" && mainInput === cur.modes.mac.usbBounceInputVcp)
  ) {
    return "mac-left";
  }
  if (mainInput === cur.modes.windows.inputVcp) {
    // Never let degraded Apple Silicon local phantom 0x60=17 lock mac-right while monitor USB hub stays on Primary
    if (cur60.via === "local" && usbAfter.hubAttachedToMac) {
      return toggledLayout;
    }
    return "mac-right";
  }
  return toggledLayout;
}

async function triggerHardwarePbpSwap(
  ctx: AppContext,
  cur: MonitorConfig
): Promise<{ swapped: boolean; inPbp: boolean }> {
  const { ddc, checkDisplay, waitMs, readBestVcp, writeBestVcp } = ctx;
  const display = await checkDisplay();
  let inPbp = display.pbpDetected;
  if (!inPbp && cur.split.pbpOnVcp) {
    const pbpCheck = await readBestVcp(cur, cur.split.pbpOnVcp, { timeoutMs: 900, learnSilent: true });
    if (typeof pbpCheck.current === "number") {
      const isPhilipsA5 = cur.split.pbpOnVcp.trim().toUpperCase() === "0XA5";
      inPbp = isPhilipsA5
        ? pbpCheck.current > 0
        : cur.split.pbpOnValue !== null
          ? pbpCheck.current === cur.split.pbpOnValue
          : cur.split.pbpOffValue !== null
            ? pbpCheck.current !== cur.split.pbpOffValue
            : pbpCheck.current > 0;
    }
  }
  if (!inPbp || !cur.split.pbpSwapVcp || cur.split.pbpSwapValue === null) {
    return { swapped: false, inPbp };
  }

  const swapRes = await writeBestVcp(cur, cur.split.pbpSwapVcp, cur.split.pbpSwapValue, { learnSilent: true });
  if (!swapRes.ok) return { swapped: false, inPbp: true };
  await waitMs(1100);
  const macUsbCode =
    cur.modes.mac.usbVcp && cur.modes.mac.usbValue !== null && cur.modes.mac.usbValue !== undefined
      ? parseIntStrict(cur.modes.mac.usbVcp, 0, 255)
      : null;
  if (
    macUsbCode !== null &&
    cur.modes.mac.usbValue !== null &&
    cur.modes.mac.usbValue !== undefined &&
    !DANGEROUS_VCP_CODES.has(macUsbCode)
  ) {
    await writeBestVcp(cur, toHexByte(macUsbCode), cur.modes.mac.usbValue, { learnSilent: true });
  }
  const dispAfter = await checkDisplay();
  if (dispAfter.ghostExtendedRisk) await ddc.run(["mirror"]);
  return { swapped: true, inPbp: true };
}

async function waitPostSwapUsb(
  ctx: AppContext,
  pbpSwapped: boolean,
  usbBefore: UsbHubStatus
): Promise<UsbHubStatus> {
  let usbAfter = await ctx.checkUsb();
  if (!pbpSwapped || usbAfter.hubAttachedToMac !== usbBefore.hubAttachedToMac) return usbAfter;
  await ctx.waitMs(400);
  for (let i = 0; i < 5; i++) {
    usbAfter = await ctx.checkUsb();
    if (usbAfter.hubAttachedToMac !== usbBefore.hubAttachedToMac) break;
    if (i < 4) await ctx.waitMs(350);
  }
  return usbAfter;
}

async function resyncAudioAfterSwap(
  ctx: AppContext,
  next: MonitorConfig,
  usbAfter: UsbHubStatus
): Promise<Awaited<ReturnType<AudioController["getStatus"]>>> {
  const { audio, emitEvent } = ctx;
  const curAudio = await audio.getStatus(next.audio, next.peerRelay);
  if (usbAfter.hubAttachedToMac) {
    const swapDispatcher = createModeVcpDispatcher({
      ctx,
      config: next,
      isStale: () => false,
      steps: [],
    });
    await restoreMacAudioOutput(ctx, next, swapDispatcher, () => false, 6, 300);
  }
  if (curAudio.active && next.modules.audio && next.modules.audioProvider === "sonobus-aoo") {
    await audio.start(next.audio, { direction: "auto", peerRelay: next.peerRelay });
  }
  const afterAudio = await audio.getStatus(next.audio, next.peerRelay);
  emitEvent("audio_changed", { action: afterAudio.active ? "start" : "stop", audio: afterAudio });
  return afterAudio;
}

/** Swaps Split PBP sides atomically under the primary monitor lock, syncing Deskflow/Input Leap & Audio. */
export async function handleKvmSwapLayout(
  ctx: AppContext,
  set?: { status?: number | string }
) {
  let swapSucceeded = false;
  ctx.deps.onModeTransitionStart?.("split");
  cancelPhase2(ctx.runtime, "svc:0");
  clearStaleActiveSyncForMonitor(ctx, "svc:0", ctx.runtime.transitionGen);
  try {
    return await withPhase1Lock(ctx.runtime, "svc:0", async () => {
      cancelPhase2(ctx.runtime, "svc:0");
      clearStaleActiveSyncForMonitor(ctx, "svc:0", ctx.runtime.transitionGen);
      const { kvm, store, logger, checkUsb, waitMs, emitEvent, emitProgress, invalidateDdcCache } = ctx;
      const startedAt = Date.now();
      invalidateDdcCache();
      invalidateStateProbeCaches(ctx.runtime);
      emitProgress("kvm:swap", "swapping_sides", startedAt);
      const cur = store.read();
      const toggledLayout: SplitLayout = cur.split.layout === "mac-left" ? "mac-right" : "mac-left";
      const usbBefore = await checkUsb();

      const pbpSwapConfigured = Boolean(cur.split.pbpSwapVcp && cur.split.pbpSwapValue !== null);
      const swapOutcome = await triggerHardwarePbpSwap(ctx, cur);
      const pbpSwapped = swapOutcome.swapped;

      if (pbpSwapConfigured && !pbpSwapped) {
        const error = swapOutcome.inPbp ? "pbp_swap_ddc_failed" : "not_in_pbp_mode";
        if (set) set.status = swapOutcome.inPbp ? 502 : 409;
        invalidateDdcCache();
        invalidateStateProbeCaches(ctx.runtime);
        const durationMs = Date.now() - startedAt;
        logger.warn("kvm", "kvm.swap_failed", `Aborted PBP layout swap (${error}) without changing KVM layout`, {
          ok: false,
          durationMs,
          meta: { layout: cur.split.layout, inPbp: swapOutcome.inPbp, error },
        });
        return {
          ok: false as const,
          layout: cur.split.layout,
          pbpSwapped: false,
          error,
          durationMs,
        };
      }

      const usbAfter = await waitPostSwapUsb(ctx, pbpSwapped, usbBefore);
      const nextLayout: SplitLayout = pbpSwapped
        ? await resolvePostSwapLayout(ctx, cur, toggledLayout, usbBefore, usbAfter)
        : toggledLayout;
      const usbMovedToPeer = Boolean(pbpSwapped && nextLayout === "mac-right" && !usbAfter.hubAttachedToMac);

      const next = store.update((latest) => {
        const keepCustomSubtitle = !DEFAULT_SPLIT_SUBTITLES.has((latest.split.subtitle ?? "").trim());
        return {
          split: {
            ...latest.split,
            layout: nextLayout,
            subtitle: keepCustomSubtitle
              ? latest.split.subtitle
              : nextLayout === "mac-left"
                ? "Primary Left · Peer Right + LAN KVM"
                : "Peer Left · Primary Right + LAN KVM",
          },
        };
      });

      const providerOpt =
        next.modules.kvmProvider !== "deskflow" ? { provider: next.modules.kvmProvider } : {};
      const readKvmStatus = () =>
        next.modules.kvmProvider !== "deskflow"
          ? kvm.getStatus(next.split, next.modules.kvmProvider, next.peerRelay)
          : kvm.getStatus(next.split, undefined, next.peerRelay);

      const beforeStatus = await readKvmStatus();
      await kvm.writeConfigs(next.split, next.modules.kvmProvider);
      if (beforeStatus.serverRunning) {
        if (pbpSwapped) await waitMs(450);
        await kvm.restart(next.split, {
          windowsSshAlias: next.audio.windowsSshAlias,
          peerRelay: next.peerRelay,
          ...providerOpt,
        });
      }

      const afterAudio =
        pbpSwapped && usbAfter.hubAttachedToMac !== usbBefore.hubAttachedToMac
          ? await resyncAudioAfterSwap(ctx, next, usbAfter)
          : undefined;

      const afterStatus = await readKvmStatus();
      invalidateDdcCache();
      invalidateStateProbeCaches(ctx.runtime);
      const durationMs = Date.now() - startedAt;
      if (usbMovedToPeer) {
        logger.warn("kvm", "kvm.swap_usb_detached", `Swapped layout to ${nextLayout}; monitor USB hub moved to Peer Host`, {
          durationMs,
          meta: { layout: nextLayout, hubAttachedToMac: usbAfter.hubAttachedToMac, serverRunning: afterStatus.serverRunning },
        });
      } else {
        logger.info("kvm", "kvm.swap_layout", `Swapped layout to ${nextLayout}`, {
          durationMs,
          meta: { layout: nextLayout, pbpSwapped, serverRunning: afterStatus.serverRunning },
        });
      }
      swapSucceeded = true;
      emitEvent("state_changed", { reason: "kvm_swap", layout: nextLayout, usbMovedToPeer });
      return {
        ok: true as const,
        layout: nextLayout,
        pbpSwapped,
        usbMovedToPeer,
        usbHub: usbAfter,
        ...(afterAudio ? { audio: afterAudio } : {}),
        kvm: afterStatus,
        config: redactConfig(next),
        durationMs,
      };
    });
  } finally {
    ctx.deps.onModeTransitionEnd?.("split", swapSucceeded);
  }
}
