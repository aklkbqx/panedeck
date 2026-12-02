import type { HostNode, HostRuntimeStatus, MonitorConfig, WakeStage } from "../config";
import { recoveryHintForFailure, resolveHostProbePorts, sleepAbortable } from "./network-probes";
import {
  effectiveRemoteProvider,
  probeAgentRemoteHealth,
  resolveHostRelayEndpoint,
  resolveHostTargetIp,
  type WolDispatchVia,
} from "./relay-client";
import {
  buildHostBaseStatus,
  evaluateHostRemoteReadiness,
  probeHostPorts,
  type StatusProbeContext,
} from "./status-probe";

export interface ActiveWakeTask {
  wakeId: string;
  hostId: string;
  startedAt: number;
  stage: WakeStage;
  attempt: number;
  maxAttempts: number;
  via: WolDispatchVia;
  targets?: string[];
  awaitRemote: boolean;
  controller: AbortController;
  promise: Promise<HostRuntimeStatus>;
}

const FAST_POLL_INTERVAL_MS = 1_000;
const BOOT_POLL_INTERVAL_MS = 2_000;
const FAST_PHASE_MS = 15_000;

export async function runWakeAndWaitLoop(opts: {
  task: ActiveWakeTask;
  host: HostNode;
  timeoutMs: number;
  getConfig: () => MonitorConfig;
  pctx: StatusProbeContext;
  customSleep?: (ms: number) => Promise<void>;
  dispatchWol: (host: HostNode, wolOpts?: { port?: 7 | 9; burst?: number }) => Promise<unknown>;
  isCurrentTask?: () => boolean;
  publishStatus: (
    status: HostRuntimeStatus,
    reason: "wake_started" | "wake_stage" | "wake_ready" | "wake_failed" | "power_action" | "probe_change"
  ) => void;
  emitEvent: (eventType: string, payload: Record<string, unknown>) => void;
  onCleanup: (hostId: string, wakeId: string) => void;
}): Promise<HostRuntimeStatus> {
  const {
    task,
    host,
    timeoutMs,
    getConfig,
    pctx,
    customSleep,
    dispatchWol,
    isCurrentTask,
    publishStatus,
    emitEvent,
    onCleanup,
  } = opts;
  const cfg = getConfig();
  const targetIp = resolveHostTargetIp(cfg, host);
  const relay = resolveHostRelayEndpoint(cfg, host);
  const probePorts = resolveHostProbePorts(host);
  const stillCurrent = () => (isCurrentTask ? isCurrentTask() : true);
  const sleepWithAbort = (ms: number) => sleepAbortable(ms, task.controller.signal, customSleep);

  let networkSeen = false;
  let agentSeen = false;
  let reburst5 = false;
  let reburst15 = false;

  const transition = (
    nextStage: WakeStage,
    extra: Partial<HostRuntimeStatus>,
    reason: "wake_stage" | "wake_ready" | "wake_failed"
  ): HostRuntimeStatus => {
    const elapsedMs = Math.max(0, pctx.now() - task.startedAt);
    const old = task.stage;
    const changed = old !== nextStage;
    task.stage = nextStage;
    const st = buildHostBaseStatus(pctx.now(), getConfig(), host, {
      powerState:
        nextStage === "agent_ready" || nextStage === "remote_ready"
          ? "online"
          : nextStage === "failed"
            ? networkSeen
              ? "online"
              : "offline"
            : "waking",
      wakeStage: nextStage,
      wakeId: task.wakeId,
      wakeAttempt: task.attempt,
      wakeElapsedMs: elapsedMs,
      networkReachable: networkSeen,
      agentReachable: agentSeen,
      ...extra,
    });
    // Never let an aborted or superseded wake overwrite statusCache (e.g. after sleep or wake #2)
    if (!stillCurrent()) return st;
    publishStatus(st, reason);
    if (changed || reason !== "wake_stage") {
      emitEvent("host_wake_progress", {
        hostId: task.hostId,
        wakeId: task.wakeId,
        stage: nextStage,
        prevStage: old,
        elapsedMs,
        attempt: task.attempt,
        maxAttempts: task.maxAttempts,
        via: task.via,
        ...(st.wakeError ? { error: st.wakeError } : {}),
        ...(st.wakeRecoveryHint ? { recoveryHint: st.wakeRecoveryHint } : {}),
      });
    }
    return st;
  };

  try {
    if (task.controller.signal.aborted) {
      return transition("failed", { wakeError: "cancelled" }, "wake_failed");
    }
    transition("probing_network", {}, "wake_stage");
    await sleepWithAbort(500);
    while (!task.controller.signal.aborted && stillCurrent()) {
      const elapsedMs = Math.max(0, pctx.now() - task.startedAt);
      if (!networkSeen && !reburst5 && elapsedMs >= 5_000) {
        reburst5 = true;
        task.attempt = 2;
        void dispatchWol(host, { port: host.wolPort ?? 9, burst: 2 }).catch(() => undefined);
        if (stillCurrent()) {
          emitEvent("host_wake_progress", {
            hostId: task.hostId, wakeId: task.wakeId, stage: "probing_network",
            prevStage: "probing_network", elapsedMs, attempt: 2, maxAttempts: 3, via: task.via,
          });
        }
      } else if (!networkSeen && !reburst15 && elapsedMs >= 15_000) {
        reburst15 = true;
        task.attempt = 3;
        void dispatchWol(host, { port: (host.wolPort ?? 9) === 9 ? 7 : 9, burst: 2 }).catch(() => undefined);
        if (stillCurrent()) {
          emitEvent("host_wake_progress", {
            hostId: task.hostId, wakeId: task.wakeId, stage: "probing_network",
            prevStage: "probing_network", elapsedMs, attempt: 3, maxAttempts: 3, via: task.via,
          });
        }
      }

      const [agentInfo, tcpInfo] = await Promise.all([
        probeAgentRemoteHealth(pctx.fetchImpl, pctx.now, relay.url, relay.token, 550),
        probeHostPorts(pctx.probeTcp, targetIp, probePorts, 350),
      ]);
      if (task.controller.signal.aborted || !stillCurrent()) break;

      if (agentInfo.ok || tcpInfo.stackAlive) networkSeen = true;
      if (agentInfo.ok || (!relay.url && tcpInfo.anyOpen)) {
        const newlyReady = !agentSeen;
        agentSeen = true;
        const latestCfg = getConfig();
        const needsRemote = task.awaitRemote && effectiveRemoteProvider(latestCfg, host) !== "none";
        const remoteReady = await evaluateHostRemoteReadiness(
          pctx, latestCfg, host, targetIp, agentInfo, tcpInfo.openPorts
        );
        if (task.controller.signal.aborted || !stillCurrent()) break;
        const displayFields = {
          ...(agentInfo.lockScreenActive !== undefined ? { lockScreenActive: agentInfo.lockScreenActive } : {}),
          ...(agentInfo.activeDisplay ? { detectedDisplay: agentInfo.activeDisplay } : {}),
          ...(agentInfo.ok ? { latencyMs: agentInfo.latencyMs } : {}),
        };
        if (remoteReady) return transition("remote_ready", { remoteReady: true, ...displayFields }, "wake_ready");
        if (!needsRemote) return transition("agent_ready", { remoteReady: false, ...displayFields }, "wake_ready");
        if (newlyReady) transition("agent_ready", { remoteReady: false, ...displayFields }, "wake_stage");
      }

      if (elapsedMs >= timeoutMs) {
        const wakeError = !networkSeen ? "network_timeout" : !agentSeen ? "agent_timeout" : "remote_service_timeout";
        return transition("failed", { wakeError, wakeRecoveryHint: recoveryHintForFailure(wakeError, host.os) }, "wake_failed");
      }
      await sleepWithAbort(elapsedMs < FAST_PHASE_MS ? FAST_POLL_INTERVAL_MS : BOOT_POLL_INTERVAL_MS);
    }
    return transition("failed", { wakeError: "cancelled" }, "wake_failed");
  } finally {
    onCleanup(host.id, task.wakeId);
  }
}
