import type { HostNode, MonitorConfig } from "../../config";
import { resolveHostRelayEndpoint } from "../../hosts/relay-client";
import {
  DEFAULT_MOONLIGHT_PORT,
  DEFAULT_REMOTE_BITRATE_KBPS,
  DEFAULT_REMOTE_MAX_FPS,
  REMOTE_HANDOVER_GRACE_MS,
  WSS_FALLBACK_MAX_BUFFERED_BYTES,
  type RemoteProviderAdapter,
  type RemoteProviderHealth,
  type RemoteProviderOpenParams,
  type RemoteSessionCapabilities,
  type RemoteTransportKind,
} from "../types";
import {
  attachGatewayWsListeners,
  buildGatewayWsUrl,
  createGatewaySessionHandle,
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
  resolveMediaGatewayNetworkConfig,
  resolveValidatedTargetHost,
  validateRemoteStreamPort,
} from "./shared";

export type { GatewaySocketLike, GatewayWsFactory };

export interface MoonlightGatewayAdapterDeps {
  gatewayUrl?: string;
  gatewayToken?: string;
  fetchImpl?: typeof fetch;
  wsFactory?: GatewayWsFactory;
}

/**
 * Out-of-process Rust WebRTC/WebCodecs Gateway adapter for `apollo-webrtc` and `sunshine-webrtc`.
 * Talks strictly to loopback/Unix-socket `PANEDECK_REMOTE_GATEWAY_URL` (MIT license boundary preserved).
 */
export function createMoonlightWebRtcProvider(
  deps: MoonlightGatewayAdapterDeps = {}
): RemoteProviderAdapter {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const wsFactory = deps.wsFactory ?? defaultGatewayWsFactory;
  const resolveEndpoint = () => resolveLoopbackGatewayEndpoint(deps.gatewayUrl);
  const resolveToken = () => loadOrInitGatewayToken({ token: deps.gatewayToken });

  return {
    providers: ["apollo-webrtc", "sunshine-webrtc"] as const,

    preflight(host: HostNode, config: MonitorConfig) {
      const endpoint = resolveEndpoint();
      if (!endpoint) {
        return { ok: false as const, status: 503 as const, error: "remote_gateway_not_configured" };
      }
      if (endpoint.kind === "unix" && !deps.wsFactory) {
        return { ok: false as const, status: 503 as const, error: "unix_socket_ws_unsupported" };
      }
      const targetHost = resolveValidatedTargetHost(host, config);
      if (!targetHost) {
        return { ok: false as const, status: 400 as const, error: "invalid_target_host_ssrf_blocked" };
      }
      const streamPort = validateRemoteStreamPort(host.remote?.port, DEFAULT_MOONLIGHT_PORT);
      if (streamPort === null) {
        return { ok: false as const, status: 400 as const, error: "blocked_or_invalid_stream_port" };
      }
      return { ok: true as const };
    },

    capabilities(provider, remoteConfig): RemoteSessionCapabilities {
      return {
        video: true,
        audio: remoteConfig?.audioEnabled !== false,
        virtualDisplay:
          provider === "apollo-webrtc"
            ? remoteConfig?.virtualDisplay !== false
            : Boolean(remoteConfig?.virtualDisplay),
        dualInputChannels: true,
        wssWebCodecsFallback: true,
        clipboard: true,
        sasCombo: provider === "apollo-webrtc",
        touchpadOnly: false,
      };
    },

    async probeHealth(host: HostNode, config: MonitorConfig): Promise<RemoteProviderHealth> {
      const provider = host.remote?.provider ?? "apollo-webrtc";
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
          error: "remote_gateway_not_configured",
        };
      }
      const res = await gatewayFetch<{
        ok?: boolean;
        ready?: boolean;
        version?: string;
      }>(endpoint, resolveToken(), "/health", {
        method: "GET",
        timeoutMs: 1_200,
        fetchImpl,
      });
      if (!res.ok) {
        return {
          ok: false,
          provider,
          ready: false,
          gatewayReachable: false,
          error: res.error ?? "gateway_unreachable",
        };
      }
      return {
        ok: true,
        provider,
        ready: res.data?.ready !== false,
        gatewayReachable: true,
        detail: res.data?.version ? `gateway:${res.data.version}` : "gateway_ready",
      };
    },

    async openSession(params: RemoteProviderOpenParams) {
      const endpoint = resolveEndpoint();
      if (!endpoint) {
        return { ok: false as const, error: "remote_gateway_not_configured" };
      }
      if (endpoint.kind === "unix" && !deps.wsFactory) {
        return {
          ok: false as const,
          error: "unix_socket_ws_unsupported",
          detail: "Loopback HTTP gateway URL (http://127.0.0.1:<port>) is required for WebSocket signaling and media",
        };
      }
      const targetHost = resolveValidatedTargetHost(params.host, params.config);
      if (!targetHost) {
        return { ok: false as const, error: "invalid_target_host_ssrf_blocked" };
      }
      const streamPort = validateRemoteStreamPort(params.remoteConfig.port, DEFAULT_MOONLIGHT_PORT);
      if (streamPort === null) {
        return { ok: false as const, error: "blocked_or_invalid_stream_port" };
      }

      const token = resolveToken();
      const netCfg = resolveMediaGatewayNetworkConfig();
      const certPin = normalizeCertPin(params.remoteConfig.certFingerprintSha256);
      const relay = resolveHostRelayEndpoint(params.config, params.host);

      const createRes = await gatewayFetch<{
        ok?: boolean;
        wsPath?: string;
        transport?: string;
        initialSignal?: Record<string, unknown>;
      }>(endpoint, token, "/internal/sessions", {
        method: "POST",
        body: {
          remoteSessionId: params.remoteSessionId,
          provider: params.provider,
          targetHost,
          streamPort,
          hostOs: params.host.os,
          ...(relay.url ? { agentUrl: relay.url, ...(relay.token ? { agentToken: relay.token } : {}) } : {}),
          ...(certPin ? { certFingerprintSha256: certPin } : {}),
          virtualDisplay:
            params.provider === "apollo-webrtc"
              ? params.remoteConfig.virtualDisplay !== false
              : Boolean(params.remoteConfig.virtualDisplay),
          preferredCodec: params.preferredCodec ?? params.remoteConfig.preferredCodec ?? "auto",
          maxBitrateKbps: params.remoteConfig.maxBitrateKbps ?? DEFAULT_REMOTE_BITRATE_KBPS,
          maxFps: params.remoteConfig.maxFps ?? DEFAULT_REMOTE_MAX_FPS,
          audioEnabled: params.remoteConfig.audioEnabled !== false,
          ...(params.viewport ? { viewport: params.viewport } : {}),
          iceServers: params.iceServers,
          graceWindowMs: REMOTE_HANDOVER_GRACE_MS,
          wssFallbackMaxBufferedBytes: WSS_FALLBACK_MAX_BUFFERED_BYTES,
          mediaNetwork: netCfg,
        },
        timeoutMs: 4_000,
        fetchImpl,
      });

      if (!createRes.ok) {
        return {
          ok: false as const,
          error: createRes.error ?? "gateway_session_create_failed",
        };
      }

      const wsPath =
        typeof createRes.data?.wsPath === "string" && createRes.data.wsPath.trim()
          ? createRes.data.wsPath.trim()
          : `/internal/sessions/${encodeURIComponent(params.remoteSessionId)}/signal`;
      const wsUrl = buildGatewayWsUrl(endpoint, wsPath, Boolean(deps.wsFactory));
      if (!wsUrl) {
        await gatewayFetch(
          endpoint,
          token,
          `/internal/sessions/${encodeURIComponent(params.remoteSessionId)}`,
          { method: "DELETE", body: { reason: "ws_url_unavailable" }, timeoutMs: 1_500, fetchImpl }
        );
        return { ok: false as const, error: "gateway_ws_url_unavailable" };
      }

      const wsRes = await openGatewayWsWithTimeout({
        wsFactory,
        url: wsUrl,
        headers: token ? { "X-Gateway-Token": token } : {},
        timeoutMs: 2_500,
        errorPrefix: "gateway_ws",
      });
      if (!wsRes.ok) {
        await gatewayFetch(
          endpoint,
          token,
          `/internal/sessions/${encodeURIComponent(params.remoteSessionId)}`,
          { method: "DELETE", body: { reason: "ws_connect_failed" }, timeoutMs: 1_500, fetchImpl }
        );
        return { ok: false as const, error: wsRes.error };
      }
      const ws = wsRes.ws;
      attachGatewayWsListeners(ws, params);

      if (createRes.data?.initialSignal && typeof createRes.data.initialSignal === "object") {
        params.onSignalMessage(createRes.data.initialSignal);
      }

      const initialTransport: RemoteTransportKind =
        createRes.data?.transport === "wss-webcodecs" || createRes.data?.transport === "webrtc-turn"
          ? createRes.data.transport
          : "webrtc-direct";

      return {
        ok: true as const,
        handle: createGatewaySessionHandle({
          remoteSessionId: params.remoteSessionId,
          provider: params.provider,
          endpoint,
          token,
          fetchImpl,
          ws,
          initialTransport,
          onTransportChanged: params.onTransportChanged,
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
        `/internal/sessions/${encodeURIComponent(remoteSessionId)}`,
        {
          method: "DELETE",
          body: { reason },
          timeoutMs: 1_500,
          fetchImpl,
        }
      );
    },

    async killAllSessions(reason: string) {
      const endpoint = resolveEndpoint();
      if (!endpoint) return;
      await gatewayFetch(endpoint, resolveToken(), "/internal/sessions", {
        method: "DELETE",
        body: { reason },
        timeoutMs: 1_500,
        fetchImpl,
      });
    },
  };
}
