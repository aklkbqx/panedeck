import { toHexByte, type MonitorConfig } from "../../config";
import type { DisplaySummary } from "../../ddc";
import type { AppContext } from "../context";
import { buildFailedWindowsDiagnostics, type ModeSyncTargets } from "./diagnostics";
import type { SingleModeId, SinglePhase1Ok } from "./phase1-single";
import type { SplitPhase1Ok } from "./phase1-split";
import type { SinglePhase2Result, SplitPhase2Result } from "./phase2-sync";
import type { ModeId, ModeStepEntry } from "./vcp-dispatch";

export function staleAbortPayload(
  modeId: ModeId,
  myGen: number,
  startedAt: number,
  timings: Record<string, number>,
  steps: ModeStepEntry[]
) {
  const elapsed = Date.now() - startedAt;
  return {
    ok: false,
    aborted: true,
    error: "superseded",
    mode: modeId,
    syncing: false,
    syncId: myGen,
    phase1DisplayMs: elapsed,
    durationMs: elapsed,
    timings,
    steps,
  };
}

export async function buildSplitFailureResponse(opts: {
  ctx: AppContext;
  config: MonitorConfig;
  activeSplit: MonitorConfig["split"];
  targetInput: number;
  myGen: number;
  phase1DisplayMs: number;
  usbBounced: boolean;
  pbpVcpSent: boolean;
  mirroredFixed: boolean;
  usedRelay: boolean;
  displayAfterPhase1: DisplaySummary;
  timings: Record<string, number>;
  steps: ModeStepEntry[];
  set: { status?: number | string };
}) {
  opts.set.status = 502;
  const [finalUsb, windowsReachable, kvmStatus, audioStatus] = await Promise.all([
    opts.ctx.checkUsb(),
    opts.ctx.kvm.probeWindows(opts.activeSplit, opts.config.peerRelay),
    opts.config.modules.kvmProvider !== "deskflow"
      ? opts.ctx.kvm.getStatus(opts.activeSplit, opts.config.modules.kvmProvider, opts.config.peerRelay)
      : opts.ctx.kvm.getStatus(opts.activeSplit, undefined, opts.config.peerRelay),
    opts.ctx.audio.getStatus(opts.config.audio, opts.config.peerRelay),
  ]);
  opts.ctx.emitEvent("state_changed", { reason: "mode_switch", mode: "split", ok: false });
  return {
    ok: false,
    mode: "split" as const,
    syncing: false,
    syncId: opts.myGen,
    phase1DisplayMs: opts.phase1DisplayMs,
    inputVcp: opts.targetInput,
    inputHex: toHexByte(opts.targetInput),
    usbBounced: opts.usbBounced,
    hubAttachedToMac: finalUsb.hubAttachedToMac,
    usedRelay: opts.usedRelay,
    pbpVcpSent: opts.pbpVcpSent,
    mirroredFixed: opts.mirroredFixed,
    deskflowRunning: kvmStatus.serverRunning,
    deskflowStopped: false,
    audioActive: audioStatus.active,
    audioState: audioStatus.state,
    pbpDetected: opts.displayAfterPhase1.pbpDetected,
    manualPbpHint: !opts.displayAfterPhase1.pbpDetected,
    windowsReachable,
    layout: opts.activeSplit.layout,
    kvm: kvmStatus,
    audio: audioStatus,
    usbHub: finalUsb,
    display: opts.displayAfterPhase1,
    durationMs: opts.phase1DisplayMs,
    timings: opts.timings,
    steps: opts.steps,
  };
}

export function buildSplitPhase1FastResponse(
  p1: SplitPhase1Ok,
  meta: { myGen: number; syncTargets: ModeSyncTargets; usedRelay: boolean; timings: Record<string, number>; steps: ModeStepEntry[] }
) {
  return {
    ok: true,
    mode: "split" as const,
    syncing: true,
    syncId: meta.myGen,
    syncTargets: meta.syncTargets,
    phase1DisplayMs: p1.phase1DisplayMs,
    inputVcp: p1.targetInput,
    inputHex: toHexByte(p1.targetInput),
    usbBounced: p1.usbBounced,
    usedRelay: meta.usedRelay,
    pbpVcpSent: p1.pbpVcpSent,
    mirroredFixed: p1.mirroredFixed,
    pbpDetected: p1.displayAfterPhase1.pbpDetected,
    manualPbpHint: !p1.displayAfterPhase1.pbpDetected,
    layout: p1.activeSplit.layout,
    display: p1.displayAfterPhase1,
    durationMs: p1.phase1DisplayMs,
    timings: meta.timings,
    steps: meta.steps,
  };
}

export function buildSplitSyncResponse(
  p1: SplitPhase1Ok,
  p2: SplitPhase2Result | null,
  meta: { myGen: number; startedAt: number; usedRelay: boolean; timings: Record<string, number>; steps: ModeStepEntry[] }
) {
  const finalDisplay = p2?.displayAfter ?? p1.displayAfterPhase1;
  return {
    ok: true,
    mode: "split" as const,
    syncing: false,
    syncId: meta.myGen,
    phase1DisplayMs: p1.phase1DisplayMs,
    phase2SyncMs: p2?.phase2SyncMs ?? 0,
    inputVcp: p1.targetInput,
    inputHex: toHexByte(p1.targetInput),
    usbBounced: p1.usbBounced,
    hubAttachedToMac: p2?.finalUsb.hubAttachedToMac ?? true,
    usedRelay: meta.usedRelay,
    pbpVcpSent: p1.pbpVcpSent,
    mirroredFixed: p1.mirroredFixed,
    deskflowRunning: p2?.deskflowRunning ?? false,
    deskflowStopped: p2?.deskflowStopped ?? false,
    deskflowError: p2?.deskflowError,
    audioActive: p2?.audioActive ?? false,
    audioState: p2?.audioState ?? ("stopped" as const),
    audioError: p2?.audioError,
    pbpDetected: finalDisplay.pbpDetected,
    manualPbpHint: !finalDisplay.pbpDetected,
    windowsReachable: p2?.windowsReachable ?? false,
    layout: p1.activeSplit.layout,
    kvm: p2?.kvmStatus,
    audio: p2?.audioStatus,
    usbHub: p2?.finalUsb,
    display: finalDisplay,
    durationMs: Date.now() - meta.startedAt,
    timings: meta.timings,
    steps: meta.steps,
  };
}

export async function buildSingleFailureResponse(opts: {
  ctx: AppContext;
  config: MonitorConfig;
  modeId: SingleModeId;
  targetInput: number;
  myGen: number;
  phase1DisplayMs: number;
  pbpExited: boolean;
  usbBounced: boolean;
  usbVcpConfigured: boolean;
  usbVcpSent: boolean;
  usedRelay: boolean;
  error?: string;
  timings: Record<string, number>;
  steps: ModeStepEntry[];
  set: { status?: number | string };
}) {
  const [finalUsb, kvmStatus, audioStatus] = await Promise.all([
    opts.ctx.checkUsb(),
    opts.config.modules.kvmProvider !== "deskflow"
      ? opts.ctx.kvm.getStatus(opts.config.split, opts.config.modules.kvmProvider, opts.config.peerRelay)
      : opts.ctx.kvm.getStatus(opts.config.split, undefined, opts.config.peerRelay),
    opts.ctx.audio.getStatus(opts.config.audio, opts.config.peerRelay),
  ]);
  const failedDiagnostics =
    opts.modeId === "windows"
      ? buildFailedWindowsDiagnostics({
          config: opts.config,
          finalUsb,
          kvmStatus,
          usbVcpConfigured: opts.usbVcpConfigured,
          usbVcpSent: opts.usbVcpSent,
        })
      : undefined;
  opts.set.status = 502;
  opts.ctx.emitEvent("state_changed", { reason: "mode_switch", mode: opts.modeId, ok: false });
  return {
    ok: false,
    ...(opts.error ? { error: opts.error } : {}),
    mode: opts.modeId,
    syncing: false,
    syncId: opts.myGen,
    phase1DisplayMs: opts.phase1DisplayMs,
    inputVcp: opts.targetInput,
    inputHex: toHexByte(opts.targetInput),
    pbpExited: opts.pbpExited,
    usbBounced: opts.usbBounced,
    hubAttachedToMac: finalUsb.hubAttachedToMac,
    moved: false,
    usedRelay: opts.usedRelay,
    deskflowStopped: false,
    deskflowFallback: false,
    deskflowClientConnected: kvmStatus.windowsClientConnected,
    audioActive: audioStatus.active,
    audioStopped: false,
    audioState: audioStatus.state,
    inputDiagnostics: failedDiagnostics,
    kvm: kvmStatus,
    audio: audioStatus,
    usbHub: finalUsb,
    durationMs: opts.phase1DisplayMs,
    timings: opts.timings,
    steps: opts.steps,
  };
}

export function buildSinglePhase1FastResponse(
  modeId: SingleModeId,
  p1: SinglePhase1Ok,
  meta: { myGen: number; syncTargets: ModeSyncTargets; usedRelay: boolean; timings: Record<string, number>; steps: ModeStepEntry[] }
) {
  return {
    ok: true,
    mode: modeId,
    syncing: true,
    syncId: meta.myGen,
    syncTargets: meta.syncTargets,
    phase1DisplayMs: p1.phase1DisplayMs,
    inputVcp: p1.targetInput,
    inputHex: toHexByte(p1.targetInput),
    pbpExited: p1.pbpExited,
    usbBounced: p1.usbBounced,
    usedRelay: meta.usedRelay,
    durationMs: p1.phase1DisplayMs,
    timings: meta.timings,
    steps: meta.steps,
  };
}

export function buildSingleSyncResponse(
  modeId: SingleModeId,
  p1: SinglePhase1Ok,
  p2: SinglePhase2Result | null,
  meta: { myGen: number; startedAt: number; usedRelay: boolean; timings: Record<string, number>; steps: ModeStepEntry[] }
) {
  return {
    ok: true,
    mode: modeId,
    syncing: false,
    syncId: meta.myGen,
    phase1DisplayMs: p1.phase1DisplayMs,
    phase2SyncMs: p2?.phase2SyncMs ?? 0,
    inputVcp: p1.targetInput,
    inputHex: toHexByte(p1.targetInput),
    pbpExited: p1.pbpExited,
    usbBounced: p1.usbBounced,
    hubAttachedToMac: p2?.finalUsb.hubAttachedToMac ?? true,
    moved: p2?.moved ?? false,
    usedRelay: meta.usedRelay,
    deskflowStopped: p2?.deskflowStopped ?? false,
    deskflowFallback: p2?.deskflowFallback ?? false,
    deskflowClientConnected: p2?.deskflowClientConnected ?? false,
    deskflowError: p2?.deskflowError,
    audioActive: p2?.audioActive ?? false,
    audioStopped: p2?.audioStopped ?? false,
    audioState: p2?.audioState ?? ("stopped" as const),
    usbLockedReason: p2?.usbLockedReason,
    inputDiagnostics: p2?.inputDiagnostics,
    kvm: p2?.kvmStatus,
    audio: p2?.audioStatus,
    usbHub: p2?.finalUsb,
    durationMs: Date.now() - meta.startedAt,
    timings: meta.timings,
    steps: meta.steps,
  };
}
