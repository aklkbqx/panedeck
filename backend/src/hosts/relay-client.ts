import {
  BLOCKED_WAKE_PROBE_PORTS,
  isAllowedPrivatePeerIpv4,
  normalizeAllowedWolRelayUrl,
  sanitizeBroadcastIp,
  sanitizeHostIp,
  sanitizeMacAddress,
  type HostNode,
  type HostPowerCapability,
  type MonitorConfig,
  type RemoteProvider,
} from "../config";
import { normalizeAllowedHostRelayUrl } from "../config-sanitize-hosts";
import type { DdcRunner, DiscoveredPeer } from "../ddc";
import { readHostRemoteSecret } from "../remote/providers/shared";
import { resolveEffectivePrimaryRelay } from "../remote-primary";
import {
  deriveSubnet24Broadcast,
  isContainerIsolatedBridge,
  parseArpOutputForIp,
  type TcpProbeOutcome,
} from "./network-probes";

export type WolDispatchVia =
  | "primary-relay"
  | "peer-relay"
  | "wol-sidecar"
  | "panedeck-hw"
  | "hub-udp"
  | "none";

export interface RemoteHealthInfo {
  ok: boolean;
  latencyMs: number;
  capabilities?: string[];
  powerCapabilities?: HostPowerCapability[];
  inputEnabled?: boolean;
  openRemotePorts?: number[];
  remoteReady?: boolean;
  lockScreenActive?: boolean | null;
  activeDisplay?: { width: number; height: number; aspectRatio: string };
  macAddresses?: Array<{ iface?: string; ip?: string; mac?: string; broadcast?: string }>;
}

export interface DetectMacResult {
  ok: boolean;
  mac?: string;
  ip?: string;
  broadcastIp?: string;
  interface?: string;
  source: "agent-health" | "arp-table" | "mdns" | "none";
  rateLimited?: boolean;
  retryAfterSec?: number;
  error?: string;
}

export interface StrictFetchResult {
  ok: boolean;
  status: number;
  durationMs: number;
  data?: Record<string, unknown>;
  error?: string;
}

export const DEFAULT_POWER_CAPS: HostPowerCapability[] = ["wol", "lock", "sleep", "reboot", "shutdown"];

export function defaultRemotePortForProvider(provider: RemoteProvider): number | null {
  if (provider === "apollo-webrtc" || provider === "sunshine-webrtc") return 47984;
  if (provider === "guacd-rdp-vnc" || provider === "ironrdp-sidecar") return 3389;
  return null;
}

export function resolveHostRelayEndpoint(
  cfg: MonitorConfig,
  host: HostNode
): { url: string | null; token: string } {
  if (host.role === "primary") {
    const prim = resolveEffectivePrimaryRelay(cfg);
    const primUrl = prim.enabled ? normalizeAllowedHostRelayUrl(prim.url) : null;
    const url = normalizeAllowedHostRelayUrl(host.peerUrl || (prim.enabled ? prim.url : ""));
    if (!url) return { url: null, token: "" };
    // Only attach shared primaryRelay token when target origin matches configured primaryRelay origin
    const token =
      primUrl && url === primUrl
        ? prim.token?.trim() ?? ""
        : readHostRemoteSecret("agent", host.id);
    return { url, token };
  }
  const peerBaseUrl = cfg.peerRelay.enabled
    ? normalizeAllowedHostRelayUrl(cfg.peerRelay.windowsUrl)
    : null;
  const url = normalizeAllowedHostRelayUrl(
    host.peerUrl || (cfg.peerRelay.enabled ? cfg.peerRelay.windowsUrl : "")
  );
  if (!url) return { url: null, token: "" };
  // Only attach shared peerRelay token when target origin matches configured peerRelay origin
  const token =
    peerBaseUrl && url === peerBaseUrl
      ? cfg.peerRelay.token?.trim() ?? ""
      : readHostRemoteSecret("agent", host.id);
  return { url, token };
}

export function resolveHostTargetIp(cfg: MonitorConfig, host: HostNode): string {
  if (host.ip) {
    const clean = sanitizeHostIp(host.ip);
    if (clean) return clean;
  }
  const relay = resolveHostRelayEndpoint(cfg, host);
  if (relay.url) {
    try {
      const h = sanitizeHostIp(new URL(relay.url).hostname);
      if (h) return h;
    } catch {
      // ignore invalid URL
    }
  }
  if (host.role === "peer") {
    const fromSplit = sanitizeHostIp(cfg.split.windowsHost) || sanitizeHostIp(cfg.audio.windowsHost);
    if (fromSplit) return fromSplit;
  }
  return "";
}

export function effectiveRemoteProvider(cfg: MonitorConfig, host: HostNode): RemoteProvider {
  if (host.remote) return host.remote.enabled ? host.remote.provider : "none";
  return cfg.modules.remote ? cfg.modules.remoteProvider : "none";
}

export function effectiveCapabilities(host: HostNode, remoteProvider: RemoteProvider): HostPowerCapability[] {
  const base = host.powerCapabilities ? [...host.powerCapabilities] : [...DEFAULT_POWER_CAPS];
  if (!host.powerCapabilities) {
    if (host.wolMac && !base.includes("wol")) base.push("wol");
    if (!host.wolMac) {
      const idx = base.indexOf("wol");
      if (idx >= 0) base.splice(idx, 1);
    }
  }
  if (remoteProvider !== "none" && !base.includes("remote")) base.push("remote");
  if (remoteProvider === "touchpad-only" && !base.includes("touchpad")) base.push("touchpad");
  return base;
}

/** Outbound JSON fetch enforcing `redirect: "error"` to block SSRF redirect pivots. */
export async function fetchJsonStrict(
  fetchImpl: typeof fetch,
  now: () => number,
  url: string,
  opts: {
    method?: "GET" | "POST";
    token?: string;
    body?: unknown;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {}
): Promise<StrictFetchResult> {
  const t0 = now();
  const timeoutMs = Math.max(50, opts.timeoutMs ?? 1500);
  if (opts.signal?.aborted) {
    return { ok: false, status: 0, durationMs: 0, error: "aborted" };
  }
  const headers: Record<string, string> = {};
  if (opts.token?.trim()) headers["X-Relay-Token"] = opts.token.trim();
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  let timer: ReturnType<typeof setTimeout> | null = null;
  const ctrl = new AbortController();
  const onParentAbort = () => ctrl.abort();
  opts.signal?.addEventListener("abort", onParentAbort, { once: true });
  try {
    const fetchPromise = fetchImpl(url, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      redirect: "error",
      signal: ctrl.signal,
    });
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        ctrl.abort();
        resolve(null);
      }, timeoutMs);
    });
    const res = await Promise.race([fetchPromise, timeoutPromise]);
    if (!res) {
      void fetchPromise.catch(() => undefined);
      return { ok: false, status: 0, durationMs: Math.max(0, now() - t0), error: "fetch_timeout" };
    }
    const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const ok = res.ok && parsed?.ok !== false;
    return {
      ok,
      status: res.status,
      durationMs: Math.max(0, now() - t0),
      data: parsed ?? undefined,
      error: ok ? undefined : typeof parsed?.error === "string" ? parsed.error : `http_${res.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      durationMs: Math.max(0, now() - t0),
      error: err instanceof Error ? err.message : "fetch_failed",
    };
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onParentAbort);
  }
}

/** Queries authenticated `GET /remote/health` first (per `#13` ruling #1), falling back to minimal `/health`. */
export async function probeAgentRemoteHealth(
  fetchImpl: typeof fetch,
  now: () => number,
  relayUrl: string | null,
  token: string,
  timeoutMs = 600
): Promise<RemoteHealthInfo> {
  if (!relayUrl) return { ok: false, latencyMs: 0 };
  const authRes = await fetchJsonStrict(fetchImpl, now, `${relayUrl}/remote/health`, {
    method: "GET",
    token,
    timeoutMs,
  });
  if (authRes.ok && authRes.data) {
    const d = authRes.data;
    const disp = d.activeDisplay as Record<string, unknown> | undefined;
    const capabilities = Array.isArray(d.capabilities)
      ? d.capabilities.filter((c): c is string => typeof c === "string")
      : undefined;
    const powerCapabilities = Array.isArray(d.powerCapabilities)
      ? d.powerCapabilities.filter((c): c is HostPowerCapability => typeof c === "string")
      : capabilities && !capabilities.includes("power")
        ? ([] as HostPowerCapability[])
        : undefined;
    const openRemotePorts = Array.isArray(d.openRemotePorts)
      ? d.openRemotePorts
          .map((p) => Number(p))
          .filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535)
      : undefined;
    return {
      ok: true,
      latencyMs: authRes.durationMs,
      capabilities,
      powerCapabilities,
      ...(typeof d.inputEnabled === "boolean" ? { inputEnabled: d.inputEnabled } : {}),
      ...(openRemotePorts ? { openRemotePorts } : {}),
      remoteReady: typeof d.remoteReady === "boolean" ? d.remoteReady : undefined,
      lockScreenActive:
        typeof d.lockScreenActive === "boolean" || d.lockScreenActive === null ? d.lockScreenActive : undefined,
      activeDisplay:
        disp && typeof disp.width === "number" && typeof disp.height === "number"
          ? {
              width: disp.width,
              height: disp.height,
              aspectRatio: typeof disp.aspectRatio === "string" ? disp.aspectRatio : "16:9",
            }
          : undefined,
      macAddresses: Array.isArray(d.macAddresses) ? (d.macAddresses as RemoteHealthInfo["macAddresses"]) : undefined,
    };
  }
  if (authRes.status === 404 || authRes.status === 501) {
    const basic = await fetchJsonStrict(fetchImpl, now, `${relayUrl}/health`, {
      method: "GET",
      token,
      timeoutMs,
    });
    if (basic.ok) {
      const capabilities = Array.isArray(basic.data?.capabilities)
        ? basic.data.capabilities.filter((c): c is string => typeof c === "string")
        : undefined;
      return {
        ok: true,
        latencyMs: basic.durationMs,
        capabilities,
        ...(capabilities && !capabilities.includes("power")
          ? { powerCapabilities: [] as HostPowerCapability[] }
          : {}),
      };
    }
  }
  return { ok: false, latencyMs: authRes.durationMs };
}

async function raceWolRelayCandidates(
  candidates: Array<{ via: "primary-relay" | "peer-relay"; url: string; token: string }>,
  payload: { mac: string; broadcast: string; port: 7 | 9; burst: number },
  fetchImpl: typeof fetch,
  now: () => number
): Promise<{ ok: true; via: "primary-relay" | "peer-relay"; targets: string[] } | null> {
  if (candidates.length === 0) return null;
  const raceCtrl = new AbortController();
  try {
    return await Promise.any(
      candidates.map(async (cand) => {
        const res = await fetchJsonStrict(fetchImpl, now, `${cand.url}/wol`, {
          method: "POST",
          token: cand.token,
          body: payload,
          timeoutMs: 1500,
          signal: raceCtrl.signal,
        });
        if (!res.ok) throw new Error(res.error ?? "wol_relay_failed");
        raceCtrl.abort();
        return { ok: true as const, via: cand.via, targets: [payload.broadcast] };
      })
    );
  } catch {
    // All candidate relays failed or timed out; caller falls through to Tier-2/Tier-3.
    return null;
  }
}

/** Executes the 3-tier WoL dispatch chain: (1) awake LAN relay -> (2) LAN WoL micro-relay -> (3) local hw/UDP. */
export async function dispatchThreeTierWol(deps: {
  cfg: MonitorConfig;
  host: HostNode;
  port?: 7 | 9;
  burst?: number;
  runtimeMode: "local" | "hub";
  ddc?: DdcRunner;
  fetchImpl: typeof fetch;
  now: () => number;
  knownOfflineHostIds?: ReadonlySet<string>;
  isContainerIsolated?: () => boolean;
  getWolRelayConfig: () => { url: string; token: string };
  sendUdpWol: (
    mac: string,
    targets: string[],
    port: 7 | 9,
    burst: number
  ) => Promise<{ ok: boolean; targets?: string[]; error?: string }>;
}): Promise<{ ok: boolean; via: WolDispatchVia; targets?: string[]; error?: string }> {
  const { cfg, host, runtimeMode, ddc, fetchImpl, now, knownOfflineHostIds, getWolRelayConfig, sendUdpWol } = deps;
  const mac = sanitizeMacAddress(host.wolMac);
  if (!mac) return { ok: false, via: "none", error: "wol_mac_not_configured" };
  const broadcast = sanitizeBroadcastIp(host.broadcastIp) || "255.255.255.255";
  const port: 7 | 9 = deps.port ?? (host.wolPort === 7 ? 7 : 9);
  const burst = Math.max(1, Math.min(5, deps.burst ?? 3));
  const payload = { mac, broadcast, port, burst };

  // Tier 1: Awake LAN Peer / Primary Relay (try explicit pin first, then race non-offline relays in parallel)
  const seenUrls = new Set<string>();
  if (host.wolRelayHostId && host.wolRelayHostId !== "auto") {
    const explicit = cfg.hosts.find((h) => h.id === host.wolRelayHostId && h.id !== host.id);
    if (explicit) {
      const ep = resolveHostRelayEndpoint(cfg, explicit);
      if (ep.url) {
        seenUrls.add(ep.url);
        const res = await fetchJsonStrict(fetchImpl, now, `${ep.url}/wol`, {
          method: "POST",
          token: ep.token,
          body: payload,
          timeoutMs: 1500,
        });
        if (res.ok) {
          return {
            ok: true,
            via: explicit.role === "primary" ? "primary-relay" : "peer-relay",
            targets: [broadcast],
          };
        }
      }
    }
  }
  const relayCandidates: Array<{ via: "primary-relay" | "peer-relay"; url: string; token: string }> = [];
  for (const other of cfg.hosts) {
    if (other.id === host.id || knownOfflineHostIds?.has(other.id)) continue;
    const ep = resolveHostRelayEndpoint(cfg, other);
    if (!ep.url || seenUrls.has(ep.url)) continue;
    seenUrls.add(ep.url);
    relayCandidates.push({
      via: other.role === "primary" ? "primary-relay" : "peer-relay",
      url: ep.url,
      token: ep.token,
    });
  }
  const tier1Hit = await raceWolRelayCandidates(relayCandidates, payload, fetchImpl, now);
  if (tier1Hit) return tier1Hit;

  // Tier 2: Dedicated 24/7 LAN WoL Micro-Relay (RFC1918 / 100.64/10 only)
  const sidecar = getWolRelayConfig();
  const safeSidecarUrl = normalizeAllowedWolRelayUrl(sidecar.url);
  if (safeSidecarUrl) {
    const res = await fetchJsonStrict(fetchImpl, now, `${safeSidecarUrl}/wol`, {
      method: "POST",
      token: sidecar.token,
      body: { mac, broadcast, port, burst },
      timeoutMs: 1500,
    });
    if (res.ok) return { ok: true, via: "wol-sidecar", targets: [broadcast] };
  }

  // Tier 3: Local native worker or direct Hub UDP staggered burst
  if (ddc && runtimeMode === "local") {
    const explicitBroadcast = sanitizeBroadcastIp(host.broadcastIp);
    const wolArgs = explicitBroadcast
      ? port !== 9
        ? ["wol", mac, explicitBroadcast, String(port)]
        : ["wol", mac, explicitBroadcast]
      : port !== 9
        ? ["wol", mac, "255.255.255.255", String(port)]
        : ["wol", mac];
    const hwRes = await ddc.run(wolArgs);
    if (hwRes.ok) return { ok: true, via: "panedeck-hw", targets: [broadcast] };
  }
  if (runtimeMode === "hub") {
    const isolated = deps.isContainerIsolated ? deps.isContainerIsolated() : isContainerIsolatedBridge();
    if (isolated) {
      return {
        ok: false,
        via: "none",
        error: "wol_no_lan_relay_in_container",
      };
    }
  }
  const udp = await sendUdpWol(mac, host.broadcastIp ? [host.broadcastIp] : [], port, burst);
  return {
    ok: udp.ok,
    via: udp.ok ? "hub-udp" : "none",
    targets: udp.targets,
    ...(udp.error ? { error: udp.error } : {}),
  };
}

/** Detects a private LAN host's MAC via authenticated `/remote/health` -> OS ARP table -> mDNS. */
export async function runDetectHostMac(deps: {
  cfg: MonitorConfig;
  input: { hostId?: string; host?: string; peerUrl?: string };
  fetchImpl: typeof fetch;
  now: () => number;
  probeTcp: (host: string, port: number, timeoutMs?: number) => Promise<TcpProbeOutcome>;
  execArp: (cmd: string[], timeoutMs?: number) => Promise<{ code: number; stdout: string; stderr: string }>;
  discoverPeers?: (timeoutMs?: number) => Promise<DiscoveredPeer[]>;
}): Promise<DetectMacResult> {
  const { cfg, input, fetchImpl, now, probeTcp, execArp, discoverPeers } = deps;
  const configuredHost = input.hostId ? cfg.hosts.find((h) => h.id === input.hostId) : undefined;
  let targetIp = "";
  let relayUrl: string | null = null;
  let relayToken = "";

  const overridePeerUrl = input.peerUrl?.trim() ?? "";
  const overrideHost = input.host?.trim() ?? "";
  const savedEp = configuredHost ? resolveHostRelayEndpoint(cfg, configuredHost) : { url: null, token: "" };

  if (overridePeerUrl) {
    const safeUrl = normalizeAllowedWolRelayUrl(overridePeerUrl);
    if (!safeUrl) return { ok: false, source: "none", error: "invalid_private_lan_target" };
    relayUrl = safeUrl;
    targetIp = new URL(safeUrl).hostname;
    // Only reuse configured host token if exact origin matches (zero token leak to edited URL)
    if (savedEp.url && savedEp.url === safeUrl) relayToken = savedEp.token;
  } else if (overrideHost) {
    if (!isAllowedPrivatePeerIpv4(overrideHost)) {
      return { ok: false, source: "none", error: "invalid_private_lan_target" };
    }
    targetIp = overrideHost;
    if (savedEp.url) {
      try {
        if (new URL(savedEp.url).hostname === targetIp) {
          relayUrl = savedEp.url;
          relayToken = savedEp.token;
        }
      } catch {
        // ignore invalid saved URL
      }
    }
  } else if (configuredHost) {
    targetIp = resolveHostTargetIp(cfg, configuredHost);
    relayUrl = savedEp.url;
    relayToken = savedEp.token;
  }

  if (!targetIp || !isAllowedPrivatePeerIpv4(targetIp)) {
    return { ok: false, source: "none", error: "invalid_private_lan_target" };
  }

  if (relayUrl) {
    const info = await probeAgentRemoteHealth(fetchImpl, now, relayUrl, relayToken, 1500);
    if (info.ok && info.macAddresses?.length) {
      const matched =
        info.macAddresses.find((n) => n.ip === targetIp && sanitizeMacAddress(n.mac)) ??
        info.macAddresses.find((n) => sanitizeMacAddress(n.mac));
      const mac = sanitizeMacAddress(matched?.mac);
      if (mac) {
        const bcast = sanitizeBroadcastIp(matched?.broadcast) || deriveSubnet24Broadcast(targetIp) || undefined;
        return {
          ok: true,
          mac,
          ip: targetIp,
          ...(bcast ? { broadcastIp: bcast } : {}),
          ...(matched?.iface ? { interface: matched.iface } : {}),
          source: "agent-health",
        };
      }
    }
  }

  await probeTcp(targetIp, 3850, 150);
  const arpCmd =
    process.platform === "linux"
      ? ["ip", "-4", "neigh", "show", targetIp]
      : process.platform === "win32"
        ? ["arp", "-a", targetIp]
        : ["arp", "-n", targetIp];
  const arpRes = await execArp(arpCmd, 2000);
  if (arpRes.stdout) {
    const mac = parseArpOutputForIp(arpRes.stdout, targetIp);
    if (mac) {
      const bcast = deriveSubnet24Broadcast(targetIp) || undefined;
      return { ok: true, mac, ip: targetIp, ...(bcast ? { broadcastIp: bcast } : {}), source: "arp-table" };
    }
  }

  if (discoverPeers) {
    const peers = await discoverPeers(600).catch(() => []);
    const hit = peers.find((p) => p.host === targetIp && sanitizeMacAddress(p.mac));
    const mac = sanitizeMacAddress(hit?.mac);
    if (mac) {
      const bcast = sanitizeBroadcastIp(hit?.broadcastIp) || deriveSubnet24Broadcast(targetIp) || undefined;
      return { ok: true, mac, ip: targetIp, ...(bcast ? { broadcastIp: bcast } : {}), source: "mdns" };
    }
  }

  return { ok: false, ip: targetIp, source: "none", error: "mac_not_found" };
}

export function isStreamPortAllowed(port: number | null | undefined): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535 && !BLOCKED_WAKE_PROBE_PORTS.has(port);
}
