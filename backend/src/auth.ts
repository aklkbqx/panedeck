import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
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
  safeStringEqual,
  summarizeDeviceLabel,
} from "./auth-net";
import { createPasskeyService } from "./auth-passkeys";
import {
  buildClearManualLockCookies,
  buildCookieClearList,
  buildManualLockCookie,
  checkMapWindowLimit,
  consumeMapWindowLimit,
  createAuthRequestScope,
  csrfCookieName,
  manualLockCookieName,
  recordMapFailureForKey,
  sessionCookieName,
} from "./auth-scope";
import {
  MAX_LAUNCH_TICKETS,
  createPairingAndTicketStore,
  createSessionStore,
  derivePinScrypt,
  loadOrInitKeys,
  loadOrInitToken,
  loadSessionsFromDisk,
  verifyPinAgainstHash,
  type SessionEvictionListener,
  type SessionEvictionReason,
} from "./auth-sessions";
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
  PAIR_CODE_TTL_SEC,
  PASSKEY_OPTIONS_PER_IP_LIMIT,
  PER_IP_LIMIT,
  PIN_GLOBAL_LIMIT,
  PIN_PER_IP_LIMIT,
  PIN_RATE_WINDOW_MS,
  PIN_REGEX,
  RATE_WINDOW_MS,
  SESSION_IDLE_TTL_SEC,
  SESSION_MAX_TTL_SEC,
  STEP_UP_TTL_SEC,
  type AuthAuditEntry,
  type AuthContext,
  type AuthManager,
  type AuthManagerOptions,
  type AuthMethod,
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
  MAX_LAUNCH_TICKETS,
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
  type SessionEvictionListener,
  type SessionEvictionReason,
  type SessionRecord,
  type StoredPasskey,
};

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
    (opts.trustedProxies ?? DEFAULT_TRUSTED_PROXIES)
      .map((ip) => ip.trim().toLowerCase())
      .map((entry) => (entry.includes("/") || entry === "docker" || entry === "private" || entry === "lan" ? entry : normalizeIp(entry)))
      .filter(Boolean)
  );
  const fallbackPublicOrigin = (opts.publicOrigin ?? "http://127.0.0.1:3190").trim().replace(/\/+$/, "");
  const getPublicOrigin = () => {
    const dynamic = opts.getPublicOrigin?.()?.trim().replace(/\/+$/, "");
    return dynamic || fallbackPublicOrigin;
  };
  const tokenEnvOverridden = Boolean(opts.tokenOverride?.trim());

  if (enabled && !opts.tokenOverride && existsSync(legacyPasscodePath)) {
    try {
      rmSync(legacyPasscodePath, { force: true });
    } catch {
      // non-fatal
    }
  }

  let masterToken = loadOrInitToken(enabled, tokenFilePath, opts.tokenOverride);
  let tokenGeneration = 1;
  const keys = loadOrInitKeys(enabled, keysFilePath);
  const sessions = loadSessionsFromDisk(enabled, sessionsFilePath);
  const failures = new Map<string, number[]>();
  const pinFailures = new Map<string, number[]>();
  const passkeyOptionsHits = new Map<string, number[]>();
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
    for (const [k, v] of sessions.entries()) obj[k] = v;
    const payload: SessionStoreFile = { version: 2, sessions: obj };
    atomicWriteJson0600(sessionsFilePath, payload);
  };

  const scope = createAuthRequestScope({ enabled, trustedProxySet, getPublicOrigin });
  const sessionStore = createSessionStore({ enabled, keys, sessions, lastDiskTouch, persistSessions, notifyEvicted });
  const pairingStore = createPairingAndTicketStore();
  const passkeyService = createPasskeyService({
    enabled,
    passkeysFilePath,
    getPublicOrigin,
    getUserHandleHex: () => keys.userHandleHex,
    isHttpsRequest: scope.isHttpsRequest,
    grantSessionStepUp: sessionStore.grantSessionStepUp,
    audit,
  });

  const expirySweepTimer = enabled
    ? setInterval(() => {
        sessionStore.pruneExpiredSessions();
      }, 60_000)
    : null;
  expirySweepTimer?.unref?.();

  const verifyMasterToken = (candidate: string): boolean => {
    if (!enabled) return true;
    const trimmed = candidate.trim();
    if (!trimmed || trimmed.length > 512) return false;
    return safeStringEqual(trimmed, masterToken);
  };

  const authenticateRequest = (request: Request, peerIp?: string | null): AuthContext => {
    if (!enabled) return { authenticated: true, viaBearer: false, rateLimited: false, session: null };
    const clientIp = scope.extractClientIp(request, peerIp);

    const authz = request.headers.get("authorization")?.trim() ?? "";
    const altHeader = request.headers.get("x-panedeck-token")?.trim() ?? "";
    const bearerCandidate =
      authz.length > 7 && authz.slice(0, 7).toLowerCase() === "bearer " ? authz.slice(7).trim() : altHeader;

    if (bearerCandidate) {
      const rl = checkMapWindowLimit(failures, clientIp, PER_IP_LIMIT, RATE_WINDOW_MS);
      if (!rl.allowed) return { authenticated: false, viaBearer: false, rateLimited: true, session: null };
      if (verifyMasterToken(bearerCandidate)) {
        failures.delete(clientIp);
        return { authenticated: true, viaBearer: true, rateLimited: false, session: null };
      }
      recordMapFailureForKey(failures, clientIp, RATE_WINDOW_MS);
      audit.record({ kind: "bearer_auth", ok: false, clientIp, detail: "invalid_token" });
      const nextRl = checkMapWindowLimit(failures, clientIp, PER_IP_LIMIT, RATE_WINDOW_MS);
      return { authenticated: false, viaBearer: false, rateLimited: !nextRl.allowed, session: null };
    }

    const secure = scope.isHttpsRequest(request, peerIp);
    const raw = parseStrictCookie(request.headers.get("cookie"), sessionCookieName(secure));
    const sid = raw ? sessionStore.parseVerifiedSid(raw) : null;
    const rec = sid ? sessions.get(sid) : undefined;
    if (!sid || !rec) return { authenticated: false, viaBearer: false, rateLimited: false, session: null };
    const now = Date.now();
    const expMs = Date.parse(rec.expiresAt);
    const idleMs = Date.parse(rec.idleExpiresAt);
    if (!Number.isFinite(expMs) || expMs <= now || !Number.isFinite(idleMs) || idleMs <= now) {
      sessions.delete(sid);
      lastDiskTouch.delete(sid);
      persistSessions();
      notifyEvicted(sid, "expired");
      return { authenticated: false, viaBearer: false, rateLimited: false, session: null };
    }

    rec.lastSeenAt = new Date(now).toISOString();
    rec.lastIp = clientIp;
    rec.idleExpiresAt = new Date(Math.min(expMs, now + SESSION_IDLE_TTL_SEC * 1000)).toISOString();
    if (now - (lastDiskTouch.get(sid) ?? 0) >= LAST_SEEN_FLUSH_MS) {
      lastDiskTouch.set(sid, now);
      persistSessions();
    }
    return { authenticated: true, viaBearer: false, rateLimited: false, session: rec };
  };

  const manager: AuthManager = {
    enabled,
    tokenFilePath,
    audit,
    get tokenGeneration() {
      return tokenGeneration;
    },
    getToken: () => masterToken,
    getTokenGeneration: () => tokenGeneration,
    isTokenEnvOverridden: () => tokenEnvOverridden,
    rotateToken: (clientIp, sidPrefix) => {
      masterToken = randomBytes(32).toString("base64url");
      tokenGeneration += 1;
      if (enabled) atomicWriteText0600(tokenFilePath, masterToken + "\n");
      audit.record({ kind: "token_rotate", ok: true, clientIp, sidPrefix });
      return masterToken;
    },
    ...scope,
    sessionCookieName,
    csrfCookieName,
    manualLockCookieName,
    buildManualLockCookie,
    buildClearManualLockCookies,
    buildClearCookies: buildCookieClearList,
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
      keys.pinHash = { algorithm: "scrypt-v1", saltHex: salt.toString("hex"), hashHex: hash.toString("hex"), updatedAt };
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
    verifyPin: (candidate) => verifyPinAgainstHash(enabled, keys, candidate),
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
    ...pairingStore,
    issueSession: sessionStore.issueSession,
    authenticateRequest,
    hasCsrfCookie: (request, peerIp) => {
      const secure = scope.isHttpsRequest(request, peerIp);
      return hasAnyCookieNamed(request.headers.get("cookie"), csrfCookieName(secure));
    },
    verifyCsrf: (request, peerIp) => {
      const secure = scope.isHttpsRequest(request, peerIp);
      const cookieVal = parseStrictCookie(request.headers.get("cookie"), csrfCookieName(secure));
      const headerVal = request.headers.get(CSRF_HEADER_NAME)?.trim() ?? "";
      return Boolean(cookieVal && headerVal) && safeStringEqual(cookieVal!, headerVal);
    },
    isSessionSteppedUp: sessionStore.isSessionSteppedUp,
    grantSessionStepUp: sessionStore.grantSessionStepUp,
    listSessions: sessionStore.listSessions,
    isSessionActive: sessionStore.isSessionActive,
    revokeSession: sessionStore.revokeSession,
    revokeSessionsByMethod: sessionStore.revokeSessionsByMethod,
    revokeOtherSessions: sessionStore.revokeOtherSessions,
    revokeAllSessions: sessionStore.revokeAllSessions,
    checkRateLimit: (clientIp) => checkMapWindowLimit(failures, clientIp, PER_IP_LIMIT, RATE_WINDOW_MS),
    checkPasskeyOptionsRateLimit: (clientIp) =>
      consumeMapWindowLimit(passkeyOptionsHits, clientIp, PASSKEY_OPTIONS_PER_IP_LIMIT, RATE_WINDOW_MS),
    checkGlobalPairLimit: () => checkMapWindowLimit(failures, GLOBAL_PAIR_RATE_KEY, GLOBAL_PAIR_LIMIT, RATE_WINDOW_MS),
    recordAuthFailure: (clientIp) => recordMapFailureForKey(failures, clientIp, RATE_WINDOW_MS),
    recordGlobalPairFailure: () => recordMapFailureForKey(failures, GLOBAL_PAIR_RATE_KEY, RATE_WINDOW_MS),
    clearAuthFailures: (clientIp) => {
      failures.delete(clientIp);
    },
    close: () => {
      if (expirySweepTimer) clearInterval(expirySweepTimer);
    },
  };
  managerRef = manager;
  if (opts.onSessionEvicted) registerSessionEvictionHook(manager, opts.onSessionEvicted);
  return manager;
}
