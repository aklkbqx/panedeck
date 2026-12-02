import { createHmac, randomBytes } from "node:crypto";
import { safeStringEqual, sha256Hex } from "../auth-net";
import type { RemoteProvider } from "../config";
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_REMOTE_SESSIONS,
  MAX_IDLE_TIMEOUT_MS,
  MAX_REMOTE_SESSIONS_CAP,
  MAX_REMOTE_TICKETS,
  MIN_IDLE_TIMEOUT_MS,
  MIN_REMOTE_SESSIONS_CAP,
  REMOTE_MAX_RATE_KEYS,
  REMOTE_TICKET_TTL_MS,
  REMOTE_TURN_TTL_SEC,
  type IceServerConfig,
  type RemoteRateLimitResult,
  type RemoteSessionCapabilities,
  type RemoteSessionInternalState,
  type RemoteSessionPublicState,
  type RemoteSessionRecord,
  type RemoteSessionView,
  type RemoteSignalSocketLike,
  type RemoteTicketRecord,
  type RemoteTransportKind,
} from "./types";

interface SlidingBucket {
  timestamps: number[];
}

export interface SlidingRateLimiter {
  consume(key: string): RemoteRateLimitResult;
  clearKey(key: string): void;
}

export function createSlidingRateLimiter(
  limit: number,
  windowMs: number,
  nowMs: () => number
): SlidingRateLimiter {
  const buckets = new Map<string, SlidingBucket>();

  const prune = (now: number) => {
    const cutoff = now - windowMs;
    for (const [k, b] of buckets) {
      b.timestamps = b.timestamps.filter((t) => t > cutoff);
      if (b.timestamps.length === 0) buckets.delete(k);
    }
  };

  return {
    consume(key: string): RemoteRateLimitResult {
      const now = nowMs();
      const cutoff = now - windowMs;
      let bucket = buckets.get(key);
      if (bucket) {
        bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);
      } else {
        if (buckets.size >= REMOTE_MAX_RATE_KEYS) prune(now);
        if (buckets.size >= REMOTE_MAX_RATE_KEYS) {
          const oldestKey = buckets.keys().next().value;
          if (oldestKey !== undefined) buckets.delete(oldestKey);
        }
        bucket = { timestamps: [] };
        buckets.set(key, bucket);
      }
      if (bucket.timestamps.length >= limit) {
        const oldest = bucket.timestamps[0] ?? now;
        const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
        return { allowed: false, retryAfterSec };
      }
      bucket.timestamps.push(now);
      return { allowed: true, retryAfterSec: 0 };
    },
    clearKey(key: string) {
      buckets.delete(key);
    },
  };
}

export interface RemoteTicketStore {
  readonly size: number;
  pruneExpired(): void;
  mint(session: RemoteSessionRecord, purpose: "connect" | "resume"): { ticket: string; expiresAtMs: number };
  popAndVerify(
    rawTicket: string,
    sid: string
  ): { ok: true; record: RemoteTicketRecord } | { ok: false; error: string };
  clearForSession(remoteSessionId: string): number;
  clearForSid(sid: string): number;
  clearExceptSid(keepSid: string): number;
  clearAll(): number;
}

/**
 * Single-use 256-bit SHA-256 hashed ticket store (30s TTL, max 8 concurrent pending tickets).
 * Tickets are atomically deleted on first lookup even on mismatch to prevent replay/oracle attacks.
 */
export function createRemoteTicketStore(nowMs: () => number): RemoteTicketStore {
  const tickets = new Map<string, RemoteTicketRecord>();

  const pruneExpired = () => {
    const now = nowMs();
    for (const [hash, rec] of tickets) {
      if (rec.expiresAtMs <= now) tickets.delete(hash);
    }
  };

  return {
    get size() {
      return tickets.size;
    },
    pruneExpired,
    mint(session, purpose) {
      pruneExpired();
      while (tickets.size >= MAX_REMOTE_TICKETS) {
        const oldestHash = tickets.keys().next().value;
        if (oldestHash === undefined) break;
        tickets.delete(oldestHash);
      }
      const raw = randomBytes(32).toString("hex");
      const hashHex = sha256Hex(raw);
      const expiresAtMs = nowMs() + REMOTE_TICKET_TTL_MS;
      tickets.set(hashHex, {
        hashHex,
        remoteSessionId: session.remoteSessionId,
        sid: session.sid,
        hostId: session.hostId,
        purpose,
        expiresAtMs,
      });
      return { ticket: raw, expiresAtMs };
    },
    popAndVerify(rawTicket, sid) {
      pruneExpired();
      const trimmed = rawTicket.trim();
      if (!trimmed || trimmed.length > 256) return { ok: false, error: "invalid_ticket" };
      const hashHex = sha256Hex(trimmed);
      const rec = tickets.get(hashHex);
      if (!rec) return { ok: false, error: "ticket_invalid_or_used" };
      tickets.delete(hashHex);
      if (rec.expiresAtMs <= nowMs()) return { ok: false, error: "ticket_expired" };
      if (!safeStringEqual(rec.sid, sid)) return { ok: false, error: "ticket_session_mismatch" };
      return { ok: true, record: rec };
    },
    clearForSession(remoteSessionId) {
      let removed = 0;
      for (const [hash, rec] of tickets) {
        if (rec.remoteSessionId === remoteSessionId) {
          tickets.delete(hash);
          removed++;
        }
      }
      return removed;
    },
    clearForSid(sid) {
      let removed = 0;
      for (const [hash, rec] of tickets) {
        if (safeStringEqual(rec.sid, sid)) {
          tickets.delete(hash);
          removed++;
        }
      }
      return removed;
    },
    clearExceptSid(keepSid) {
      let removed = 0;
      for (const [hash, rec] of tickets) {
        if (!safeStringEqual(rec.sid, keepSid)) {
          tickets.delete(hash);
          removed++;
        }
      }
      return removed;
    },
    clearAll() {
      const n = tickets.size;
      tickets.clear();
      return n;
    },
  };
}

function clampInt(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(val)));
}

export function resolveMaxRemoteSessions(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override)) {
    return clampInt(override, MIN_REMOTE_SESSIONS_CAP, MAX_REMOTE_SESSIONS_CAP);
  }
  const envVal = Number.parseInt(process.env.PANEDECK_MAX_REMOTE_SESSIONS ?? "", 10);
  if (Number.isInteger(envVal)) {
    return clampInt(envVal, MIN_REMOTE_SESSIONS_CAP, MAX_REMOTE_SESSIONS_CAP);
  }
  return DEFAULT_MAX_REMOTE_SESSIONS;
}

export function resolveRemoteIdleTimeoutMs(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override)) {
    return clampInt(override, MIN_IDLE_TIMEOUT_MS, MAX_IDLE_TIMEOUT_MS);
  }
  const envMinutes = Number.parseInt(process.env.PANEDECK_REMOTE_IDLE_MINUTES ?? "", 10);
  if (Number.isInteger(envMinutes)) {
    return clampInt(envMinutes * 60_000, MIN_IDLE_TIMEOUT_MS, MAX_IDLE_TIMEOUT_MS);
  }
  return DEFAULT_IDLE_TIMEOUT_MS;
}

/**
 * Mints ephemeral Coturn HMAC-SHA1 TURN credentials (`600s` TTL) from server-only `PANEDECK_TURN_SECRET`.
 * Fails closed: `turn:`/`turns:` URLs are omitted if no shared secret is configured.
 */
export function mintCoturnIceServers(opts: {
  sid: string;
  remoteSessionId: string;
  nowMs: number;
  turnUrls?: string[];
  turnSecret?: string;
}): IceServerConfig[] {
  const raw =
    opts.turnUrls ??
    (process.env.PANEDECK_TURN_URLS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  const urls = raw.filter((u) => /^(?:stun|stuns|turn|turns):/i.test(u));
  if (urls.length === 0) return [];

  const stunUrls = urls.filter((u) => /^stuns?:/i.test(u));
  const turnUrls = urls.filter((u) => /^turns?:/i.test(u));
  const out: IceServerConfig[] = [];
  if (stunUrls.length > 0) out.push({ urls: stunUrls });

  const secret = (opts.turnSecret ?? process.env.PANEDECK_TURN_SECRET ?? "").trim();
  if (turnUrls.length > 0 && secret.length > 0) {
    const exp = Math.floor(opts.nowMs / 1000) + REMOTE_TURN_TTL_SEC;
    const username = `${exp}:${opts.sid.slice(0, 8)}:${opts.remoteSessionId.slice(0, 8)}`;
    const credential = createHmac("sha1", secret).update(username).digest("base64");
    out.push({ urls: turnUrls, username, credential });
  }
  return out;
}

function toPublicState(state: RemoteSessionInternalState): RemoteSessionPublicState {
  switch (state) {
    case "pending_auth":
    case "connecting":
      return "pending";
    case "active":
      return "active";
    case "paused":
      return "paused";
    case "grace_handover":
      return "grace";
    case "closed":
      return "closed";
  }
}

export function toRemoteSessionView(
  rec: RemoteSessionRecord,
  currentSid?: string
): RemoteSessionView {
  return {
    id: rec.remoteSessionId,
    hostId: rec.hostId,
    hostLabel: rec.hostLabel,
    provider: rec.provider,
    transport: rec.transport,
    state: toPublicState(rec.state),
    startedAt: new Date(rec.createdAtMs).toISOString(),
    lastActivityAt: new Date(rec.lastActivityAtMs).toISOString(),
    hardExpiresAt: new Date(rec.hardExpiresAtMs).toISOString(),
    clientIp: rec.clientIp || undefined,
    deviceLabel: rec.deviceLabel,
    current: Boolean(currentSid && safeStringEqual(rec.sid, currentSid)),
    resumes: rec.resumeCount,
    lockOnDisconnect: rec.lockOnDisconnect,
  };
}

export function defaultTransportForProvider(provider: RemoteProvider): RemoteTransportKind {
  if (provider === "touchpad-only") return "touchpad";
  if (provider === "guacd-rdp-vnc" || provider === "ironrdp-sidecar") return "wss-webcodecs";
  return "webrtc-direct";
}

export function fallbackRemoteCapabilities(provider: RemoteProvider): RemoteSessionCapabilities {
  return {
    video: provider !== "touchpad-only" && provider !== "none",
    audio: provider === "apollo-webrtc" || provider === "sunshine-webrtc",
    virtualDisplay: provider === "apollo-webrtc",
    dualInputChannels:
      provider === "apollo-webrtc" || provider === "sunshine-webrtc" || provider === "ipkvm",
    wssWebCodecsFallback: provider !== "touchpad-only" && provider !== "none",
    clipboard: provider !== "touchpad-only" && provider !== "ipkvm" && provider !== "none",
    sasCombo: provider === "apollo-webrtc" || provider === "ipkvm",
    touchpadOnly: provider === "touchpad-only",
  };
}

export function safeSendSignalJson(
  socket: RemoteSignalSocketLike | null,
  payload: Record<string, unknown>
): void {
  if (!socket) return;
  try {
    socket.send(JSON.stringify(payload));
  } catch {
    // socket already closing/closed
  }
}

export function safeCloseSignalSocket(
  socket: RemoteSignalSocketLike | null,
  code: number,
  reason: string
): void {
  if (!socket) return;
  try {
    socket.close(code, reason.slice(0, 64));
  } catch {
    // ignore already-closed socket
  }
}
