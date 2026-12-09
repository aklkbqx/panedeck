import type { MonitorConfig } from "../../config";
import type { AppContext } from "../context";
import { waitCancelable } from "./concurrency";

export {
  acquirePhase1Lock,
  cancelPhase2,
  clearPhase2Controller,
  createWakeGuard,
  isMonitorGenStale,
  monitorKeyFor,
  nextMonitorGen,
  registerPhase2Controller,
  waitCancelable,
  withPhase1Lock,
  type ModeWakeGuard,
} from "./concurrency";

export type ModeId = "mac" | "split" | "windows";

export interface ModeSwitchOptions {
  inputVcp?: number | string;
  syncQuery?: string;
  syncBody?: boolean;
  serviceIndex?: number;
  repairSources?: boolean;
}

export interface ModeStepEntry {
  target: string;
  vcp: string;
  value: number;
  ok: boolean;
  durationMs: number;
  error?: string;
}

export interface ModeVcpResult {
  ok: boolean;
  via: "local" | "windows-relay";
  durationMs: number;
  error?: string;
  peerError?: string;
}

export interface ModeVcpStepOptions {
  respectQuietWindow?: boolean;
  peerOnly?: boolean;
}

export interface ModeVcpDispatcher {
  sendViaBest(vcpHex: string, val: number, preferPeer: boolean, extra?: ModeVcpStepOptions): Promise<ModeVcpResult>;
  runStep(vcpHex: string, val: number, preferPeer?: boolean, extra?: ModeVcpStepOptions): Promise<ModeVcpResult>;
  waitUntil(
    initialDelayMs: number,
    intervalMs: number,
    maxChecks: number,
    checkFn: () => Promise<boolean>
  ): Promise<boolean>;
  waitFor(ms: number): Promise<boolean>;
  usedRelay(): boolean;
}

export function createModeVcpDispatcher(opts: {
  ctx: AppContext;
  config: MonitorConfig;
  isStale: () => boolean;
  signal?: AbortSignal;
  steps: ModeStepEntry[];
  serviceIndex?: number;
}): ModeVcpDispatcher {
  const { ctx, config, isStale, signal, steps, serviceIndex } = opts;
  let relayUsed = false;

  const sendViaBest = async (
    vcpHex: string,
    val: number,
    preferPeer: boolean,
    extra?: ModeVcpStepOptions
  ): Promise<ModeVcpResult> => {
    if (isStale() || signal?.aborted) {
      return { ok: false, via: "local", durationMs: 0, error: "superseded" };
    }
    const res = await ctx.writeBestVcp(config, vcpHex, val, {
      preferPeer,
      ...(typeof serviceIndex === "number" ? { serviceIndex } : {}),
      ...(extra?.respectQuietWindow ? { respectQuietWindow: true } : {}),
      ...(extra?.peerOnly ? { peerOnly: true } : {}),
    });
    if (res.via === "windows-relay" && res.ok) relayUsed = true;
    if (res.peerError) {
      const actionDesc = res.localError !== undefined ? "fallback VCP" : "VCP";
      ctx.logger.warn(
        "relay",
        "relay.vcp_error",
        `Peer Relay ${actionDesc} ${vcpHex}=${val} failed: ${res.peerError}`,
        {
          ok: false,
          durationMs: res.peerDurationMs,
          meta: {
            code: vcpHex,
            value: val,
            error: res.peerError,
            ...(res.localError !== undefined ? { localError: res.localError } : {}),
          },
        }
      );
    }
    if (!res.ok && res.via === "local") {
      ctx.logger.error(
        "ddc",
        "ddc.set_error",
        `Local DDC VCP ${vcpHex}=${val} failed: ${String(res.error ?? "ddc_failed")}`,
        {
          ok: false,
          durationMs: res.durationMs,
          meta: { code: vcpHex, value: val, error: res.error },
        }
      );
    }
    return {
      ok: res.ok,
      via: res.via,
      durationMs: res.durationMs,
      error: res.error,
      ...(res.peerError ? { peerError: res.peerError } : {}),
    };
  };

  const runStep = async (vcpHex: string, val: number, preferPeer = false, extra?: ModeVcpStepOptions) => {
    const res = await sendViaBest(vcpHex, val, preferPeer, extra);
    if (res.error !== "superseded") {
      steps.push({
        target: res.via,
        vcp: vcpHex,
        value: val,
        ok: res.ok,
        durationMs: res.durationMs,
        error: res.error,
      });
    }
    return res;
  };

  const waitFor = (ms: number) => waitCancelable(ctx, ms, signal);

  const waitUntil = async (
    initialDelayMs: number,
    intervalMs: number,
    maxChecks: number,
    checkFn: () => Promise<boolean>
  ): Promise<boolean> => {
    if (initialDelayMs > 0 && !(await waitFor(initialDelayMs))) return false;
    for (let i = 0; i < maxChecks; i++) {
      if (isStale() || signal?.aborted) return false;
      if (await checkFn()) return true;
      if (i + 1 < maxChecks && !(await waitFor(intervalMs))) return false;
    }
    return false;
  };

  return { sendViaBest, runStep, waitUntil, waitFor, usedRelay: () => relayUsed };
}
