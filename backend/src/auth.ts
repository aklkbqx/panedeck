import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AuthAuditLog } from "./auth-audit";
import {
  atomicWriteJson0600,
  atomicWriteText0600,
  formatPairCode,
  getDefaultAuthDirs,
  hasAnyCookieNamed,
  isLoopbackIp,
  isPrivateLanIp,
  normalizeIp,
  parseStrictCookie,
  resolveRequestHostname,
  safeStringEqual,
  sha256Hex,
  summarizeDeviceLabel,
} from "./auth-net";
import { createPasskeyService } from "./auth-passkeys";
import {
  CSRF_HEADER_NAME,
  DEFAULT_TRUSTED_PROXIES,
  DEV_CSRF_COOKIE_NAME,
  DEV_MANUAL_LOCK_COOKIE_NAME,
  DEV_SESSION_COOKIE_NAME,
  GLOBAL_PAIR_LIMIT,
  GLOBAL_PAIR_RATE_KEY,
  GLOBAL_PIN_RATE_KEY,
  HTTPS_CSRF_COOKIE_NAME,
  HTTPS_MANUAL_LOCK_COOKIE_NAME,
  HTTPS_SESSION_COOKIE_NAME,
  INITIAL_BOOTSTRAP_STEP_UP_SEC,
  LAST_SEEN_FLUSH_MS,
  LAUNCH_TICKET_TTL_SEC,
  LEGACY_SESSION_COOKIE_NAME,
  MAX_AUTH_BODY_BYTES,
  MAX_PAIR_CODES,
  MAX_RATE_KEYS,
  MAX_SESSIONS,
  OVERFLOW_RATE_KEY,
  PAIR_ALPHABET,
  PAIR_CODE_TTL_SEC,
  PER_IP_LIMIT,
  PIN_GLOBAL_LIMIT,
  PIN_PER_IP_LIMIT,
  PIN_RATE_WINDOW_MS,
  PIN_REGEX,
  PIN_SCRYPT_OPTS,
  RATE_WINDOW_MS,
  SESSION_IDLE_TTL_SEC,
  SESSION_MAX_TTL_SEC,
  STEP_UP_TTL_SEC,
  type AuthAuditEntry,
  type AuthContext,
  type AuthKeysStore,
  type AuthManager,
  type AuthManagerOptions,
  type AuthMethod,
  type PendingPairCode,
  type PendingTicket,
  type PublicPasskeyView,
  type PublicSessionView,
  type SessionRecord,
  type SessionStoreFile,
  type StoredPasskey,
} from "./auth-types";

export {
  CSRF_HEADER_NAME,
  DEFAULT_TRUSTED_PROXIES,
  DEV_CSRF_COOKIE_NAME,
  DEV_MANUAL_LOCK_COOKIE_NAME,
  DEV_SESSION_COOKIE_NAME,
  HTTPS_CSRF_COOKIE_NAME,
  HTTPS_MANUAL_LOCK_COOKIE_NAME,
  HTTPS_SESSION_COOKIE_NAME,
  INITIAL_BOOTSTRAP_STEP_UP_SEC,
  LAUNCH_TICKET_TTL_SEC,
  LEGACY_SESSION_COOKIE_NAME,
  MAX_AUTH_BODY_BYTES,
  PAIR_CODE_TTL_SEC,
  SESSION_IDLE_TTL_SEC,
  SESSION_MAX_TTL_SEC,
  STEP_UP_TTL_SEC,
  formatPairCode,
  getDefaultAuthDirs,
  hasAnyCookieNamed,
  isLoopbackIp,
  isPrivateLanIp,
  normalizeIp,
  parseStrictCookie,
  summarizeDeviceLabel,
  type AuthAuditEntry,
  type AuthContext,
  type AuthManager,
  type AuthManagerOptions,
  type AuthMethod,
  type PublicPasskeyView,
  type PublicSessionView,
  type SessionRecord,
  type StoredPasskey,
};

function loadOrInitToken(enabled: boolean, tokenFilePath: string, override?: string): string {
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

function loadOrInitKeys(enabled: boolean, keysFilePath: string): AuthKeysStore {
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

function loadSessionsFromDisk(enabled: boolean, sessionsFilePath: string): Map<string, SessionRecord> {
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

function resolveMapRateKey(
  map: Map<string, number[]>,
  key: string,
  now: number,
  windowMs: number
): string {
  if (key === GLOBAL_PAIR_RATE_KEY || key === GLOBAL_PIN_RATE_KEY) return key;
  if (map.has(key) || map.size < MAX_RATE_KEYS) return key;
  const cutoff = now - windowMs;
  for (const [k, list] of map.entries()) {
    if (list.length === 0 || list[list.length - 1]! <= cutoff) {
      map.delete(k);
    }
  }
  return map.size < MAX_RATE_KEYS ? key : OVERFLOW_RATE_KEY;
}

function checkMapWindowLimit(
  map: Map<string, number[]>,
  rawKey: string,
  limit: number,
  windowMs: number
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const cutoff = now - windowMs;
  const key = resolveMapRateKey(map, rawKey, now, windowMs);
  const list = (map.get(key) ?? []).filter((ts) => ts > cutoff);
  if (list.length === 0) {
    map.delete(key);
    return { allowed: true, retryAfterSec: 0 };
  }
  map.set(key, list);
  if (list.length >= limit) {
    const retryMs = Math.max(1000, list[0]! + windowMs - now);
    return { allowed: false, retryAfterSec: Math.ceil(retryMs / 1000) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

function recordMapFailureForKey(
  map: Map<string, number[]>,
  rawKey: string,
  windowMs: number
): void {
  const now = Date.now();
  const cutoff = now - windowMs;
  const key = resolveMapRateKey(map, rawKey, now, windowMs);
  const kept = (map.get(key) ?? []).filter((ts) => ts > cutoff);
  kept.push(now);
  map.set(key, kept);
}

function buildCookieClearList(secure: boolean): string[] {
  const names = [
    { name: HTTPS_SESSION_COOKIE_NAME, httpOnly: true, requireSecure: true },
    { name: HTTPS_CSRF_COOKIE_NAME, httpOnly: false, requireSecure: true },
    { name: DEV_SESSION_COOKIE_NAME, httpOnly: true, requireSecure: false },
    { name: DEV_CSRF_COOKIE_NAME, httpOnly: false, requireSecure: false },
    { name: LEGACY_SESSION_COOKIE_NAME, httpOnly: true, requireSecure: false },
  ];
  const out: string[] = [];
  for (const item of names) {
    if (item.requireSecure && !secure) continue;
    const parts = [`${item.name}=`, "Path=/", "SameSite=Strict", "Max-Age=0"];
    if (item.httpOnly) parts.push("HttpOnly");
    if (secure || item.requireSecure) parts.push("Secure");
    out.push(parts.join("; "));
  }
  return out;
}

export const MAX_LAUNCH_TICKETS = 32;

export type SessionEvictionReason = "max_sessions" | "replaced";
export type SessionEvictionListener = (sid: string, reason: SessionEvictionReason) => void;

const sessionEvictionHooks = new WeakMap<AuthManager, Set<SessionEvictionListener>>();

export function registerSessionEvictionHook(
  manager: AuthManager,
  listener: SessionEvictionListener
): () => void {
  let set = sessionEvictionHooks.get(manager);
  if (!set) {
    set = new Set();
    sessionEvictionHooks.set(manager, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
  };
}

export function createAuthManager(
  opts: AuthManagerOptions & { onSessionEvicted?: SessionEvictionListener } = {}
): AuthManager {
  const enabled = opts.enabled ?? true;
  const defaults = getDefaultAuthDirs();
  const configDir = opts.configDir ?? defaults.configDir;
  const stateDir = opts.stateDir ?? defaults.stateDir;
  const tokenFilePath = join(configDir, "web.token");
  const keysFilePath = join(configDir, "auth-keys.json");
  const passkeysFilePath = join(configDir, "passkeys.json");
  const sessionsFilePath = join(stateDir, "web-sessions.json");
  const legacyPasscodePath = join(configDir, "passcode.txt");
  const audit = new AuthAuditLog(opts.auditLogPath ?? join(stateDir, "audit.jsonl"));

  const trustedProxySet = new Set<string>(
    (opts.trustedProxies ?? DEFAULT_TRUSTED_PROXIES).map((ip) => normalizeIp(ip)).filter(Boolean)
  );
  const configuredPublicOrigin = (opts.publicOrigin ?? "http://127.0.0.1:3190")
    .trim()
    .replace(/\/+$/, "");

  // Eliminate insecure legacy plaintext passcode.txt automatically when upgrading.
  if (enabled && !opts.tokenOverride && existsSync(legacyPasscodePath)) {
    try {
      rmSync(legacyPasscodePath, { force: true });
    } catch {
      // non-fatal
    }
  }

  let masterToken = loadOrInitToken(enabled, tokenFilePath, opts.tokenOverride);
  const keys = loadOrInitKeys(enabled, keysFilePath);
  const sessions = loadSessionsFromDisk(enabled, sessionsFilePath);
  const pairCodes = new Map<string, PendingPairCode>();
  const launchTickets = new Map<string, PendingTicket>();
  const failures = new Map<string, number[]>();
  const pinFailures = new Map<string, number[]>();
  const lastDiskTouch = new Map<string, number>();
  let managerRef: AuthManager | null = null;
  const notifyEvicted = (sid: string, reason: SessionEvictionReason) => {
    const listeners = managerRef ? sessionEvictionHooks.get(managerRef) : undefined;
    if (!listeners) return;
    for (const fn of listeners) {
      try {
        fn(sid, reason);
      } catch {
        // ignore listener failure
      }
    }
  };

  const persistKeys = () => {
    if (!enabled) return;
    keys.updatedAt = new Date().toISOString();
    atomicWriteJson0600(keysFilePath, keys);
  };

  const persistSessions = () => {
    if (!enabled) return;
    const obj: Record<string, SessionRecord> = {};
    for (const [k, v] of sessions.entries()) {
      obj[k] = v;
    }
    const payload: SessionStoreFile = { version: 2, sessions: obj };
    atomicWriteJson0600(sessionsFilePath, payload);
  };

  const isTrustedProxy = (peerIp: string | null | undefined): boolean => {
    const n = normalizeIp(peerIp);
    return n ? trustedProxySet.has(n) : false;
  };

  const extractClientIp = (request: Request, peerIp?: string | null): string => {
    const normalizedPeer = normalizeIp(peerIp);
    if (isTrustedProxy(normalizedPeer)) {
      const xff = request.headers.get("x-forwarded-for")?.trim();
      if (xff) {
        const parts = xff
          .split(",")
          .map((p) => normalizeIp(p))
          .filter(Boolean);
        if (parts.length > 0) return parts[parts.length - 1]!;
      }
      const xReal = normalizeIp(request.headers.get("x-real-ip"));
      if (xReal) return xReal;
    }
    return normalizedPeer || "unknown";
  };

  const isHttpsRequest = (request: Request, peerIp?: string | null): boolean => {
    if (request.url.startsWith("https://")) return true;
    if (isTrustedProxy(peerIp)) {
      const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
      if (proto === "https") return true;
    }
    return false;
  };

  const sessionCookieName = (secure: boolean) =>
    secure ? HTTPS_SESSION_COOKIE_NAME : DEV_SESSION_COOKIE_NAME;

  const csrfCookieName = (secure: boolean) =>
    secure ? HTTPS_CSRF_COOKIE_NAME : DEV_CSRF_COOKIE_NAME;

  const manualLockCookieName = (secure: boolean) =>
    secure ? HTTPS_MANUAL_LOCK_COOKIE_NAME : DEV_MANUAL_LOCK_COOKIE_NAME;

  const hasManualLockCookie = (request: Request, peerIp?: string | null): boolean => {
    const secure = isHttpsRequest(request, peerIp);
    return parseStrictCookie(request.headers.get("cookie"), manualLockCookieName(secure)) === "1";
  };

  const buildManualLockCookie = (secure: boolean): string => {
    const parts = [`${manualLockCookieName(secure)}=1`, "HttpOnly", "Path=/", "SameSite=Strict", "Max-Age=86400"];
    if (secure) parts.push("Secure");
    return parts.join("; ");
  };

  const buildClearManualLockCookies = (secure: boolean): string[] => {
    const out = [`${DEV_MANUAL_LOCK_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`];
    if (secure) {
      out.push(`${HTTPS_MANUAL_LOCK_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Secure`);
    }
    return out;
  };

  const resolveAutoUnlockScope: AuthManager["resolveAutoUnlockScope"] = (request, peerIp, policy) => {
    if (!enabled || policy.securityTier === "tunnel") return null;
    if (!policy.autoUnlockLocalhost && !policy.autoUnlockLan) return null;

    const reqHostname = resolveRequestHostname(request);
    const hasAnyProxyHeader = Boolean(
      request.headers.get("x-forwarded-for") ||
        request.headers.get("x-real-ip") ||
        request.headers.get("cf-connecting-ip") ||
        request.headers.get("cf-ray") ||
        request.headers.get("forwarded") ||
        request.headers.get("x-forwarded-host") ||
        request.headers.get("x-forwarded-proto")
    );
    const hasTunnelHeader = Boolean(
      request.headers.get("cf-connecting-ip") || request.headers.get("cf-ray")
    );

    if (
      policy.autoUnlockLocalhost &&
      Boolean(peerIp) &&
      isLoopbackIp(peerIp ?? "") &&
      !hasAnyProxyHeader &&
      isLoopbackIp(reqHostname)
    ) {
      return "localhost";
    }

    if (policy.autoUnlockLan && !hasTunnelHeader) {
      const isLocalHostHeader =
        isPrivateLanIp(reqHostname) ||
        /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(reqHostname);
      if (!isLocalHostHeader) return null;
      if (!isTrustedProxy(peerIp)) {
        return Boolean(peerIp) && isPrivateLanIp(peerIp ?? "") && !hasAnyProxyHeader ? "lan" : null;
      }
      if (isPrivateLanIp(extractClientIp(request, peerIp))) return "lan";
    }

    return null;
  };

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
    let changed = false;
    for (const [sid, rec] of sessions.entries()) {
      const exp = Date.parse(rec.expiresAt);
      const idle = Date.parse(rec.idleExpiresAt);
      if (!Number.isFinite(exp) || exp <= now || !Number.isFinite(idle) || idle <= now) {
        sessions.delete(sid);
        lastDiskTouch.delete(sid);
        changed = true;
      }
    }
    if (changed) persistSessions();
  };

  const derivePinScrypt = (pin: string, salt: Buffer): Buffer =>
    scryptSync(pin, salt, 32, PIN_SCRYPT_OPTS) as Buffer;

  const verifyPin = (candidate: string): boolean => {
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
      return false;
    }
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

  const passkeyService = createPasskeyService({
    enabled,
    passkeysFilePath,
    configuredPublicOrigin,
    getUserHandleHex: () => keys.userHandleHex,
    isHttpsRequest,
    grantSessionStepUp,
    audit,
  });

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
    if (authMethod === "local" || authMethod === "lan") {
      for (const [existingSid, existingRec] of [...sessions.entries()]) {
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
        grantInitialStepUp || authMethod === "passkey"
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

  const verifyMasterToken = (candidate: string): boolean => {
    if (!enabled) return true;
    const trimmed = candidate.trim();
    if (!trimmed || trimmed.length > 512) return false;
    return safeStringEqual(trimmed, masterToken);
  };

  const authenticateRequest = (request: Request, peerIp?: string | null): AuthContext => {
    if (!enabled) {
      return { authenticated: true, viaBearer: false, rateLimited: false, session: null };
    }
    const clientIp = extractClientIp(request, peerIp);

    const authz = request.headers.get("authorization")?.trim() ?? "";
    const altHeader = request.headers.get("x-panedeck-token")?.trim() ?? "";
    const bearerCandidate =
      authz.length > 7 && authz.slice(0, 7).toLowerCase() === "bearer "
        ? authz.slice(7).trim()
        : altHeader;

    if (bearerCandidate) {
      const rl = checkMapWindowLimit(failures, clientIp, PER_IP_LIMIT, RATE_WINDOW_MS);
      if (!rl.allowed) {
        return { authenticated: false, viaBearer: false, rateLimited: true, session: null };
      }
      if (verifyMasterToken(bearerCandidate)) {
        failures.delete(clientIp);
        return { authenticated: true, viaBearer: true, rateLimited: false, session: null };
      }
      recordMapFailureForKey(failures, clientIp, RATE_WINDOW_MS);
      audit.record({ kind: "bearer_auth", ok: false, clientIp, detail: "invalid_token" });
      const nextRl = checkMapWindowLimit(failures, clientIp, PER_IP_LIMIT, RATE_WINDOW_MS);
      if (!nextRl.allowed) {
        return { authenticated: false, viaBearer: false, rateLimited: true, session: null };
      }
      return { authenticated: false, viaBearer: false, rateLimited: false, session: null };
    }

    const secure = isHttpsRequest(request, peerIp);
    const raw = parseStrictCookie(request.headers.get("cookie"), sessionCookieName(secure));
    const sid = raw ? parseVerifiedSid(raw) : null;
    const rec = sid ? sessions.get(sid) : undefined;
    if (!sid || !rec) {
      return { authenticated: false, viaBearer: false, rateLimited: false, session: null };
    }
    const now = Date.now();
    const expMs = Date.parse(rec.expiresAt);
    const idleMs = Date.parse(rec.idleExpiresAt);
    if (!Number.isFinite(expMs) || expMs <= now || !Number.isFinite(idleMs) || idleMs <= now) {
      sessions.delete(sid);
      lastDiskTouch.delete(sid);
      persistSessions();
      return { authenticated: false, viaBearer: false, rateLimited: false, session: null };
    }

    rec.lastSeenAt = new Date(now).toISOString();
    rec.lastIp = clientIp;
    rec.idleExpiresAt = new Date(Math.min(expMs, now + SESSION_IDLE_TTL_SEC * 1000)).toISOString();
    const prevTouch = lastDiskTouch.get(sid) ?? 0;
    if (now - prevTouch >= LAST_SEEN_FLUSH_MS) {
      lastDiskTouch.set(sid, now);
      persistSessions();
    }
    return { authenticated: true, viaBearer: false, rateLimited: false, session: rec };
  };

  const manager: AuthManager = {
    enabled,
    tokenFilePath,
    audit,
    getToken: () => masterToken,
    rotateToken: (clientIp, sidPrefix) => {
      masterToken = randomBytes(32).toString("base64url");
      if (enabled) atomicWriteText0600(tokenFilePath, masterToken + "\n");
      audit.record({ kind: "token_rotate", ok: true, clientIp, sidPrefix });
      return masterToken;
    },
    isTrustedProxy,
    extractClientIp,
    isHttpsRequest,
    sessionCookieName,
    csrfCookieName,
    manualLockCookieName,
    hasManualLockCookie,
    buildManualLockCookie,
    buildClearManualLockCookies,
    resolveAutoUnlockScope,
    isWebTokenLoginAllowed: () => {
      if (keys.allowWebTokenLogin === true) return true;
      if (keys.allowWebTokenLogin === false) return false;
      return !passkeyService.hasPasskeys();
    },
    setAllowWebTokenLogin: (mode) => {
      keys.allowWebTokenLogin = mode;
      persistKeys();
    },
    hasPin: () => Boolean(keys.pinHash),
    getPinUpdatedAt: () => keys.pinHash?.updatedAt,
    setPin: (rawPin, clientIp, sidPrefix) => {
      const clean = rawPin.trim();
      if (!PIN_REGEX.test(clean)) return { ok: false, error: "invalid_pin_format" };
      const salt = randomBytes(16);
      const hash = derivePinScrypt(clean, salt);
      const updatedAt = new Date().toISOString();
      keys.pinHash = {
        algorithm: "scrypt-v1",
        saltHex: salt.toString("hex"),
        hashHex: hash.toString("hex"),
        updatedAt,
      };
      persistKeys();
      pinFailures.clear();
      audit.record({ kind: "pin_set", ok: true, clientIp, sidPrefix });
      return { ok: true, updatedAt };
    },
    clearPin: (clientIp, sidPrefix) => {
      if (!keys.pinHash) return false;
      delete keys.pinHash;
      persistKeys();
      pinFailures.clear();
      audit.record({ kind: "pin_remove", ok: true, clientIp, sidPrefix });
      return true;
    },
    verifyPin,
    checkPinRateLimit: (clientIp) => {
      const ipLim = checkMapWindowLimit(pinFailures, clientIp, PIN_PER_IP_LIMIT, PIN_RATE_WINDOW_MS);
      const globalLim = checkMapWindowLimit(pinFailures, GLOBAL_PIN_RATE_KEY, PIN_GLOBAL_LIMIT, PIN_RATE_WINDOW_MS);
      if (!ipLim.allowed || !globalLim.allowed) {
        return { allowed: false, retryAfterSec: Math.max(ipLim.retryAfterSec, globalLim.retryAfterSec, 1) };
      }
      return { allowed: true, retryAfterSec: 0 };
    },
    recordPinFailure: (clientIp) => {
      recordMapFailureForKey(pinFailures, clientIp, PIN_RATE_WINDOW_MS);
      recordMapFailureForKey(pinFailures, GLOBAL_PIN_RATE_KEY, PIN_RATE_WINDOW_MS);
    },
    clearPinFailures: (clientIp) => {
      pinFailures.delete(clientIp);
    },
    ...passkeyService,
    verifyMasterToken,
    createPairingCode: (ttlSec = PAIR_CODE_TTL_SEC) => {
      const ttl = ttlSec > 0 ? ttlSec : PAIR_CODE_TTL_SEC;
      const bytes = randomBytes(12);
      let raw = "";
      for (let i = 0; i < 12; i++) raw += PAIR_ALPHABET[bytes[i]! % PAIR_ALPHABET.length];
      const now = Date.now();
      const expiresAtMs = now + ttl * 1000;
      for (const [k, v] of pairCodes.entries()) {
        if (v.expiresAtMs <= now) pairCodes.delete(k);
      }
      while (pairCodes.size >= MAX_PAIR_CODES) {
        const oldestKey = pairCodes.keys().next().value;
        if (!oldestKey) break;
        pairCodes.delete(oldestKey);
      }
      const hashHex = sha256Hex(raw);
      pairCodes.set(hashHex, { hashHex, expiresAtMs });
      return { code: raw, formatted: formatPairCode(raw), expiresAt: new Date(expiresAtMs).toISOString(), ttlSeconds: ttl };
    },
    consumePairingCode: (rawCode) => {
      const norm = rawCode.toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (norm.length !== 12) return false;
      const now = Date.now();
      for (const [k, v] of pairCodes.entries()) {
        if (v.expiresAtMs <= now) pairCodes.delete(k);
      }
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
      for (const [k, v] of launchTickets.entries()) {
        if (v.expiresAtMs <= now) launchTickets.delete(k);
      }
      while (launchTickets.size >= MAX_LAUNCH_TICKETS) {
        const oldestKey = launchTickets.keys().next().value;
        if (!oldestKey) break;
        launchTickets.delete(oldestKey);
      }
      const hashHex = sha256Hex(ticket);
      launchTickets.set(hashHex, { hashHex, expiresAtMs });
      return { ticket, expiresAt: new Date(expiresAtMs).toISOString(), ttlSeconds: ttl };
    },
    consumeLaunchTicket: (rawTicket) => {
      const trimmed = rawTicket.trim();
      if (!trimmed || trimmed.length < 24 || trimmed.length > 128) return false;
      const now = Date.now();
      for (const [k, v] of launchTickets.entries()) {
        if (v.expiresAtMs <= now) launchTickets.delete(k);
      }
      const hashHex = sha256Hex(trimmed);
      const entry = launchTickets.get(hashHex);
      if (!entry) return false;
      launchTickets.delete(hashHex);
      return entry.expiresAtMs > now;
    },
    issueSession,
    buildClearCookies: buildCookieClearList,
    authenticateRequest,
    hasCsrfCookie: (request, peerIp) => {
      const secure = isHttpsRequest(request, peerIp);
      return hasAnyCookieNamed(request.headers.get("cookie"), csrfCookieName(secure));
    },
    verifyCsrf: (request, peerIp) => {
      const secure = isHttpsRequest(request, peerIp);
      const cookieVal = parseStrictCookie(request.headers.get("cookie"), csrfCookieName(secure));
      const headerVal = request.headers.get(CSRF_HEADER_NAME)?.trim() ?? "";
      return Boolean(cookieVal && headerVal) && safeStringEqual(cookieVal!, headerVal);
    },
    isSessionSteppedUp,
    grantSessionStepUp,
    listSessions: (currentSid) => {
      pruneExpiredSessions();
      return [...sessions.values()]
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
    revokeSession: (sid) => {
      if (!sessions.has(sid)) return false;
      sessions.delete(sid);
      lastDiskTouch.delete(sid);
      persistSessions();
      return true;
    },
    revokeOtherSessions: (keepSid) => {
      let count = 0;
      for (const sid of [...sessions.keys()]) {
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
    checkRateLimit: (clientIp) => checkMapWindowLimit(failures, clientIp, PER_IP_LIMIT, RATE_WINDOW_MS),
    checkGlobalPairLimit: () => checkMapWindowLimit(failures, GLOBAL_PAIR_RATE_KEY, GLOBAL_PAIR_LIMIT, RATE_WINDOW_MS),
    recordAuthFailure: (clientIp) => recordMapFailureForKey(failures, clientIp, RATE_WINDOW_MS),
    recordGlobalPairFailure: () => recordMapFailureForKey(failures, GLOBAL_PAIR_RATE_KEY, RATE_WINDOW_MS),
    clearAuthFailures: (clientIp) => {
      failures.delete(clientIp);
    },
  };
  managerRef = manager;
  if (opts.onSessionEvicted) {
    registerSessionEvictionHook(manager, opts.onSessionEvicted);
  }
  return manager;
}
