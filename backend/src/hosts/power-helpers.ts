import type { HostNode, HostPowerAction, HostRuntimeStatus, MonitorConfig } from "../config";
import type { DdcRunner, DiscoveredPeer } from "../ddc";
import type { SystemLogger } from "../logger";
import {
  buildOsPowerCommand,
  preflightOsPowerCommand,
  type TcpProbeOutcome,
} from "./network-probes";
import type { WolDispatchVia } from "./relay-client";

export interface WakeHostOptions {
  wait?: boolean;
  awaitRemote?: boolean;
  timeoutMs?: number;
  force?: boolean;
  clientIp?: string;
}

export interface WakeHostResult {
  ok: boolean;
  wakeId: string;
  hostId: string;
  joinedExisting?: boolean;
  rateLimited?: boolean;
  retryAfterSec?: number;
  via: WolDispatchVia;
  targets?: string[];
  status: HostRuntimeStatus;
  durationMs: number;
  error?: string;
}

export interface PowerHostResult {
  ok: boolean;
  hostId: string;
  action: HostPowerAction;
  delaySec: number;
  status: HostRuntimeStatus;
  durationMs: number;
  rateLimited?: boolean;
  retryAfterSec?: number;
  error?: string;
  httpStatus?: number;
}

export interface HostPowerManagerDeps {
  getConfig: () => MonitorConfig;
  emitEvent: (eventType: string, payload: Record<string, unknown>) => void;
  logger: SystemLogger;
  ddc?: DdcRunner;
  fetchImpl?: typeof fetch;
  sleepMs?: (ms: number) => Promise<void>;
  probeTcp?: (host: string, port: number, timeoutMs?: number) => Promise<TcpProbeOutcome>;
  sendUdpWol?: (
    mac: string,
    targets: string[],
    port: 7 | 9,
    burst: number
  ) => Promise<{ ok: boolean; targets?: string[]; error?: string }>;
  execArp?: (
    cmd: string[],
    timeoutMs?: number
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
  discoverPeers?: (timeoutMs?: number) => Promise<DiscoveredPeer[]>;
  getWolRelayConfig?: () => { url: string; token: string };
  getGatewayHealthUrl?: () => string | null;
  getGatewayToken?: () => string;
  allowLocalPower?: boolean;
  localPowerExec?: (cmd: string[]) => Promise<void> | void;
  runtimeMode?: "local" | "hub";
  isContainerIsolated?: () => boolean;
  now?: () => number;
}

export const HOST_WAKE_RATE_MAX = 6;
export const HOST_WAKE_RATE_WINDOW_MS = 5 * 60_000;
export const IP_WAKE_RATE_MAX = 10;
export const IP_WAKE_RATE_WINDOW_MS = 60_000;
export const DETECT_MAC_RATE_MAX = 5;
export const DETECT_MAC_RATE_WINDOW_MS = 60_000;
export const POWER_RATE_LIMITS: Record<HostPowerAction, { limit: number; windowMs: number }> = {
  lock: { limit: 6, windowMs: 60_000 },
  sleep: { limit: 2, windowMs: 60_000 },
  reboot: { limit: 2, windowMs: 5 * 60_000 },
  shutdown: { limit: 2, windowMs: 5 * 60_000 },
};
export const STATUS_CACHE_TTL_MS = 5_000;
export const RECENT_SLEEP_TTL_MS = 30_000;
const MAX_RATE_BUCKETS = 256;

export function checkSlidingWindow(
  map: Map<string, number[]>,
  key: string,
  limit: number,
  windowMs: number,
  nowMs: number
): { allowed: boolean; retryAfterSec: number } {
  const fresh = (map.get(key) ?? []).filter((ts) => nowMs - ts < windowMs);
  if (fresh.length >= limit) {
    map.set(key, fresh);
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil(((fresh[0] ?? nowMs) + windowMs - nowMs) / 1000)),
    };
  }
  if (!map.has(key) && map.size >= MAX_RATE_BUCKETS) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  fresh.push(nowMs);
  map.set(key, fresh);
  return { allowed: true, retryAfterSec: 0 };
}

export function unknownHostStatus(
  hostId: string,
  nowMs: number,
  wakeStage: "idle" | "failed",
  wakeError?: string
): HostRuntimeStatus {
  return {
    hostId,
    powerState: "unknown",
    wakeStage,
    ...(wakeError ? { wakeError } : {}),
    networkReachable: false,
    agentReachable: false,
    remoteReady: false,
    remoteProvider: "none",
    capabilities: [],
    checkedAt: new Date(nowMs).toISOString(),
  };
}

export function isWakeStatusSuccess(status: HostRuntimeStatus, needsRemote: boolean): boolean {
  if (status.wakeStage === "failed") return false;
  return needsRemote
    ? status.wakeStage === "remote_ready"
    : status.wakeStage === "agent_ready" || status.wakeStage === "remote_ready";
}

export function spawnDetachedPowerCommand(cmd: string[]): void {
  const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  proc.unref?.();
}

export function scheduleLocalOsPower(opts: {
  allowLocalPower: boolean;
  action: HostPowerAction;
  delaySec: number;
  timers: Set<ReturnType<typeof setTimeout>>;
  exec: (cmd: string[]) => Promise<void> | void;
  logger: SystemLogger;
}): { ok: true } | { ok: false; error: string; httpStatus: number } {
  if (!opts.allowLocalPower) {
    return { ok: false, error: "local_power_disabled", httpStatus: 403 };
  }
  const cmd = buildOsPowerCommand(opts.action, process.platform, opts.delaySec);
  if (!cmd) {
    return { ok: false, error: "unsupported_platform_power", httpStatus: 400 };
  }
  const pre = preflightOsPowerCommand(cmd);
  if (!pre.ok) {
    return { ok: false, error: pre.error, httpStatus: 500 };
  }
  const timer = setTimeout(() => {
    opts.timers.delete(timer);
    Promise.resolve(opts.exec(cmd)).catch((err) => {
      opts.logger.error(
        "power",
        `power.${opts.action}`,
        `Local power command failed: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }, opts.delaySec * 1000);
  timer.unref?.();
  opts.timers.add(timer);
  return { ok: true };
}

