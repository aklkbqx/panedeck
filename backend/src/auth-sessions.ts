import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  atomicWriteJson0600,
  atomicWriteText0600,
  formatPairCode,
  safeStringEqual,
  sha256Hex,
  summarizeDeviceLabel,
} from "./auth-net";
import {
  buildClearManualLockCookies,
  csrfCookieName,
  sessionCookieName,
} from "./auth-scope";
import {
  INITIAL_BOOTSTRAP_STEP_UP_SEC,
  LAUNCH_TICKET_TTL_SEC,
  LEGACY_SESSION_COOKIE_NAME,
  MAX_PAIR_CODES,
  MAX_SESSIONS,
  PAIR_ALPHABET,
  PAIR_CODE_TTL_SEC,
  PIN_REGEX,
  PIN_SCRYPT_OPTS,
  SESSION_IDLE_TTL_SEC,
  SESSION_MAX_TTL_SEC,
  STEP_UP_TTL_SEC,
  type AuthKeysStore,
  type AuthManager,
  type AuthMethod,
  type PendingPairCode,
  type PendingTicket,
  type SessionRecord,
  type SessionStoreFile,
} from "./auth-types";

export const MAX_LAUNCH_TICKETS = 32;

export type SessionEvictionReason = "max_sessions" | "replaced" | "expired";
export type SessionEvictionListener = (sid: string, reason: SessionEvictionReason) => void;

export function loadOrInitToken(enabled: boolean, tokenFilePath: string, override?: string): string {
  const cleanOverride = override?.trim();
  if (cleanOverride) return cleanOverride;
  if (!enabled) return randomBytes(32).toString("base64url");
  if (existsSync(tokenFilePath)) {
    const existing = readFileSync(tokenFilePath, "utf8").trim();
    if (existing.length >= 32) return existing;
  }
  const fresh = randomBytes(32).toString("base64url");
  atomicWriteText0600(tokenFilePath, fresh + "\n");
  return fresh;
}

export function loadOrInitKeys(enabled: boolean, keysFilePath: string): AuthKeysStore {
  if (enabled && existsSync(keysFilePath)) {
    try {
      const parsed = JSON.parse(readFileSync(keysFilePath, "utf8")) as Partial<AuthKeysStore>;
      if (parsed.signingKeyHex && parsed.userHandleHex) {
        const validPin =
          parsed.pinHash &&
          parsed.pinHash.algorithm === "scrypt-v1" &&
          typeof parsed.pinHash.saltHex === "string" &&
          parsed.pinHash.saltHex.length >= 16 &&
          typeof parsed.pinHash.hashHex === "string" &&
          parsed.pinHash.hashHex.length >= 32
            ? parsed.pinHash
            : undefined;
        return {
          version: 2,
          signingKeyHex: parsed.signingKeyHex,
          userHandleHex: parsed.userHandleHex,
          allowWebTokenLogin: parsed.allowWebTokenLogin ?? "auto",
          ...(validPin ? { pinHash: validPin } : {}),
          updatedAt: parsed.updatedAt ?? new Date().toISOString(),
        };
      }
    } catch {
      // reinitialize corrupted keys file
    }
  }
  const fresh: AuthKeysStore = {
    version: 2,
    signingKeyHex: randomBytes(32).toString("hex"),
    userHandleHex: randomBytes(16).toString("hex"),
    allowWebTokenLogin: "auto",
    updatedAt: new Date().toISOString(),
  };
  if (enabled) atomicWriteJson0600(keysFilePath, fresh);
  return fresh;
}

export function loadSessionsFromDisk(enabled: boolean, sessionsFilePath: string): Map<string, SessionRecord> {
  const map = new Map<string, SessionRecord>();
  if (!enabled || !existsSync(sessionsFilePath)) return map;
  try {
    const parsed = JSON.parse(readFileSync(sessionsFilePath, "utf8")) as Partial<SessionStoreFile>;
    const now = Date.now();
    if (parsed.sessions && typeof parsed.sessions === "object") {
      for (const [sid, rec] of Object.entries(parsed.sessions)) {
        if (!rec || !rec.expiresAt) continue;
        const expMs = Date.parse(rec.expiresAt);
        const idleMs = Date.parse(rec.idleExpiresAt || rec.expiresAt);
        if (Number.isFinite(expMs) && expMs > now && idleMs > now) {
          map.set(sid, { ...rec, sid });
        }
      }
    }
  } catch {
    // start clean
  }
  return map;
}

export function derivePinScrypt(pin: string, salt: Buffer): Buffer {
  return scryptSync(pin, salt, 32, PIN_SCRYPT_OPTS) as Buffer;
}

export function verifyPinAgainstHash(enabled: boolean, keys: AuthKeysStore, candidate: string): boolean {
  if (!enabled) return true;
  const trimmed = candidate.trim();
  if (!PIN_REGEX.test(trimmed) || !keys.pinHash) return false;
  try {
    const salt = Buffer.from(keys.pinHash.saltHex, "hex");
    const expected = Buffer.from(keys.pinHash.hashHex, "hex");
    if (salt.length < 16 || expected.length !== 32) return false;
    const derived = derivePinScrypt(trimmed, salt);
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    // Corrupted scrypt salt/hash hex or derivation error; fail-closed rejecting PIN
    return false;
  }
}

export function createPairingAndTicketStore() {
  const pairCodes = new Map<string, PendingPairCode>();
  const launchTickets = new Map<string, PendingTicket>();

  const pruneMap = <T extends { expiresAtMs: number }>(map: Map<string, T>, now: number) => {
    for (const [k, v] of map.entries()) {
      if (v.expiresAtMs <= now) map.delete(k);
    }
  };

  return {
    createPairingCode: (ttlSec = PAIR_CODE_TTL_SEC) => {
      const ttl = ttlSec > 0 ? ttlSec : PAIR_CODE_TTL_SEC;
      const bytes = randomBytes(12);
      let raw = "";
      for (let i = 0; i < 12; i++) raw += PAIR_ALPHABET[bytes[i]! % PAIR_ALPHABET.length];
      const now = Date.now();
      const expiresAtMs = now + ttl * 1000;
      pruneMap(pairCodes, now);
      while (pairCodes.size >= MAX_PAIR_CODES) {
        const oldestKey = pairCodes.keys().next().value;
        if (!oldestKey) break;
        pairCodes.delete(oldestKey);
      }
      const hashHex = sha256Hex(raw);
      pairCodes.set(hashHex, { hashHex, expiresAtMs });
      return { code: raw, formatted: formatPairCode(raw), expiresAt: new Date(expiresAtMs).toISOString(), ttlSeconds: ttl };
    },
    consumePairingCode: (rawCode: string) => {
      const norm = rawCode.toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (norm.length !== 12) return false;
      const now = Date.now();
      pruneMap(pairCodes, now);
      const hashHex = sha256Hex(norm);
      const entry = pairCodes.get(hashHex);
      if (!entry) return false;
      pairCodes.delete(hashHex);
      return entry.expiresAtMs > now;
    },
    createLaunchTicket: (ttlSec = LAUNCH_TICKET_TTL_SEC) => {
      const ttl = ttlSec > 0 ? ttlSec : LAUNCH_TICKET_TTL_SEC;
      const ticket = randomBytes(24).toString("hex");
      const now = Date.now();
      const expiresAtMs = now + ttl * 1000;
      pruneMap(launchTickets, now);
      while (launchTickets.size >= MAX_LAUNCH_TICKETS) {
        const oldestKey = launchTickets.keys().next().value;
        if (!oldestKey) break;
        launchTickets.delete(oldestKey);
      }
      const hashHex = sha256Hex(ticket);
      launchTickets.set(hashHex, { hashHex, expiresAtMs });
      return { ticket, expiresAt: new Date(expiresAtMs).toISOString(), ttlSeconds: ttl };
    },
    consumeLaunchTicket: (rawTicket: string) => {
      const trimmed = rawTicket.trim();
      if (!trimmed || trimmed.length < 24 || trimmed.length > 128) return false;
      const now = Date.now();
      pruneMap(launchTickets, now);
      const hashHex = sha256Hex(trimmed);
      const entry = launchTickets.get(hashHex);
      if (!entry) return false;
      launchTickets.delete(hashHex);
      return entry.expiresAtMs > now;
    },
  };
}

export function createSessionStore(opts: {
  enabled: boolean;
  keys: AuthKeysStore;
  sessions: Map<string, SessionRecord>;
  lastDiskTouch: Map<string, number>;
  persistSessions: () => void;
  notifyEvicted: (sid: string, reason: SessionEvictionReason) => void;
}) {
  const { enabled, keys, sessions, lastDiskTouch, persistSessions, notifyEvicted } = opts;

  const signSession = (expSec: number, sid: string): string =>
    createHmac("sha256", Buffer.from(keys.signingKeyHex, "hex"))
      .update(`${expSec}.${sid}`)
      .digest("hex");

  const parseVerifiedSid = (rawCookie: string): string | null => {
    const parts = rawCookie.split(".");
    if (parts.length !== 3) return null;
    const expSec = Number.parseInt(parts[0] ?? "", 10);
    const sid = parts[1] ?? "";
    const sig = parts[2] ?? "";
    if (!Number.isFinite(expSec) || expSec <= Math.floor(Date.now() / 1000) || !sid || !sig) {
      return null;
    }
    return safeStringEqual(sig, signSession(expSec, sid)) ? sid : null;
  };

  const pruneExpiredSessions = () => {
    const now = Date.now();
    const expiredSids: string[] = [];
    for (const [sid, rec] of sessions.entries()) {
      const exp = Date.parse(rec.expiresAt);
      const idle = Date.parse(rec.idleExpiresAt);
      if (!Number.isFinite(exp) || exp <= now || !Number.isFinite(idle) || idle <= now) {
        sessions.delete(sid);
        lastDiskTouch.delete(sid);
        expiredSids.push(sid);
      }
    }
    if (expiredSids.length > 0) {
      persistSessions();
      for (const sid of expiredSids) notifyEvicted(sid, "expired");
    }
  };

  const isSessionActive = (sid: string): boolean => {
    if (!enabled) return true;
    const rec = sessions.get(sid);
    if (!rec) return false;
    const now = Date.now();
    const exp = Date.parse(rec.expiresAt);
    const idle = Date.parse(rec.idleExpiresAt);
    if (!Number.isFinite(exp) || exp <= now || !Number.isFinite(idle) || idle <= now) {
      sessions.delete(sid);
      lastDiskTouch.delete(sid);
      persistSessions();
      notifyEvicted(sid, "expired");
      return false;
    }
    return true;
  };

  const isSessionSteppedUp = (session: SessionRecord | null): boolean => {
    if (!enabled) return true;
    if (!session?.reauthUntil) return false;
    const until = Date.parse(session.reauthUntil);
    return Number.isFinite(until) && until > Date.now();
  };

  const grantSessionStepUp = (sid: string): string | null => {
    const rec = sessions.get(sid);
    if (!rec) return null;
    const until = new Date(Date.now() + STEP_UP_TTL_SEC * 1000).toISOString();
    rec.reauthUntil = until;
    rec.lastSeenAt = new Date().toISOString();
    persistSessions();
    return until;
  };

  const evictIfNeeded = (authMethod: string, clientIp: string, trimmedUa: string) => {
    if (authMethod === "local" || authMethod === "lan") {
      for (const [existingSid, existingRec] of Array.from(sessions.entries())) {
        if (
          existingRec.authMethod === authMethod &&
          existingRec.lastIp === clientIp &&
          existingRec.userAgent === trimmedUa
        ) {
          sessions.delete(existingSid);
          lastDiskTouch.delete(existingSid);
          notifyEvicted(existingSid, "replaced");
        }
      }
    }
    if (sessions.size >= MAX_SESSIONS) {
      let oldestSid = "";
      let oldestTs = Infinity;
      for (const [id, rec] of sessions.entries()) {
        const ts = Date.parse(rec.lastSeenAt || rec.createdAt);
        if (ts < oldestTs) {
          oldestTs = ts;
          oldestSid = id;
        }
      }
      if (oldestSid) {
        sessions.delete(oldestSid);
        lastDiskTouch.delete(oldestSid);
        notifyEvicted(oldestSid, "max_sessions");
      }
    }
  };

  const issueSession: AuthManager["issueSession"] = ({
    authMethod,
    clientIp,
    userAgent,
    secure,
    passkeyId,
    deviceLabel,
    grantInitialStepUp,
  }) => {
    pruneExpiredSessions();
    const trimmedUa = (userAgent ?? "").slice(0, 256);
    evictIfNeeded(authMethod, clientIp, trimmedUa);

    const nowMs = Date.now();
    const expSec = Math.floor(nowMs / 1000) + SESSION_MAX_TTL_SEC;
    const sid = randomBytes(16).toString("hex");
    const cookieVal = `${expSec}.${sid}.${signSession(expSec, sid)}`;
    const csrfToken = randomBytes(16).toString("hex");

    const rec: SessionRecord = {
      sid,
      deviceLabel: (deviceLabel?.trim() || summarizeDeviceLabel(userAgent)).slice(0, 64),
      userAgent: trimmedUa,
      authMethod,
      passkeyId,
      createdAt: new Date(nowMs).toISOString(),
      lastSeenAt: new Date(nowMs).toISOString(),
      lastIp: clientIp,
      expiresAt: new Date(expSec * 1000).toISOString(),
      idleExpiresAt: new Date(nowMs + SESSION_IDLE_TTL_SEC * 1000).toISOString(),
      reauthUntil:
        (grantInitialStepUp && authMethod !== "lan") || authMethod === "passkey"
          ? new Date(
              nowMs +
                (authMethod === "passkey" ? STEP_UP_TTL_SEC : INITIAL_BOOTSTRAP_STEP_UP_SEC) * 1000
            ).toISOString()
          : undefined,
    };

    if (enabled) {
      sessions.set(sid, rec);
      lastDiskTouch.set(sid, nowMs);
      persistSessions();
    }

    const baseAttrs = ["Path=/", "SameSite=Strict", `Max-Age=${SESSION_MAX_TTL_SEC}`];
    if (secure) baseAttrs.push("Secure");
    const sCookie = [`${sessionCookieName(secure)}=${encodeURIComponent(cookieVal)}`, "HttpOnly", ...baseAttrs].join("; ");
    const cCookie = [`${csrfCookieName(secure)}=${encodeURIComponent(csrfToken)}`, ...baseAttrs].join("; ");
    const setCookies = [sCookie, cCookie, ...buildClearManualLockCookies(secure)];
    if (secure) {
      setCookies.push(`${LEGACY_SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Secure`);
    }
    return { session: rec, csrfToken, setCookies };
  };

  return {
    parseVerifiedSid,
    pruneExpiredSessions,
    isSessionSteppedUp,
    grantSessionStepUp,
    issueSession,
    listSessions: (currentSid?: string) => {
      pruneExpiredSessions();
      return Array.from(sessions.values())
        .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))
        .map((rec) => ({
          sid: rec.sid,
          current: rec.sid === currentSid,
          deviceLabel: rec.deviceLabel,
          authMethod: rec.authMethod,
          createdAt: rec.createdAt,
          lastSeenAt: rec.lastSeenAt,
          lastIp: rec.lastIp,
          expiresAt: rec.expiresAt,
          idleExpiresAt: rec.idleExpiresAt,
          stepUpActive: isSessionSteppedUp(rec),
          reauthUntil: isSessionSteppedUp(rec) ? rec.reauthUntil : undefined,
        }));
    },
    isSessionActive,
    revokeSession: (sid: string) => {
      if (!sessions.has(sid)) return false;
      sessions.delete(sid);
      lastDiskTouch.delete(sid);
      persistSessions();
      return true;
    },
    revokeSessionsByMethod: (method: AuthMethod, excludeSid?: string) => {
      const revoked: string[] = [];
      for (const [sid, rec] of Array.from(sessions.entries())) {
        if (rec.authMethod !== method) continue;
        if (excludeSid && sid === excludeSid) continue;
        sessions.delete(sid);
        lastDiskTouch.delete(sid);
        revoked.push(sid);
      }
      if (revoked.length > 0) persistSessions();
      return revoked;
    },
    revokeOtherSessions: (keepSid: string) => {
      let count = 0;
      for (const sid of Array.from(sessions.keys())) {
        if (sid !== keepSid) {
          sessions.delete(sid);
          lastDiskTouch.delete(sid);
          count++;
        }
      }
      if (count > 0) persistSessions();
      return count;
    },
    revokeAllSessions: () => {
      const count = sessions.size;
      sessions.clear();
      lastDiskTouch.clear();
      persistSessions();
      return count;
    },
  };
}
