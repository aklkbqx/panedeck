import type { HostNode, MonitorConfig } from "../../config";
import {
  DEFAULT_IPKVM_PORT,
  REMOTE_FRAME,
  REMOTE_WS_OPEN,
  type IceServerConfig,
  type RemoteProviderAdapter,
  type RemoteProviderHealth,
  type RemoteProviderOpenParams,
  type RemoteProviderSessionHandle,
  type RemoteSessionCapabilities,
  type RemoteTransportKind,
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
  readHostRemoteSecret,
  resolveLoopbackGatewayEndpoint,
  resolveValidatedTargetHost,
  validateBinaryInputFrame,
  validateRemoteStreamPort,
  type ResolvedGatewayEndpoint,
} from "./shared";

export interface IpKvmProviderDeps {
  gatewayUrl?: string;
  gatewayToken?: string;
  fetchImpl?: typeof fetch;
  wsFactory?: GatewayWsFactory;
}

function createIpKvmSessionHandle(opts: {
  remoteSessionId: string;
  endpoint: ResolvedGatewayEndpoint;
  token: string;
  fetchImpl: typeof fetch;
  ws: GatewaySocketLike | null;
  onTransportChanged?: (transport: RemoteTransportKind) => void;
  onSignalMessage?: (msg: Record<string, unknown>) => void;
}): RemoteProviderSessionHandle {
  let transport: RemoteTransportKind = "webrtc-direct";
  let closed = false;
  const basePath = `/internal/ipkvm/sessions/${encodeURIComponent(opts.remoteSessionId)}`;

  const sendViaWsOrHttp = async (
    msg: Record<string, unknown>
  ): Promise<{ ok: boolean; error?: string }> => {
    if (closed) return { ok: false, error: "session_closed" };
    if (msg.type === "wss_fallback_activate") {
      transport = "wss-webcodecs";
      opts.onTransportChanged?.(transport);
    }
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
    return res.ok ? { ok: true } : { ok: false, error: res.error ?? "ipkvm_signal_failed" };
  };

  return {
    provider: "ipkvm",
    get transport() {
      return transport;
    },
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
          // fall through to HTTP HID endpoint
        }
      }
      const res = await gatewayFetch(opts.endpoint, opts.token, `${basePath}/hid`, {
        method: "POST",
        body: { frameB64: Buffer.from(data).toString("base64") },
        timeoutMs: 1_000,
        fetchImpl: opts.fetchImpl,
      });
      return res.ok ? { ok: true } : { ok: false, error: res.error ?? "ipkvm_hid_failed" };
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
    async resume(iceServers: IceServerConfig[]) {
      if (closed) return { ok: false, error: "session_closed" };
      const res = await gatewayFetch(opts.endpoint, opts.token, `${basePath}/resume`, {
        method: "POST",
        body: { iceServers },
        timeoutMs: 2_500,
        fetchImpl: opts.fetchImpl,
      });
      return res.ok ? { ok: true } : { ok: false, error: res.error ?? "ipkvm_resume_failed" };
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
 * Hardware IP-KVM (`ipkvm`: JetKVM / PiKVM / NanoKVM) signaling proxy adapter for BIOS / BitLocker / FileVault.
 * Enforces private-LAN target validation, mandatory TOFU `certFingerprintSha256` pinning,
 * `redirect: "error"`, `0600` credential isolation, and zero embedded HTML frames.
 */
export function createIpKvmProvider(deps: IpKvmProviderDeps = {}): RemoteProviderAdapter {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const wsFactory = deps.wsFactory ?? defaultGatewayWsFactory;
  const resolveEndpoint = () => resolveLoopbackGatewayEndpoint(deps.gatewayUrl);
  const resolveToken = () => loadOrInitGatewayToken({ token: deps.gatewayToken });

  return {
    providers: ["ipkvm"] as const,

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
      if (!normalizeCertPin(host.remote?.certFingerprintSha256)) {
        return { ok: false as const, status: 400 as const, error: "ipkvm_cert_pin_required" };
      }
      const streamPort = validateRemoteStreamPort(host.remote?.port, DEFAULT_IPKVM_PORT);
      if (streamPort === null) {
        return { ok: false as const, status: 400 as const, error: "blocked_or_invalid_stream_port" };
      }
      return { ok: true as const };
    },

    capabilities(): RemoteSessionCapabilities {
      return {
        video: true,
        audio: false,
        virtualDisplay: false,
        dualInputChannels: true,
        wssWebCodecsFallback: true,
        clipboard: false,
        sasCombo: true,
        touchpadOnly: false,
      };
    },

    async probeHealth(host: HostNode, config: MonitorConfig): Promise<RemoteProviderHealth> {
      const targetHost = resolveValidatedTargetHost(host, config);
      if (!targetHost) {
        return { ok: false, provider: "ipkvm", ready: false, error: "invalid_or_missing_host_ip" };
      }
      const certPin = normalizeCertPin(host.remote?.certFingerprintSha256);
      if (!certPin) {
        return { ok: false, provider: "ipkvm", ready: false, error: "ipkvm_cert_pin_required" };
      }
      const endpoint = resolveEndpoint();
      if (!endpoint) {
        return {
          ok: false,
          provider: "ipkvm",
          ready: false,
          gatewayReachable: false,
          error: "remote_gateway_not_configured",
        };
      }
      const res = await gatewayFetch<{ ok?: boolean; ready?: boolean }>(
        endpoint,
        resolveToken(),
        "/internal/ipkvm/health",
        { method: "GET", timeoutMs: 1_200, fetchImpl }
      );
      return res.ok
        ? { ok: true, provider: "ipkvm", ready: res.data?.ready !== false, gatewayReachable: true }
        : {
            ok: false,
            provider: "ipkvm",
            ready: false,
            gatewayReachable: false,
            error: res.error ?? "ipkvm_gateway_unreachable",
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
          detail: "Loopback HTTP gateway URL (http://127.0.0.1:<port>) is required for bidirectional IP-KVM signaling",
        };
      }
      const targetHost = resolveValidatedTargetHost(params.host, params.config);
      if (!targetHost) {
        return { ok: false as const, error: "invalid_target_host_ssrf_blocked" };
      }
      const certPin = normalizeCertPin(params.remoteConfig.certFingerprintSha256);
      if (!certPin) {
        return { ok: false as const, error: "ipkvm_cert_pin_required" };
      }
      const port = validateRemoteStreamPort(params.remoteConfig.port, DEFAULT_IPKVM_PORT);
      if (port === null) {
        return { ok: false as const, error: "blocked_or_invalid_stream_port" };
      }

      const token = resolveToken();
      // Optional IP-KVM API token read strictly from `0600` secret file (never config.json)
      const ipKvmSecret = readHostRemoteSecret("ipkvm", params.host.id);
      const res = await gatewayFetch<{
        ok?: boolean;
        wsPath?: string;
        initialSignal?: Record<string, unknown>;
      }>(
        endpoint,
        token,
        "/internal/ipkvm/sessions",
        {
          method: "POST",
          body: {
            remoteSessionId: params.remoteSessionId,
            targetHost,
            port,
            certFingerprintSha256: certPin,
            ...(ipKvmSecret ? { hasDeviceSecret: true, deviceToken: ipKvmSecret } : {}),
            iceServers: params.iceServers,
          },
          timeoutMs: 3_500,
          fetchImpl,
        }
      );
      if (!res.ok) {
        return { ok: false as const, error: res.error ?? "ipkvm_session_create_failed" };
      }

      const sessionBase = `/internal/ipkvm/sessions/${encodeURIComponent(params.remoteSessionId)}`;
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
        return { ok: false as const, error: "ipkvm_ws_url_unavailable" };
      }
      const wsRes = await openGatewayWsWithTimeout({
        wsFactory,
        url: wsUrl,
        headers: token ? { "X-Gateway-Token": token } : {},
        timeoutMs: 2_500,
        errorPrefix: "ipkvm_ws",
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

      if (res.data?.initialSignal) {
        params.onSignalMessage(res.data.initialSignal);
      }
      return {
        ok: true as const,
        handle: createIpKvmSessionHandle({
          remoteSessionId: params.remoteSessionId,
          endpoint,
          token,
          fetchImpl,
          ws: wsRes.ws,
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
        `/internal/ipkvm/sessions/${encodeURIComponent(remoteSessionId)}`,
        { method: "DELETE", body: { reason }, timeoutMs: 1_500, fetchImpl }
      );
    },

    async killAllSessions(reason: string) {
      const endpoint = resolveEndpoint();
      if (!endpoint) return;
      await gatewayFetch(endpoint, resolveToken(), "/internal/ipkvm/sessions", {
        method: "DELETE",
        body: { reason },
        timeoutMs: 1_500,
        fetchImpl,
      });
    },
  };
}
