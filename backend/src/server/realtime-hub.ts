export const MAX_WS_CLIENTS = 32;
export const MAX_SSE_CLIENTS = 32;

export interface WsSocketLike {
  send(data: string): unknown;
  close(code?: number, reason?: string): unknown;
}

export interface WsClientMeta {
  socket: WsSocketLike;
  serviceIndex: number | null;
  sidPrefix?: string;
  connectedAt: number;
  lastPongAt: number;
}

export interface RealtimeEventEnvelope {
  type: string;
  seq: number;
  ts: string;
  payload: Record<string, unknown>;
}

export interface RealtimeHub {
  readonly sseClients: Set<ReadableStreamDefaultController<Uint8Array>>;
  readonly wsClients: Map<WsSocketLike, WsClientMeta>;
  addWsClient(socket: WsSocketLike, opts?: { serviceIndex?: number | null; sidPrefix?: string }): boolean;
  removeWsClient(socket: WsSocketLike): void;
  setWsServiceIndex(socket: WsSocketLike, serviceIndex: number | null): void;
  touchWsPong(socket: WsSocketLike): void;
  pruneStaleWs(maxIdleMs?: number): number;
  addSseClient(ctrl: ReadableStreamDefaultController<Uint8Array>): boolean;
  removeSseClient(ctrl: ReadableStreamDefaultController<Uint8Array>): void;
  totalClients(): number;
  activeServiceIndices(): Array<number | null>;
  sendToSocket(socket: WsSocketLike, type: string, payload: Record<string, unknown>): void;
  emit(eventType: string, payload: Record<string, unknown>, opts?: { serviceIndex?: number | null }): void;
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
  const sseClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const wsClients = new Map<WsSocketLike, WsClientMeta>();
  let seq = 0;

  const notifyCount = () => {
    opts?.onClientCountChange?.(wsClients.size + sseClients.size);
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

  const emit = (
    eventType: string,
    payload: Record<string, unknown>,
    emitOpts?: { serviceIndex?: number | null }
  ) => {
    if (wsClients.size === 0 && sseClients.size === 0) return;
    const envelope = buildEnvelope(eventType, payload);
    if (wsClients.size > 0) {
      const serialized = JSON.stringify(envelope);
      const targetSvc = emitOpts?.serviceIndex;
      for (const [sock, meta] of wsClients) {
        if (targetSvc !== undefined && meta.serviceIndex !== targetSvc) continue;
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
      for (const ctrl of sseClients) {
        try {
          ctrl.enqueue(sseFrame);
        } catch {
          sseClients.delete(ctrl);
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
      wsClients.set(socket, {
        socket,
        serviceIndex: addOpts?.serviceIndex ?? null,
        sidPrefix: addOpts?.sidPrefix,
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
      if (meta) meta.serviceIndex = serviceIndex;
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
    addSseClient(ctrl) {
      if (sseClients.size >= maxSse) return false;
      sseClients.add(ctrl);
      notifyCount();
      return true;
    },
    removeSseClient(ctrl) {
      if (sseClients.delete(ctrl)) notifyCount();
    },
    totalClients: () => wsClients.size + sseClients.size,
    activeServiceIndices() {
      const out = new Set<number | null>();
      for (const meta of wsClients.values()) out.add(meta.serviceIndex);
      return Array.from(out);
    },
    sendToSocket,
    emit,
    closeAll(code = 1001, reason = "server_shutdown") {
      for (const sock of wsClients.keys()) {
        try {
          sock.close(code, reason);
        } catch {
          // ignore
        }
      }
      wsClients.clear();
      for (const ctrl of sseClients) {
        try {
          ctrl.close();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      notifyCount();
    },
  };
}
