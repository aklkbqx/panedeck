import { randomBytes } from "node:crypto";
import type { HostNode, HostRemoteConfig, MonitorConfig, RemoteProvider } from "../config";
import { defaultTransportForProvider, safeSendSignalJson } from "./ticket-store";
import {
  REMOTE_BACKGROUND_PAUSE_CAP_MS,
  REMOTE_FRAME,
  REMOTE_HARD_SESSION_CAP_MS,
  REMOTE_IDLE_WARN_BEFORE_MS,
  REMOTE_TICKET_TTL_MS,
  WSS_FALLBACK_MAX_BUFFERED_BYTES,
  WS_CLOSE_REMOTE_EXPIRED,
  WS_CLOSE_REMOTE_IDLE,
  type CreateRemoteSessionInput,
  type IceServerConfig,
  type RemoteProviderAdapter,
  type RemoteSessionRecord,
  type RemoteSignalSocketLike,
} from "./types";

export interface SessionExpiryVerdict {
  reason: string;
  code: number;
  auditKind?: string;
  warnRemainingSec?: number;
}

export function resolveEffectiveRemote(
  host: HostNode,
  config: MonitorConfig,
  touchpadOnly?: boolean
): { provider: RemoteProvider; remoteConfig: HostRemoteConfig } {
  if (touchpadOnly) {
    return {
      provider: "touchpad-only",
      remoteConfig: {
        ...(host.remote ?? { enabled: true, provider: "touchpad-only" }),
        enabled: true,
        provider: "touchpad-only",
      },
    };
  }
  const provider = host.remote?.provider ?? config.modules.remoteProvider;
  const remoteConfig: HostRemoteConfig = host.remote ?? {
    enabled: provider !== "none",
    provider,
  };
  return { provider, remoteConfig };
}

export interface ResumeExpiryVerdict {
  status: 409 | 410;
  error: string;
  terminateReason?: string;
  closeCode?: number;
}

export function checkSessionResumeEligibility(
  rec: RemoteSessionRecord,
  now: number
): ResumeExpiryVerdict | null {
  if (rec.state === "pending_auth") {
    return { status: 409, error: "session_not_authenticated" };
  }
  if (now >= rec.hardExpiresAtMs) {
    return {
      status: 410,
      error: "session_hard_expired",
      terminateReason: "hard_cap_reached",
      closeCode: WS_CLOSE_REMOTE_EXPIRED,
    };
  }
  if (rec.state === "grace_handover" && rec.graceUntilMs !== null && now > rec.graceUntilMs) {
    return {
      status: 410,
      error: "grace_window_expired",
      terminateReason: "grace_expired",
      closeCode: WS_CLOSE_REMOTE_EXPIRED,
    };
  }
  if (rec.state === "paused") {
    if (rec.pausedAtMs !== null && now - rec.pausedAtMs > REMOTE_BACKGROUND_PAUSE_CAP_MS) {
      return {
        status: 410,
        error: "pause_window_expired",
        terminateReason: "pause_timeout",
        closeCode: WS_CLOSE_REMOTE_IDLE,
      };
    }
    if (rec.pausedAtMs === null && rec.graceUntilMs !== null && now > rec.graceUntilMs) {
      return {
        status: 410,
        error: "grace_window_expired",
        terminateReason: "grace_expired",
        closeCode: WS_CLOSE_REMOTE_EXPIRED,
      };
    }
  }
  if (
    (rec.state === "active" || rec.state === "connecting") &&
    now - rec.lastActivityAtMs >= rec.idleTimeoutMs
  ) {
    return {
      status: 410,
      error: "idle_timeout",
      terminateReason: "idle_timeout",
      closeCode: WS_CLOSE_REMOTE_IDLE,
    };
  }
  return null;
}

export function classifyExpiredSession(
  rec: RemoteSessionRecord,
  now: number
): SessionExpiryVerdict | null {
  if (rec.state === "pending_auth" && now >= rec.pendingAuthDeadlineMs) {
    return { reason: "ticket_expired", code: WS_CLOSE_REMOTE_EXPIRED };
  }
  if (now >= rec.hardExpiresAtMs) {
    return {
      reason: "hard_cap_reached",
      code: WS_CLOSE_REMOTE_EXPIRED,
      auditKind: "remote_session_end",
    };
  }
  if (rec.state === "grace_handover" && rec.graceUntilMs !== null && now >= rec.graceUntilMs) {
    return {
      reason: "grace_expired",
      code: WS_CLOSE_REMOTE_EXPIRED,
      auditKind: "remote_session_end",
    };
  }
  if (rec.state === "paused") {
    if (rec.pausedAtMs !== null && now - rec.pausedAtMs >= REMOTE_BACKGROUND_PAUSE_CAP_MS) {
      return {
        reason: "pause_timeout",
        code: WS_CLOSE_REMOTE_IDLE,
        auditKind: "remote_session_idle_timeout",
      };
    }
    if (rec.pausedAtMs === null) {
      if (rec.graceUntilMs !== null && now >= rec.graceUntilMs) {
        return {
          reason: "grace_expired",
          code: WS_CLOSE_REMOTE_EXPIRED,
          auditKind: "remote_session_end",
        };
      }
      if (rec.graceUntilMs === null) {
        return {
          reason: "pause_timeout",
          code: WS_CLOSE_REMOTE_IDLE,
          auditKind: "remote_session_idle_timeout",
        };
      }
    }
  }
  if (rec.state === "active" || rec.state === "connecting") {
    const remainingMs = rec.idleTimeoutMs - (now - rec.lastActivityAtMs);
    if (remainingMs <= 0) {
      return {
        reason: "idle_timeout",
        code: WS_CLOSE_REMOTE_IDLE,
        auditKind: "remote_session_idle_timeout",
      };
    }
    if (remainingMs <= REMOTE_IDLE_WARN_BEFORE_MS && !rec.idleWarningSent) {
      return {
        reason: "",
        code: 0,
        warnRemainingSec: Math.max(1, Math.ceil(remainingMs / 1000)),
      };
    }
  }
  return null;
}

/**
 * Forwards provider binary media chunks to the client signaling socket with Tier 5 WSS
 * anti-head-of-line backpressure (`>128 KB` buffered drops non-keyframes and requests IDR).
 */
export function forwardProviderBinaryFrame(
  rec: RemoteSessionRecord,
  bytes: Uint8Array,
  idrRequested: Set<string>
): void {
  const sock = rec.signalSocket;
  if (!sock || rec.state === "closed") return;
  if (bytes.byteLength >= 6 && bytes[0] === REMOTE_FRAME.WSS_VIDEO_CHUNK) {
    const buffered = sock.getBufferedAmount?.() ?? 0;
    const isKey = bytes[5] === 1;
    if (buffered > WSS_FALLBACK_MAX_BUFFERED_BYTES && !isKey) {
      if (!idrRequested.has(rec.remoteSessionId)) {
        idrRequested.add(rec.remoteSessionId);
        void rec.providerHandle?.sendSignal({ type: "request_idr" }).catch(() => undefined);
      }
      return;
    }
    if (isKey) idrRequested.delete(rec.remoteSessionId);
  }
  try {
    sock.send(bytes);
  } catch {
    // close handler transitions into 30s grace handover
  }
}

function isSessionClosed(rec: RemoteSessionRecord): boolean {
  return rec.state === "closed";
}

type BufferedProviderFrame =
  | { kind: "json"; msg: Record<string, unknown> }
  | { kind: "binary"; bytes: Uint8Array };

const MAX_BUFFERED_PRE_AUTH_FRAMES = 64;
const deferredAuthSessions = new Set<string>();
const pendingProviderFlushes = new Map<string, { flush: () => void; clear: () => void }>();
const sessionFrameBuffers = new WeakMap<RemoteSessionRecord, BufferedProviderFrame[]>();

/**
 * Defers provider-emitted signaling/binary frames for `remoteSessionId` until the
 * signaling handler sends `{ type: "authenticated", ... }` and calls `flushPendingProviderFrames`.
 */
export function deferProviderFramesUntilAuth(remoteSessionId: string): void {
  deferredAuthSessions.add(remoteSessionId);
}

/**
 * Flushes any buffered pre-auth provider frames immediately after `{ type: "authenticated" }` is sent.
 */
export function flushPendingProviderFrames(remoteSessionId: string): void {
  deferredAuthSessions.delete(remoteSessionId);
  const entry = pendingProviderFlushes.get(remoteSessionId);
  if (!entry) return;
  pendingProviderFlushes.delete(remoteSessionId);
  entry.flush();
}

/**
 * Discards buffered pre-auth provider frames when auth or socket attach fails/closes early.
 */
export function discardPendingProviderFrames(remoteSessionId: string): void {
  deferredAuthSessions.delete(remoteSessionId);
  const entry = pendingProviderFlushes.get(remoteSessionId);
  if (!entry) return;
  pendingProviderFlushes.delete(remoteSessionId);
  entry.clear();
}

function getOrCreateFrameBuffer(rec: RemoteSessionRecord): BufferedProviderFrame[] {
  let buf = sessionFrameBuffers.get(rec);
  if (!buf) {
    buf = [];
    sessionFrameBuffers.set(rec, buf);
  }
  return buf;
}

function registerPendingFlush(
  rec: RemoteSessionRecord,
  buf: BufferedProviderFrame[],
  idrRequested: Set<string>
): void {
  if (!deferredAuthSessions.has(rec.remoteSessionId)) return;
  pendingProviderFlushes.set(rec.remoteSessionId, {
    flush: () => {
      const queued = buf.splice(0, buf.length);
      if (isSessionClosed(rec)) return;
      for (const frame of queued) {
        if (frame.kind === "json") {
          safeSendSignalJson(rec.signalSocket, frame.msg);
        } else {
          forwardProviderBinaryFrame(rec, frame.bytes, idrRequested);
        }
      }
    },
    clear: () => {
      buf.length = 0;
    },
  });
}

export async function attachProviderToSession(opts: {
  rec: RemoteSessionRecord;
  socket: RemoteSignalSocketLike;
  config: MonitorConfig;
  adapter: RemoteProviderAdapter | undefined;
  iceServers: IceServerConfig[];
  idrRequested: Set<string>;
  onSessionsChanged?: (reason: string) => void;
  onProviderClosed?: (reason: string) => void;
}): Promise<{ ok: true } | { ok: false; error: string; detail?: string }> {
  const { rec, socket, config, adapter, iceServers, idrRequested, onSessionsChanged, onProviderClosed } = opts;
  const buf = getOrCreateFrameBuffer(rec);
  registerPendingFlush(rec, buf, idrRequested);

  if (rec.providerHandle) {
    await rec.providerHandle.unpause().catch(() => undefined);
    return { ok: true };
  }
  rec.state = "connecting";
  if (!adapter) return { ok: true };
  const opened = await adapter.openSession({
    remoteSessionId: rec.remoteSessionId,
    host: rec.host,
    remoteConfig: rec.remoteConfig,
    provider: rec.provider,
    config,
    iceServers,
    viewport: rec.viewport,
    preferredCodec: rec.remoteConfig.preferredCodec,
    onSignalMessage: (msg) => {
      if (deferredAuthSessions.has(rec.remoteSessionId)) {
        if (buf.length < MAX_BUFFERED_PRE_AUTH_FRAMES) buf.push({ kind: "json", msg });
        return;
      }
      safeSendSignalJson(rec.signalSocket, msg);
    },
    onBinaryMessage: (bytes) => {
      if (deferredAuthSessions.has(rec.remoteSessionId)) {
        if (buf.length < MAX_BUFFERED_PRE_AUTH_FRAMES) {
          buf.push({ kind: "binary", bytes: new Uint8Array(bytes) });
        }
        return;
      }
      forwardProviderBinaryFrame(rec, bytes, idrRequested);
    },
    onTransportChanged: (nextTransport) => {
      rec.transport = nextTransport;
      onSessionsChanged?.("transport_changed");
    },
    onClosed: (reason) => {
      if (rec.state !== "closed") {
        const msg = { type: "provider_closed", reason };
        if (deferredAuthSessions.has(rec.remoteSessionId)) {
          if (buf.length < MAX_BUFFERED_PRE_AUTH_FRAMES) buf.push({ kind: "json", msg });
        } else {
          safeSendSignalJson(rec.signalSocket, msg);
        }
        onProviderClosed?.(reason);
      }
    },
  });
  if (!opened.ok) {
    discardPendingProviderFrames(rec.remoteSessionId);
    safeSendSignalJson(socket, {
      type: "provider_unavailable",
      provider: rec.provider,
      error: opened.error,
      ...(opened.detail ? { detail: opened.detail } : {}),
    });
    return { ok: false, error: opened.error, detail: opened.detail };
  }
  if (isSessionClosed(rec)) {
    discardPendingProviderFrames(rec.remoteSessionId);
    await opened.handle.close("session_closed_during_open").catch(() => undefined);
    return { ok: false, error: "session_closed_during_open" };
  }
  rec.providerHandle = opened.handle;
  rec.transport = opened.handle.transport;
  return { ok: true };
}

export function buildNewSessionRecord(opts: {
  input: CreateRemoteSessionInput;
  provider: RemoteProvider;
  remoteConfig: HostRemoteConfig;
  now: number;
  idleTimeoutMs: number;
  bearerTokenGen: number;
}): RemoteSessionRecord {
  const { input, provider, remoteConfig, now, idleTimeoutMs, bearerTokenGen } = opts;
  return {
    remoteSessionId: randomBytes(16).toString("hex"),
    hostId: input.host.id,
    hostLabel: input.host.label,
    host: input.host,
    remoteConfig,
    provider,
    transport: defaultTransportForProvider(provider),
    sid: input.sid,
    sidPrefix: input.sid.slice(0, 8),
    viaBearer: input.viaBearer,
    bearerTokenGen,
    clientIp: input.clientIp,
    deviceLabel: input.deviceLabel,
    state: "pending_auth",
    createdAtMs: now,
    hardExpiresAtMs: now + REMOTE_HARD_SESSION_CAP_MS,
    lastActivityAtMs: now,
    pausedAtMs: null,
    graceUntilMs: null,
    pendingAuthDeadlineMs: now + REMOTE_TICKET_TTL_MS,
    idleTimeoutMs,
    idleWarningSent: false,
    resumeCount: 0,
    lockOnDisconnect: Boolean(input.lockOnDisconnect),
    viewport: input.viewport,
    signalSocket: null,
    providerHandle: null,
  };
}

export async function routeAuthenticatedSignalToProvider(opts: {
  rec: RemoteSessionRecord;
  msg: Record<string, unknown>;
  now: number;
  mintIceServers: (sid: string, remoteSessionId: string) => IceServerConfig[];
  onSessionsChanged?: (reason: string) => void;
}): Promise<{ ok: boolean; error?: string }> {
  const { rec, msg, now, mintIceServers, onSessionsChanged } = opts;
  const type = String(msg.type ?? "");

  if (type === "stream_pause") {
    rec.state = "paused";
    rec.pausedAtMs = now;
    await rec.providerHandle?.pause().catch(() => undefined);
    onSessionsChanged?.("paused");
    return { ok: true };
  }
  if (type === "stream_resume") {
    rec.state = "active";
    rec.pausedAtMs = null;
    rec.lastActivityAtMs = now;
    rec.idleWarningSent = false;
    await rec.providerHandle?.unpause().catch(() => undefined);
    onSessionsChanged?.("resumed");
    return { ok: true };
  }
  if (type === "activity_keepalive") {
    rec.lastActivityAtMs = now;
    rec.idleWarningSent = false;
    return { ok: true };
  }
  if (type === "ping") {
    if (rec.provider === "touchpad-only" && rec.providerHandle) {
      return rec.providerHandle.sendSignal(msg);
    }
    return { ok: true };
  }
  if (type !== "telemetry_ping") {
    rec.lastActivityAtMs = now;
    rec.idleWarningSent = false;
  }
  if (type === "release_all") {
    await rec.providerHandle?.releaseAllInput().catch(() => undefined);
    return { ok: true };
  }
  if (type === "ice_restart") {
    const freshIce = mintIceServers(rec.sid, rec.remoteSessionId);
    safeSendSignalJson(rec.signalSocket, { type: "ice_servers", iceServers: freshIce });
    await rec.providerHandle?.resume(freshIce).catch(() => undefined);
    return { ok: true };
  }
  if (!rec.providerHandle) return { ok: false, error: "provider_not_attached" };
  if (type === "offer" && (msg.restart === true || msg.iceRestart === true)) {
    const freshIce = mintIceServers(rec.sid, rec.remoteSessionId);
    safeSendSignalJson(rec.signalSocket, { type: "ice_servers", iceServers: freshIce });
    return rec.providerHandle.sendSignal({ ...msg, restart: true, iceServers: freshIce });
  }
  return rec.providerHandle.sendSignal(msg);
}
