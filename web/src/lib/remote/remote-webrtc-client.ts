import type { IceServerConfig, RemoteProvider } from "../api";
import { postResumeRemoteSession } from "../api-remote";
import type { ExtendedRemoteTelemetryStats } from "../../state/remote-telemetry-store";
import {
  encodeCombo,
  encodeKey,
  encodeMouseAbs,
  encodeMouseBtn,
  encodeMouseRel,
  encodeReleaseAll,
  encodeTextUtf8,
  encodeTouch,
  encodeWheel,
  MAX_CLIPBOARD_BYTES,
  utf8ByteLength,
  type TouchWirePoint,
} from "./remote-input-encoder";
import { RemotePeerConnectionBridge } from "./remote-peer-connection";
import {
  bindRemotePageLifecycle,
  RemoteSignalTransport,
  type SignalKilledReason,
} from "./remote-signal-transport";
import {
  collectWebRtcStatsPatch,
  type RemoteDisplayInfo,
  type RemoteMonitorInfo,
  type StatsPollCursor,
} from "./remote-webrtc-stats";
import { RemoteWorkerBridge } from "./remote-worker-bridge";

export type { RemoteDisplayInfo, RemoteMonitorInfo };

export type RemoteClientConnectionState =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "closed"
  | "error";

export interface RemoteClientCallbacks {
  onStateChange: (state: RemoteClientConnectionState, reason?: string) => void;
  onNonFatalError?: (reason: string) => void;
  onDisplayInfo: (info: RemoteDisplayInfo) => void;
  onTelemetry: (patch: Partial<ExtendedRemoteTelemetryStats>) => void;
  onClipboardData?: (text: string) => void;
  onIdleWarning?: (remainingSec: number) => void;
  onSessionKilled?: (reason: SignalKilledReason) => void;
  onWssFallbackChange?: (active: boolean) => void;
  onRendererLost?: () => void;
  onAudioChunk?: (timestampUs: number, payload: ArrayBuffer) => void;
}

export interface RemoteClientConnectOptions {
  sessionId: string;
  ticket: string;
  provider: RemoteProvider;
  iceServers: IceServerConfig[];
  audioMuted: boolean;
  callbacks: RemoteClientCallbacks;
}

const ICE_DISCONNECT_RESTART_MS = 1_500;
const ICE_FAIL_WSS_FALLBACK_MS = 6_000;
const STATS_INTERVAL_MS = 1_000;
const ACTIVITY_KEEPALIVE_INTERVAL_MS = 30_000;

export class RemoteWebRtcClient {
  private opts: RemoteClientConnectOptions;
  private signal: RemoteSignalTransport;
  private workerBridge: RemoteWorkerBridge;
  private rtc: RemotePeerConnectionBridge;
  private videoEl: HTMLVideoElement | null = null;
  private remoteStream: MediaStream | null = null;
  private unbindLifecycle: (() => void) | null = null;

  private seq = 0;
  private closed = false;
  private wssFallbackActive = false;
  private resuming = false;
  private signalOnlyReconnect = false;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private lastPingSentAt = 0;
  private lastDataChannelInputAt = 0;
  private lastKeepaliveSentAt = 0;
  private clipboardResolver: ((text: string | null) => void) | null = null;
  private clipboardTimer: ReturnType<typeof setTimeout> | null = null;
  private loupeBitmapHandler: ((bitmap: ImageBitmap) => void) | null = null;
  private statsCursor: StatsPollCursor = {
    lastBytesReceived: 0,
    lastStatsTs: 0,
    lastFramesDecoded: 0,
    currentTransport: "webrtc-direct",
  };

  constructor(opts: RemoteClientConnectOptions) {
    this.opts = opts;
    if (opts.provider === "touchpad-only") this.statsCursor.currentTransport = "touchpad";

    this.workerBridge = new RemoteWorkerBridge({
      onRequestPli: (reason) => this.signal.sendJson({ type: "request_pli", reason }),
      onTelemetry: (patch) => this.opts.callbacks.onTelemetry(patch),
      onRendererLost: () => this.opts.callbacks.onRendererLost?.(),
      onWorkerError: (message) => {
        if (this.closed) return;
        if (message === "webcodecs_unavailable") {
          this.failFatal(message);
        } else {
          this.signal.sendJson({ type: "request_pli", reason: message });
        }
      },
      onLoupeBitmap: (bitmap) => {
        if (this.loupeBitmapHandler) this.loupeBitmapHandler(bitmap);
        else bitmap.close();
      },
      isCanvasVisible: () => this.wssFallbackActive,
    });

    this.rtc = new RemotePeerConnectionBridge({
      onSendSignal: (obj) => this.signal.sendJson(obj),
      onTrackStream: (stream) => {
        this.remoteStream = stream;
        if (this.videoEl) {
          if (this.videoEl.srcObject !== stream) this.videoEl.srcObject = stream;
          this.videoEl.muted = this.opts.audioMuted;
          void this.videoEl.play().catch(() => undefined);
        }
      },
      onIceStateChange: (st) => this.handleIceConnectionState(st),
      onDisplayInfo: (info) => this.opts.callbacks.onDisplayInfo(info),
      onClipboardData: (text) => this.resolveClipboard(text),
      onControlPong: (encodeMs) => {
        const patch: Partial<ExtendedRemoteTelemetryStats> = {};
        if (typeof encodeMs === "number") patch.encodeMs = encodeMs;
        if (this.lastPingSentAt > 0) patch.rttMs = Math.round(performance.now() - this.lastPingSentAt);
        this.opts.callbacks.onTelemetry(patch);
      },
      onTelemetry: (patch) => this.opts.callbacks.onTelemetry(patch),
      onError: (reason) => this.failFatal(reason),
    });

    this.signal = new RemoteSignalTransport({
      onAuthenticated: (isResume, transport) => this.handleAuthenticated(isResume, transport),
      onTransportChanged: (transport) => {
        if (
          !this.closed &&
          transport === "wss-webcodecs" &&
          !this.wssFallbackActive &&
          this.opts.provider !== "touchpad-only"
        ) {
          this.forceWssFallback();
        }
      },
      onSignalError: (reason) => this.failFatal(reason),
      onNonFatalError: (reason) => {
        if (this.closed) return;
        if (
          reason.startsWith("clipboard_") ||
          reason === "invalid_clipboard_text" ||
          reason === "forbidden_control_char" ||
          reason === "rate_limited"
        ) {
          this.resolveClipboard(null);
        }
        this.opts.callbacks.onNonFatalError?.(reason);
      },
      onAnswer: (sdp) => this.rtc.applyAnswer(sdp),
      onIceCandidate: (c) => this.rtc.addIceCandidate(c),
      onIceServers: (iceServers) => {
        if (iceServers.length > 0) this.opts.iceServers = iceServers;
      },
      onVideoConfig: (cfg) => this.workerBridge.configure(cfg),
      onVideoChunk: (ts, isKey, data) => this.workerBridge.pushChunk(ts, isKey, data),
      onAudioChunk: (ts, data) => this.opts.callbacks.onAudioChunk?.(ts, data),
      onDisplayInfo: (info) => this.opts.callbacks.onDisplayInfo(info),
      onClipboardData: (text) => this.resolveClipboard(text),
      onPong: () => {
        if (this.lastPingSentAt > 0) {
          this.opts.callbacks.onTelemetry({ rttMs: Math.round(performance.now() - this.lastPingSentAt) });
        }
      },
      onIdleWarning: (sec) => this.opts.callbacks.onIdleWarning?.(sec),
      onSessionKilled: (reason) => {
        this.opts.callbacks.onSessionKilled?.(reason);
        this.close();
      },
      onSocketDropped: ({ code, reason, wasAuthenticated }) => {
        if (this.closed) return;
        if (!wasAuthenticated) {
          this.failFatal(reason || (code === 1006 ? "signal_connect_failed" : "signal_closed"));
          return;
        }
        const ice = this.rtc.iceState;
        const keepP2pAlive =
          this.opts.provider !== "touchpad-only" &&
          !this.wssFallbackActive &&
          (ice === "connected" || ice === "completed");
        if (keepP2pAlive) {
          void this.reconnectSignalOnly();
        } else {
          void this.triggerIceRestart();
        }
      },
      onTelemetry: (patch) => this.opts.callbacks.onTelemetry(patch),
    });
  }

  connect(): void {
    this.closed = false;
    this.opts.callbacks.onStateChange("connecting");
    this.signal.open(this.opts.ticket, false);
    this.unbindLifecycle = bindRemotePageLifecycle({
      onHidden: () => {
        if (!this.closed) {
          this.sendReleaseAll();
          this.signal.sendJson({ type: "stream_pause" });
        }
      },
      onVisible: () => {
        if (this.closed) return;
        const resumed = this.signal.sendJson({ type: "stream_resume" });
        const st = this.rtc.iceState;
        if (!resumed) {
          const keepP2pAlive =
            this.opts.provider !== "touchpad-only" &&
            !this.wssFallbackActive &&
            (st === "connected" || st === "completed");
          if (keepP2pAlive) {
            void this.reconnectSignalOnly();
          } else {
            void this.triggerIceRestart();
          }
          return;
        }
        if (st === "disconnected" || st === "failed") void this.triggerIceRestart();
        else this.signal.sendJson({ type: "request_pli", reason: "foreground_resume" });
      },
      onOnline: () => {
        if (this.closed) return;
        const st = this.rtc.iceState;
        if (this.opts.provider === "touchpad-only" || this.wssFallbackActive) {
          if (!this.signal.isOpen) void this.triggerIceRestart();
          return;
        }
        if (st && st !== "connected" && st !== "completed") void this.triggerIceRestart();
      },
      onBlur: () => {
        if (!this.closed) this.sendReleaseAll();
      },
    });
  }

  attachVideoElement(el: HTMLVideoElement | null): void {
    this.videoEl = el;
    if (el && this.remoteStream) {
      el.srcObject = this.remoteStream;
      el.muted = this.opts.audioMuted;
      void el.play().catch(() => undefined);
    }
  }

  attachCanvasElement(el: HTMLCanvasElement | null): void { this.workerBridge.attachCanvas(el); }
  setCanvasCrop(u0: number, v0: number, u1: number, v1: number): void { this.workerBridge.setCrop(u0, v0, u1, v1); }
  resizeWorkerCanvas(width: number, height: number): void { this.workerBridge.resize(width, height); }
  setLoupeBitmapHandler(fn: ((bitmap: ImageBitmap) => void) | null): void { this.loupeBitmapHandler = fn; }
  requestLoupeSample(normX: number, normY: number, zoom: number): void {
    this.workerBridge.requestLoupeSample(normX, normY, zoom);
  }
  sendActivityKeepalive(): void {
    if (this.closed) return;
    if (this.signal.sendJson({ type: "activity_keepalive" })) {
      this.lastKeepaliveSentAt = Date.now();
    }
  }
  private noteDataChannelInput(): void {
    const now = Date.now();
    this.lastDataChannelInputAt = now;
    if (now - this.lastKeepaliveSentAt >= ACTIVITY_KEEPALIVE_INTERVAL_MS) {
      this.sendActivityKeepalive();
    }
  }
  setAudioMuted(muted: boolean): void {
    this.opts.audioMuted = muted;
    if (this.videoEl) {
      this.videoEl.muted = muted;
      if (!muted) void this.videoEl.play().catch(() => undefined);
    }
  }

  sendMouseRel(dx: number, dy: number, flags = 0): void { this.sendRealtime(encodeMouseRel(++this.seq, dx, dy, flags)); }
  sendMouseAbs(xNorm: number, yNorm: number, displayId = 0, flags = 0): void { this.sendRealtime(encodeMouseAbs(++this.seq, xNorm, yNorm, displayId, flags)); }
  sendWheel(dx: number, dy: number, flags = 0): void { this.sendRealtime(encodeWheel(++this.seq, dx, dy, flags)); }
  sendTouch(points: TouchWirePoint[]): void { if (points.length > 0) this.sendRealtime(encodeTouch(++this.seq, points)); }
  sendMouseBtn(btn: number, down: boolean, mods = 0): void { this.sendReliable(encodeMouseBtn(btn, down, mods)); }
  sendKey(hidCode: number, down: boolean, repeat = false, mods = 0): void { this.sendReliable(encodeKey(hidCode, down, repeat, mods)); }
  sendTextUtf8(text: string): void { const buf = encodeTextUtf8(text); if (buf) this.sendReliable(buf); }
  sendCombo(hidCodes: number[]): void { const buf = encodeCombo(hidCodes); if (buf.byteLength > 2) this.sendReliable(buf); }
  sendReleaseAll(): void { this.sendReliable(encodeReleaseAll()); }
  sendResizeDisplay(req: { width: number; height: number; dpr: number; refreshHz: number; mode: "virtual-fit" | "native" }): void {
    this.sendControlJson({ type: "resize_display", ...req }, true);
  }
  sendQualityHint(profile: "auto" | "crisp-text" | "low-data-5g" | "lan-120fps"): void {
    this.sendControlJson({ type: "quality_hint", profile }, true);
  }
  sendClipboardSet(text: string): boolean {
    if (utf8ByteLength(text) > MAX_CLIPBOARD_BYTES) return false;
    this.sendControlJson({ type: "clipboard_set", text }, true);
    return true;
  }
  requestClipboardGet(): Promise<string | null> {
    this.resolveClipboard(null);
    return new Promise((resolve) => {
      this.clipboardResolver = resolve;
      this.sendControlJson({ type: "clipboard_get" }, true);
      this.clipboardTimer = setTimeout(() => {
        this.clipboardTimer = null;
        if (this.clipboardResolver === resolve) {
          this.clipboardResolver = null;
          resolve(null);
        }
      }, 4_000);
    });
  }

  forceWssFallback(): void {
    if (this.closed || this.opts.provider === "touchpad-only") return;
    this.wssFallbackActive = true;
    this.statsCursor.currentTransport = "wss-webcodecs";
    this.clearTimers();
    this.rtc.teardown();
    this.signal.sendJson({ type: "wss_fallback_activate" });
    this.opts.callbacks.onWssFallbackChange?.(true);
    this.opts.callbacks.onTelemetry({
      transport: "wss-webcodecs",
      iceState: "wss-fallback",
      rendererBackend: this.workerBridge.backend ?? "canvas2d",
    });
    this.opts.callbacks.onStateChange("connected");
    this.startStatsLoop();
  }

  async triggerIceRestart(): Promise<void> {
    return this.resumeSignalSession({ signalOnly: false });
  }

  private async reconnectSignalOnly(): Promise<void> {
    return this.resumeSignalSession({ signalOnly: true });
  }

  private async resumeSignalSession(opts: { signalOnly: boolean }): Promise<void> {
    if (this.closed || this.resuming) return;
    this.resuming = true;
    this.signalOnlyReconnect = opts.signalOnly;
    if (!opts.signalOnly) {
      this.sendReleaseAll();
      this.opts.callbacks.onStateChange("reconnecting", "ice_restart");
    }
    try {
      const res = await postResumeRemoteSession(this.opts.sessionId);
      if (this.closed) return;
      if (!res.ok || !res.ticket) {
        this.failFatal(res.error ?? "resume_failed");
        return;
      }
      if (Array.isArray(res.iceServers) && res.iceServers.length > 0) this.opts.iceServers = res.iceServers;
      this.signal.open(res.ticket, true);
    } catch {
      if (!this.closed) this.failFatal("network_error");
    } finally {
      this.resuming = false;
    }
  }

  private failFatal(reason: string): void {
    if (this.closed) return;
    this.opts.callbacks.onStateChange("error", reason);
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.sendReleaseAll();
    } catch (err) {
      void err;
    }
    this.unbindLifecycle?.();
    this.unbindLifecycle = null;
    this.clearTimers();
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.rtc.teardown();
    this.signal.close();
    this.loupeBitmapHandler = null;
    this.resolveClipboard(null);
    this.workerBridge.dispose(true);
    if (this.videoEl) this.videoEl.srcObject = null;
    this.remoteStream = null;
    this.opts.callbacks.onWssFallbackChange?.(false);
    this.opts.callbacks.onStateChange("closed");
  }

  private handleAuthenticated(isResume: boolean, transport?: string): void {
    if (transport === "wss-webcodecs" && this.opts.provider !== "touchpad-only") {
      this.wssFallbackActive = true;
    }
    if (this.opts.provider === "touchpad-only") {
      this.statsCursor.currentTransport = "touchpad";
      this.opts.callbacks.onTelemetry({
        transport: "touchpad",
        iceState: "connected",
        codec: "HID/UTF-8",
        fps: 0,
        rendererBackend: "video",
      });
      this.opts.callbacks.onStateChange("connected");
      this.startStatsLoop();
    } else if (this.wssFallbackActive) {
      this.statsCursor.currentTransport = "wss-webcodecs";
      this.clearTimers();
      this.rtc.teardown();
      this.signal.sendJson({ type: "wss_fallback_activate" });
      this.signal.sendJson({
        type: "request_pli",
        reason: isResume ? "wss_ws_resume" : "wss_activate",
      });
      this.opts.callbacks.onWssFallbackChange?.(true);
      this.opts.callbacks.onTelemetry({
        transport: "wss-webcodecs",
        iceState: "wss-fallback",
        rendererBackend: this.workerBridge.backend ?? "canvas2d",
      });
      this.opts.callbacks.onStateChange("connected");
      this.startStatsLoop();
    } else if (isResume && this.rtc.canRestart) {
      const keepLiveP2p =
        this.signalOnlyReconnect &&
        (this.rtc.iceState === "connected" || this.rtc.iceState === "completed");
      this.signalOnlyReconnect = false;
      if (keepLiveP2p) {
        this.signal.sendJson({ type: "request_pli", reason: "signal_resume" });
      } else {
        void this.rtc.restartOffer(this.opts.iceServers);
      }
    } else {
      this.signalOnlyReconnect = false;
      void this.rtc.start(this.opts.iceServers);
    }
  }

  private handleIceConnectionState(st: RTCIceConnectionState): void {
    if (this.closed) return;
    this.opts.callbacks.onTelemetry({ iceState: st });
    if (st === "connected" || st === "completed") {
      this.clearTimers();
      this.opts.callbacks.onTelemetry({ rendererBackend: "video" });
      this.opts.callbacks.onStateChange("connected");
      this.startStatsLoop();
    } else if (st === "disconnected") {
      this.clearTimers();
      this.disconnectTimer = setTimeout(() => {
        if (!this.closed && this.rtc.iceState === "disconnected") void this.triggerIceRestart();
      }, ICE_DISCONNECT_RESTART_MS);
    } else if (st === "failed") {
      this.clearTimers();
      this.fallbackTimer = setTimeout(() => {
        const curIce = this.rtc.iceState;
        if (!this.closed && curIce !== "connected" && curIce !== "completed") this.forceWssFallback();
      }, ICE_FAIL_WSS_FALLBACK_MS);
      void this.triggerIceRestart();
    }
  }

  private resolveClipboard(text: string | null): void {
    const trimmed = text !== null ? text.slice(0, MAX_CLIPBOARD_BYTES) : null;
    if (trimmed !== null) this.opts.callbacks.onClipboardData?.(trimmed);
    if (this.clipboardTimer) {
      clearTimeout(this.clipboardTimer);
      this.clipboardTimer = null;
    }
    if (this.clipboardResolver) {
      const fn = this.clipboardResolver;
      this.clipboardResolver = null;
      fn(trimmed);
    }
  }

  private sendRealtime(buf: ArrayBuffer): void {
    if (this.rtc.sendRealtime(buf)) {
      this.noteDataChannelInput();
    } else if (this.opts.provider === "touchpad-only" || this.wssFallbackActive) {
      this.signal.sendRaw(buf);
    }
  }

  private sendReliable(buf: ArrayBuffer): void {
    if (this.rtc.sendReliable(buf)) {
      this.noteDataChannelInput();
    } else {
      this.signal.sendRaw(buf);
    }
  }

  private sendControlJson(obj: Record<string, unknown>, isUserInput = false): void {
    const raw = JSON.stringify(obj);
    if (this.rtc.sendReliable(raw)) {
      if (isUserInput) this.noteDataChannelInput();
    } else {
      this.signal.sendRaw(raw);
    }
  }

  private startStatsLoop(): void {
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.statsTimer = setInterval(() => {
      if (this.closed) return;
      if (
        this.lastDataChannelInputAt > this.lastKeepaliveSentAt &&
        Date.now() - this.lastKeepaliveSentAt >= ACTIVITY_KEEPALIVE_INTERVAL_MS
      ) {
        this.sendActivityKeepalive();
      }
      this.lastPingSentAt = performance.now();
      this.sendControlJson({ type: "ping", ts: Date.now() }, false);
      const pc = this.rtc.peer;
      if (pc) {
        void collectWebRtcStatsPatch(pc, this.statsCursor)
          .then((patch) => {
            if (!this.closed) this.opts.callbacks.onTelemetry(patch);
          })
          .catch(() => undefined);
      }
    }, STATS_INTERVAL_MS);
  }

  private clearTimers(): void {
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
    if (this.fallbackTimer) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
  }
}
