import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AuthAuditLog, type AuthAuditEntry } from "./auth-audit";

export const HTTPS_SESSION_COOKIE_NAME = "__Host-panedeck-session";
export const HTTPS_CSRF_COOKIE_NAME = "__Host-panedeck-csrf";
export const HTTPS_MANUAL_LOCK_COOKIE_NAME = "__Host-panedeck-locked";
export const DEV_SESSION_COOKIE_NAME = "panedeck_dev_session";
export const DEV_CSRF_COOKIE_NAME = "panedeck_dev_csrf";
export const DEV_MANUAL_LOCK_COOKIE_NAME = "panedeck_dev_locked";
export const LEGACY_SESSION_COOKIE_NAME = "panedeck_session";
export const CSRF_HEADER_NAME = "x-panedeck-csrf";

/** PaneDeck session lifetimes: 14-day max, 72-hour idle, 10-minute Step-Up. */
export const SESSION_MAX_TTL_SEC = 60 * 60 * 24 * 14;
export const SESSION_IDLE_TTL_SEC = 60 * 60 * 72;
export const STEP_UP_TTL_SEC = 60 * 10;
export const INITIAL_BOOTSTRAP_STEP_UP_SEC = 60 * 5;
export const PAIR_CODE_TTL_SEC = 60 * 3;
export const LAUNCH_TICKET_TTL_SEC = 60;
export const WEBAUTHN_CHALLENGE_TTL_MS = 2 * 60 * 1000;
export const MAX_AUTH_BODY_BYTES = 4096;

const PAIR_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 chars = 5 bits/char -> 12 chars = 60 bits
const MAX_PAIR_CODES = 5;
const MAX_SESSIONS = 64;
const MAX_CHALLENGES = 64;
const MAX_RATE_KEYS = 4096;
const OVERFLOW_RATE_KEY = "\x00overflow";
const GLOBAL_PAIR_RATE_KEY = "\x00pair-global";
const GLOBAL_PIN_RATE_KEY = "\x00pin-global";
const RATE_WINDOW_MS = 60_000;
const PER_IP_LIMIT = 10;
const GLOBAL_PAIR_LIMIT = 20;
const PIN_RATE_WINDOW_MS = 15 * 60_000;
const PIN_PER_IP_LIMIT = 5;
const PIN_GLOBAL_LIMIT = 15;
const PIN_REGEX = /^\d{6,8}$/;
const PIN_SCRYPT_OPTS = { N: 16384, r: 8, p: 1 } as const;
const LAST_SEEN_FLUSH_MS = 5 * 60 * 1000;

export const DEFAULT_TRUSTED_PROXIES = ["127.0.0.1", "::1"];

export type AuthMethod = "passkey" | "pin" | "pair" | "ticket" | "token" | "local" | "lan";

export interface StoredPasskey {
  id: string;
  label: string;
  publicKeyB64Url: string;
  counter: number;
  transports?: AuthenticatorTransport[];
  deviceType: "singleDevice" | "multiDevice";
  backedUp: boolean;
  createdAt: string;
  lastUsedAt?: string;
}

export interface PublicPasskeyView {
  id: string;
  label: string;
  deviceType: "singleDevice" | "multiDevice";
  backedUp: boolean;
  createdAt: string;
  lastUsedAt?: string;
}

export interface SessionRecord {
  sid: string;
  deviceLabel: string;
  userAgent: string;
  authMethod: AuthMethod;
  passkeyId?: string;
  createdAt: string;
  lastSeenAt: string;
  lastIp: string;
  expiresAt: string;
  idleExpiresAt: string;
  reauthUntil?: string;
}

export interface PublicSessionView {
  sid: string;
  current: boolean;
  deviceLabel: string;
  authMethod: AuthMethod;
  createdAt: string;
  lastSeenAt: string;
  lastIp: string;
  expiresAt: string;
  idleExpiresAt: string;
  stepUpActive: boolean;
  reauthUntil?: string;
}

interface StoredPinHash {
  algorithm: "scrypt-v1";
  saltHex: string;
  hashHex: string;
  updatedAt: string;
}

interface AuthKeysStore {
  version: 2;
  signingKeyHex: string;
  userHandleHex: string;
  allowWebTokenLogin: "auto" | boolean;
  pinHash?: StoredPinHash;
  updatedAt: string;
}

interface PasskeyStoreFile {
  version: 1;
  credentials: StoredPasskey[];
}

interface SessionStoreFile {
  version: 2;
  sessions: Record<string, SessionRecord>;
}

interface PendingPairCode {
  hashHex: string;
  expiresAtMs: number;
}

interface PendingTicket {
  hashHex: string;
  expiresAtMs: number;
}

interface PendingChallenge {
  challenge: string;
  purpose: "register" | "login" | "stepup";
  sid?: string;
  rpID: string;
  expectedOrigins: string[];
  expiresAtMs: number;
}

export interface AuthContext {
  authenticated: boolean;
  viaBearer: boolean;
  rateLimited: boolean;
  session: SessionRecord | null;
}

export interface AuthManagerOptions {
  enabled?: boolean;
  configDir?: string;
  stateDir?: string;
  tokenOverride?: string;
  publicOrigin?: string;
  trustedProxies?: string[];
  auditLogPath?: string;
}

function atomicWriteJson0600(filePath: string, data: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // ignore on non-POSIX filesystems
  }
  renameSync(tmp, filePath);
}

function atomicWriteText0600(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // ignore
  }
  renameSync(tmp, filePath);
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function safeStringEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length === 0 || ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function normalizeIp(raw: string | null | undefined): string {
  if (!raw) return "";
  let s = raw.trim().toLowerCase();
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    if (end > 0) s = s.slice(1, end);
  } else if (s.includes(":") && s.split(":").length === 2) {
    // IPv4:port
    s = s.split(":")[0] ?? s;
  }
  if (s.startsWith("::ffff:")) {
    s = s.slice(7);
  }
  return s;
}

export function isLoopbackIp(ip: string): boolean {
  const n = normalizeIp(ip);
  return n === "127.0.0.1" || n === "::1" || n === "localhost" || n.startsWith("127.");
}

/**
 * Strictly checks whether an IP address is a genuine private LAN / VPN IP
 * (RFC1918, RFC6598 100.64.0.0/10, or IPv6 ULA/link-local).
 * Excludes loopback and public/test-net addresses to keep auto-unlock fail-closed.
 */
export function isPrivateLanIp(ip: string): boolean {
  const n = normalizeIp(ip);
  if (!n || isLoopbackIp(n)) return false;

  const parts = n.split(".");
  if (parts.length === 4) {
    const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
    if (octets.some((v) => v < 0 || v > 255)) return false;
    const [a, b] = octets as [number, number, number, number];
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
    return false;
  }

  if (n.includes(":")) {
    const clean = n.split("%")[0] ?? n;
    return clean.startsWith("fc") || clean.startsWith("fd") || clean.startsWith("fe80:");
  }
  return false;
}

/**
 * Strictly extracts a single cookie value. If duplicate cookies with the same
 * name are sent (cookie shadowing / subdomain tossing), returns null.
 */
export function parseStrictCookie(cookieHeader: string | null, targetName: string): string | null {
  if (!cookieHeader) return null;
  let found: string | null = null;
  let count = 0;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    if (k !== targetName) continue;
    count++;
    if (count > 1) return null;
    const rawVal = part.slice(eq + 1).trim();
    try {
      found = decodeURIComponent(rawVal);
    } catch {
      found = rawVal;
    }
  }
  return count === 1 ? found : null;
}

export function hasAnyCookieNamed(cookieHeader: string | null, targetName: string): boolean {
  if (!cookieHeader) return false;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === targetName) return true;
  }
  return false;
}

export function summarizeDeviceLabel(userAgent: string | null): string {
  const ua = (userAgent ?? "").trim();
  if (!ua) return "Unknown Device";
  let os = "Device";
  if (/iPhone/i.test(ua)) os = "iPhone";
  else if (/iPad/i.test(ua)) os = "iPad";
  else if (/Macintosh|Mac OS X/i.test(ua)) os = "Mac";
  else if (/Windows NT/i.test(ua)) os = "Windows";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/Linux/i.test(ua)) os = "Linux";

  let browser = "";
  if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) browser = "Chrome";
  else if (/Firefox\//i.test(ua)) browser = "Firefox";
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = "Safari";
  else if (/Bun|curl/i.test(ua)) browser = "CLI";

  return browser ? `${os} · ${browser}` : os;
}

export function getDefaultAuthDirs() {
  return {
    configDir: join(homedir(), ".config", "panedeck"),
    stateDir: join(homedir(), ".local", "state", "panedeck"),
  };
}

export function formatPairCode(raw12: string): string {
  const clean = raw12.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (clean.length === 12) {
    return `${clean.slice(0, 4)}-${clean.slice(4, 8)}-${clean.slice(8, 12)}`;
  }
  return clean;
}

export interface AuthManager {
  readonly enabled: boolean;
  readonly tokenFilePath: string;
  readonly audit: AuthAuditLog;
  getToken(): string;
  rotateToken(clientIp: string, sidPrefix?: string): string;
  isTrustedProxy(peerIp: string | null | undefined): boolean;
  extractClientIp(request: Request, peerIp?: string | null): string;
  isHttpsRequest(request: Request, peerIp?: string | null): boolean;
  sessionCookieName(secure: boolean): string;
  csrfCookieName(secure: boolean): string;
  manualLockCookieName(secure: boolean): string;
  hasManualLockCookie(request: Request, peerIp?: string | null): boolean;
  buildManualLockCookie(secure: boolean): string;
  buildClearManualLockCookies(secure: boolean): string[];
  resolveAutoUnlockScope(
    request: Request,
    peerIp: string | null | undefined,
    policy: {
      securityTier: string;
      autoUnlockLocalhost: boolean;
      autoUnlockLan: boolean;
    }
  ): "localhost" | "lan" | null;
  isWebTokenLoginAllowed(): boolean;
  setAllowWebTokenLogin(mode: "auto" | boolean): void;
  hasPin(): boolean;
  getPinUpdatedAt(): string | undefined;
  setPin(
    rawPin: string,
    clientIp: string,
    sidPrefix?: string
  ): { ok: true; updatedAt: string } | { ok: false; error: "invalid_pin_format" };
  clearPin(clientIp: string, sidPrefix?: string): boolean;
  verifyPin(candidate: string): boolean;
  checkPinRateLimit(clientIp: string): { allowed: boolean; retryAfterSec: number };
  recordPinFailure(clientIp: string): void;
  clearPinFailures(clientIp: string): void;
  hasPasskeys(): boolean;
  listPasskeys(): PublicPasskeyView[];
  deletePasskey(id: string, clientIp: string, sidPrefix?: string): boolean;
  beginPasskeyRegistration(
    request: Request,
    peerIp: string | null,
    sid?: string
  ): Promise<{ challengeId: string; options: Awaited<ReturnType<typeof generateRegistrationOptions>> }>;
  finishPasskeyRegistration(params: {
    challengeId: string;
    response: RegistrationResponseJSON;
    label: string;
    clientIp: string;
    sid?: string;
  }): Promise<{ ok: true; passkey: PublicPasskeyView } | { ok: false; error: string }>;
  beginPasskeyAuthentication(
    request: Request,
    peerIp: string | null,
    purpose: "login" | "stepup",
    sid?: string
  ): Promise<
    | { ok: true; challengeId: string; options: Awaited<ReturnType<typeof generateAuthenticationOptions>> }
    | { ok: false; error: string }
  >;
  finishPasskeyAuthentication(params: {
    challengeId: string;
    response: AuthenticationResponseJSON;
    purpose: "login" | "stepup";
    clientIp: string;
    userAgent: string | null;
    sid?: string;
  }): Promise<
    | { ok: true; session?: SessionRecord; reauthUntil?: string; passkeyId: string }
    | { ok: false; error: string }
  >;
  verifyMasterToken(candidate: string): boolean;
  createPairingCode(ttlSec?: number): { code: string; formatted: string; expiresAt: string; ttlSeconds: number };
  consumePairingCode(rawCode: string): boolean;
  createLaunchTicket(ttlSec?: number): { ticket: string; expiresAt: string; ttlSeconds: number };
  consumeLaunchTicket(rawTicket: string): boolean;
  issueSession(params: {
    authMethod: AuthMethod;
    clientIp: string;
    userAgent: string | null;
    secure: boolean;
    passkeyId?: string;
    deviceLabel?: string;
    grantInitialStepUp?: boolean;
  }): { session: SessionRecord; csrfToken: string; setCookies: string[] };
  buildClearCookies(secure: boolean): string[];
  authenticateRequest(request: Request, peerIp?: string | null): AuthContext;
  verifyCsrf(request: Request, peerIp?: string | null): boolean;
  hasCsrfCookie(request: Request, peerIp?: string | null): boolean;
  isSessionSteppedUp(session: SessionRecord | null): boolean;
  grantSessionStepUp(sid: string): string | null;
  listSessions(currentSid?: string): PublicSessionView[];
  revokeSession(sid: string): boolean;
  revokeOtherSessions(keepSid: string): number;
  revokeAllSessions(): number;
  checkRateLimit(clientIp: string): { allowed: boolean; retryAfterSec: number };
  checkGlobalPairLimit(): { allowed: boolean; retryAfterSec: number };
  recordAuthFailure(clientIp: string): void;
  recordGlobalPairFailure(): void;
  clearAuthFailures(clientIp: string): void;
}

export function createAuthManager(opts: AuthManagerOptions = {}): AuthManager {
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

  const loadOrInitToken = (): string => {
    const override = opts.tokenOverride?.trim();
    if (override) return override;
    if (!enabled) return randomBytes(32).toString("base64url");
    if (existsSync(tokenFilePath)) {
      const existing = readFileSync(tokenFilePath, "utf8").trim();
      if (existing.length >= 32) return existing;
    }
    const fresh = randomBytes(32).toString("base64url");
    atomicWriteText0600(tokenFilePath, fresh + "\n");
    return fresh;
  };

  const loadOrInitKeys = (): AuthKeysStore => {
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
  };

  const loadPasskeys = (): StoredPasskey[] => {
    if (!enabled || !existsSync(passkeysFilePath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(passkeysFilePath, "utf8")) as Partial<PasskeyStoreFile>;
      if (Array.isArray(parsed.credentials)) {
        return parsed.credentials.filter((c) => Boolean(c?.id && c?.publicKeyB64Url));
      }
    } catch {
      // ignore corrupted file
    }
    return [];
  };

  const loadSessions = (): Map<string, SessionRecord> => {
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
  };

  // Eliminate insecure legacy plaintext passcode.txt automatically when upgrading.
  if (enabled && !opts.tokenOverride && existsSync(legacyPasscodePath)) {
    try {
      rmSync(legacyPasscodePath, { force: true });
    } catch {
      // non-fatal
    }
  }

  let masterToken = loadOrInitToken();
  const keys = loadOrInitKeys();
  let passkeys = loadPasskeys();
  const sessions = loadSessions();
  const pairCodes = new Map<string, PendingPairCode>();
  const launchTickets = new Map<string, PendingTicket>();
  const challenges = new Map<string, PendingChallenge>();
  const failures = new Map<string, number[]>();
  const pinFailures = new Map<string, number[]>();
  const lastDiskTouch = new Map<string, number>();

  const persistKeys = () => {
    if (!enabled) return;
    keys.updatedAt = new Date().toISOString();
    atomicWriteJson0600(keysFilePath, keys);
  };

  const persistPasskeys = () => {
    if (!enabled) return;
    const payload: PasskeyStoreFile = { version: 1, credentials: passkeys };
    atomicWriteJson0600(passkeysFilePath, payload);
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
    if (!n) return false;
    return trustedProxySet.has(n);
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
        if (parts.length > 0) {
          return parts[parts.length - 1]!;
        }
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
    const out = [
      `${DEV_MANUAL_LOCK_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`,
    ];
    if (secure) {
      out.push(
        `${HTTPS_MANUAL_LOCK_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Secure`
      );
    }
    return out;
  };

  const resolveRequestHostname = (request: Request): string => {
    const hostHdr = (request.headers.get("host") ?? "").trim().toLowerCase();
    if (hostHdr) {
      if (hostHdr.startsWith("[")) {
        const end = hostHdr.indexOf("]");
        return end > 0 ? hostHdr.slice(1, end) : hostHdr;
      }
      return hostHdr.split(":")[0] ?? hostHdr;
    }
    try {
      return new URL(request.url).hostname.toLowerCase();
    } catch {
      return "";
    }
  };

  const resolveAutoUnlockScope: AuthManager["resolveAutoUnlockScope"] = (
    request,
    peerIp,
    policy
  ) => {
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
        if (Boolean(peerIp) && isPrivateLanIp(peerIp ?? "") && !hasAnyProxyHeader) {
          return "lan";
        }
        return null;
      }
      const clientIp = extractClientIp(request, peerIp);
      if (isPrivateLanIp(clientIp)) {
        return "lan";
      }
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
    const expected = signSession(expSec, sid);
    if (!safeStringEqual(sig, expected)) return null;
    return sid;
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

  const resolveRpContext = (request: Request, peerIp: string | null) => {
    const secure = isHttpsRequest(request, peerIp);
    const hostHdr = (request.headers.get("host") ?? "").trim().toLowerCase();
    let reqHost = hostHdr;
    if (reqHost.startsWith("[")) {
      const end = reqHost.indexOf("]");
      reqHost = end > 0 ? reqHost.slice(1, end) : reqHost;
    } else {
      reqHost = reqHost.split(":")[0] ?? reqHost;
    }
    let pubUrl: URL | null = null;
    try {
      pubUrl = new URL(configuredPublicOrigin);
    } catch {
      pubUrl = null;
    }
    if (pubUrl && (secure || reqHost === pubUrl.hostname.toLowerCase())) {
      return {
        rpID: pubUrl.hostname.toLowerCase(),
        expectedOrigins: [pubUrl.origin],
      };
    }
    const reqUrl = new URL(request.url);
    const effectiveHost = reqHost || reqUrl.hostname.toLowerCase();
    const scheme = secure ? "https" : "http";
    const origin = `${scheme}://${hostHdr || reqUrl.host}`;
    return {
      rpID: effectiveHost,
      expectedOrigins: pubUrl ? [origin, pubUrl.origin] : [origin],
    };
  };

  const pruneChallenges = () => {
    const now = Date.now();
    for (const [id, ch] of challenges.entries()) {
      if (ch.expiresAtMs <= now) challenges.delete(id);
    }
    while (challenges.size >= MAX_CHALLENGES) {
      const oldest = challenges.keys().next().value;
      if (!oldest) break;
      challenges.delete(oldest);
    }
  };

  const resolveMapRateKey = (
    map: Map<string, number[]>,
    key: string,
    now: number,
    windowMs: number
  ): string => {
    if (key === GLOBAL_PAIR_RATE_KEY || key === GLOBAL_PIN_RATE_KEY) return key;
    if (map.has(key) || map.size < MAX_RATE_KEYS) return key;
    const cutoff = now - windowMs;
    for (const [k, list] of map.entries()) {
      if (list.length === 0 || list[list.length - 1]! <= cutoff) {
        map.delete(k);
      }
    }
    if (map.size < MAX_RATE_KEYS) return key;
    return OVERFLOW_RATE_KEY;
  };

  const checkMapWindowLimit = (
    map: Map<string, number[]>,
    rawKey: string,
    limit: number,
    windowMs: number
  ) => {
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
  };

  const recordMapFailureForKey = (
    map: Map<string, number[]>,
    rawKey: string,
    windowMs: number
  ) => {
    const now = Date.now();
    const cutoff = now - windowMs;
    const key = resolveMapRateKey(map, rawKey, now, windowMs);
    const kept = (map.get(key) ?? []).filter((ts) => ts > cutoff);
    kept.push(now);
    map.set(key, kept);
  };

  const checkWindowLimit = (rawKey: string, limit: number) =>
    checkMapWindowLimit(failures, rawKey, limit, RATE_WINDOW_MS);

  const recordFailureForKey = (rawKey: string) =>
    recordMapFailureForKey(failures, rawKey, RATE_WINDOW_MS);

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

  const isWebTokenLoginAllowed = (): boolean => {
    if (keys.allowWebTokenLogin === true) return true;
    if (keys.allowWebTokenLogin === false) return false;
    // "auto": allow master token on web login ONLY before the first Passkey is enrolled
    return passkeys.length === 0;
  };

  const toPublicPasskey = (c: StoredPasskey): PublicPasskeyView => ({
    id: c.id,
    label: c.label,
    deviceType: c.deviceType,
    backedUp: c.backedUp,
    createdAt: c.createdAt,
    lastUsedAt: c.lastUsedAt,
  });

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
      for (const [existingSid, existingRec] of sessions.entries()) {
        if (
          existingRec.authMethod === authMethod &&
          existingRec.lastIp === clientIp &&
          existingRec.userAgent === trimmedUa
        ) {
          sessions.delete(existingSid);
          lastDiskTouch.delete(existingSid);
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
      if (oldestSid) sessions.delete(oldestSid);
    }

    const nowMs = Date.now();
    const expSec = Math.floor(nowMs / 1000) + SESSION_MAX_TTL_SEC;
    const sid = randomBytes(16).toString("hex");
    const sig = signSession(expSec, sid);
    const cookieVal = `${expSec}.${sid}.${sig}`;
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

    const sCookie = [
      `${sessionCookieName(secure)}=${encodeURIComponent(cookieVal)}`,
      "HttpOnly",
      ...baseAttrs,
    ].join("; ");

    const cCookie = [
      `${csrfCookieName(secure)}=${encodeURIComponent(csrfToken)}`,
      ...baseAttrs,
    ].join("; ");

    const setCookies = [sCookie, cCookie, ...buildClearManualLockCookies(secure)];
    // Clear legacy cookie if upgrading
    if (secure) {
      setCookies.push(
        `${LEGACY_SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Secure`
      );
    }

    return { session: rec, csrfToken, setCookies };
  };

  const buildClearCookies = (secure: boolean): string[] => {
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

    // 1. Authorization: Bearer <256-bit token> (for CLI & automation)
    const authz = request.headers.get("authorization")?.trim() ?? "";
    const altHeader = request.headers.get("x-panedeck-token")?.trim() ?? "";
    const bearerCandidate =
      authz.length > 7 && authz.slice(0, 7).toLowerCase() === "bearer "
        ? authz.slice(7).trim()
        : altHeader;

    if (bearerCandidate) {
      if (verifyMasterToken(bearerCandidate)) {
        failures.delete(clientIp);
        return { authenticated: true, viaBearer: true, rateLimited: false, session: null };
      }
      const rl = checkWindowLimit(clientIp, PER_IP_LIMIT);
      if (!rl.allowed) {
        return { authenticated: false, viaBearer: false, rateLimited: true, session: null };
      }
      recordFailureForKey(clientIp);
      audit.record({ kind: "bearer_auth", ok: false, clientIp, detail: "invalid_token" });
      return { authenticated: false, viaBearer: false, rateLimited: false, session: null };
    }

    // 2. Hardened Cookie Session (__Host-panedeck-session on HTTPS, panedeck_dev_session on loopback HTTP)
    const secure = isHttpsRequest(request, peerIp);
    const cookieHeader = request.headers.get("cookie");
    const cName = sessionCookieName(secure);
    const raw = parseStrictCookie(cookieHeader, cName);
    if (!raw) {
      return { authenticated: false, viaBearer: false, rateLimited: false, session: null };
    }
    const sid = parseVerifiedSid(raw);
    if (!sid) {
      return { authenticated: false, viaBearer: false, rateLimited: false, session: null };
    }
    const rec = sessions.get(sid);
    if (!rec) {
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

    // Sliding idle timeout with throttled persistence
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

  const hasCsrfCookie = (request: Request, peerIp?: string | null): boolean => {
    const secure = isHttpsRequest(request, peerIp);
    return hasAnyCookieNamed(request.headers.get("cookie"), csrfCookieName(secure));
  };

  const verifyCsrf = (request: Request, peerIp?: string | null): boolean => {
    const secure = isHttpsRequest(request, peerIp);
    const cookieVal = parseStrictCookie(request.headers.get("cookie"), csrfCookieName(secure));
    const headerVal = request.headers.get(CSRF_HEADER_NAME)?.trim() ?? "";
    if (!cookieVal || !headerVal) return false;
    return safeStringEqual(cookieVal, headerVal);
  };

  return {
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
    isWebTokenLoginAllowed,
    setAllowWebTokenLogin: (mode) => {
      keys.allowWebTokenLogin = mode;
      persistKeys();
    },
    hasPin: () => Boolean(keys.pinHash),
    getPinUpdatedAt: () => keys.pinHash?.updatedAt,
    setPin: (rawPin, clientIp, sidPrefix) => {
      const clean = rawPin.trim();
      if (!PIN_REGEX.test(clean)) {
        return { ok: false, error: "invalid_pin_format" };
      }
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
      const globalLim = checkMapWindowLimit(
        pinFailures,
        GLOBAL_PIN_RATE_KEY,
        PIN_GLOBAL_LIMIT,
        PIN_RATE_WINDOW_MS
      );
      if (!ipLim.allowed || !globalLim.allowed) {
        return {
          allowed: false,
          retryAfterSec: Math.max(ipLim.retryAfterSec, globalLim.retryAfterSec, 1),
        };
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
    hasPasskeys: () => passkeys.length > 0,
    listPasskeys: () => passkeys.map(toPublicPasskey),
    deletePasskey: (id, clientIp, sidPrefix) => {
      const before = passkeys.length;
      passkeys = passkeys.filter((c) => c.id !== id);
      if (passkeys.length === before) return false;
      persistPasskeys();
      audit.record({
        kind: "passkey_delete",
        ok: true,
        clientIp,
        sidPrefix,
        detail: `id=${id.slice(0, 12)}`,
      });
      return true;
    },
    beginPasskeyRegistration: async (request, peerIp, sid) => {
      pruneChallenges();
      const { rpID, expectedOrigins } = resolveRpContext(request, peerIp);
      const options = await generateRegistrationOptions({
        rpName: "PaneDeck",
        rpID,
        userName: "owner@panedeck",
        userDisplayName: "PaneDeck Owner",
        userID: new Uint8Array(Buffer.from(keys.userHandleHex, "hex")),
        attestationType: "none",
        excludeCredentials: passkeys.map((c) => ({
          id: c.id,
          transports: c.transports,
        })),
        authenticatorSelection: {
          residentKey: "preferred",
          userVerification: "required",
        },
      });
      const challengeId = randomBytes(16).toString("hex");
      challenges.set(challengeId, {
        challenge: options.challenge,
        purpose: "register",
        sid,
        rpID,
        expectedOrigins,
        expiresAtMs: Date.now() + WEBAUTHN_CHALLENGE_TTL_MS,
      });
      return { challengeId, options };
    },
    finishPasskeyRegistration: async ({ challengeId, response, label, clientIp, sid }) => {
      const pending = challenges.get(challengeId);
      challenges.delete(challengeId);
      if (!pending || pending.purpose !== "register" || pending.expiresAtMs <= Date.now()) {
        audit.record({ kind: "passkey_register", ok: false, clientIp, detail: "expired_challenge" });
        return { ok: false, error: "expired_or_invalid_challenge" };
      }
      if (pending.sid && sid && pending.sid !== sid) {
        return { ok: false, error: "session_mismatch" };
      }
      try {
        const verification = await verifyRegistrationResponse({
          response,
          expectedChallenge: pending.challenge,
          expectedOrigin: pending.expectedOrigins,
          expectedRPID: pending.rpID,
          requireUserVerification: true,
        });
        if (!verification.verified || !verification.registrationInfo) {
          audit.record({ kind: "passkey_register", ok: false, clientIp, detail: "not_verified" });
          return { ok: false, error: "verification_failed" };
        }
        const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
        const cleanLabel = label.trim().slice(0, 48) || "Passkey";
        const stored: StoredPasskey = {
          id: credential.id,
          label: cleanLabel,
          publicKeyB64Url: Buffer.from(credential.publicKey).toString("base64url"),
          counter: credential.counter,
          transports: credential.transports as AuthenticatorTransport[] | undefined,
          deviceType: credentialDeviceType,
          backedUp: credentialBackedUp,
          createdAt: new Date().toISOString(),
        };
        passkeys = passkeys.filter((c) => c.id !== stored.id);
        passkeys.push(stored);
        persistPasskeys();
        audit.record({
          kind: "passkey_register",
          ok: true,
          clientIp,
          sidPrefix: sid?.slice(0, 8),
          detail: `label=${cleanLabel}`,
        });
        return { ok: true, passkey: toPublicPasskey(stored) };
      } catch (err) {
        audit.record({
          kind: "passkey_register",
          ok: false,
          clientIp,
          detail: err instanceof Error ? err.message.slice(0, 80) : "verify_error",
        });
        return { ok: false, error: "verification_failed" };
      }
    },
    beginPasskeyAuthentication: async (request, peerIp, purpose, sid) => {
      if (passkeys.length === 0) {
        return { ok: false, error: "no_passkeys_enrolled" };
      }
      pruneChallenges();
      const { rpID, expectedOrigins } = resolveRpContext(request, peerIp);
      const options = await generateAuthenticationOptions({
        rpID,
        userVerification: "required",
        allowCredentials: passkeys.map((c) => ({
          id: c.id,
          transports: c.transports,
        })),
      });
      const challengeId = randomBytes(16).toString("hex");
      challenges.set(challengeId, {
        challenge: options.challenge,
        purpose,
        sid,
        rpID,
        expectedOrigins,
        expiresAtMs: Date.now() + WEBAUTHN_CHALLENGE_TTL_MS,
      });
      return { ok: true, challengeId, options };
    },
    finishPasskeyAuthentication: async ({
      challengeId,
      response,
      purpose,
      clientIp,
      sid,
    }) => {
      const pending = challenges.get(challengeId);
      challenges.delete(challengeId);
      if (!pending || pending.purpose !== purpose || pending.expiresAtMs <= Date.now()) {
        audit.record({ kind: `passkey_${purpose}`, ok: false, clientIp, detail: "expired_challenge" });
        return { ok: false, error: "expired_or_invalid_challenge" };
      }
      if (purpose === "stepup" && (!sid || pending.sid !== sid)) {
        return { ok: false, error: "session_mismatch" };
      }
      const cred = passkeys.find((c) => c.id === response.id);
      if (!cred) {
        audit.record({ kind: `passkey_${purpose}`, ok: false, clientIp, detail: "unknown_credential" });
        return { ok: false, error: "unknown_credential" };
      }
      try {
        const verification = await verifyAuthenticationResponse({
          response,
          expectedChallenge: pending.challenge,
          expectedOrigin: pending.expectedOrigins,
          expectedRPID: pending.rpID,
          requireUserVerification: true,
          credential: {
            id: cred.id,
            publicKey: new Uint8Array(Buffer.from(cred.publicKeyB64Url, "base64url")),
            counter: cred.counter,
            transports: cred.transports,
          },
        });
        if (!verification.verified) {
          audit.record({ kind: `passkey_${purpose}`, ok: false, clientIp, detail: "not_verified" });
          return { ok: false, error: "verification_failed" };
        }
        const newCounter = verification.authenticationInfo.newCounter;
        // Clone detection: when an authenticator tracks a non-zero counter, it must strictly advance.
        if (cred.counter > 0 && newCounter > 0 && newCounter <= cred.counter) {
          audit.record({
            kind: `passkey_${purpose}`,
            ok: false,
            clientIp,
            detail: "cloned_counter_detected",
          });
          return { ok: false, error: "authenticator_counter_anomaly" };
        }
        cred.counter = newCounter;
        cred.lastUsedAt = new Date().toISOString();
        persistPasskeys();

        if (purpose === "stepup" && sid) {
          const until = grantSessionStepUp(sid);
          audit.record({
            kind: "stepup_passkey",
            ok: true,
            clientIp,
            sidPrefix: sid.slice(0, 8),
            detail: `passkey=${cred.label}`,
          });
          return { ok: true, reauthUntil: until ?? undefined, passkeyId: cred.id };
        }
        audit.record({
          kind: "passkey_login",
          ok: true,
          clientIp,
          detail: `passkey=${cred.label}`,
        });
        return { ok: true, passkeyId: cred.id };
      } catch (err) {
        audit.record({
          kind: `passkey_${purpose}`,
          ok: false,
          clientIp,
          detail: err instanceof Error ? err.message.slice(0, 80) : "verify_error",
        });
        return { ok: false, error: "verification_failed" };
      }
    },
    createPairingCode: (ttlSec = PAIR_CODE_TTL_SEC) => {
      const ttl = ttlSec > 0 ? ttlSec : PAIR_CODE_TTL_SEC;
      const bytes = randomBytes(12);
      let raw = "";
      for (let i = 0; i < 12; i++) {
        raw += PAIR_ALPHABET[bytes[i]! % PAIR_ALPHABET.length];
      }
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
      return {
        code: raw,
        formatted: formatPairCode(raw),
        expiresAt: new Date(expiresAtMs).toISOString(),
        ttlSeconds: ttl,
      };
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
      const hashHex = sha256Hex(ticket);
      launchTickets.set(hashHex, { hashHex, expiresAtMs });
      return {
        ticket,
        expiresAt: new Date(expiresAtMs).toISOString(),
        ttlSeconds: ttl,
      };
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
    verifyMasterToken,
    issueSession,
    buildClearCookies,
    authenticateRequest,
    verifyCsrf,
    hasCsrfCookie,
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
    checkRateLimit: (clientIp) => checkWindowLimit(clientIp, PER_IP_LIMIT),
    checkGlobalPairLimit: () => checkWindowLimit(GLOBAL_PAIR_RATE_KEY, GLOBAL_PAIR_LIMIT),
    recordAuthFailure: (clientIp) => recordFailureForKey(clientIp),
    recordGlobalPairFailure: () => recordFailureForKey(GLOBAL_PAIR_RATE_KEY),
    clearAuthFailures: (clientIp) => {
      failures.delete(clientIp);
    },
  };
}

export type { AuthAuditEntry };
