import {
  REMOTE_FRAME,
  REMOTE_WS_OPEN,
  type RemoteQualityProfile,
  type RemoteViewportSpec,
} from "../remote/types";
import {
  defaultGatewayWsFactory,
  type GatewaySocketLike,
} from "../remote/providers/moonlight-session";
import { normalizeRelayTransportError } from "../hosts/relay-error-normalize";
import { validateBinaryInputFrame } from "../remote/providers/shared";
import { spawnScreenCapture, type CaptureHandle, type CaptureOptions } from "./capture";
import { H264AccessUnitFramer, type H264VideoConfig } from "./h264-framer";

export interface GatewaySessionSpec {
  remoteSessionId: string;
  provider: string;
  targetHost: string;
  agentUrl?: string;
  agentToken?: string;
  hostOs?: string;
  maxBitrateKbps?: number;
  maxFps?: number;
  viewport?: RemoteViewportSpec;
}

export interface GatewaySocketTransport {
  sendJson: (msg: Record<string, unknown>) => void;
  sendBinary: (bytes: Uint8Array) => void;
  close?: (code?: number, reason?: string) => void;
}

export type GatewayAgentWsFactory = (
  url: string,
  headers: Record<string, string>
) => GatewaySocketLike;

export interface GatewaySessionBridgeDeps {
  fetchImpl?: typeof fetch;
  wsFactory?: GatewayAgentWsFactory;
  captureFactory?: (opts: CaptureOptions) => CaptureHandle;
  allowLocalCapture?: boolean;
  nowMs?: () => number;
}

interface CaptureProfileParams {
  maxWidth: number;
  fps: number;
  bitrateKbps: number;
}

const QUALITY_PROFILE_PRESETS: Record<RemoteQualityProfile, CaptureProfileParams> = {
  "low-data-5g": { maxWidth: 1280, fps: 20, bitrateKbps: 2000 },
  auto: { maxWidth: 1920, fps: 30, bitrateKbps: 6000 },
  "crisp-text": { maxWidth: 2560, fps: 30, bitrateKbps: 10000 },
  "lan-120fps": { maxWidth: 1920, fps: 60, bitrateKbps: 14000 },
};

const PLI_RESTART_DEBOUNCE_MS = 1_500;
const INPUT_WS_RETRY_COOLDOWN_MS = 5_000;
const MAX_PENDING_RELIABLE_INPUT = 16;
const RELEASE_ALL_FRAME = new Uint8Array([REMOTE_FRAME.RELEASE_ALL]);

function toAgentInputWsUrl(agentUrl: string): string {
  const clean = agentUrl.replace(/\/+$/, "");
  if (clean.startsWith("https://")) return `wss://${clean.slice("https://".length)}/input/stream`;
  return `ws://${clean.slice("http://".length)}/input/stream`;
}

function buildDisplayInfoMsg(width: number, height: number): Record<string, unknown> {
  return {
    type: "display_info",
    width,
    height,
    isVirtual: false,
    monitors: [
      {
        id: "0",
        name: "Primary",
        width,
        height,
        isPrimary: true,
      },
    ],
  };
}

function clampCap(raw: number | undefined, fallback: number, min: number, max: number): number {
  const val = typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
  return Math.max(min, Math.min(max, Math.round(val)));
}

/**
 * Bridges one Hub remote session to its host's opt-in `/video/stream` (or local FFmpeg capture)
 * and `/input/stream` WebSocket, framing Annex-B H.264 into `WSS_VIDEO_CHUNK` (`0x50`) frames.
 */
export class GatewaySessionBridge {
  readonly spec: GatewaySessionSpec;
  private readonly fetchImpl: typeof fetch;
  private readonly wsFactory: GatewayAgentWsFactory;
  private readonly captureFactory: (opts: CaptureOptions) => CaptureHandle;
  private readonly allowLocalCapture: boolean;
  private readonly nowMs: () => number;

  private attachedSocket: GatewaySocketTransport | null = null;
  private closed = false;
  private paused = false;

  private qualityProfile: RemoteQualityProfile = "auto";
  private captureParams: CaptureProfileParams;

  private videoGen = 0;
  private videoRunning = false;
  private activeAbort: AbortController | null = null;
  private activeCapture: CaptureHandle | null = null;
  private activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private lastRestartMs = 0;
  private unattachedSince: number | null;

  private lastConfig: H264VideoConfig | null = null;
  private lastDisplayInfo: Record<string, unknown> | null = null;
  private readonly framer: H264AccessUnitFramer;

  private inputWs: GatewaySocketLike | null = null;
  private inputConnectFailedAt = 0;
  private pendingReliableInput: Array<Uint8Array | string> = [];

  constructor(spec: GatewaySessionSpec, deps: GatewaySessionBridgeDeps = {}) {
    this.spec = spec;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.wsFactory = deps.wsFactory ?? defaultGatewayWsFactory;
    this.captureFactory = deps.captureFactory ?? spawnScreenCapture;
    this.allowLocalCapture = deps.allowLocalCapture === true;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.unattachedSince = this.nowMs();

    const autoPreset = QUALITY_PROFILE_PRESETS.auto;
    this.captureParams = {
      maxWidth: autoPreset.maxWidth,
      fps: Math.min(autoPreset.fps, clampCap(spec.maxFps, autoPreset.fps, 10, 60)),
      bitrateKbps: Math.min(
        autoPreset.bitrateKbps,
        clampCap(spec.maxBitrateKbps, autoPreset.bitrateKbps, 500, 25_000)
      ),
    };

    this.framer = new H264AccessUnitFramer(
      {
        onConfig: (config) => {
          if (this.closed) return;
          this.lastConfig = config;
          const displayInfo = buildDisplayInfoMsg(config.width, config.height);
          this.lastDisplayInfo = displayInfo;
          this.emitJson(displayInfo);
          this.emitJson({
            type: "video_config",
            codec: config.codec,
            width: config.width,
            height: config.height,
            description: config.description,
          });
        },
        onChunk: (frame) => {
          if (this.closed) return;
          this.attachedSocket?.sendBinary(frame);
        },
      },
      {
        fallbackWidth: spec.viewport?.width ?? 1920,
        fallbackHeight: spec.viewport?.height ?? 1080,
        nowMs: this.nowMs,
      }
    );
  }

  private emitJson(msg: Record<string, unknown>): void {
    if (this.closed) return;
    this.attachedSocket?.sendJson(msg);
  }

  get isAttached(): boolean {
    return this.attachedSocket !== null;
  }

  get unattachedSinceMs(): number | null {
    return this.attachedSocket !== null ? null : this.unattachedSince;
  }

  attachSocket(sock: GatewaySocketTransport): void {
    if (this.closed) return;
    const prev = this.attachedSocket;
    this.attachedSocket = sock;
    this.unattachedSince = null;
    if (prev && prev !== sock) {
      prev.close?.(1000, "socket_replaced");
    }
    this.paused = false;
    sock.sendJson({ type: "transport_changed", transport: "wss-webcodecs" });
    if (this.lastDisplayInfo) {
      sock.sendJson(this.lastDisplayInfo);
    }
    if (this.lastConfig) {
      sock.sendJson({
        type: "video_config",
        codec: this.lastConfig.codec,
        width: this.lastConfig.width,
        height: this.lastConfig.height,
        description: this.lastConfig.description,
      });
    }
    this.framer.requestConfig();
    this.ensureInputWs();
    this.ensureVideoRunning();
  }

  detachSocket(sock: GatewaySocketTransport): void {
    if (this.attachedSocket !== sock) return;
    this.attachedSocket = null;
    this.unattachedSince = this.nowMs();
    this.sendReleaseAll();
    this.stopVideo();
  }

  enterGrace(): void {
    if (this.closed) return;
    this.paused = true;
    this.sendReleaseAll();
    this.stopVideo();
  }

  resume(): void {
    if (this.closed) return;
    this.paused = false;
    this.ensureInputWs();
    this.restartVideo(true);
  }

  handleSignalMessage(msg: Record<string, unknown>): void {
    if (this.closed) return;
    const type = typeof msg.type === "string" ? msg.type : "";
    if (type === "wss_fallback_activate" || type === "hello" || type === "offer") {
      this.emitJson({ type: "transport_changed", transport: "wss-webcodecs" });
      if (this.lastDisplayInfo) this.emitJson(this.lastDisplayInfo);
      if (this.lastConfig) {
        this.emitJson({
          type: "video_config",
          codec: this.lastConfig.codec,
          width: this.lastConfig.width,
          height: this.lastConfig.height,
          description: this.lastConfig.description,
        });
      }
      this.ensureInputWs();
      this.ensureVideoRunning();
      return;
    }

    if (type === "request_pli" || type === "request_idr") {
      this.framer.requestConfig();
      const now = this.nowMs();
      if (!this.paused && now - this.lastRestartMs >= PLI_RESTART_DEBOUNCE_MS) {
        this.restartVideo(false);
      } else {
        this.ensureVideoRunning();
      }
      return;
    }

    if (type === "quality_hint") {
      const profile =
        typeof msg.profile === "string" && Object.hasOwn(QUALITY_PROFILE_PRESETS, msg.profile)
          ? (msg.profile as RemoteQualityProfile)
          : null;
      if (!profile) return;
      const preset = QUALITY_PROFILE_PRESETS[profile];
      const hostMaxFps =
        typeof this.spec.maxFps === "number" && Number.isFinite(this.spec.maxFps)
          ? Math.max(10, Math.min(60, Math.round(this.spec.maxFps)))
          : 60;
      const hostMaxBitrate =
        typeof this.spec.maxBitrateKbps === "number" && Number.isFinite(this.spec.maxBitrateKbps)
          ? Math.max(500, Math.min(25_000, Math.round(this.spec.maxBitrateKbps)))
          : 25_000;
      const nextParams: CaptureProfileParams = {
        maxWidth: preset.maxWidth,
        fps: clampCap(
          typeof msg.maxFps === "number" ? msg.maxFps : undefined,
          preset.fps,
          10,
          hostMaxFps
        ),
        bitrateKbps: clampCap(
          typeof msg.maxBitrateKbps === "number" ? msg.maxBitrateKbps : undefined,
          preset.bitrateKbps,
          500,
          hostMaxBitrate
        ),
      };
      const changed =
        this.qualityProfile !== profile ||
        this.captureParams.maxWidth !== nextParams.maxWidth ||
        this.captureParams.fps !== nextParams.fps ||
        this.captureParams.bitrateKbps !== nextParams.bitrateKbps;
      this.qualityProfile = profile;
      this.captureParams = nextParams;
      if (changed && !this.paused) {
        this.restartVideo(true);
      }
      return;
    }

    if (type === "stream_pause") {
      this.paused = true;
      this.sendReleaseAll();
      this.stopVideo();
      return;
    }

    if (type === "stream_resume") {
      this.paused = false;
      this.ensureInputWs();
      if (this.videoRunning && this.nowMs() - this.lastRestartMs < PLI_RESTART_DEBOUNCE_MS) {
        this.framer.requestConfig();
      } else {
        this.restartVideo(true);
      }
      return;
    }

    if (type === "ping" || type === "telemetry_ping") {
      this.emitJson({
        type: "pong",
        ...(typeof msg.ts === "number" ? { ts: msg.ts } : {}),
        serverTs: this.nowMs(),
      });
      return;
    }

    if (type === "release_all") {
      this.sendReleaseAll();
      return;
    }

    if (type === "combo") {
      if (
        !Array.isArray(msg.hids) ||
        msg.hids.length === 0 ||
        msg.hids.length > 8 ||
        !msg.hids.every(
          (h) => typeof h === "number" && Number.isInteger(h) && h >= 0 && h <= 255
        )
      ) {
        this.emitJson({ type: "error", error: "invalid_combo_hids" });
        return;
      }
      this.sendJsonToAgentInput({ type: "combo", hids: msg.hids });
      return;
    }

    if (type === "clipboard_set" || type === "clipboard_get") {
      this.emitJson({ type: "error", error: "clipboard_not_supported" });
    }
  }

  forwardBinaryInput(data: Uint8Array): { ok: boolean; error?: string } {
    if (this.closed) return { ok: false, error: "session_closed" };
    const valid = validateBinaryInputFrame(data);
    if (!valid.ok) return { ok: false, error: valid.error ?? "invalid_input_frame" };

    if (!this.spec.agentUrl) {
      if (valid.isReleaseAll) return { ok: true };
      return { ok: false, error: "agent_input_unavailable" };
    }

    this.ensureInputWs();
    const ws = this.inputWs;
    if (ws && ws.readyState === REMOTE_WS_OPEN) {
      try {
        ws.send(data);
        return { ok: true };
      } catch {
        return { ok: false, error: "agent_input_send_failed" };
      }
    }

    if (ws && ws.readyState === 0) {
      const reliable =
        valid.opcode !== REMOTE_FRAME.MOUSE_REL &&
        valid.opcode !== REMOTE_FRAME.MOUSE_ABS &&
        valid.opcode !== REMOTE_FRAME.WHEEL &&
        valid.opcode !== REMOTE_FRAME.TOUCH;
      if (reliable && this.pendingReliableInput.length < MAX_PENDING_RELIABLE_INPUT) {
        this.pendingReliableInput.push(new Uint8Array(data));
      }
      return { ok: true };
    }

    return valid.isReleaseAll ? { ok: true } : { ok: false, error: "agent_input_ws_not_open" };
  }

  sendReleaseAll(): void {
    this.pendingReliableInput = [];
    const ws = this.inputWs;
    if (!ws || ws.readyState !== REMOTE_WS_OPEN) return;
    try {
      ws.send(RELEASE_ALL_FRAME);
    } catch {
      // ignore release_all socket errors during teardown
    }
  }

  private sendJsonToAgentInput(payload: Record<string, unknown>): void {
    this.ensureInputWs();
    const ws = this.inputWs;
    const text = JSON.stringify(payload);
    if (ws && ws.readyState === REMOTE_WS_OPEN) {
      try {
        ws.send(text);
      } catch {
        // ignore send failures
      }
      return;
    }
    if (ws && ws.readyState === 0 && this.pendingReliableInput.length < MAX_PENDING_RELIABLE_INPUT) {
      this.pendingReliableInput.push(text);
    }
  }

  private ensureInputWs(): void {
    if (this.closed || !this.spec.agentUrl) return;
    if (this.inputWs && (this.inputWs.readyState === 0 || this.inputWs.readyState === REMOTE_WS_OPEN)) {
      return;
    }
    const now = this.nowMs();
    if (this.inputConnectFailedAt > 0 && now - this.inputConnectFailedAt < INPUT_WS_RETRY_COOLDOWN_MS) {
      return;
    }

    const wsUrl = toAgentInputWsUrl(this.spec.agentUrl);
    const headers: Record<string, string> = this.spec.agentToken
      ? { "X-Relay-Token": this.spec.agentToken }
      : {};

    let ws: GatewaySocketLike;
    try {
      ws = this.wsFactory(wsUrl, headers);
    } catch {
      this.inputConnectFailedAt = now;
      this.pendingReliableInput = [];
      return;
    }
    this.inputWs = ws;

    const flushQueued = () => {
      if (this.closed || this.inputWs !== ws || ws.readyState !== REMOTE_WS_OPEN) return;
      const queued = this.pendingReliableInput.splice(0, this.pendingReliableInput.length);
      for (const frame of queued) {
        try {
          ws.send(frame);
        } catch {
          break;
        }
      }
    };

    ws.addEventListener("open", () => {
      if (this.closed || this.inputWs !== ws) {
        try {
          ws.close(1000, "session_closed");
        } catch {
          // ignore
        }
        return;
      }
      this.inputConnectFailedAt = 0;
      flushQueued();
    });
    ws.addEventListener("error", () => {
      if (this.inputWs === ws) {
        this.inputConnectFailedAt = this.nowMs();
      }
    });
    ws.addEventListener("close", () => {
      if (this.inputWs === ws) {
        this.inputWs = null;
        this.pendingReliableInput = [];
        this.inputConnectFailedAt = this.nowMs();
      }
    });

    if (ws.readyState === REMOTE_WS_OPEN) {
      flushQueued();
    }
  }

  private ensureVideoRunning(): void {
    if (this.closed || this.paused || this.videoRunning) return;
    this.startVideo();
  }

  private restartVideo(forceRestart: boolean): void {
    if (this.closed || this.paused) return;
    if (!forceRestart && !this.videoRunning) {
      this.startVideo();
      return;
    }
    this.stopVideo();
    this.startVideo();
  }

  private stopVideo(): void {
    this.videoGen++;
    this.videoRunning = false;
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    if (this.activeReader) {
      void this.activeReader.cancel().catch(() => undefined);
      this.activeReader = null;
    }
    if (this.activeCapture) {
      this.activeCapture.stop();
      this.activeCapture = null;
    }
  }

  private startVideo(): void {
    if (this.closed || this.paused) return;
    const gen = ++this.videoGen;
    this.lastRestartMs = this.nowMs();
    this.videoRunning = true;
    this.framer.reset();
    void this.runVideoPump(gen);
  }

  private async runVideoPump(gen: number): Promise<void> {
    const { fps, bitrateKbps, maxWidth } = this.captureParams;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    const abortCtrl = new AbortController();
    this.activeAbort = abortCtrl;
    const connectTimer = setTimeout(() => abortCtrl.abort(), 15_000);
    if (typeof (connectTimer as { unref?: () => void }).unref === "function") {
      (connectTimer as { unref: () => void }).unref();
    }

    try {
      let stream: ReadableStream<Uint8Array> | null = null;
      if (this.spec.agentUrl) {
        const cleanBase = this.spec.agentUrl.replace(/\/+$/, "");
        const streamUrl = `${cleanBase}/video/stream?fps=${fps}&bitrateKbps=${bitrateKbps}&maxWidth=${maxWidth}`;
        const res = await this.fetchImpl(streamUrl, {
          method: "GET",
          headers: this.spec.agentToken ? { "X-Relay-Token": this.spec.agentToken } : {},
          redirect: "error",
          signal: abortCtrl.signal,
        });
        if (gen !== this.videoGen || this.closed || this.paused) {
          void res.body?.cancel().catch(() => undefined);
          return;
        }
        if (!res.ok || !res.body) {
          void res.body?.cancel().catch(() => undefined);
          let errCode = `video_stream_http_${res.status || 0}`;
          try {
            const payload = (await res.json()) as { error?: unknown };
            if (typeof payload?.error === "string" && payload.error.trim()) {
              errCode = payload.error.trim();
            }
          } catch {
            // non-JSON upstream error body
          }
          this.emitJson({ type: "error", error: errCode });
          return;
        }
        const hdrW = Number.parseInt(res.headers.get("x-panedeck-video-width") ?? "", 10);
        const hdrH = Number.parseInt(res.headers.get("x-panedeck-video-height") ?? "", 10);
        if (Number.isInteger(hdrW) && hdrW > 0 && Number.isInteger(hdrH) && hdrH > 0) {
          this.framer.setFallbackDimensions(hdrW, hdrH);
        }
        stream = res.body;
      } else if (this.allowLocalCapture) {
        const capture = this.captureFactory({ fps, bitrateKbps, maxWidth });
        this.activeCapture = capture;
        stream = capture.stream;
      } else {
        this.emitJson({ type: "error", error: "provider_unavailable" });
        return;
      }

      if (gen !== this.videoGen || this.closed || this.paused || !stream) return;
      reader = stream.getReader();
      this.activeReader = reader;
      let bytesRead = 0;
      while (gen === this.videoGen && !this.closed && !this.paused) {
        const { value, done } = await reader.read();
        clearTimeout(connectTimer);
        if (done) break;
        if (gen !== this.videoGen || this.closed || this.paused) break;
        if (value && value.byteLength > 0) {
          bytesRead += value.byteLength;
          this.framer.push(value);
        }
      }
      if (gen === this.videoGen && !this.closed && !this.paused) {
        if (bytesRead === 0) {
          this.emitJson({ type: "error", error: "provider_unavailable" });
        } else {
          this.framer.flush();
          this.emitJson({ type: "error", error: "upstream_video_ended" });
        }
      }
    } catch (err) {
      if (gen === this.videoGen && !this.closed && !this.paused && !abortCtrl.signal.aborted) {
        this.emitJson({
          type: "error",
          error: normalizeRelayTransportError(err, "gateway_video_stream_failed"),
        });
      }
    } finally {
      clearTimeout(connectTimer);
      if (reader) {
        if (this.activeReader === reader) this.activeReader = null;
        try {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        } catch {
          // ignore reader cleanup
        }
      }
      abortCtrl.abort();
      if (this.activeAbort === abortCtrl) this.activeAbort = null;
      if (this.activeCapture && gen === this.videoGen) {
        this.activeCapture.stop();
        this.activeCapture = null;
      }
      if (gen === this.videoGen) {
        this.videoRunning = false;
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopVideo();
    this.sendReleaseAll();
    if (this.inputWs) {
      try {
        this.inputWs.close(1000, "session_closed");
      } catch {
        // ignore close errors
      }
      this.inputWs = null;
    }
    this.attachedSocket = null;
  }
}
