import type { HostNode, MonitorConfig } from "../../config";
import { normalizeRelayTransportError } from "../../hosts/relay-error-normalize";
import {
  DEADMAN_RELEASE_MS,
  MAX_INPUT_FRAMES_PER_SEC,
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
  openGatewayWsWithTimeout,
  type GatewaySocketLike,
  type GatewayWsFactory,
} from "./moonlight-session";
import {
  readHostRemoteSecret,
  resolveValidatedAgentOrigin,
  validateBinaryInputFrame,
} from "./shared";

export interface TouchpadProviderDeps {
  fetchImpl?: typeof fetch;
  wsFactory?: GatewayWsFactory;
  nowMs?: () => number;
  deadmanMs?: number;
}

const RELEASE_ALL_FRAME = new Uint8Array([REMOTE_FRAME.RELEASE_ALL]);

function defaultAgentWsFactory(
  url: string,
  headers: Record<string, string>
): GatewaySocketLike {
  const BunWebSocket = WebSocket as unknown as new (
    u: string,
    opts?: { headers?: Record<string, string> }
  ) => GatewaySocketLike;
  return new BunWebSocket(url, { headers });
}

function resolveAgentTokenForHost(
  host: HostNode,
  agentOrigin: string,
  config: MonitorConfig
): string {
  const cleanOrigin = agentOrigin.replace(/\/+$/, "");
  if (
    config.primaryRelay?.enabled &&
    config.primaryRelay.url?.replace(/\/+$/, "") === cleanOrigin &&
    config.primaryRelay.token?.trim()
  ) {
    return config.primaryRelay.token.trim();
  }
  if (
    config.peerRelay.enabled &&
    config.peerRelay.windowsUrl?.replace(/\/+$/, "") === cleanOrigin &&
    config.peerRelay.token?.trim()
  ) {
    return config.peerRelay.token.trim();
  }
  const perHostSecret = readHostRemoteSecret("agent", host.id);
  if (perHostSecret) return perHostSecret;
  if (host.role === "primary" && process.env.PANEDECK_PRIMARY_RELAY_TOKEN?.trim()) {
    return process.env.PANEDECK_PRIMARY_RELAY_TOKEN.trim();
  }
  return "";
}

function toAgentInputWsUrl(origin: string): string {
  if (origin.startsWith("https://")) {
    return `wss://${origin.slice("https://".length)}/input/stream`;
  }
  return `ws://${origin.slice("http://".length)}/input/stream`;
}

function encodeComboFrame(codes: number[]): Uint8Array | null {
  if (codes.length < 1 || codes.length > 6) return null;
  const out = new Uint8Array(2 + codes.length * 2);
  const view = new DataView(out.buffer);
  out[0] = REMOTE_FRAME.COMBO;
  out[1] = codes.length;
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]!;
    if (!Number.isInteger(code) || code < 0x04 || code > 0xe7) return null;
    view.setUint16(2 + i * 2, code, true);
  }
  return out;
}

function createTouchpadSessionHandle(opts: {
  ws: GatewaySocketLike;
  nowMs: () => number;
  deadmanMs: number;
}): RemoteProviderSessionHandle {
  let closed = false;
  const heldInputs = new Set<string>();
  const hasHeldInput = () => heldInputs.size > 0;
  let deadmanTimer: ReturnType<typeof setTimeout> | null = null;
  let windowStartMs = opts.nowMs();
  let windowFrames = 0;

  const clearDeadman = () => {
    if (deadmanTimer) {
      clearTimeout(deadmanTimer);
      deadmanTimer = null;
    }
  };

  const sendReleaseAllRaw = () => {
    clearDeadman();
    heldInputs.clear();
    if (opts.ws.readyState === REMOTE_WS_OPEN) {
      try {
        opts.ws.send(RELEASE_ALL_FRAME);
      } catch {
        // ignore closed socket
      }
    }
  };

  const armDeadman = () => {
    clearDeadman();
    if (!hasHeldInput() || closed) return;
    deadmanTimer = setTimeout(() => {
      if (!closed && hasHeldInput()) {
        sendReleaseAllRaw();
      }
    }, opts.deadmanMs);
    if (typeof (deadmanTimer as { unref?: () => void }).unref === "function") {
      (deadmanTimer as { unref: () => void }).unref();
    }
  };

  const allowRate = (): boolean => {
    const now = opts.nowMs();
    if (now - windowStartMs >= 1_000) {
      windowStartMs = now;
      windowFrames = 0;
    }
    if (windowFrames >= MAX_INPUT_FRAMES_PER_SEC) return false;
    windowFrames++;
    return true;
  };

  const sendBinary = async (data: Uint8Array): Promise<{ ok: boolean; error?: string }> => {
    if (closed) return { ok: false, error: "session_closed" };
    if (opts.ws.readyState !== REMOTE_WS_OPEN) return { ok: false, error: "agent_input_ws_not_open" };
    const valid = validateBinaryInputFrame(data);
    if (!valid.ok) return { ok: false, error: valid.error ?? "invalid_input_frame" };
    if (valid.opcode === REMOTE_FRAME.TOUCH) {
      return { ok: false, error: "touch_frame_unsupported_by_touchpad_agent" };
    }
    if (!valid.isReleaseAll && !valid.isRelease && !allowRate()) {
      return { ok: false, error: "input_rate_limited" };
    }
    try {
      opts.ws.send(data);
      if (valid.isReleaseAll) {
        heldInputs.clear();
        clearDeadman();
      } else if (valid.holdsModifierOrButton && valid.heldKey) {
        heldInputs.add(valid.heldKey);
        armDeadman();
      } else if (valid.isRelease && valid.heldKey) {
        heldInputs.delete(valid.heldKey);
        if (hasHeldInput()) {
          armDeadman();
        } else {
          clearDeadman();
        }
      } else if (hasHeldInput()) {
        armDeadman();
      }
      return { ok: true };
    } catch {
      return { ok: false, error: "agent_input_send_failed" };
    }
  };

  return {
    provider: "touchpad-only",
    transport: "touchpad",
    sendBinary,
    async sendSignal(msg: Record<string, unknown>) {
      if (closed) return { ok: false, error: "session_closed" };
      if (msg.type === "release_all") {
        sendReleaseAllRaw();
        return { ok: true };
      }
      if (msg.type === "combo") {
        const rawCodes = Array.isArray(msg.codes) ? msg.codes : Array.isArray(msg.hids) ? msg.hids : null;
        if (!rawCodes) return { ok: false, error: "invalid_combo_codes" };
        const frame = encodeComboFrame(rawCodes.filter((c): c is number => typeof c === "number"));
        if (!frame) return { ok: false, error: "invalid_combo_codes" };
        return sendBinary(frame);
      }
      if (msg.type === "ping") {
        if (hasHeldInput()) {
          armDeadman();
          // Refresh target agent's 2s input deadman while drag-lock / sticky modifiers are held
          if (opts.ws.readyState === REMOTE_WS_OPEN) {
            try {
              opts.ws.send(JSON.stringify({ type: "ping" }));
            } catch {
              // ignore closed socket
            }
          }
        }
        return { ok: true };
      }
      return { ok: true };
    },
    async enterGraceWindow(_graceMs: number) {
      sendReleaseAllRaw();
    },
    async resume(_iceServers: IceServerConfig[]) {
      if (closed) return { ok: false, error: "session_closed" };
      return opts.ws.readyState === REMOTE_WS_OPEN
        ? { ok: true }
        : { ok: false, error: "agent_input_ws_closed" };
    },
    async pause() {
      sendReleaseAllRaw();
    },
    async unpause() {
      // Ready to receive frames immediately
    },
    async releaseAllInput() {
      sendReleaseAllRaw();
    },
    async close(reason: string) {
      if (closed) return;
      closed = true;
      sendReleaseAllRaw();
      try {
        opts.ws.close(1000, reason.slice(0, 64));
      } catch {
        // ignore
      }
    },
  };
}

/**
 * Pure-MIT zero-video `touchpad-only` provider forwarding validated binary input frames
 * directly to target host's LAN `agent.ts` (`WS /input/stream`, requires `--allow-input` opt-in).
 */
export function createTouchpadOnlyProvider(deps: TouchpadProviderDeps = {}): RemoteProviderAdapter {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const wsFactory = deps.wsFactory ?? defaultAgentWsFactory;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const deadmanMs = deps.deadmanMs ?? DEADMAN_RELEASE_MS;

  return {
    providers: ["touchpad-only"] as const,

    preflight(host: HostNode, config: MonitorConfig) {
      const origin = resolveValidatedAgentOrigin(host, config);
      if (!origin) {
        return { ok: false as const, status: 400 as const, error: "agent_peer_url_invalid_or_missing" };
      }
      const token = resolveAgentTokenForHost(host, origin, config);
      if (!token) {
        return { ok: false as const, status: 503 as const, error: "agent_relay_token_missing" };
      }
      return { ok: true as const };
    },

    capabilities(): RemoteSessionCapabilities {
      return {
        video: false,
        audio: false,
        virtualDisplay: false,
        dualInputChannels: false,
        wssWebCodecsFallback: false,
        clipboard: false,
        sasCombo: false,
        touchpadOnly: true,
      };
    },

    async probeHealth(host: HostNode, config: MonitorConfig): Promise<RemoteProviderHealth> {
      const origin = resolveValidatedAgentOrigin(host, config);
      if (!origin) {
        return {
          ok: false,
          provider: "touchpad-only",
          ready: false,
          error: "agent_peer_url_not_configured",
        };
      }
      const token = resolveAgentTokenForHost(host, origin, config);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1_500);
      try {
        const res = await fetchImpl(`${origin}/remote/health`, {
          method: "GET",
          headers: token ? { "X-Relay-Token": token } : {},
          redirect: "error",
          signal: ctrl.signal,
        });
        if (!res.ok) {
          return {
            ok: false,
            provider: "touchpad-only",
            ready: false,
            error: `agent_remote_health_http_${res.status}`,
          };
        }
        const data = (await res.json()) as {
          ok?: boolean;
          inputEnabled?: boolean;
          capabilities?: string[];
          lockScreenActive?: boolean | null;
          activeDisplay?: { width: number; height: number; aspectRatio?: string };
        };
        const inputReady =
          data.inputEnabled === true ||
          (Array.isArray(data.capabilities) && data.capabilities.includes("input"));
        return {
          ok: true,
          provider: "touchpad-only",
          ready: inputReady,
          lockScreenActive: data.lockScreenActive ?? null,
          activeDisplay: data.activeDisplay,
          ...(inputReady ? {} : { error: "agent_input_opt_in_disabled" }),
        };
      } catch (err) {
        return {
          ok: false,
          provider: "touchpad-only",
          ready: false,
          error: normalizeRelayTransportError(err, "agent_unreachable"),
        };
      } finally {
        clearTimeout(timer);
      }
    },

    async openSession(params: RemoteProviderOpenParams) {
      const origin = resolveValidatedAgentOrigin(params.host, params.config);
      if (!origin) {
        return { ok: false as const, error: "agent_peer_url_invalid_or_missing" };
      }
      const token = resolveAgentTokenForHost(params.host, origin, params.config);
      if (!token) {
        return { ok: false as const, error: "agent_relay_token_missing" };
      }
      const wsUrl = toAgentInputWsUrl(origin);
      const wsRes = await openGatewayWsWithTimeout({
        wsFactory,
        url: wsUrl,
        headers: { "X-Relay-Token": token },
        timeoutMs: 2_500,
        errorPrefix: "agent_input_ws",
      });
      if (!wsRes.ok) {
        return { ok: false as const, error: wsRes.error };
      }
      const ws = wsRes.ws;
      ws.addEventListener("error", () => {
        // Prevent unhandled error crashes; close event triggers teardown
      });
      ws.addEventListener("close", () => {
        params.onClosed?.("agent_input_ws_closed");
      });
      return {
        ok: true as const,
        handle: createTouchpadSessionHandle({ ws, nowMs, deadmanMs }),
      };
    },
  };
}
