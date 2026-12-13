import { randomBytes } from "node:crypto";
import {
  sanitizeMacAddress,
  type HostNode,
  type HostPowerAction,
  type HostRuntimeStatus,
  type MonitorConfig,
} from "../config";
import type { DdcRunner, DiscoveredPeer } from "../ddc";
import type { SystemLogger } from "../logger";
import {
  execArpLookupQuiet,
  probeTcpDetailed,
  recoveryHintForFailure,
  sendStaggeredWolUdp,
  sleepAbortable,
  type TcpProbeOutcome,
} from "./network-probes";
import {
  checkSlidingWindow,
  DETECT_MAC_RATE_MAX,
  DETECT_MAC_RATE_WINDOW_MS,
  HOST_WAKE_RATE_MAX,
  HOST_WAKE_RATE_WINDOW_MS,
  IP_WAKE_RATE_MAX,
  IP_WAKE_RATE_WINDOW_MS,
  isWakeStatusSuccess,
  POWER_RATE_LIMITS,
  RECENT_SLEEP_TTL_MS,
  scheduleLocalOsPower,
  spawnDetachedPowerCommand,
  STATUS_CACHE_TTL_MS,
  unknownHostStatus,
  type HostPowerManagerDeps,
  type PowerHostResult,
  type WakeHostOptions,
  type WakeHostResult,
} from "./power-helpers";
import {
  dispatchThreeTierWol,
  effectiveCapabilities,
  effectiveRemoteProvider,
  fetchJsonStrict,
  resolveHostRelayEndpoint,
  runDetectHostMac,
  type DetectMacResult,
  type WolDispatchVia,
} from "./relay-client";
import {
  buildHostBaseStatus,
  probeSingleHostStatus,
  type HostStatusQueryOptions,
  type KnownRelayHealth,
  type StatusProbeContext,
} from "./status-probe";
import { runWakeAndWaitLoop, type ActiveWakeTask } from "./wake-fsm";

export type {
  DetectMacResult,
  HostPowerManagerDeps,
  HostStatusQueryOptions,
  KnownRelayHealth,
  PowerHostResult,
  WakeHostOptions,
  WakeHostResult,
  WolDispatchVia,
};

export class HostPowerManager {
  private readonly getConfig: () => MonitorConfig;
  private readonly emitEvent: (eventType: string, payload: Record<string, unknown>) => void;
  private readonly logger: SystemLogger;
  private readonly ddc?: DdcRunner;
  private readonly fetchImpl: typeof fetch;
  private readonly customSleepMs?: (ms: number) => Promise<void>;
  private readonly sleepMs: (ms: number) => Promise<void>;
  private readonly probeTcpFn: (host: string, port: number, timeoutMs?: number) => Promise<TcpProbeOutcome>;
  private readonly sendUdpWolFn: (mac: string, targets: string[], port: 7 | 9, burst: number) => Promise<{ ok: boolean; targets?: string[]; error?: string }>;
  private readonly execArpFn: (cmd: string[], timeoutMs?: number) => Promise<{ code: number; stdout: string; stderr: string }>;
  private readonly discoverPeersFn?: (timeoutMs?: number) => Promise<DiscoveredPeer[]>;
  private readonly getWolRelayConfig: () => { url: string; token: string };
  private readonly getGatewayHealthUrl: () => string | null;
  private readonly getGatewayToken?: () => string;
  private readonly allowLocalPower: boolean;
  private readonly localPowerExec: (cmd: string[]) => Promise<void> | void;
  private readonly runtimeMode: "local" | "hub";
  private readonly isContainerIsolated?: () => boolean;
  private readonly now: () => number;

  private readonly activeWakes = new Map<string, ActiveWakeTask>();
  private readonly statusCache = new Map<string, { value: HostRuntimeStatus; at: number }>();
  private readonly inflightProbes = new Map<string, Promise<HostRuntimeStatus>>();
  private readonly hostStateEpoch = new Map<string, number>();
  private readonly recentSleepUntil = new Map<string, number>();
  private readonly localPowerTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly hostWakeBuckets = new Map<string, number[]>();
  private readonly ipWakeBuckets = new Map<string, number[]>();
  private readonly detectMacBuckets = new Map<string, number[]>();
  private readonly powerActionBuckets = new Map<string, number[]>();
  private gatewayHealthCache: { ok: boolean; at: number } | null = null;
  private inflightGatewayHealth: { key: string; promise: Promise<boolean> } | null = null;

  constructor(deps: HostPowerManagerDeps) {
    this.getConfig = deps.getConfig;
    this.emitEvent = deps.emitEvent;
    this.logger = deps.logger;
    this.ddc = deps.ddc;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.customSleepMs = deps.sleepMs;
    this.sleepMs = deps.sleepMs ?? ((ms) => sleepAbortable(ms));
    this.probeTcpFn = deps.probeTcp ?? probeTcpDetailed;
    this.sendUdpWolFn =
      deps.sendUdpWol ?? ((mac, targets, port, burst) => sendStaggeredWolUdp(mac, targets, port, burst, this.sleepMs));
    this.execArpFn = deps.execArp ?? execArpLookupQuiet;
    this.discoverPeersFn = deps.discoverPeers;
    this.getWolRelayConfig =
      deps.getWolRelayConfig ??
      (() => ({
        url: process.env.PANEDECK_WOL_RELAY_URL?.trim() ?? "",
        token: process.env.PANEDECK_WOL_RELAY_TOKEN?.trim() ?? "",
      }));
    this.getGatewayHealthUrl =
      deps.getGatewayHealthUrl ??
      (() =>
        process.env.PANEDECK_REMOTE_GATEWAY_URL?.trim() ||
        process.env.PANEDECK_RDP_SIDECAR_URL?.trim() ||
        null);
    this.getGatewayToken = deps.getGatewayToken;
    this.allowLocalPower = deps.allowLocalPower ?? (process.env.PANEDECK_ALLOW_LOCAL_POWER === "1");
    this.localPowerExec = deps.localPowerExec ?? spawnDetachedPowerCommand;
    this.runtimeMode = deps.runtimeMode ?? "local";
    this.isContainerIsolated = deps.isContainerIsolated;
    this.now = deps.now ?? (() => Date.now());
  }

  private bumpEpoch(hostId: string): void {
    this.hostStateEpoch.set(hostId, (this.hostStateEpoch.get(hostId) ?? 0) + 1);
  }

  private probeContext(): StatusProbeContext {
    const self = this;
    return {
      fetchImpl: this.fetchImpl,
      now: this.now,
      runtimeMode: this.runtimeMode,
      probeTcp: this.probeTcpFn,
      getGatewayHealthUrl: this.getGatewayHealthUrl,
      getGatewayToken: this.getGatewayToken,
      allowLocalPower: this.allowLocalPower,
      get gatewayHealthCache() {
        return self.gatewayHealthCache;
      },
      setGatewayHealthCache: (next) => {
        self.gatewayHealthCache = next;
      },
      getInflightGatewayHealth: () => self.inflightGatewayHealth,
      setInflightGatewayHealth: (next) => {
        self.inflightGatewayHealth = next;
      },
    };
  }

  private publishStatus(
    status: HostRuntimeStatus,
    reason: "wake_started" | "wake_stage" | "wake_ready" | "wake_failed" | "power_action" | "probe_change"
  ) {
    this.bumpEpoch(status.hostId);
    this.statusCache.set(status.hostId, { value: status, at: this.now() });
    this.emitEvent("host_status_changed", { hostId: status.hostId, status, reason });
  }

  dispatchWolChain(host: HostNode, opts?: { port?: 7 | 9; burst?: number }) {
    const knownOfflineHostIds = new Set<string>();
    const nowMs = this.now();
    for (const [id, entry] of this.statusCache.entries()) {
      if (nowMs - entry.at < STATUS_CACHE_TTL_MS && (entry.value.powerState === "offline" || entry.value.powerState === "sleeping")) {
        knownOfflineHostIds.add(id);
      }
    }
    return dispatchThreeTierWol({
      cfg: this.getConfig(),
      host,
      port: opts?.port,
      burst: opts?.burst,
      runtimeMode: this.runtimeMode,
      ddc: this.ddc,
      fetchImpl: this.fetchImpl,
      now: this.now,
      getWolRelayConfig: this.getWolRelayConfig,
      sendUdpWol: this.sendUdpWolFn,
      knownOfflineHostIds,
      ...(this.isContainerIsolated ? { isContainerIsolated: this.isContainerIsolated } : {}),
    });
  }

  async getHostStatus(hostId: string, opts?: HostStatusQueryOptions): Promise<HostRuntimeStatus | null> {
    const cfg = this.getConfig();
    const host = cfg.hosts.find((h) => h.id === hostId);
    if (!host) return null;

    const active = this.activeWakes.get(hostId);
    const cached = this.statusCache.get(hostId);
    if (active && cached) {
      return {
        ...cached.value,
        powerState: "waking",
        wakeStage: active.stage,
        wakeId: active.wakeId,
        wakeAttempt: active.attempt,
        wakeElapsedMs: Math.max(0, this.now() - active.startedAt),
      };
    }

    if (!opts?.bypassCache && cached && this.now() - cached.at < STATUS_CACHE_TTL_MS) return cached.value;
    const inflight = this.inflightProbes.get(hostId);
    if (!opts?.bypassCache && inflight) return inflight;

    const startEpoch = this.hostStateEpoch.get(hostId) ?? 0;
    const task = (async () => {
      const st = await probeSingleHostStatus({
        pctx: this.probeContext(),
        cfg,
        host,
        cached: cached?.value,
        bypassCache: opts?.bypassCache,
        recentSleepUntilMs: this.recentSleepUntil.get(hostId) ?? 0,
        knownRelays: opts?.knownRelays,
      });
      // Discard stale probe results if a wake or power action mutated host state mid-probe
      if (this.activeWakes.has(hostId) || (this.hostStateEpoch.get(hostId) ?? 0) !== startEpoch) {
        return this.statusCache.get(hostId)?.value ?? st;
      }
      const prev = this.statusCache.get(hostId)?.value;
      this.statusCache.set(hostId, { value: st, at: this.now() });
      if (prev && (prev.powerState !== st.powerState || prev.agentReachable !== st.agentReachable || prev.remoteReady !== st.remoteReady)) {
        this.emitEvent("host_status_changed", { hostId, status: st, reason: "probe_change" });
      }
      return st;
    })();

    this.inflightProbes.set(hostId, task);
    try {
      return await task;
    } finally {
      if (this.inflightProbes.get(hostId) === task) this.inflightProbes.delete(hostId);
    }
  }

  async getAllHostStatuses(opts?: HostStatusQueryOptions): Promise<Record<string, HostRuntimeStatus>> {
    const cfg = this.getConfig();
    const pairs = await Promise.all(cfg.hosts.map(async (h) => [h.id, await this.getHostStatus(h.id, opts)] as const));
    return Object.fromEntries(pairs.filter(([, st]) => st !== null)) as Record<string, HostRuntimeStatus>;
  }

  async wakeHost(hostId: string, opts: WakeHostOptions = {}): Promise<WakeHostResult> {
    const startedAt = this.now();
    const cfg = this.getConfig();
    const host = cfg.hosts.find((h) => h.id === hostId);
    if (!host) {
      return {
        ok: false, wakeId: "", hostId, via: "none",
        status: unknownHostStatus(hostId, startedAt, "failed", "host_not_found"),
        durationMs: 0, error: "host_not_found",
      };
    }
    if (!cfg.modules.wol) {
      const status = (await this.getHostStatus(hostId)) ?? buildHostBaseStatus(startedAt, cfg, host, {});
      return { ok: false, wakeId: "", hostId, via: "none", status, durationMs: 0, error: "wol_module_disabled" };
    }

    const existing = this.activeWakes.get(hostId);
    if (existing) {
      if (opts.awaitRemote && existing.stage !== "failed" && existing.stage !== "remote_ready") {
        existing.awaitRemote = true;
      }
      if (opts.force && this.now() - existing.startedAt >= 5_000) {
        void this.dispatchWolChain(host, { burst: 2 }).catch(() => undefined);
      }
      const status = opts.wait
        ? await existing.promise
        : (await this.getHostStatus(hostId)) ?? buildHostBaseStatus(startedAt, cfg, host, { powerState: "waking", wakeStage: existing.stage, wakeId: existing.wakeId });
      const needsRemote = Boolean(opts.awaitRemote) && effectiveRemoteProvider(cfg, host) !== "none";
      const ok = !opts.wait || isWakeStatusSuccess(status, needsRemote);
      return {
        ok, wakeId: existing.wakeId, hostId, joinedExisting: true, via: existing.via, targets: existing.targets,
        status, durationMs: Math.max(0, this.now() - startedAt), ...(ok ? {} : { error: status.wakeError ?? "wake_failed" }),
      };
    }

    const hostRl = checkSlidingWindow(this.hostWakeBuckets, hostId, HOST_WAKE_RATE_MAX, HOST_WAKE_RATE_WINDOW_MS, startedAt);
    const ipRl = hostRl.allowed
      ? checkSlidingWindow(this.ipWakeBuckets, opts.clientIp?.trim() || "local", IP_WAKE_RATE_MAX, IP_WAKE_RATE_WINDOW_MS, startedAt)
      : hostRl;
    if (!ipRl.allowed) {
      const status = (await this.getHostStatus(hostId)) ?? buildHostBaseStatus(startedAt, cfg, host, {});
      return { ok: false, wakeId: "", hostId, rateLimited: true, retryAfterSec: ipRl.retryAfterSec, via: "none", status, durationMs: 0, error: "rate_limited" };
    }

    if (!sanitizeMacAddress(host.wolMac)) {
      const status = buildHostBaseStatus(startedAt, cfg, host, {
        powerState: "offline", wakeStage: "failed", wakeError: "wol_mac_not_configured", wakeRecoveryHint: "configure_wol_mac",
      });
      return { ok: false, wakeId: "", hostId, via: "none", status, durationMs: 0, error: "wol_mac_not_configured" };
    }

    return this.startFreshWakeTask(cfg, host, opts, startedAt);
  }

  private async startFreshWakeTask(
    cfg: MonitorConfig,
    host: HostNode,
    opts: WakeHostOptions,
    startedAt: number
  ): Promise<WakeHostResult> {
    const wakeId = `wake-${randomBytes(6).toString("hex")}`;
    const timeoutMs = Math.max(15_000, Math.min(180_000, Math.round(opts.timeoutMs ?? host.wakeTimeoutMs ?? 60_000)));
    const controller = new AbortController();
    this.recentSleepUntil.delete(host.id);

    let resolveTask!: (status: HostRuntimeStatus) => void;
    const taskPromise = new Promise<HostRuntimeStatus>((res) => {
      resolveTask = res;
    });
    const task: ActiveWakeTask = {
      wakeId, hostId: host.id, startedAt, stage: "sending_magic", attempt: 1, maxAttempts: 3,
      via: "none", awaitRemote: Boolean(opts.awaitRemote), controller, promise: taskPromise,
    };
    // Register synchronously before any await so concurrent wakeHost() calls dedup into this task
    this.activeWakes.set(host.id, task);

    const initial = buildHostBaseStatus(startedAt, cfg, host, { powerState: "waking", wakeStage: "sending_magic", wakeId, wakeAttempt: 1, wakeElapsedMs: 0 });
    this.publishStatus(initial, "wake_started");
    this.emitEvent("host_wake_progress", { hostId: host.id, wakeId, stage: "sending_magic", prevStage: "idle", elapsedMs: 0, attempt: 1, maxAttempts: 3 });

    const firstSend = await this.dispatchWolChain(host, { burst: 3 });
    task.via = firstSend.via;
    task.targets = firstSend.targets;

    if (controller.signal.aborted || this.activeWakes.get(host.id)?.wakeId !== wakeId) {
      if (this.activeWakes.get(host.id)?.wakeId === wakeId) this.activeWakes.delete(host.id);
      const elapsedMs = Math.max(0, this.now() - startedAt);
      const cancelled = buildHostBaseStatus(this.now(), cfg, host, {
        powerState: "offline", wakeStage: "failed", wakeId, wakeAttempt: 1, wakeElapsedMs: elapsedMs, wakeError: "cancelled",
      });
      resolveTask(cancelled);
      return { ok: false, wakeId, hostId: host.id, via: firstSend.via, targets: firstSend.targets, status: cancelled, durationMs: elapsedMs, error: "cancelled" };
    }

    if (!firstSend.ok) {
      if (this.activeWakes.get(host.id)?.wakeId === wakeId) this.activeWakes.delete(host.id);
      const hint =
        firstSend.error === "wol_no_lan_relay_in_container"
          ? "configure_lan_wol_relay"
          : recoveryHintForFailure("wol_send_failed", host.os);
      const elapsedMs = Math.max(0, this.now() - startedAt);
      const failed = buildHostBaseStatus(this.now(), cfg, host, {
        powerState: "offline", wakeStage: "failed", wakeId, wakeAttempt: 1, wakeElapsedMs: elapsedMs,
        wakeError: firstSend.error ?? "wol_send_failed", wakeRecoveryHint: hint,
      });
      this.publishStatus(failed, "wake_failed");
      this.emitEvent("host_wake_progress", { hostId: host.id, wakeId, stage: "failed", prevStage: "sending_magic", elapsedMs, attempt: 1, maxAttempts: 3, via: firstSend.via, error: failed.wakeError, recoveryHint: hint });
      this.logger.error("power", "wol.wake", `Wake-on-LAN failed for ${host.label}: ${failed.wakeError}`, { durationMs: elapsedMs, meta: { hostId: host.id, via: firstSend.via, error: failed.wakeError } });
      resolveTask(failed);
      return { ok: false, wakeId, hostId: host.id, via: firstSend.via, targets: firstSend.targets, status: failed, durationMs: elapsedMs, error: failed.wakeError };
    }

    this.logger.info("power", "wol.wake", `Wake-on-LAN burst sent to ${host.label} via ${firstSend.via}`, {
      durationMs: Math.max(0, this.now() - startedAt),
      meta: { hostId: host.id, wakeId, via: firstSend.via, targets: firstSend.targets },
    });
    const loopPromise = runWakeAndWaitLoop({
      task,
      host,
      timeoutMs,
      getConfig: this.getConfig,
      pctx: this.probeContext(),
      customSleep: this.customSleepMs,
      dispatchWol: (h, wolOpts) => this.dispatchWolChain(h, wolOpts),
      isCurrentTask: () => this.activeWakes.get(host.id)?.wakeId === wakeId,
      publishStatus: (st, reason) => this.publishStatus(st, reason),
      emitEvent: this.emitEvent,
      onCleanup: (hId, wId) => {
        if (this.activeWakes.get(hId)?.wakeId === wId) this.activeWakes.delete(hId);
      },
    });
    void loopPromise.then(resolveTask, (err) => {
      if (this.activeWakes.get(host.id)?.wakeId === wakeId) this.activeWakes.delete(host.id);
      resolveTask(
        buildHostBaseStatus(this.now(), this.getConfig(), host, {
          powerState: "offline", wakeStage: "failed", wakeId,
          wakeError: err instanceof Error ? err.message : "wake_failed",
        })
      );
    });

    if (opts.wait) {
      const finalStatus = await task.promise;
      const needsRemote = Boolean(opts.awaitRemote) && effectiveRemoteProvider(cfg, host) !== "none";
      const ok = isWakeStatusSuccess(finalStatus, needsRemote);
      return { ok, wakeId, hostId: host.id, via: task.via, targets: task.targets, status: finalStatus, durationMs: Math.max(0, this.now() - startedAt), ...(ok ? {} : { error: finalStatus.wakeError ?? "wake_failed" }) };
    }
    return { ok: true, wakeId, hostId: host.id, via: task.via, targets: task.targets, status: this.statusCache.get(host.id)?.value ?? initial, durationMs: Math.max(0, this.now() - startedAt) };
  }

  cancelWake(hostId: string, opts?: { silent?: boolean }): { ok: boolean; cancelled: boolean } {
    const active = this.activeWakes.get(hostId);
    if (!active) return { ok: true, cancelled: false };
    const prevCached = this.statusCache.get(hostId)?.value;
    this.activeWakes.delete(hostId);
    active.controller.abort();
    if (opts?.silent) {
      this.bumpEpoch(hostId);
      return { ok: true, cancelled: true };
    }
    const cfg = this.getConfig();
    const host = cfg.hosts.find((h) => h.id === hostId);
    if (!host) {
      this.bumpEpoch(hostId);
      this.statusCache.delete(hostId);
      return { ok: true, cancelled: true };
    }
    const elapsedMs = Math.max(0, this.now() - active.startedAt);
    const wasReachable = Boolean(prevCached?.agentReachable || prevCached?.networkReachable);
    const cancelled = buildHostBaseStatus(this.now(), cfg, host, {
      powerState: wasReachable ? "online" : "offline",
      wakeStage: "idle",
      wakeId: active.wakeId,
      wakeAttempt: active.attempt,
      wakeElapsedMs: elapsedMs,
      wakeError: "cancelled",
      networkReachable: Boolean(prevCached?.networkReachable),
      agentReachable: Boolean(prevCached?.agentReachable),
      remoteReady: Boolean(prevCached?.remoteReady),
    });
    this.publishStatus(cancelled, "wake_failed");
    this.emitEvent("host_wake_progress", {
      hostId, wakeId: active.wakeId, stage: "failed", prevStage: active.stage,
      elapsedMs, attempt: active.attempt, maxAttempts: active.maxAttempts, via: active.via, error: "cancelled",
    });
    return { ok: true, cancelled: true };
  }

  private applyPowerActionSuccess(cfg: MonitorConfig, host: HostNode, action: HostPowerAction, delaySec: number, startedAt: number): PowerHostResult {
    const prevStatus = this.statusCache.get(host.id)?.value;
    this.cancelWake(host.id, { silent: true });
    if (action === "sleep") {
      this.recentSleepUntil.set(
        host.id,
        this.now() + RECENT_SLEEP_TTL_MS + Math.max(0, delaySec) * 1000
      );
    }
    const provider = effectiveRemoteProvider(cfg, host);
    const unlockCapableOnLock =
      provider !== "none" &&
      !(host.os === "macos" && (provider === "apollo-webrtc" || provider === "sunshine-webrtc"));
    const nextStatus = buildHostBaseStatus(this.now(), cfg, host, {
      powerState: action === "lock" ? "online" : action === "sleep" ? "sleeping" : "offline",
      wakeStage: "idle",
      networkReachable: action === "lock",
      agentReachable: action === "lock",
      remoteReady: action === "lock" && unlockCapableOnLock ? Boolean(prevStatus?.remoteReady) : false,
      ...(action === "lock" && prevStatus?.touchpadReady ? { touchpadReady: true } : {}),
      ...(action === "lock" && prevStatus?.openRemotePorts ? { openRemotePorts: prevStatus.openRemotePorts } : {}),
      ...(action === "lock" && prevStatus?.detectedDisplay ? { detectedDisplay: prevStatus.detectedDisplay } : {}),
      ...(action === "lock" ? { lockScreenActive: true } : {}),
    });
    const durationMs = Math.max(0, this.now() - startedAt);
    this.publishStatus(nextStatus, "power_action");
    this.logger.info("power", `power.${action}`, `Dispatched ${action} to ${host.label} (delay ${delaySec}s)`, { durationMs, meta: { hostId: host.id, action, delaySec } });
    return { ok: true, hostId: host.id, action, delaySec, status: nextStatus, durationMs };
  }

  private async execLocalPrimaryPower(
    cfg: MonitorConfig,
    host: HostNode,
    action: HostPowerAction,
    delaySec: number,
    startedAt: number
  ): Promise<PowerHostResult> {
    const scheduled = scheduleLocalOsPower({
      allowLocalPower: this.allowLocalPower,
      action,
      delaySec,
      timers: this.localPowerTimers,
      exec: this.localPowerExec,
      logger: this.logger,
    });
    if (!scheduled.ok) {
      const status = (await this.getHostStatus(host.id)) ?? buildHostBaseStatus(startedAt, cfg, host, {});
      return {
        ok: false,
        hostId: host.id,
        action,
        delaySec,
        status,
        durationMs: Math.max(0, this.now() - startedAt),
        error: scheduled.error,
        httpStatus: scheduled.httpStatus,
      };
    }
    return this.applyPowerActionSuccess(cfg, host, action, delaySec, startedAt);
  }

  async powerHost(hostId: string, action: HostPowerAction, opts?: { delaySec?: number; reason?: string }): Promise<PowerHostResult> {
    const startedAt = this.now();
    const cfg = this.getConfig();
    const host = cfg.hosts.find((h) => h.id === hostId);
    const delaySec = Math.max(0, Math.min(30, Math.round(opts?.delaySec ?? 1)));
    if (!host) {
      return { ok: false, hostId, action, delaySec, status: unknownHostStatus(hostId, startedAt, "idle"), durationMs: 0, error: "host_not_found", httpStatus: 404 };
    }

    const caps = effectiveCapabilities(host, effectiveRemoteProvider(cfg, host));
    if (!caps.includes(action)) {
      const status = (await this.getHostStatus(hostId)) ?? buildHostBaseStatus(startedAt, cfg, host, {});
      return { ok: false, hostId, action, delaySec, status, durationMs: Math.max(0, this.now() - startedAt), error: "power_action_not_allowed_for_host", httpStatus: 403 };
    }

    const rlCfg = POWER_RATE_LIMITS[action];
    const powerRl = checkSlidingWindow(this.powerActionBuckets, `${hostId}:${action}`, rlCfg.limit, rlCfg.windowMs, startedAt);
    if (!powerRl.allowed) {
      const status = (await this.getHostStatus(hostId)) ?? buildHostBaseStatus(startedAt, cfg, host, {});
      return { ok: false, hostId, action, delaySec, status, durationMs: 0, rateLimited: true, retryAfterSec: powerRl.retryAfterSec, error: "rate_limited", httpStatus: 429 };
    }

    const relay = resolveHostRelayEndpoint(cfg, host);
    if (!relay.url) {
      if (this.runtimeMode === "local" && host.role === "primary") {
        return this.execLocalPrimaryPower(cfg, host, action, delaySec, startedAt);
      }
      const status = (await this.getHostStatus(hostId)) ?? buildHostBaseStatus(startedAt, cfg, host, {});
      return { ok: false, hostId, action, delaySec, status, durationMs: Math.max(0, this.now() - startedAt), error: "host_agent_not_configured", httpStatus: 400 };
    }

    const res = await fetchJsonStrict(this.fetchImpl, this.now, `${relay.url}/power`, {
      method: "POST", token: relay.token, body: { action, delaySec }, timeoutMs: 2500,
    });
    const durationMs = Math.max(0, this.now() - startedAt);
    if (!res.ok) {
      const status = (await this.getHostStatus(hostId)) ?? buildHostBaseStatus(this.now(), cfg, host, {});
      this.logger.warn("power", `power.${action}`, `Power action ${action} failed on ${host.label}: ${res.error}`, { ok: false, durationMs, meta: { hostId, action, error: res.error, status: res.status } });
      return { ok: false, hostId, action, delaySec, status, durationMs, error: res.error ?? "power_action_failed", httpStatus: res.status === 403 ? 403 : 502 };
    }
    return this.applyPowerActionSuccess(cfg, host, action, delaySec, startedAt);
  }

  async detectHostMac(input: { hostId?: string; host?: string; peerUrl?: string; clientIp?: string }): Promise<DetectMacResult> {
    const rl = checkSlidingWindow(this.detectMacBuckets, input.clientIp?.trim() || "local", DETECT_MAC_RATE_MAX, DETECT_MAC_RATE_WINDOW_MS, this.now());
    if (!rl.allowed) {
      return { ok: false, source: "none", rateLimited: true, retryAfterSec: rl.retryAfterSec, error: "rate_limited" };
    }
    return runDetectHostMac({
      cfg: this.getConfig(),
      input,
      fetchImpl: this.fetchImpl,
      now: this.now,
      probeTcp: this.probeTcpFn,
      execArp: this.execArpFn,
      discoverPeers: this.discoverPeersFn,
    });
  }

  shutdown(): void {
    for (const active of this.activeWakes.values()) active.controller.abort();
    this.activeWakes.clear();
    for (const timer of this.localPowerTimers) clearTimeout(timer);
    this.localPowerTimers.clear();
  }
}

export function createHostPowerManager(deps: HostPowerManagerDeps): HostPowerManager {
  return new HostPowerManager(deps);
}
