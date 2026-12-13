import type { HostNode, MonitorConfig, RemoteProvider } from "../../config";
import { resolveHostRelayEndpoint } from "../../hosts/relay-client";
import {
  DEFAULT_RDP_PORT,
  DEFAULT_VNC_PORT,
  REMOTE_FRAME,
  REMOTE_WS_OPEN,
  type IceServerConfig,
  type RemoteProviderAdapter,
  type RemoteProviderHealth,
  type RemoteProviderOpenParams,
  type RemoteProviderSessionHandle,
  type RemoteSessionCapabilities,
} from "../types";
import {
  attachGatewayWsListeners,
  buildGatewayWsUrl,
  defaultGatewayWsFactory,
  openGatewayWsWithTimeout,
  type GatewaySocketLike,
  type GatewayWsFactory,
} from "./moonlight-session";
import {
  gatewayFetch,
  loadOrInitGatewayToken,
  normalizeCertPin,
  resolveLoopbackGatewayEndpoint,
  resolveValidatedTargetHost,
  validateBinaryInputFrame,
  validateRemoteStreamPort,
  type ResolvedGatewayEndpoint,
} from "./shared";

export interface RdpVncProviderDeps {
  sidecarUrl?: string;
  gatewayToken?: string;
  fetchImpl?: typeof fetch;
  wsFactory?: GatewayWsFactory;
}

function resolveRdpEndpoint(override?: string): ResolvedGatewayEndpoint | null {
  const raw =
    override?.trim() ||
    process.env.PANEDECK_RDP_SIDECAR_URL?.trim() ||
    process.env.PANEDECK_REMOTE_GATEWAY_URL?.trim() ||
    "";
  return resolveLoopbackGatewayEndpoint(raw);
}

function createRdpSessionHandle(opts: {
  remoteSessionId: string;
  provider: RemoteProvider;
  endpoint: ResolvedGatewayEndpoint;
  token: string;
  fetchImpl: typeof fetch;
  ws: GatewaySocketLike | null;
  onSignalMessage?: (msg: Record<string, unknown>) => void;
}): RemoteProviderSessionHandle {
  let closed = false;
  const basePath = `/internal/rdp/sessions/${encodeURIComponent(opts.remoteSessionId)}`;

  const sendViaWsOrHttp = async (
    msg: Record<string, unknown>
  ): Promise<{ ok: boolean; error?: string }> => {
    if (closed) return { ok: false, error: "session_closed" };
    if (opts.ws && opts.ws.readyState === REMOTE_WS_OPEN) {
      try {
        opts.ws.send(JSON.stringify(msg));
        return { ok: true };
      } catch {
        // fall through to HTTP IPC
      }
    }
    const res = await gatewayFetch<{
      ok?: boolean;
      signal?: Record<string, unknown>;
      displayInfo?: Record<string, unknown>;
    }>(opts.endpoint, opts.token, `${basePath}/signal`, {
      method: "POST",
      body: msg,
      fetchImpl: opts.fetchImpl,
    });
    if (res.ok && res.data) {
      if (res.data.signal && typeof res.data.signal === "object") {
        opts.onSignalMessage?.(res.data.signal);
      }
      if (res.data.displayInfo && typeof res.data.displayInfo === "object") {
        opts.onSignalMessage?.({ type: "display_info", ...res.data.displayInfo });
      }
    }
    return res.ok ? { ok: true } : { ok: false, error: res.error ?? "rdp_signal_failed" };
  };

  return {
    provider: opts.provider,
    transport: "wss-webcodecs",
    sendSignal: sendViaWsOrHttp,
    async sendBinary(data: Uint8Array) {
      if (closed) return { ok: false, error: "session_closed" };
      const valid = validateBinaryInputFrame(data);
      if (!valid.ok) return { ok: false, error: valid.error ?? "invalid_input_frame" };
      if (opts.ws && opts.ws.readyState === REMOTE_WS_OPEN) {
        try {
          opts.ws.send(data);
          return { ok: true };
        } catch {
          // fall through to HTTP input endpoint
        }
      }
      const res = await gatewayFetch(opts.endpoint, opts.token, `${basePath}/input`, {
        method: "POST",
        body: { frameB64: Buffer.from(data).toString("base64") },
        timeoutMs: 1_000,
        fetchImpl: opts.fetchImpl,
      });
      return res.ok ? { ok: true } : { ok: false, error: res.error ?? "rdp_input_failed" };
    },
    async enterGraceWindow(graceMs: number) {
      if (closed) return;
      await gatewayFetch(opts.endpoint, opts.token, `${basePath}/grace`, {
        method: "POST",
        body: { graceMs, releaseAll: true },
        timeoutMs: 1_500,
        fetchImpl: opts.fetchImpl,
      });
    },
    async resume(_iceServers: IceServerConfig[]) {
      if (closed) return { ok: false, error: "session_closed" };
      const res = await gatewayFetch(opts.endpoint, opts.token, `${basePath}/resume`, {
        method: "POST",
        body: {},
        timeoutMs: 2_000,
        fetchImpl: opts.fetchImpl,
      });
      return res.ok ? { ok: true } : { ok: false, error: res.error ?? "rdp_resume_failed" };
    },
    async pause() {
      if (closed) return;
      await sendViaWsOrHttp({ type: "stream_pause", releaseAll: true });
    },
    async unpause() {
      if (closed) return;
      await sendViaWsOrHttp({ type: "stream_resume" });
    },
    async releaseAllInput() {
      if (closed) return;
      if (opts.ws && opts.ws.readyState === REMOTE_WS_OPEN) {
        try {
          opts.ws.send(new Uint8Array([REMOTE_FRAME.RELEASE_ALL]));
          return;
        } catch {
          // fall through to HTTP signal
        }
      }
      await sendViaWsOrHttp({ type: "release_all" });
    },
    async close(reason: string) {
      if (closed) return;
      closed = true;
      try {
        opts.ws?.close(1000, reason.slice(0, 64));
      } catch {
        // ignore close errors
      }
      await gatewayFetch(opts.endpoint, opts.token, basePath, {
        method: "DELETE",
        body: { reason },
        timeoutMs: 1_500,
        fetchImpl: opts.fetchImpl,
      });
    },
  };
}

/**
 * Out-of-process loopback sidecar adapter for `guacd-rdp-vnc` (Apache-2.0) and `ironrdp-sidecar` (MIT/Apache-2.0).
 * Runs strictly server-side (no browser WASM execution, no OS passwords stored in config).
 */
function defaultRdpVncPort(provider: string | undefined, hostOs: HostNode["os"]): number {
  if (provider === "ironrdp-sidecar") return DEFAULT_RDP_PORT;
  return hostOs === "macos" ? DEFAULT_VNC_PORT : DEFAULT_RDP_PORT;
}

export function createRdpVncProvider(deps: RdpVncProviderDeps = {}): RemoteProviderAdapter {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const wsFactory = deps.wsFactory ?? defaultGatewayWsFactory;
  const resolveEndpoint = () => resolveRdpEndpoint(deps.sidecarUrl);
  const resolveToken = () => loadOrInitGatewayToken({ token: deps.gatewayToken });

  return {
    providers: ["guacd-rdp-vnc", "ironrdp-sidecar"] as const,

    preflight(host: HostNode, config: MonitorConfig) {
      const endpoint = resolveEndpoint();
      if (!endpoint) {
        return { ok: false as const, status: 503 as const, error: "rdp_sidecar_not_configured" };
      }
      if (endpoint.kind === "unix" && !deps.wsFactory) {
        return { ok: false as const, status: 503 as const, error: "unix_socket_ws_unsupported" };
      }
      const targetHost = resolveValidatedTargetHost(host, config);
      if (!targetHost) {
        return { ok: false as const, status: 400 as const, error: "invalid_target_host_ssrf_blocked" };
      }
      const fallbackPort = defaultRdpVncPort(host.remote?.provider, host.os);
      const port = validateRemoteStreamPort(host.remote?.port, fallbackPort);
      if (port === null) {
        return { ok: false as const, status: 400 as const, error: "blocked_or_invalid_stream_port" };
      }
      return { ok: true as const };
    },

    capabilities(provider, remoteConfig): RemoteSessionCapabilities {
      return {
        video: true,
        audio: provider === "ironrdp-sidecar" ? remoteConfig?.audioEnabled !== false : false,
        virtualDisplay: true,
        dualInputChannels: false,
        wssWebCodecsFallback: true,
        clipboard: true,
        sasCombo: true,
        touchpadOnly: false,
      };
    },

    async probeHealth(host: HostNode, config: MonitorConfig): Promise<RemoteProviderHealth> {
      const provider = host.remote?.provider ?? "guacd-rdp-vnc";
      const targetHost = resolveValidatedTargetHost(host, config);
      if (!targetHost) {
        return { ok: false, provider, ready: false, error: "invalid_or_missing_host_ip" };
      }
      const endpoint = resolveEndpoint();
      if (!endpoint) {
        return {
          ok: false,
          provider,
          ready: false,
          gatewayReachable: false,
          error: "rdp_sidecar_not_configured",
        };
      }
      const res = await gatewayFetch<{ ok?: boolean; ready?: boolean }>(
        endpoint,
        resolveToken(),
        "/internal/rdp/health",
        { method: "GET", timeoutMs: 1_200, fetchImpl }
      );
      return res.ok
        ? { ok: true, provider, ready: res.data?.ready !== false, gatewayReachable: true }
        : {
            ok: false,
            provider,
            ready: false,
            gatewayReachable: false,
            error: res.error ?? "rdp_sidecar_unreachable",
          };
    },

    async openSession(params: RemoteProviderOpenParams) {
      const endpoint = resolveEndpoint();
      if (!endpoint) {
        return { ok: false as const, error: "rdp_sidecar_not_configured" };
      }
      if (endpoint.kind === "unix" && !deps.wsFactory) {
        return {
          ok: false as const,
          error: "unix_socket_ws_unsupported",
          detail: "Loopback HTTP sidecar URL (http://127.0.0.1:<port>) is required for bidirectional video/signaling",
        };
      }
      const targetHost = resolveValidatedTargetHost(params.host, params.config);
      if (!targetHost) {
        return { ok: false as const, error: "invalid_target_host_ssrf_blocked" };
      }
      const fallbackPort = defaultRdpVncPort(params.provider, params.host.os);
      const port = validateRemoteStreamPort(params.remoteConfig.port, fallbackPort);
      if (port === null) {
        return { ok: false as const, error: "blocked_or_invalid_stream_port" };
      }

      const token = resolveToken();
      const certPin = normalizeCertPin(params.remoteConfig.certFingerprintSha256);
      const relay = resolveHostRelayEndpoint(params.config, params.host);
      const res = await gatewayFetch<{
        ok?: boolean;
        wsPath?: string;
        displayInfo?: Record<string, unknown>;
      }>(
        endpoint,
        token,
        "/internal/rdp/sessions",
        {
          method: "POST",
          body: {
            remoteSessionId: params.remoteSessionId,
            provider: params.provider,
            protocol:
              params.provider === "ironrdp-sidecar"
                ? "rdp"
                : params.host.os === "macos" || port === DEFAULT_VNC_PORT
                  ? "vnc"
                  : "rdp",
            targetHost,
            port,
            hostOs: params.host.os,
            ...(relay.url ? { agentUrl: relay.url, ...(relay.token ? { agentToken: relay.token } : {}) } : {}),
            ...(certPin ? { certFingerprintSha256: certPin } : {}),
            ...(params.viewport ? { viewport: params.viewport } : {}),
            audioEnabled: params.remoteConfig.audioEnabled !== false,
          },
          timeoutMs: 3_500,
          fetchImpl,
        }
      );
      if (!res.ok) {
        return { ok: false as const, error: res.error ?? "rdp_session_create_failed" };
      }

      const sessionBase = `/internal/rdp/sessions/${encodeURIComponent(params.remoteSessionId)}`;
      const wsPath =
        typeof res.data?.wsPath === "string" && res.data.wsPath.trim()
          ? res.data.wsPath.trim()
          : `${sessionBase}/signal`;
      const wsUrl = buildGatewayWsUrl(endpoint, wsPath, Boolean(deps.wsFactory));
      if (!wsUrl) {
        await gatewayFetch(endpoint, token, sessionBase, {
          method: "DELETE",
          body: { reason: "ws_url_unavailable" },
          timeoutMs: 1_500,
          fetchImpl,
        });
        return { ok: false as const, error: "rdp_ws_url_unavailable" };
      }
      const wsRes = await openGatewayWsWithTimeout({
        wsFactory,
        url: wsUrl,
        headers: token ? { "X-Gateway-Token": token } : {},
        timeoutMs: 2_500,
        errorPrefix: "rdp_ws",
      });
      if (!wsRes.ok) {
        await gatewayFetch(endpoint, token, sessionBase, {
          method: "DELETE",
          body: { reason: "ws_connect_failed" },
          timeoutMs: 1_500,
          fetchImpl,
        });
        return { ok: false as const, error: wsRes.error };
      }
      attachGatewayWsListeners(wsRes.ws, params);

      if (res.data?.displayInfo) {
        params.onSignalMessage({ type: "display_info", ...res.data.displayInfo });
      }
      return {
        ok: true as const,
        handle: createRdpSessionHandle({
          remoteSessionId: params.remoteSessionId,
          provider: params.provider,
          endpoint,
          token,
          fetchImpl,
          ws: wsRes.ws,
          onSignalMessage: params.onSignalMessage,
        }),
      };
    },

    async onSessionRevoked(remoteSessionId: string, reason: string) {
      const endpoint = resolveEndpoint();
      if (!endpoint) return;
      await gatewayFetch(
        endpoint,
        resolveToken(),
        `/internal/rdp/sessions/${encodeURIComponent(remoteSessionId)}`,
        { method: "DELETE", body: { reason }, timeoutMs: 1_500, fetchImpl }
      );
    },

    async killAllSessions(reason: string) {
      const endpoint = resolveEndpoint();
      if (!endpoint) return;
      await gatewayFetch(endpoint, resolveToken(), "/internal/rdp/sessions", {
        method: "DELETE",
        body: { reason },
        timeoutMs: 1_500,
        fetchImpl,
      });
    },
  };
}
