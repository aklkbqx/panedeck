import { validateBinaryInputFrame, validateClipboardText } from "./providers";
import {
  deferProviderFramesUntilAuth,
  discardPendingProviderFrames,
  flushPendingProviderFrames,
} from "./session-lifecycle";
import {
  guardRemoteWsUpgrade,
  isBearerBlockedInTunnel,
  parseInboundSignalMessage,
  sanitizeQualityHint,
  sanitizeViewportInput,
  type RemoteWsConnState,
  type RemoteWsUpgradeMeta,
} from "./signal-guard";
import { safeCloseSignalSocket, safeSendSignalJson } from "./ticket-store";
import {
  REMOTE_AUTH_DEADLINE_MS,
  REMOTE_FRAME,
  WS_CLOSE_REMOTE_UNAUTHORIZED,
  type RemoteController,
  type RemoteRouteContext,
  type RemoteSignalSocketLike,
} from "./types";

export {
  guardRemoteWsUpgrade,
  isBearerBlockedInTunnel,
  parseInboundSignalMessage,
  sanitizeQualityHint,
  sanitizeViewportInput,
  type RemoteWsConnState,
  type RemoteWsUpgradeMeta,
};

const FORWARDED_SIGNAL_TYPES = new Set([
  "offer",
  "answer",
  "ice_candidate",
  "ice_restart",
  "request_pli",
  "stream_pause",
  "stream_resume",
  "release_all",
  "combo",
  "wss_fallback_activate",
  "hello",
  "telemetry_ping",
]);

export function clearConnAuthTimer(state: RemoteWsConnState | undefined): void {
  if (state?.authTimer) {
    clearTimeout(state.authTimer);
    state.authTimer = null;
  }
}

export function initRemoteSignalConnection(
  ctx: RemoteRouteContext,
  raw: RemoteSignalSocketLike,
  meta: RemoteWsUpgradeMeta
): RemoteWsConnState {
  const state: RemoteWsConnState = {
    meta,
    authenticated: false,
    authenticating: false,
    closed: false,
    remoteSessionId: null,
    authTimer: null,
  };
  state.authTimer = setTimeout(() => {
    if (!state.authenticated && !state.authenticating && !state.closed) {
      ctx.auth.audit.record({
        kind: "remote_session_auth",
        ok: false,
        clientIp: meta.clientIp,
        sidPrefix: meta.sid.slice(0, 8),
        detail: "reason=auth_timeout",
      });
      safeCloseSignalSocket(raw, WS_CLOSE_REMOTE_UNAUTHORIZED, "auth_timeout");
    }
  }, REMOTE_AUTH_DEADLINE_MS);
  if (typeof (state.authTimer as { unref?: () => void }).unref === "function") {
    (state.authTimer as { unref: () => void }).unref();
  }
  return state;
}

async function handleFirstFrameAuth(
  ctx: RemoteRouteContext,
  controller: RemoteController,
  raw: RemoteSignalSocketLike,
  state: RemoteWsConnState,
  parsed:
    | { kind: "binary"; bytes: Uint8Array }
    | { kind: "json"; payload: Record<string, unknown> }
): Promise<void> {
  if (state.authenticating) {
    safeSendSignalJson(raw, { type: "error", error: "auth_in_progress" });
    return;
  }
  clearConnAuthTimer(state);
  if (
    parsed.kind !== "json" ||
    parsed.payload.type !== "auth" ||
    typeof parsed.payload.ticket !== "string"
  ) {
    ctx.auth.audit.record({
      kind: "remote_session_auth",
      ok: false,
      clientIp: state.meta.clientIp,
      sidPrefix: state.meta.sid.slice(0, 8),
      detail: "reason=auth_frame_required",
    });
    safeCloseSignalSocket(raw, WS_CLOSE_REMOTE_UNAUTHORIZED, "auth_required");
    return;
  }

  const consumed = controller.consumeTicket(parsed.payload.ticket, state.meta.sid);
  if (!consumed.ok) {
    ctx.auth.audit.record({
      kind: "remote_session_auth",
      ok: false,
      clientIp: state.meta.clientIp,
      sidPrefix: state.meta.sid.slice(0, 8),
      detail: `reason=${consumed.error}`,
    });
    safeCloseSignalSocket(raw, WS_CLOSE_REMOTE_UNAUTHORIZED, consumed.error);
    return;
  }

  const remoteSessionId = consumed.session.remoteSessionId;
  state.authenticating = true;
  deferProviderFramesUntilAuth(remoteSessionId, raw);
  let attached: Awaited<ReturnType<RemoteController["attachSignalSocket"]>>;
  try {
    attached = await controller.attachSignalSocket(
      remoteSessionId,
      raw,
      ctx.store.read(),
      () => state.closed
    );
  } catch (err) {
    state.authenticating = false;
    discardPendingProviderFrames(remoteSessionId, raw);
    throw err;
  }
  state.authenticating = false;
  if (!attached.ok || state.closed) {
    discardPendingProviderFrames(remoteSessionId, raw);
    const errReason = attached.ok ? "socket_closed_during_attach" : attached.error;
    ctx.auth.audit.record({
      kind: "remote_session_auth",
      ok: false,
      clientIp: state.meta.clientIp,
      sidPrefix: state.meta.sid.slice(0, 8),
      detail: `rsid=${remoteSessionId.slice(0, 8)} reason=${errReason}`,
    });
    safeCloseSignalSocket(raw, WS_CLOSE_REMOTE_UNAUTHORIZED, errReason);
    return;
  }

  state.authenticated = true;
  state.remoteSessionId = attached.session.remoteSessionId;
  ctx.auth.audit.record({
    kind: "remote_session_auth",
    ok: true,
    clientIp: state.meta.clientIp,
    sidPrefix: state.meta.sid.slice(0, 8),
    detail: `rsid=${attached.session.remoteSessionId.slice(0, 8)} purpose=${consumed.purpose}`,
  });
  safeSendSignalJson(raw, {
    type: "authenticated",
    sessionId: attached.session.remoteSessionId,
    hostId: attached.session.hostId,
    hostLabel: attached.session.hostLabel,
    provider: attached.session.provider,
    transport: attached.session.transport,
    idleTimeoutSec: Math.round(attached.session.idleTimeoutMs / 1000),
    hardExpiresAt: new Date(attached.session.hardExpiresAtMs).toISOString(),
  });
  flushPendingProviderFrames(attached.session.remoteSessionId, raw);
}

async function handleClipboardSignal(
  ctx: RemoteRouteContext,
  controller: RemoteController,
  raw: RemoteSignalSocketLike,
  conn: RemoteWsConnState,
  sessionId: string,
  msg: Record<string, unknown>
): Promise<void> {
  const rl = controller.checkClipboardRateLimit(sessionId);
  if (!rl.allowed) {
    safeSendSignalJson(raw, {
      type: "error",
      error: "clipboard_rate_limited",
      retryAfterSec: rl.retryAfterSec,
    });
    return;
  }
  const sess = controller.getSession(sessionId);
  if (sess && (sess.provider === "touchpad-only" || sess.provider === "ipkvm")) {
    ctx.auth.audit.record({
      kind: "remote_clipboard_sync",
      ok: false,
      clientIp: conn.meta.clientIp,
      sidPrefix: conn.meta.sid.slice(0, 8),
      detail: `rsid=${sessionId.slice(0, 8)} error=clipboard_not_supported`,
    });
    safeSendSignalJson(raw, { type: "error", error: "clipboard_not_supported" });
    return;
  }
  if (msg.type === "clipboard_set") {
    const valid = validateClipboardText(msg.text);
    if (!valid.ok) {
      safeSendSignalJson(raw, { type: "error", error: valid.error });
      return;
    }
    const res = await controller.handleSignalMessage(sessionId, {
      type: "clipboard_set",
      text: valid.text,
    });
    ctx.auth.audit.record({
      kind: "remote_clipboard_sync",
      ok: res.ok,
      clientIp: conn.meta.clientIp,
      sidPrefix: conn.meta.sid.slice(0, 8),
      detail: `rsid=${sessionId.slice(0, 8)} dir=c2h bytes=${valid.bytes}${res.ok ? "" : ` error=${res.error ?? "clipboard_failed"}`}`,
    });
    if (!res.ok) {
      safeSendSignalJson(raw, { type: "error", error: res.error ?? "clipboard_failed" });
    }
    return;
  }
  const res = await controller.handleSignalMessage(sessionId, { type: "clipboard_get" });
  ctx.auth.audit.record({
    kind: "remote_clipboard_sync",
    ok: res.ok,
    clientIp: conn.meta.clientIp,
    sidPrefix: conn.meta.sid.slice(0, 8),
    detail: `rsid=${sessionId.slice(0, 8)} dir=h2c bytes=0${res.ok ? "" : ` error=${res.error ?? "clipboard_failed"}`}`,
  });
  if (!res.ok) {
    safeSendSignalJson(raw, { type: "error", error: res.error ?? "clipboard_failed" });
  }
}

export async function dispatchRemoteSignalMessage(
  ctx: RemoteRouteContext,
  controller: RemoteController,
  raw: RemoteSignalSocketLike,
  state: RemoteWsConnState,
  rawMsg: unknown
): Promise<void> {
  const parsed = parseInboundSignalMessage(rawMsg);
  if (parsed.kind === "error") {
    safeSendSignalJson(raw, { type: "error", error: parsed.error });
    if (!state.authenticated) safeCloseSignalSocket(raw, WS_CLOSE_REMOTE_UNAUTHORIZED, parsed.error);
    return;
  }

  if (!state.authenticated) {
    await handleFirstFrameAuth(ctx, controller, raw, state, parsed);
    return;
  }

  const sessionId = state.remoteSessionId!;
  if (parsed.kind === "binary") {
    const valid = validateBinaryInputFrame(parsed.bytes);
    if (!valid.ok) {
      safeSendSignalJson(raw, { type: "error", error: valid.error ?? "invalid_input_frame" });
      return;
    }
    const res = await controller.handleSignalBinary(sessionId, parsed.bytes);
    if (!res.ok && valid.opcode !== REMOTE_FRAME.MOUSE_REL && valid.opcode !== REMOTE_FRAME.WHEEL) {
      safeSendSignalJson(raw, { type: "error", error: res.error ?? "input_dispatch_failed" });
    }
    return;
  }

  const msg = parsed.payload;
  const type = typeof msg.type === "string" ? msg.type : "";
  if (type === "ping") {
    safeSendSignalJson(raw, {
      type: "pong",
      ...(typeof msg.ts === "number" ? { ts: msg.ts } : {}),
      serverTs: Date.now(),
    });
    await controller.handleSignalMessage(sessionId, { type: "ping" });
    return;
  }
  if (type === "activity_keepalive") {
    const res = await controller.handleSignalMessage(sessionId, { type: "activity_keepalive" });
    if (res.ok) {
      safeSendSignalJson(raw, { type: "activity_ack", serverTs: Date.now() });
    } else if (res.error) {
      safeSendSignalJson(raw, { type: "error", error: res.error });
    }
    return;
  }
  if (type === "clipboard_set" || type === "clipboard_get") {
    await handleClipboardSignal(ctx, controller, raw, state, sessionId, msg);
    return;
  }
  if (type === "resize_display") {
    const viewport = sanitizeViewportInput(msg);
    if (!viewport) {
      safeSendSignalJson(raw, { type: "error", error: "invalid_viewport" });
      return;
    }
    const res = await controller.handleSignalMessage(sessionId, {
      type: "resize_display",
      ...viewport,
    });
    if (!res.ok && res.error && res.error !== "provider_not_attached") {
      safeSendSignalJson(raw, { type: "error", error: res.error });
    }
    return;
  }
  if (type === "quality_hint") {
    const hint = sanitizeQualityHint(msg);
    if (!hint) {
      safeSendSignalJson(raw, { type: "error", error: "invalid_quality_hint" });
      return;
    }
    const res = await controller.handleSignalMessage(sessionId, {
      type: "quality_hint",
      ...hint,
    });
    if (!res.ok && res.error && res.error !== "provider_not_attached") {
      safeSendSignalJson(raw, { type: "error", error: res.error });
    }
    return;
  }
  // Map legacy/client transport-switch alias cleanly to canonical `wss_fallback_activate`
  if (type === "switch_transport" && msg.transport === "wss-webcodecs") {
    const res = await controller.handleSignalMessage(sessionId, {
      type: "wss_fallback_activate",
    });
    if (!res.ok && res.error && res.error !== "provider_not_attached") {
      safeSendSignalJson(raw, { type: "error", error: res.error });
    }
    return;
  }
  if (FORWARDED_SIGNAL_TYPES.has(type)) {
    const res = await controller.handleSignalMessage(sessionId, msg);
    if (!res.ok && res.error && res.error !== "provider_not_attached") {
      safeSendSignalJson(raw, { type: "error", error: res.error });
    }
    return;
  }
  safeSendSignalJson(raw, { type: "error", error: "unknown_signal_type" });
}
