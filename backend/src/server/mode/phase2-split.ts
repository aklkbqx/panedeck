import type { AudioStatus } from "../../audio";
import type { MonitorConfig } from "../../config";
import type { DisplaySummary, UsbHubStatus } from "../../ddc";
import type { KvmStatus } from "../../kvm";
import { buildKvmActionOpts } from "./diagnostics";
import {
  ensurePrimaryDisplayHealthy,
  finalizePhase2,
  restoreMacAudioOutput,
  type Phase2SharedParams,
} from "./phase2-sync";

export interface SplitPhase2Result {
  phase2SyncMs: number;
  deskflowRunning: boolean;
  deskflowStopped: boolean;
  deskflowError?: string;
  audioActive: boolean;
  audioState: "streaming" | "waiting-windows" | "stopped";
  audioError?: string;
  finalUsb: UsbHubStatus;
  displayAfter: DisplaySummary;
  windowsReachable: boolean;
  kvmStatus: KvmStatus;
  audioStatus: AudioStatus;
}

async function runSplitBridges(
  params: Phase2SharedParams & { activeSplit: MonitorConfig["split"] },
  relayErrors: string[]
) {
  const { ctx, config, activeSplit, isStale, dispatcher, policy } = params;
  let deskflowStopped = false;
  let kvmVia: string | undefined;
  let audioVia: string | undefined;

  const kvmTask = (async () => {
    if (!config.modules.kvm || config.modules.kvmProvider === "none" || config.modules.kvmProvider === "hardware-usb") {
      deskflowStopped = true;
      return { ok: true, running: false, error: undefined as string | undefined };
    }
    const readKvmStatus = () =>
      config.modules.kvmProvider !== "deskflow"
        ? ctx.kvm.getStatus(activeSplit, config.modules.kvmProvider, config.peerRelay)
        : ctx.kvm.getStatus(activeSplit, undefined, config.peerRelay);
    if (!policy.kvmActiveByModule) {
      const curKvm = await readKvmStatus();
      return { ok: true, running: curKvm.serverRunning, error: undefined as string | undefined };
    }
    const kvmOpts = buildKvmActionOpts(config);
    if (activeSplit.autoStartDeskflowOnSplit) {
      const r = await ctx.kvm.start(activeSplit, kvmOpts);
      kvmVia = r.windowsVia;
      if (r.relayError) relayErrors.push(`kvm:${r.relayError}`);
      return r;
    }
    const curKvm = await readKvmStatus();
    if (isStale()) return { ok: true, running: curKvm.serverRunning, error: undefined as string | undefined };
    if (curKvm.serverRunning) {
      const stopRes = await ctx.kvm.stop(activeSplit, kvmOpts);
      deskflowStopped = !stopRes.running;
      kvmVia = stopRes.windowsVia;
      if (stopRes.relayError) relayErrors.push(`kvm:${stopRes.relayError}`);
      return { ok: stopRes.ok, running: stopRes.running, error: stopRes.error };
    }
    deskflowStopped = true;
    return { ok: true, running: false, error: undefined as string | undefined };
  })();

  const audioTask = (async () => {
    if (!policy.audioActiveByModule) {
      return { ok: true, active: false, state: "stopped" as const, error: undefined as string | undefined };
    }
    if (!isStale() && ctx.audio.ensureMacOutput && config.audio.outputDevice && config.audio.outputDevice !== "System Default") {
      const hubNow = await ctx.checkUsb();
      if (!hubNow.hubAttachedToMac) {
        await dispatcher.waitUntil(250, 350, 12, async () => (await ctx.checkUsb()).hubAttachedToMac);
      }
      await restoreMacAudioOutput(ctx, config, dispatcher, isStale, 6, 300);
    }
    if (isStale()) {
      return { ok: true, active: false, state: "stopped" as const, error: undefined as string | undefined };
    }
    if (!policy.audioSonoBusManaged) {
      const ast = await ctx.audio.getStatus(config.audio, config.peerRelay);
      return { ok: true, active: ast.active, state: ast.state, error: undefined as string | undefined };
    }
    const r = await ctx.audio.start(config.audio, { direction: "auto", peerRelay: config.peerRelay });
    audioVia = r.windowsVia;
    if (r.relayError) relayErrors.push(`audio:${r.relayError}`);
    return r;
  })();

  const [dfRes, audioRes] = await Promise.all([kvmTask, audioTask]);
  return { dfRes, audioRes, deskflowStopped, kvmVia, audioVia };
}

/** Runs background Split PBP Phase 2 convergence (Deskflow, Audio, Mac DAC restore, telemetry broadcast). */
export async function runSplitPhase2(
  params: Phase2SharedParams & { activeSplit: MonitorConfig["split"] }
): Promise<SplitPhase2Result | null> {
  const { ctx, config, activeSplit, myGen, monitorKey, phase1DisplayMs, isStale, controller, wake, policy, timings } = params;
  const phase2StartedAt = Date.now();
  const relayErrors: string[] = [];
  let completedOk = false;

  try {
    if (isStale()) return null;
    if (monitorKey !== "svc:0") {
      const [finalUsb, displayAfter, windowsReachable, kvmStatus, audioStatus] = await Promise.all([
        ctx.checkUsb(),
        ctx.checkDisplay(),
        ctx.kvm.probeWindows(activeSplit, config.peerRelay),
        config.modules.kvmProvider !== "deskflow"
          ? ctx.kvm.getStatus(activeSplit, config.modules.kvmProvider, config.peerRelay)
          : ctx.kvm.getStatus(activeSplit, undefined, config.peerRelay),
        ctx.audio.getStatus(config.audio, config.peerRelay),
      ]);
      completedOk = !isStale();
      return {
        phase2SyncMs: Date.now() - phase2StartedAt,
        deskflowRunning: kvmStatus.serverRunning,
        deskflowStopped: !kvmStatus.serverRunning,
        audioActive: audioStatus.active,
        audioState: audioStatus.state,
        finalUsb,
        displayAfter,
        windowsReachable,
        kvmStatus,
        audioStatus,
      };
    }
    ctx.emitSyncStatus({
      active: true,
      syncId: myGen,
      mode: "split",
      phase: "syncing_bridges",
      startedAt: phase2StartedAt,
      targets: policy.syncTargets,
    });

    const { dfRes, audioRes, deskflowStopped, kvmVia, audioVia } = await runSplitBridges(params, relayErrors);
    if (isStale()) return null;

    await ensurePrimaryDisplayHealthy(ctx, "split", wake, params.dispatcher, isStale);
    if (isStale()) return null;

    if (relayErrors.length > 0) {
      ctx.logger.warn("relay", "relay.bridge_fallback", `Split Phase 2 Relay fallback (${relayErrors.join(", ")})`, {
        ok: true,
        meta: { mode: "split", relayErrors, kvmVia, audioVia },
      });
    }

    const [finalUsb, displayAfter, windowsReachable, kvmStatus, audioStatus] = await Promise.all([
      ctx.checkUsb(),
      ctx.checkDisplay(),
      ctx.kvm.probeWindows(activeSplit, config.peerRelay),
      config.modules.kvmProvider !== "deskflow"
        ? ctx.kvm.getStatus(activeSplit, config.modules.kvmProvider, config.peerRelay)
        : ctx.kvm.getStatus(activeSplit, undefined, config.peerRelay),
      ctx.audio.getStatus(config.audio, config.peerRelay),
    ]);
    if (isStale()) return null;

    const phase2SyncMs = Date.now() - phase2StartedAt;
    timings.bridgesMs = phase2SyncMs;
    timings.phase2SyncMs = phase2SyncMs;

    ctx.logger.record({
      level: "info",
      category: "mode",
      action: "mode.sync",
      ok: true,
      durationMs: phase2SyncMs,
      message: `Split PBP Phase 2 synced (Deskflow ${dfRes.running ? "on" : "off"}, Audio ${audioRes.state})`,
      meta: {
        phase: 2, mode: "split", layout: activeSplit.layout, phase1DisplayMs, phase2SyncMs,
        deskflowRunning: dfRes.running, deskflowStopped, kvmVia, audioState: audioRes.state,
        audioVia, relayErrors: relayErrors.length ? relayErrors : undefined,
        hubAttachedToMac: finalUsb.hubAttachedToMac,
      },
    });

    ctx.emitEvent("kvm_changed", { action: dfRes.running ? "start" : "stop", kvm: kvmStatus });
    ctx.emitEvent("audio_changed", { action: audioRes.active ? "start" : "stop", audio: audioStatus });
    ctx.emitSyncStatus(
      { active: false, syncId: myGen, mode: "split", phase: "done", startedAt: null, targets: { usb: false, kvm: false, audio: false } },
      {
        phase1DisplayMs, phase2SyncMs, kvm: kvmStatus, audio: audioStatus, usbHub: finalUsb,
        display: displayAfter, deskflowRunning: dfRes.running, deskflowStopped,
        audioActive: audioRes.active, audioState: audioRes.state,
      }
    );
    ctx.emitEvent("state_changed", { reason: "mode_sync", mode: "split", ok: true });

    completedOk = true;
    return {
      phase2SyncMs, deskflowRunning: dfRes.running, deskflowStopped, deskflowError: dfRes.error,
      audioActive: audioRes.active, audioState: audioRes.state, audioError: audioRes.error,
      finalUsb, displayAfter, windowsReachable, kvmStatus, audioStatus,
    };
  } finally {
    finalizePhase2(ctx, "split", myGen, monitorKey, controller, wake, isStale, completedOk);
  }
}
