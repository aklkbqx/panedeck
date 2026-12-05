import type { AudioStatus } from "../../audio";
import { toHexByte } from "../../config";
import type { UsbHubStatus } from "../../ddc";
import type { KvmStatus } from "../../kvm";
import type { LogLevel } from "../../logger";
import type { ModeInputDiagnostics } from "../context";
import { buildKvmActionOpts, buildWindowsPhase2Diagnostics } from "./diagnostics";
import { collectModePictureSteps, type SingleModeId } from "./phase1-single";
import {
  ensurePrimaryDisplayHealthy,
  finalizePhase2,
  restoreMacAudioOutput,
  type Phase2SharedParams,
} from "./phase2-sync";

export interface SinglePhase2Result {
  phase2SyncMs: number;
  moved: boolean;
  finalUsb: UsbHubStatus;
  kvmStatus: KvmStatus;
  audioStatus: AudioStatus;
  deskflowStopped: boolean;
  deskflowFallback: boolean;
  deskflowClientConnected: boolean;
  deskflowError?: string;
  audioActive: boolean;
  audioStopped: boolean;
  audioState: "streaming" | "waiting-windows" | "stopped";
  usbLockedReason?: "osd_kvm_locked_on_mac";
  inputDiagnostics?: ModeInputDiagnostics;
}

interface SingleBridgeState {
  deskflowStopped: boolean;
  deskflowFallback: boolean;
  deskflowClientConnected: boolean;
  deskflowError?: string;
  audioActive: boolean;
  audioStopped: boolean;
  audioState: "streaming" | "waiting-windows" | "stopped";
  usbLockedReason?: "osd_kvm_locked_on_mac";
  usbVcpSent: boolean;
  kvmVia?: string;
  audioVia?: string;
}

async function syncMacPhase2(
  params: Phase2SharedParams & { deferredPicturePresets?: boolean },
  phase2StartedAt: number,
  state: SingleBridgeState,
  relayErrors: string[]
): Promise<boolean> {
  const { ctx, config, myGen, isStale, wake, dispatcher, policy } = params;
  ctx.emitSyncStatus({
    active: true, syncId: myGen, mode: "mac", phase: "syncing_bridges",
    startedAt: phase2StartedAt, targets: policy.syncTargets,
  });

  const [kvmStopRes, audioStopRes] = await Promise.all([
    policy.kvmActiveByModule ? ctx.kvm.stop(config.split, buildKvmActionOpts(config)) : Promise.resolve(null),
    policy.audioSonoBusManaged ? ctx.audio.stop(config.audio, { peerRelay: config.peerRelay }) : Promise.resolve(null),
  ]);
  if (isStale()) return false;

  if (kvmStopRes) {
    state.deskflowStopped = !kvmStopRes.running;
    state.kvmVia = kvmStopRes.windowsVia;
    if (kvmStopRes.relayError) relayErrors.push(`kvm:${kvmStopRes.relayError}`);
  }
  if (audioStopRes) {
    state.audioActive = audioStopRes.active;
    state.audioStopped = !audioStopRes.active;
    state.audioState = audioStopRes.state;
    state.audioVia = audioStopRes.windowsVia;
    if (audioStopRes.relayError) relayErrors.push(`audio:${audioStopRes.relayError}`);
  } else {
    const ast = await ctx.audio.getStatus(config.audio, config.peerRelay);
    state.audioActive = ast.active;
    state.audioState = ast.state;
  }

  if (!isStale()) {
    await ensurePrimaryDisplayHealthy(ctx, "mac", wake, dispatcher, isStale);
  }
  if (!isStale() && params.deferredPicturePresets) {
    for (const [vcpHex, val] of collectModePictureSteps(config, "mac")) {
      if (isStale()) break;
      await dispatcher.runStep(vcpHex, val, false, { respectQuietWindow: true });
    }
  }
  if (!isStale() && !(await ctx.checkUsb()).hubAttachedToMac) {
    // If the monitor auto-reverted back to Windows while Primary was waking (e.g. Philips 499P9H auto-source),
    // re-assert Mac input once via Peer Relay now that Primary display wake has been asserted.
    if (ctx.isPeerRelayFastAvailable(config) && config.modes.mac.inputVcp !== config.modes.windows.inputVcp) {
      const check60 = await ctx.readBestVcp(config, "0x60", { preferPeer: true, timeoutMs: 900 });
      if (!isStale() && check60.ok && check60.via === "windows-relay" && check60.current === config.modes.windows.inputVcp) {
        await dispatcher.runStep("0x60", config.modes.mac.inputVcp, true);
        if (!isStale()) await ctx.ddc.run(["wake"]);
      }
    }
    if (!isStale() && !(await ctx.checkUsb()).hubAttachedToMac) {
      await dispatcher.waitUntil(250, 350, 10, async () => (await ctx.checkUsb()).hubAttachedToMac);
    }
  }
  if (!isStale()) await restoreMacAudioOutput(ctx, config, dispatcher, isStale, 8, 350);
  if (!isStale() && (await ctx.checkDisplay()).ghostExtendedRisk) await ctx.ddc.run(["mirror"]);
  return !isStale();
}

async function pollWindowsUsbDetach(
  params: Phase2SharedParams & { usbVcpConfigured: boolean; usbCodeNum: number | null },
  state: SingleBridgeState
): Promise<UsbHubStatus | null> {
  const { ctx, config, isStale, dispatcher, timings, usbVcpConfigured, usbCodeNum } = params;
  const mode = config.modes.windows;
  const tUsbPoll = Date.now();
  let finalHub = await ctx.checkUsb();
  let detachedAfterPoll = false;
  if (finalHub.hubAttachedToMac) {
    for (let i = 0; i < 21; i++) {
      if (isStale() || !(await dispatcher.waitFor(300)) || isStale()) return null;
      finalHub = await ctx.checkUsb();
      if (!finalHub.hubAttachedToMac) {
        detachedAfterPoll = true;
        break;
      }
    }
  }
  if (detachedAfterPoll && !(await dispatcher.waitFor(300))) return null;
  if (isStale()) return null;

  if (
    finalHub.hubAttachedToMac &&
    usbVcpConfigured &&
    usbCodeNum !== null &&
    mode.usbValue !== null &&
    mode.usbValue !== undefined &&
    ctx.isPeerRelayFastAvailable(config)
  ) {
    const retryRes = await dispatcher.runStep(toHexByte(usbCodeNum), mode.usbValue, true);
    if (isStale()) return null;
    if (retryRes.ok) {
      state.usbVcpSent = true;
      if (!(await dispatcher.waitFor(450)) || isStale()) return null;
      finalHub = await ctx.checkUsb();
    }
  }
  timings.usbVerifyMs = Date.now() - tUsbPoll;
  return isStale() ? null : finalHub;
}

async function syncWindowsPhase2(
  params: Phase2SharedParams & { usbVcpConfigured: boolean; usbCodeNum: number | null },
  phase2StartedAt: number,
  state: SingleBridgeState,
  relayErrors: string[]
): Promise<boolean> {
  const { ctx, config, myGen, isStale, policy } = params;
  ctx.emitSyncStatus({
    active: true, syncId: myGen, mode: "windows", phase: "verifying_usb",
    startedAt: phase2StartedAt, targets: policy.syncTargets,
  });
  const finalHub = await pollWindowsUsbDetach(params, state);
  if (!finalHub) return false;

  ctx.emitSyncStatus({
    active: true, syncId: myGen, mode: "windows", phase: "syncing_bridges",
    startedAt: phase2StartedAt, targets: { usb: false, kvm: policy.syncTargets.kvm, audio: policy.syncTargets.audio },
  });

  const kvmOpts = buildKvmActionOpts(config);
  const kvmPromise = !finalHub.hubAttachedToMac
    ? policy.kvmActiveByModule
      ? ctx.kvm.stop(config.split, kvmOpts).then((r) => {
          state.deskflowStopped = !r.running;
          state.kvmVia = r.windowsVia;
          if (r.relayError) relayErrors.push(`kvm:${r.relayError}`);
        })
      : Promise.resolve()
    : (() => {
        state.usbLockedReason = "osd_kvm_locked_on_mac";
        return policy.kvmActiveByModule
          ? ctx.kvm.start(config.split, kvmOpts).then((r) => {
              state.deskflowFallback = r.running;
              state.deskflowClientConnected = Boolean(r.windowsClientConnected ?? r.windowsSynced);
              state.deskflowError = r.error;
              state.kvmVia = r.windowsVia;
              if (r.relayError) relayErrors.push(`kvm:${r.relayError}`);
            })
          : Promise.resolve();
      })();

  const audioPromise = policy.audioSonoBusManaged
    ? config.audio.audioOnWindowsMode
      ? ctx.audio
          .start(config.audio, { direction: !finalHub.hubAttachedToMac ? "auto" : "win-to-mac", peerRelay: config.peerRelay })
          .then((r) => {
            state.audioActive = r.active;
            state.audioState = r.state;
            state.audioVia = r.windowsVia;
            if (r.relayError) relayErrors.push(`audio:${r.relayError}`);
            if (r.error === "mac_loopback_missing") {
              ctx.logger.warn(
                "audio",
                "audio.loopback_missing",
                `Mac loopback device (${config.audio.macLoopbackDevice ?? "BlackHole 2ch"}) not installed; install BlackHole 2ch to stream Mac audio to Windows`,
                { ok: false, meta: { direction: "mac-to-win", mode: "windows" } }
              );
            }
          })
      : ctx.audio.stop(config.audio, { peerRelay: config.peerRelay }).then((r) => {
          state.audioActive = r.active;
          state.audioStopped = !r.active;
          state.audioState = r.state;
          state.audioVia = r.windowsVia;
          if (r.relayError) relayErrors.push(`audio:${r.relayError}`);
        })
    : ctx.audio.getStatus(config.audio, config.peerRelay).then((ast) => {
        state.audioActive = ast.active;
        state.audioState = ast.state;
      });

  await Promise.all([kvmPromise, audioPromise]);
  return !isStale();
}

/** Runs background Single-Host (`mac` or `windows`) Phase 2 convergence with cancelable timers. */
export async function runSinglePhase2(
  params: Phase2SharedParams & {
    modeId: SingleModeId;
    usbVcpConfigured: boolean;
    usbVcpSent: boolean;
    usbCodeNum: number | null;
    deferredPicturePresets?: boolean;
  }
): Promise<SinglePhase2Result | null> {
  const { ctx, config, modeId, myGen, monitorKey, phase1DisplayMs, isStale, controller, wake, timings } = params;
  const phase2StartedAt = Date.now();
  const relayErrors: string[] = [];
  let completedOk = false;
  const state: SingleBridgeState = {
    deskflowStopped: false, deskflowFallback: false, deskflowClientConnected: false,
    audioActive: false, audioStopped: false, audioState: "stopped", usbVcpSent: params.usbVcpSent,
  };

  try {
    if (isStale()) return null;
    if (monitorKey !== "svc:0") {
      if (modeId === "mac" && params.deferredPicturePresets) {
        for (const [vcpHex, val] of collectModePictureSteps(config, "mac")) {
          if (isStale()) break;
          await params.dispatcher.runStep(vcpHex, val, false, { respectQuietWindow: true });
        }
      }
      const [finalUsb, kvmStatus, audioStatus] = await Promise.all([
        ctx.checkUsb(),
        config.modules.kvmProvider !== "deskflow"
          ? ctx.kvm.getStatus(config.split, config.modules.kvmProvider, config.peerRelay)
          : ctx.kvm.getStatus(config.split, undefined, config.peerRelay),
        ctx.audio.getStatus(config.audio, config.peerRelay),
      ]);
      completedOk = !isStale();
      return {
        phase2SyncMs: Date.now() - phase2StartedAt,
        moved: modeId === "mac" ? finalUsb.hubAttachedToMac : !finalUsb.hubAttachedToMac,
        finalUsb,
        kvmStatus,
        audioStatus,
        deskflowStopped: false,
        deskflowFallback: false,
        deskflowClientConnected: kvmStatus.windowsClientConnected,
        audioActive: audioStatus.active,
        audioStopped: !audioStatus.active,
        audioState: audioStatus.state,
      };
    }
    const ok = modeId === "mac"
      ? await syncMacPhase2(params, phase2StartedAt, state, relayErrors)
      : await syncWindowsPhase2(params, phase2StartedAt, state, relayErrors);
    if (!ok || isStale()) return null;

    if (relayErrors.length > 0) {
      ctx.logger.warn("relay", "relay.bridge_fallback", `${modeId} Phase 2 Relay fallback (${relayErrors.join(", ")})`, {
        ok: true, meta: { mode: modeId, relayErrors, kvmVia: state.kvmVia, audioVia: state.audioVia },
      });
    }

    const [finalUsb, kvmStatus, audioStatus] = await Promise.all([
      ctx.checkUsb(),
      config.modules.kvmProvider !== "deskflow"
        ? ctx.kvm.getStatus(config.split, config.modules.kvmProvider, config.peerRelay)
        : ctx.kvm.getStatus(config.split, undefined, config.peerRelay),
      ctx.audio.getStatus(config.audio, config.peerRelay),
    ]);
    if (isStale()) return null;

    const moved = modeId === "mac" ? finalUsb.hubAttachedToMac : !finalUsb.hubAttachedToMac;
    const inputDiagnostics = modeId === "windows"
      ? buildWindowsPhase2Diagnostics({
          config, moved, finalUsb, kvmStatus, usbVcpConfigured: params.usbVcpConfigured,
          usbVcpSent: state.usbVcpSent, usbLockedReason: state.usbLockedReason,
          deskflowFallback: state.deskflowFallback, deskflowClientConnected: state.deskflowClientConnected,
          deskflowError: state.deskflowError,
        })
      : undefined;

    const phase2SyncMs = Date.now() - phase2StartedAt;
    timings.bridgesMs = phase2SyncMs;
    timings.phase2SyncMs = phase2SyncMs;
    const syncLogLevel: LogLevel = modeId === "windows" && !moved ? "warn" : "info";
    ctx.logger.record({
      level: syncLogLevel, category: "mode", action: "mode.sync", ok: true, durationMs: phase2SyncMs,
      message: modeId === "windows" && !moved
        ? `Windows Phase 2 synced, but USB hub stayed on Primary Host (${state.usbLockedReason ?? "locked"})`
        : `${modeId} Phase 2 synced (USB ${moved ? "synced" : "pending"}, Audio ${state.audioState})`,
      meta: {
        phase: 2, mode: modeId, phase1DisplayMs, phase2SyncMs, moved, hubAttachedToMac: finalUsb.hubAttachedToMac,
        usbLockedReason: state.usbLockedReason, deskflowStopped: state.deskflowStopped,
        deskflowFallback: state.deskflowFallback, deskflowClientConnected: kvmStatus.windowsClientConnected || state.deskflowClientConnected,
        kvmVia: state.kvmVia, audioState: state.audioState, audioVia: state.audioVia,
        relayErrors: relayErrors.length ? relayErrors : undefined, inputDiagnostics,
      },
    });

    ctx.emitEvent("kvm_changed", { action: kvmStatus.serverRunning ? "start" : "stop", kvm: kvmStatus });
    ctx.emitEvent("audio_changed", { action: audioStatus.active ? "start" : "stop", audio: audioStatus });
    if (inputDiagnostics) ctx.emitEvent("mode_diagnostics", { syncId: myGen, mode: modeId, diagnostics: inputDiagnostics });
    ctx.emitSyncStatus(
      { active: false, syncId: myGen, mode: modeId, phase: "done", startedAt: null, targets: { usb: false, kvm: false, audio: false } },
      { phase1DisplayMs, phase2SyncMs, moved, hubAttachedToMac: finalUsb.hubAttachedToMac, usbHub: finalUsb, kvm: kvmStatus, audio: audioStatus, inputDiagnostics }
    );
    ctx.emitEvent("state_changed", { reason: "mode_sync", mode: modeId, ok: true });

    completedOk = true;
    return {
      phase2SyncMs, moved, finalUsb, kvmStatus, audioStatus,
      deskflowStopped: state.deskflowStopped, deskflowFallback: state.deskflowFallback,
      deskflowClientConnected: kvmStatus.windowsClientConnected || state.deskflowClientConnected,
      deskflowError: state.deskflowError, audioActive: state.audioActive,
      audioStopped: state.audioStopped, audioState: state.audioState,
      usbLockedReason: state.usbLockedReason, inputDiagnostics,
    };
  } finally {
    finalizePhase2(ctx, modeId, myGen, monitorKey, controller, wake, isStale, completedOk);
  }
}
