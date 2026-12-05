export const MAX_WS_CLIENTS = 32;
export const MAX_SSE_CLIENTS = 32;
export const MAX_SSE_BACKPRESSURE_STRIKES = 8;
export const WS_CLOSE_SESSION_REVOKED = 4401;

export interface WsSocketLike {
  send(data: string): unknown;
  close(code?: number, reason?: string): unknown;
}

export interface WsClientMeta {
  socket: WsSocketLike;
  serviceIndex: number | null;
  sid?: string;
  sidPrefix?: string;
  viaBearer?: boolean;
  connectedAt: number;
  lastPongAt: number;
}

export interface SseClientMeta {
  controller: ReadableStreamDefaultController<Uint8Array>;
  sid?: string;
  viaBearer?: boolean;
  connectedAt: number;
  backpressureStrikes: number;
  onClose?: () => void;
}

export interface RealtimeEventEnvelope {
  type: string;
  seq: number;
  ts: string;
  payload: Record<string, unknown>;
}

export interface RealtimeHub {
  readonly sseClients: Map<ReadableStreamDefaultController<Uint8Array>, SseClientMeta>;
  readonly wsClients: Map<WsSocketLike, WsClientMeta>;
  addWsClient(
    socket: WsSocketLike,
    opts?: { serviceIndex?: number | null; sid?: string; sidPrefix?: string; viaBearer?: boolean }
  ): boolean;
  removeWsClient(socket: WsSocketLike): void;
  setWsServiceIndex(socket: WsSocketLike, serviceIndex: number | null): void;
  touchWsPong(socket: WsSocketLike): void;
  pruneStaleWs(maxIdleMs?: number): number;
  addSseClient(
    ctrl: ReadableStreamDefaultController<Uint8Array>,
    opts?: { sid?: string; viaBearer?: boolean; onClose?: () => void }
  ): boolean;
  removeSseClient(ctrl: ReadableStreamDefaultController<Uint8Array>): void;
  totalClients(): number;
  activeServiceIndices(): Array<number | null>;
  sendToSocket(socket: WsSocketLike, type: string, payload: Record<string, unknown>): void;
  emit(eventType: string, payload: Record<string, unknown>, opts?: { serviceIndex?: number | null }): void;
  closeBySid(sid: string, reason?: string): number;
  closeExceptSid(keepSid: string, reason?: string): number;
  closeAllSessions(reason?: string): number;
  closeBearerClients(reason?: string): number;
  closeAll(code?: number, reason?: string): void;
}

export function createRealtimeHub(opts?: {
  maxWsClients?: number;
  maxSseClients?: number;
  onClientCountChange?: (total: number) => void;
}): RealtimeHub {
  const maxWs = opts?.maxWsClients ?? MAX_WS_CLIENTS;
  const maxSse = opts?.maxSseClients ?? MAX_SSE_CLIENTS;
  const sseEncoder = new TextEncoder();
  const sseClients = new Map<ReadableStreamDefaultController<Uint8Array>, SseClientMeta>();
  const wsClients = new Map<WsSocketLike, WsClientMeta>();
  let seq = 0;

  const notifyCount = () => {
    opts?.onClientCountChange?.(wsClients.size + sseClients.size);
  };

  const closeMatchingClients = (
    wsPredicate: (meta: WsClientMeta) => boolean,
    ssePredicate: (meta: SseClientMeta) => boolean,
    code: number,
    reason: string
  ): number => {
    let closed = 0;
    for (const [sock, meta] of [...wsClients.entries()]) {
      if (!wsPredicate(meta)) continue;
      wsClients.delete(sock);
      closed++;
      try {
        sock.close(code, reason);
      } catch {
        // ignore already-closed socket
      }
    }
    for (const [ctrl, meta] of [...sseClients.entries()]) {
      if (!ssePredicate(meta)) continue;
      sseClients.delete(ctrl);
      closed++;
      try {
        ctrl.close();
      } catch {
        // ignore already-closed stream
      }
      try {
        meta.onClose?.();
      } catch {
        // ignore cleanup errors
      }
    }
    if (closed > 0) notifyCount();
    return closed;
  };

  const buildEnvelope = (type: string, payload: Record<string, unknown>): RealtimeEventEnvelope => ({
    type,
    seq: ++seq,
    ts: new Date().toISOString(),
    payload,
  });

  const sendToSocket = (socket: WsSocketLike, type: string, payload: Record<string, unknown>) => {
    try {
      socket.send(JSON.stringify(buildEnvelope(type, payload)));
    } catch {
      if (wsClients.delete(socket)) notifyCount();
    }
  };

  const canonicalizeServiceIndex = (serviceIndex: number | null | undefined): number | null => {
    if (typeof serviceIndex !== "number" || !Number.isFinite(serviceIndex) || serviceIndex <= 0) {
      return null;
    }
    return serviceIndex;
  };

  const emit = (
    eventType: string,
    payload: Record<string, unknown>,
    emitOpts?: { serviceIndex?: number | null }
  ) => {
    if (wsClients.size === 0 && sseClients.size === 0) return;
    const envelope = buildEnvelope(eventType, payload);
    if (wsClients.size > 0) {
      const serialized = JSON.stringify(envelope);
      const targetSvc =
        emitOpts?.serviceIndex !== undefined ? canonicalizeServiceIndex(emitOpts.serviceIndex) : undefined;
      for (const [sock, meta] of wsClients) {
        if (targetSvc !== undefined && canonicalizeServiceIndex(meta.serviceIndex) !== targetSvc) continue;
        try {
          sock.send(serialized);
        } catch {
          wsClients.delete(sock);
          notifyCount();
        }
      }
    }
    if (sseClients.size > 0 && eventType !== "state_snapshot") {
      const sseFrame = sseEncoder.encode(
        `event: ${eventType}\ndata: ${JSON.stringify({ ...payload, timestamp: envelope.ts })}\n\n`
      );
      for (const [ctrl, meta] of [...sseClients.entries()]) {
        if (typeof ctrl.desiredSize === "number" && ctrl.desiredSize <= 0) {
          meta.backpressureStrikes++;
          if (meta.backpressureStrikes >= MAX_SSE_BACKPRESSURE_STRIKES) {
            sseClients.delete(ctrl);
            try {
              ctrl.close();
            } catch {
              // ignore already-closed stream
            }
            try {
              meta.onClose?.();
            } catch {
              // ignore
            }
            notifyCount();
          }
          continue;
        }
        meta.backpressureStrikes = 0;
        try {
          ctrl.enqueue(sseFrame);
        } catch {
          sseClients.delete(ctrl);
          try {
            meta.onClose?.();
          } catch {
            // ignore
          }
          notifyCount();
        }
      }
    }
  };

  return {
    sseClients,
    wsClients,
    addWsClient(socket, addOpts) {
      if (wsClients.size >= maxWs) return false;
      const now = Date.now();
      const sid = addOpts?.sid;
      wsClients.set(socket, {
        socket,
        serviceIndex: canonicalizeServiceIndex(addOpts?.serviceIndex),
        sid,
        sidPrefix: addOpts?.sidPrefix ?? (sid ? sid.slice(0, 8) : undefined),
        viaBearer: Boolean(addOpts?.viaBearer),
        connectedAt: now,
        lastPongAt: now,
      });
      notifyCount();
      return true;
    },
    removeWsClient(socket) {
      if (wsClients.delete(socket)) notifyCount();
    },
    setWsServiceIndex(socket, serviceIndex) {
      const meta = wsClients.get(socket);
      if (meta) meta.serviceIndex = canonicalizeServiceIndex(serviceIndex);
    },
    touchWsPong(socket) {
      const meta = wsClients.get(socket);
      if (meta) meta.lastPongAt = Date.now();
    },
    pruneStaleWs(maxIdleMs = 65_000) {
      const cutoff = Date.now() - maxIdleMs;
      let pruned = 0;
      for (const [sock, meta] of wsClients) {
        if (meta.lastPongAt < cutoff) {
          wsClients.delete(sock);
          pruned++;
          try {
            sock.close(4001, "heartbeat_timeout");
          } catch {
            // ignore
          }
        }
      }
      if (pruned > 0) notifyCount();
      return pruned;
    },
    addSseClient(ctrl, addOpts) {
      if (sseClients.size >= maxSse) return false;
      sseClients.set(ctrl, {
        controller: ctrl,
        sid: addOpts?.sid,
        viaBearer: Boolean(addOpts?.viaBearer),
        connectedAt: Date.now(),
        backpressureStrikes: 0,
        onClose: addOpts?.onClose,
      });
      notifyCount();
      return true;
    },
    removeSseClient(ctrl) {
      if (sseClients.delete(ctrl)) notifyCount();
    },
    totalClients: () => wsClients.size + sseClients.size,
    activeServiceIndices() {
      const out = new Set<number | null>();
      for (const meta of wsClients.values()) out.add(canonicalizeServiceIndex(meta.serviceIndex));
      return Array.from(out);
    },
    sendToSocket,
    emit,
    closeBySid(sid, reason = "session_revoked") {
      if (!sid) return 0;
      return closeMatchingClients(
        (m) => m.sid === sid,
        (m) => m.sid === sid,
        WS_CLOSE_SESSION_REVOKED,
        reason
      );
    },
    closeExceptSid(keepSid, reason = "session_revoked") {
      return closeMatchingClients(
        (m) => Boolean(m.sid) && m.sid !== keepSid,
        (m) => Boolean(m.sid) && m.sid !== keepSid,
        WS_CLOSE_SESSION_REVOKED,
        reason
      );
    },
    closeAllSessions(reason = "session_revoked") {
      return closeMatchingClients(
        (m) => Boolean(m.sid) && !m.viaBearer,
        (m) => Boolean(m.sid) && !m.viaBearer,
        WS_CLOSE_SESSION_REVOKED,
        reason
      );
    },
    closeBearerClients(reason = "token_rotated") {
      return closeMatchingClients(
        (m) => Boolean(m.viaBearer),
        (m) => Boolean(m.viaBearer),
        WS_CLOSE_SESSION_REVOKED,
        reason
      );
    },
    closeAll(code = 1001, reason = "server_shutdown") {
      closeMatchingClients(
        () => true,
        () => true,
        code,
        reason
      );
    },
  };
}
