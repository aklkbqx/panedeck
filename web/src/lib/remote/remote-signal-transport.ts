import type { IceServerConfig } from "../api";
import { origin } from "../api-client";
import type { ExtendedRemoteTelemetryStats } from "../../state/remote-telemetry-store";
import { REMOTE_OPCODE } from "./remote-input-encoder";
import {
  buildSignalWsUrl,
  parseDisplayInfoMessage,
  type RemoteDisplayInfo,
} from "./remote-webrtc-stats";

export type SignalKilledReason =
  | "session_revoked"
  | "remote_killed"
  | "session_takeover"
  | "idle_timeout"
  | "session_expired"
  | string;

export interface SocketDroppedInfo {
  code: number;
  reason: string;
  wasAuthenticated: boolean;
}

export interface RemoteSignalHandlers {
  onAuthenticated: (isResume: boolean, transport?: string) => void;
  onTransportChanged?: (transport: string) => void;
  onSignalError: (reason: string) => void;
  onNonFatalError?: (reason: string) => void;
  onAnswer: (sdp: string) => void;
  onIceCandidate: (candidate: RTCIceCandidateInit) => void;
  onIceServers: (iceServers: IceServerConfig[]) => void;
  onVideoConfig: (cfg: {
    codec: string;
    codedWidth: number;
    codedHeight: number;
    description?: ArrayBuffer;
  }) => void;
  onVideoChunk: (timestampUs: number, isKey: boolean, payload: ArrayBuffer) => void;
  onAudioChunk?: (timestampUs: number, payload: ArrayBuffer) => void;
  onDisplayInfo: (info: RemoteDisplayInfo) => void;
  onClipboardData: (text: string) => void;
  onPong: () => void;
  onIdleWarning: (remainingSec: number) => void;
  onSessionKilled: (reason: SignalKilledReason) => void;
  onSocketDropped: (info: SocketDroppedInfo) => void;
  onTelemetry: (patch: Partial<ExtendedRemoteTelemetryStats>) => void;
}

const FATAL_SIGNAL_ERRORS = new Set([
  "session_closed",
  "session_closed_during_open",
  "session_not_found",
  "remote_session_not_found",
  "session_hard_expired",
  "session_expired",
  "session_revoked",
  "session_owner_mismatch",
  "grace_window_expired",
  "pause_window_expired",
  "bearer_token_rotated",
  "provider_unavailable",
  "provider_closed",
  "gateway_closed",
  "gateway_ws_not_open",
  "agent_input_ws_closed",
  "agent_input_ws_not_open",
  "auth_error",
  "auth_in_progress",
  "auth_timeout",
  "auth_required",
  "invalid_ticket",
  "ticket_invalid_or_used",
  "ticket_expired",
  "ticket_session_mismatch",
  "unauthorized",
]);

function decodeBase64ToArrayBuffer(b64: string): ArrayBuffer | undefined {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  } catch {
    // Malformed base64 codec description; configure decoder without extra description
    return undefined;
  }
}

function mapTerminalCloseCode(
  code: number,
  rawReason: string
): { kind: "killed" | "error"; reason: SignalKilledReason } | null {
  const cleanReason = rawReason.trim();
  if (code === 4401) {
    if (!cleanReason || cleanReason === "session_revoked") {
      return { kind: "killed", reason: "session_revoked" };
    }
    return { kind: "error", reason: cleanReason };
  }
  if (code === 4408) return { kind: "killed", reason: "remote_killed" };
  if (code === 4409) return { kind: "killed", reason: "session_takeover" };
  if (code === 4410) return { kind: "killed", reason: "idle_timeout" };
  if (code === 4411) return { kind: "killed", reason: "session_expired" };
  return null;
}

/**
 * Manages the `/api/remote/signal` WebSocket connection, first-frame `{ type: "auth", ticket }`,
 * binary WSS video chunk framing, and normalized server signal dispatch.
 */
export class RemoteSignalTransport {
  private ws: WebSocket | null = null;
  private closed = false;
  private authenticated = false;
  private readonly handlers: RemoteSignalHandlers;

  constructor(handlers: RemoteSignalHandlers) {
    this.handlers = handlers;
  }

  open(ticket: string, isResume: boolean): void {
    this.closed = false;
    this.authenticated = false;
    this.closeSocketOnly("signal_reconnect");

    const ws = new WebSocket(buildSignalWsUrl(origin));
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      if (this.closed || this.ws !== ws) {
        ws.close();
        return;
      }
      ws.send(JSON.stringify({ type: "auth", ticket }));
    };

    ws.onmessage = (ev) => {
      if (this.closed || this.ws !== ws) return;
      if (ev.data instanceof ArrayBuffer) {
        this.handleBinaryFrame(ev.data);
      } else if (typeof ev.data === "string") {
        this.handleTextMessage(ev.data, isResume);
      }
    };

    ws.onclose = (ev) => {
      if (this.closed || this.ws !== ws) return;
      this.ws = null;
      const wasAuthenticated = this.authenticated;
      const terminal = mapTerminalCloseCode(ev.code, ev.reason || "");
      if (terminal) {
        if (terminal.kind === "error") this.handlers.onSignalError(terminal.reason);
        else this.handlers.onSessionKilled(terminal.reason);
        return;
      }
      this.handlers.onSocketDropped({
        code: ev.code,
        reason: (ev.reason || "").trim(),
        wasAuthenticated,
      });
    };
  }

  get isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  sendJson(obj: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  sendRaw(data: string | ArrayBuffer): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(data);
    return true;
  }

  close(): void {
    this.closed = true;
    this.closeSocketOnly("client_disconnect");
  }

  private closeSocketOnly(reason: string): void {
    try {
      this.ws?.close(1000, reason);
    } catch {
      // ignore close errors
    }
    this.ws = null;
  }

  private handleBinaryFrame(buf: ArrayBuffer): void {
    if (buf.byteLength <= 10) return;
    const dv = new DataView(buf);
    const opcode = dv.getUint8(0);
    const tsMs = dv.getUint32(1, true);
    if (opcode === REMOTE_OPCODE.VIDEO_CHUNK) {
      const isKey = dv.getUint8(5) === 1;
      this.handlers.onVideoChunk(tsMs * 1000, isKey, buf.slice(10));
      return;
    }
    if (opcode === REMOTE_OPCODE.AUDIO_CHUNK) {
      this.handlers.onAudioChunk?.(tsMs * 1000, buf.slice(10));
    }
  }

  private handleTextMessage(raw: string, isResume: boolean): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      // Ignore malformed non-JSON signaling frames instead of tearing down session
      return;
    }

    const type = String(msg.type ?? "");
    if (type === "authenticated" || type === "auth_ok") {
      this.authenticated = true;
      const transport = typeof msg.transport === "string" ? msg.transport : undefined;
      this.handlers.onAuthenticated(isResume, transport);
      return;
    }
    if (type === "auth_error") {
      this.handlers.onSignalError(String(msg.error ?? msg.reason ?? "auth_error"));
    } else if (type === "error") {
      const reason = String(msg.error ?? msg.reason ?? "signal_error");
      if (!this.authenticated || FATAL_SIGNAL_ERRORS.has(reason)) {
        this.handlers.onSignalError(reason);
      } else {
        this.handlers.onNonFatalError?.(reason);
      }
    } else if (type === "provider_unavailable") {
      this.handlers.onSignalError("provider_unavailable");
    } else if (type === "provider_closed") {
      this.handlers.onSignalError(String(msg.reason ?? "provider_closed"));
    } else if (type === "answer" && typeof msg.sdp === "string") {
      this.handlers.onAnswer(msg.sdp);
    } else if (type === "ice_candidate" && msg.candidate) {
      this.handlers.onIceCandidate(msg.candidate as RTCIceCandidateInit);
    } else if (type === "ice_servers" && Array.isArray(msg.iceServers)) {
      this.handlers.onIceServers(msg.iceServers as IceServerConfig[]);
    } else if (type === "video_config") {
      const description =
        typeof msg.description === "string"
          ? decodeBase64ToArrayBuffer(msg.description)
          : undefined;
      this.handlers.onVideoConfig({
        codec: String(msg.codec ?? "avc1.42E028"),
        codedWidth: Number(msg.width ?? 1920),
        codedHeight: Number(msg.height ?? 1080),
        ...(description ? { description } : {}),
      });
    } else if (type === "display_info") {
      const info = parseDisplayInfoMessage(msg);
      this.handlers.onDisplayInfo(info);
      this.handlers.onTelemetry({
        resolution: `${info.width}x${info.height}`,
        virtualDisplayActive: info.isVirtual,
      });
    } else if (type === "clipboard_data" && typeof msg.text === "string") {
      this.handlers.onClipboardData(msg.text);
    } else if (type === "pong") {
      this.handlers.onPong();
    } else if (type === "idle_warning") {
      const remaining =
        typeof msg.remainingSec === "number"
          ? msg.remainingSec
          : typeof msg.secondsRemaining === "number"
            ? msg.secondsRemaining
            : 60;
      this.handlers.onIdleWarning(remaining);
    } else if (type === "transport_changed" && typeof msg.transport === "string") {
      this.handlers.onTransportChanged?.(msg.transport);
    } else if (type === "killed" || type === "session_evicted") {
      this.handlers.onSessionKilled(String(msg.reason ?? type));
    }
  }
}

export function bindRemotePageLifecycle(handlers: {
  onHidden: () => void;
  onVisible: () => void;
  onOnline: () => void;
  onBlur: () => void;
}): () => void {
  const onVis = () => {
    if (document.visibilityState === "hidden") handlers.onHidden();
    else handlers.onVisible();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
  if (typeof window !== "undefined") {
    window.addEventListener("online", handlers.onOnline);
    window.addEventListener("blur", handlers.onBlur);
  }
  return () => {
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis);
    if (typeof window !== "undefined") {
      window.removeEventListener("online", handlers.onOnline);
      window.removeEventListener("blur", handlers.onBlur);
    }
  };
}
