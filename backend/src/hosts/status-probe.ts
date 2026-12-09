import type { HostNode, HostPowerCapability, HostRuntimeStatus, MonitorConfig } from "../config";
import {
  gatewayFetch,
  loadOrInitGatewayToken,
  resolveLoopbackGatewayEndpoint,
} from "../remote/providers/shared";
import { resolveHostProbePorts, type TcpProbeOutcome } from "./network-probes";
import {
  defaultRemotePortForProvider,
  effectiveCapabilities,
  effectiveRemoteProvider,
  isStreamPortAllowed,
  probeAgentRemoteHealth,
  resolveHostRelayEndpoint,
  resolveHostTargetIp,
  type RemoteHealthInfo,
} from "./relay-client";

export interface KnownRelayHealth {
  reachable: boolean;
  latencyMs?: number;
  capabilities?: string[];
  inputEnabled?: boolean;
  videoEnabled?: boolean;
  openRemotePorts?: number[];
  remoteReady?: boolean;
  lockScreenActive?: boolean | null;
  activeDisplay?: { width: number; height: number; aspectRatio: string };
  powerCapabilities?: HostPowerCapability[];
  authVerified?: boolean;
}

export interface HostStatusQueryOptions {
  bypassCache?: boolean;
  knownRelays?: ReadonlyMap<string, KnownRelayHealth>;
}

export interface StatusProbeContext {
  fetchImpl: typeof fetch;
  now: () => number;
  runtimeMode: "local" | "hub";
  probeTcp: (host: string, port: number, timeoutMs?: number) => Promise<TcpProbeOutcome>;
  getGatewayHealthUrl: () => string | null;
  getGatewayToken?: () => string;
  allowLocalPower?: boolean;
  readonly gatewayHealthCache: { ok: boolean; at: number } | null;
  setGatewayHealthCache: (next: { ok: boolean; at: number }) => void;
  getInflightGatewayHealth?: () => { key: string; promise: Promise<boolean> } | null;
  setInflightGatewayHealth?: (next: { key: string; promise: Promise<boolean> } | null) => void;
}

const GATEWAY_HEALTH_CACHE_TTL_MS = 5_000;
const GATEWAY_OFFLINE_CACHE_TTL_MS = 15_000;
const fallbackInflightGateway = new WeakMap<StatusProbeContext, { key: string; promise: Promise<boolean> }>();
const POWER_CAP_SET = new Set<HostPowerCapability>(["lock", "sleep", "reboot", "shutdown"]);

export async function checkGatewayHealth(pctx: StatusProbeContext): Promise<boolean> {
  const gwUrl = pctx.getGatewayHealthUrl();
  // Fail-closed: gateway-backed providers are NOT ready when no loopback/UDS gateway is configured.
  if (!gwUrl) return false;
  const endpoint = resolveLoopbackGatewayEndpoint(gwUrl);
  if (!endpoint) return false;
  const nowMs = pctx.now();
  const cached = pctx.gatewayHealthCache;
  if (cached) {
    const ttl = cached.ok ? GATEWAY_HEALTH_CACHE_TTL_MS : GATEWAY_OFFLINE_CACHE_TTL_MS;
    if (nowMs - cached.at < ttl) return cached.ok;
  }
  const token = pctx.getGatewayToken ? pctx.getGatewayToken() : loadOrInitGatewayToken();
  const key = `${endpoint.kind === "unix" ? endpoint.unixSocketPath : endpoint.baseUrl}|${token}`;
  const inflight = pctx.getInflightGatewayHealth?.() ?? fallbackInflightGateway.get(pctx);
  if (inflight && inflight.key === key) {
    return inflight.promise;
  }
  const promise = gatewayFetch(endpoint, token, "/health", {
    method: "GET",
    timeoutMs: 800,
    fetchImpl: pctx.fetchImpl,
  })
    .then((res) => {
      pctx.setGatewayHealthCache({ ok: res.ok, at: pctx.now() });
      return res.ok;
    })
    .catch(() => {
      pctx.setGatewayHealthCache({ ok: false, at: pctx.now() });
      return false;
    })
    .finally(() => {
      if (pctx.setInflightGatewayHealth) {
        if (pctx.getInflightGatewayHealth?.()?.promise === promise) {
          pctx.setInflightGatewayHealth(null);
        }
      } else if (fallbackInflightGateway.get(pctx)?.promise === promise) {
        fallbackInflightGateway.delete(pctx);
      }
    });
  if (pctx.setInflightGatewayHealth) {
    pctx.setInflightGatewayHealth({ key, promise });
  } else {
    fallbackInflightGateway.set(pctx, { key, promise });
  }
  return promise;
}

export async function probeHostPorts(
  probeTcp: (host: string, port: number, timeoutMs?: number) => Promise<TcpProbeOutcome>,
  ip: string,
  ports: number[],
  timeoutMs = 350
): Promise<{ anyOpen: boolean; stackAlive: boolean; openPorts: Set<number> }> {
  if (!ip || ports.length === 0) {
    return { anyOpen: false, stackAlive: false, openPorts: new Set<number>() };
  }
  const results = await Promise.all(
    ports.map(async (port) => ({ port, outcome: await probeTcp(ip, port, timeoutMs) }))
  );
  const openPorts = new Set<number>();
  let stackAlive = false;
  for (const r of results) {
    if (r.outcome === "open") {
      openPorts.add(r.port);
      stackAlive = true;
    } else if (r.outcome === "refused") {
      stackAlive = true;
    }
  }
  return { anyOpen: openPorts.size > 0, stackAlive, openPorts };
}

export async function evaluateHostRemoteReadiness(
  pctx: StatusProbeContext,
  cfg: MonitorConfig,
  host: HostNode,
  ip: string,
  agentInfo: RemoteHealthInfo,
  openPorts: Set<number>
): Promise<boolean> {
  const provider = effectiveRemoteProvider(cfg, host);
  if (provider === "none") return false;
  if (provider === "touchpad-only") {
    return agentInfo.ok && Boolean(agentInfo.capabilities?.includes("input"));
  }
  if (provider === "ipkvm") {
    const port = host.remote?.port ?? 443;
    if (!ip || !isStreamPortAllowed(port)) return false;
    if (!(await checkGatewayHealth(pctx))) return false;
    return openPorts.has(port) || (await pctx.probeTcp(ip, port, 400)) === "open";
  }
  if (!(await checkGatewayHealth(pctx))) return false;
  const agentVideoReady = Boolean(
    agentInfo.ok && (agentInfo.videoEnabled === true || agentInfo.capabilities?.includes("video"))
  );
  const primaryPort = host.remote?.port ?? defaultRemotePortForProvider(provider);
  const secondaryPort =
    provider === "apollo-webrtc" || provider === "sunshine-webrtc"
      ? 47989
      : provider === "guacd-rdp-vnc"
        ? 5900
        : null;
  let streamPortOpen = false;
  if (ip && isStreamPortAllowed(primaryPort)) {
    if (openPorts.has(primaryPort) || (secondaryPort !== null && openPorts.has(secondaryPort))) {
      streamPortOpen = true;
    } else {
      const probes = [pctx.probeTcp(ip, primaryPort, 350)];
      if (secondaryPort && secondaryPort !== primaryPort && isStreamPortAllowed(secondaryPort)) {
        probes.push(pctx.probeTcp(ip, secondaryPort, 350));
      }
      streamPortOpen = (await Promise.all(probes)).some((o) => o === "open");
    }
  } else if (!ip) {
    // Only trust agentInfo.remoteReady fallback when no IP is available AND input capability didn't set it alone.
    streamPortOpen = agentInfo.remoteReady === true && !agentInfo.capabilities?.includes("input");
  }
  return streamPortOpen || agentVideoReady;
}

function mergeObservedPowerCapabilities(
  baseCaps: HostPowerCapability[],
  observedPowerCaps?: HostPowerCapability[]
): HostPowerCapability[] {
  if (!observedPowerCaps) return baseCaps;
  const allowed = new Set(observedPowerCaps);
  return baseCaps.filter((cap) => !POWER_CAP_SET.has(cap) || allowed.has(cap));
}

export function buildHostBaseStatus(
  nowMs: number,
  cfg: MonitorConfig,
  host: HostNode,
  partial: Partial<HostRuntimeStatus>,
  observedPowerCaps?: HostPowerCapability[]
): HostRuntimeStatus {
  const provider = effectiveRemoteProvider(cfg, host);
  const capabilities = mergeObservedPowerCapabilities(
    effectiveCapabilities(host, provider),
    observedPowerCaps
  );
  return {
    hostId: host.id,
    powerState: "unknown",
    wakeStage: "idle",
    networkReachable: false,
    agentReachable: false,
    remoteReady: false,
    remoteProvider: provider,
    capabilities,
    checkedAt: new Date(nowMs).toISOString(),
    ...partial,
  };
}

export async function probeSingleHostStatus(opts: {
  pctx: StatusProbeContext;
  cfg: MonitorConfig;
  host: HostNode;
  cached?: HostRuntimeStatus;
  bypassCache?: boolean;
  recentSleepUntilMs: number;
  knownRelays?: ReadonlyMap<string, KnownRelayHealth>;
}): Promise<HostRuntimeStatus> {
  const { pctx, cfg, host, cached, bypassCache, recentSleepUntilMs, knownRelays } = opts;
  const targetIp = resolveHostTargetIp(cfg, host);
  const relay = resolveHostRelayEndpoint(cfg, host);

  if (pctx.runtimeMode === "local" && host.role === "primary" && !relay.url) {
    const localPowerCaps: HostPowerCapability[] = pctx.allowLocalPower
      ? ["lock", "sleep", "reboot", "shutdown"]
      : [];
    const remoteReady = await evaluateHostRemoteReadiness(
      pctx,
      cfg,
      host,
      targetIp || "127.0.0.1",
      { ok: true, latencyMs: 0, capabilities: ["input"] },
      new Set()
    );
    return buildHostBaseStatus(
      pctx.now(),
      cfg,
      host,
      {
        powerState: "online",
        networkReachable: true,
        agentReachable: true,
        remoteReady,
        touchpadReady: true,
        latencyMs: 0,
      },
      localPowerCaps
    );
  }

  const knownRelay = relay.url ? knownRelays?.get(relay.url) : undefined;
  // Never pin stale cached.remoteReady/lockScreenActive/openRemotePorts; reuse live authenticated knownRelay only
  const canReuseKnownRelay = Boolean(
    knownRelay && !bypassCache && (!knownRelay.reachable || knownRelay.authVerified !== false)
  );
  const agentPromise: Promise<RemoteHealthInfo> = canReuseKnownRelay
    ? Promise.resolve({
        ok: knownRelay!.reachable,
        latencyMs: knownRelay!.latencyMs ?? 0,
        capabilities: knownRelay!.capabilities,
        powerCapabilities:
          knownRelay!.powerCapabilities !== undefined
            ? knownRelay!.powerCapabilities
            : knownRelay!.reachable && knownRelay!.capabilities && !knownRelay!.capabilities.includes("power")
              ? ([] as HostPowerCapability[])
              : undefined,
        ...(knownRelay!.inputEnabled !== undefined ? { inputEnabled: knownRelay!.inputEnabled } : {}),
        ...(knownRelay!.videoEnabled !== undefined ? { videoEnabled: knownRelay!.videoEnabled } : {}),
        ...(knownRelay!.openRemotePorts !== undefined ? { openRemotePorts: knownRelay!.openRemotePorts } : {}),
        ...(knownRelay!.remoteReady !== undefined ? { remoteReady: knownRelay!.remoteReady } : {}),
        ...(knownRelay!.lockScreenActive !== undefined ? { lockScreenActive: knownRelay!.lockScreenActive } : {}),
        ...(knownRelay!.activeDisplay !== undefined ? { activeDisplay: knownRelay!.activeDisplay } : {}),
      })
    : probeAgentRemoteHealth(pctx.fetchImpl, pctx.now, relay.url, relay.token, 600);

  let knownUnreachableRelayPort: number | null = null;
  if (canReuseKnownRelay && !knownRelay?.reachable && relay.url) {
    try {
      const u = new URL(relay.url);
      const parsedPort = u.port ? Number.parseInt(u.port, 10) : u.protocol === "https:" ? 443 : 80;
      if (Number.isInteger(parsedPort) && parsedPort > 0) knownUnreachableRelayPort = parsedPort;
    } catch {
      // ignore malformed relay URL
    }
  }
  const tcpProbePorts = resolveHostProbePorts(host).filter((p) => p !== knownUnreachableRelayPort);

  const [agentInfo, tcpInfo] = await Promise.all([
    agentPromise,
    canReuseKnownRelay && knownRelay?.reachable
      ? Promise.resolve({ anyOpen: false, stackAlive: true, openPorts: new Set<number>() })
      : probeHostPorts(pctx.probeTcp, targetIp, tcpProbePorts, 300),
  ]);

  const mergedOpenPorts = new Set<number>(tcpInfo.openPorts);
  if (agentInfo.openRemotePorts) {
    for (const p of agentInfo.openRemotePorts) mergedOpenPorts.add(p);
  }
  const networkReachable = agentInfo.ok || tcpInfo.stackAlive;
  const remoteReady = networkReachable
    ? await evaluateHostRemoteReadiness(pctx, cfg, host, targetIp, agentInfo, mergedOpenPorts)
    : false;
  const touchpadReady = Boolean(
    agentInfo.ok &&
      (agentInfo.inputEnabled === true || agentInfo.capabilities?.includes("input"))
  );
  const isSleeping = !agentInfo.ok && !tcpInfo.anyOpen && pctx.now() < recentSleepUntilMs;
  const powerState =
    agentInfo.ok || tcpInfo.anyOpen
      ? "online"
      : isSleeping
        ? "sleeping"
        : targetIp || relay.url
          ? "offline"
          : "unknown";

  return buildHostBaseStatus(
    pctx.now(),
    cfg,
    host,
    {
      powerState,
      wakeStage: "idle",
      networkReachable,
      agentReachable: agentInfo.ok,
      remoteReady,
      touchpadReady,
      ...(agentInfo.openRemotePorts ? { openRemotePorts: agentInfo.openRemotePorts } : {}),
      ...(agentInfo.lockScreenActive !== undefined ? { lockScreenActive: agentInfo.lockScreenActive } : {}),
      ...(agentInfo.activeDisplay ? { detectedDisplay: agentInfo.activeDisplay } : {}),
      ...(agentInfo.ok ? { latencyMs: agentInfo.latencyMs } : {}),
    },
    agentInfo.ok ? agentInfo.powerCapabilities : undefined
  );
}
