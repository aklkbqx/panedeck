import { deckFetch } from "./api-client";
import type {
  HostPowerAction,
  HostPowerCapability,
  HostRuntimeStatus,
  IceServerConfig,
  RemoteProvider,
  RemoteSessionView,
} from "./api";

export const WAKE_WAIT_TIMEOUT_MS = 70_000;

export function computeWakeClientTimeoutMs(hostWakeTimeoutMs?: number): number {
  return Math.min(185_000, (hostWakeTimeoutMs ?? 60_000) + 10_000);
}

export interface HostWakeResponse {
  ok: boolean;
  wakeId?: string;
  via?: string;
  status?: HostRuntimeStatus;
  error?: string;
  recoveryHint?: string;
  durationMs?: number;
  timedOut?: boolean;
}

export interface HostPowerResponse {
  ok: boolean;
  hostId?: string;
  action?: HostPowerAction;
  delaySec?: number;
  scheduledDelaySec?: number;
  error?: string;
}

export interface DetectHostMacResponse {
  ok: boolean;
  mac?: string;
  broadcastIp?: string;
  source?: "agent-health" | "arp-table" | "mdns" | "none" | "agent" | "arp";
  error?: string;
}

export interface HostsStatusResponse {
  ok: boolean;
  hostsStatus?: Record<string, HostRuntimeStatus>;
  error?: string;
}

export interface CreateRemoteSessionRequest {
  hostId: string;
  provider?: RemoteProvider;
  touchpadOnly?: boolean;
  takeover?: boolean;
  viewport?: {
    width: number;
    height: number;
    dpr: number;
    refreshHz: number;
    mode: "virtual-fit" | "native";
  };
}

export interface CreateRemoteSessionResponse {
  ok: boolean;
  sessionId?: string;
  hostId?: string;
  hostLabel?: string;
  provider?: RemoteProvider;
  ticket?: string;
  ticketExpiresAt?: string;
  iceServers?: IceServerConfig[];
  capabilities?: {
    video?: boolean;
    audio?: boolean;
    virtualDisplay?: boolean;
    dualInputChannels?: boolean;
    wssWebCodecsFallback?: boolean;
    clipboard?: boolean;
    sasCombo?: boolean;
    touchpadOnly?: boolean;
  };
  idleTimeoutSec?: number;
  hardCapSec?: number;
  hardExpiresAt?: string;
  takenOverSessionId?: string;
  error?: string;
  code?: string;
}

export interface RemoteSessionsListResponse {
  ok: boolean;
  sessions?: RemoteSessionView[];
  maxSessions?: number;
  gatewayConfigured?: boolean;
  error?: string;
}

export interface ResumeRemoteSessionResponse {
  ok: boolean;
  sessionId?: string;
  ticket?: string;
  ticketExpiresAt?: string;
  iceServers?: IceServerConfig[];
  error?: string;
}

export async function fetchHostsStatus(): Promise<HostsStatusResponse> {
  const { data } = await deckFetch<HostsStatusResponse>("/api/hosts/status");
  return data;
}

export async function postHostWake(
  hostId: string,
  opts?: { wait?: boolean; awaitRemote?: boolean; timeoutMs?: number; clientTimeoutMs?: number }
): Promise<HostWakeResponse> {
  const fetchTimeoutMs =
    opts?.wait === false
      ? 15_000
      : (opts?.clientTimeoutMs ?? computeWakeClientTimeoutMs(opts?.timeoutMs));
  const { data, timedOut } = await deckFetch<HostWakeResponse>(
    `/api/hosts/${encodeURIComponent(hostId)}/wake`,
    {
      method: "POST",
      body: {
        wait: opts?.wait ?? true,
        awaitRemote: opts?.awaitRemote ?? true,
        ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      },
      timeoutMs: fetchTimeoutMs,
    }
  );
  if (timedOut) {
    return { ...data, ok: false, error: data?.error ?? "timeout", timedOut: true };
  }
  return data;
}

export async function deleteHostWake(hostId: string): Promise<{ ok: boolean; error?: string }> {
  const { data } = await deckFetch<{ ok: boolean; error?: string }>(
    `/api/hosts/${encodeURIComponent(hostId)}/wake`,
    { method: "DELETE" }
  );
  return data;
}

export async function postHostPower(
  hostId: string,
  action: HostPowerAction,
  opts?: { confirm?: boolean; delaySec?: number }
): Promise<HostPowerResponse> {
  const { data } = await deckFetch<HostPowerResponse>(
    `/api/hosts/${encodeURIComponent(hostId)}/power`,
    {
      method: "POST",
      body: {
        action,
        ...(opts?.confirm ? { confirm: true } : {}),
        ...(typeof opts?.delaySec === "number" ? { delaySec: opts.delaySec } : {}),
      },
    }
  );
  return data;
}

export async function postDetectHostMac(params: {
  hostId?: string;
  host?: string;
  peerUrl?: string;
}): Promise<DetectHostMacResponse> {
  const { data } = await deckFetch<DetectHostMacResponse>("/api/hosts/detect-mac", {
    method: "POST",
    body: params,
  });
  return data;
}

export async function postCreateRemoteSession(
  req: CreateRemoteSessionRequest
): Promise<CreateRemoteSessionResponse> {
  const { data } = await deckFetch<CreateRemoteSessionResponse>("/api/remote/sessions", {
    method: "POST",
    body: req,
    timeoutMs: 30_000,
  });
  return data;
}

export async function fetchRemoteSessions(): Promise<RemoteSessionsListResponse> {
  const { data } = await deckFetch<RemoteSessionsListResponse>("/api/remote/sessions");
  return data;
}

export async function deleteRemoteSession(
  sessionId: string
): Promise<{ ok: boolean; error?: string }> {
  const { data } = await deckFetch<{ ok: boolean; error?: string }>(
    `/api/remote/sessions/${encodeURIComponent(sessionId)}`,
    { method: "DELETE", skipStepUpRetry: true }
  );
  return data;
}

export async function postKillAllRemoteSessions(): Promise<{
  ok: boolean;
  killed?: number;
  killedCount?: number;
  ticketsCleared?: number;
  error?: string;
}> {
  const { data } = await deckFetch<{
    ok: boolean;
    killed?: number;
    killedCount?: number;
    ticketsCleared?: number;
    error?: string;
  }>(
    "/api/remote/sessions/kill-all",
    { method: "POST", skipStepUpRetry: true }
  );
  return data;
}

export async function postResumeRemoteSession(
  sessionId: string
): Promise<ResumeRemoteSessionResponse> {
  const { data } = await deckFetch<ResumeRemoteSessionResponse>(
    `/api/remote/sessions/${encodeURIComponent(sessionId)}/resume`,
    { method: "POST", timeoutMs: 20_000 }
  );
  return data;
}

export type { HostPowerAction, HostPowerCapability, HostRuntimeStatus, RemoteProvider, RemoteSessionView };
