import type {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  AuthenticationResponseJSON,
  AuthenticatorTransport,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { AuthAuditEntry, AuthAuditLog } from "./auth-audit";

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

export const PAIR_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 chars = 5 bits/char -> 12 chars = 60 bits
export const MAX_PAIR_CODES = 5;
export const MAX_SESSIONS = 64;
export const MAX_CHALLENGES = 64;
export const MAX_RATE_KEYS = 4096;
export const OVERFLOW_RATE_KEY = "\x00overflow";
export const GLOBAL_PAIR_RATE_KEY = "\x00pair-global";
export const GLOBAL_PIN_RATE_KEY = "\x00pin-global";
export const RATE_WINDOW_MS = 60_000;
export const PER_IP_LIMIT = 10;
export const PASSKEY_OPTIONS_PER_IP_LIMIT = 20;
export const GLOBAL_PAIR_LIMIT = 20;
export const PIN_RATE_WINDOW_MS = 15 * 60_000;
export const PIN_PER_IP_LIMIT = 5;
export const PIN_GLOBAL_LIMIT = 15;
export const PIN_REGEX = /^\d{6,8}$/;
export const PIN_SCRYPT_OPTS = { N: 16384, r: 8, p: 1 } as const;
export const LAST_SEEN_FLUSH_MS = 5 * 60 * 1000;

export const DEFAULT_TRUSTED_PROXIES = ["127.0.0.1", "::1"];

export type AuthMethod = "passkey" | "pin" | "pair" | "ticket" | "token" | "local" | "lan";

export interface StoredPasskey {
  id: string;
  label: string;
  rpId?: string;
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
  rpId?: string;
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

export interface StoredPinHash {
  algorithm: "scrypt-v1";
  saltHex: string;
  hashHex: string;
  updatedAt: string;
}

export interface AuthKeysStore {
  version: 2;
  signingKeyHex: string;
  userHandleHex: string;
  allowWebTokenLogin: "auto" | boolean;
  pinHash?: StoredPinHash;
  updatedAt: string;
}

export interface PasskeyStoreFile {
  version: 1;
  credentials: StoredPasskey[];
}

export interface SessionStoreFile {
  version: 2;
  sessions: Record<string, SessionRecord>;
}

export interface PendingPairCode {
  hashHex: string;
  expiresAtMs: number;
}

export interface PendingTicket {
  hashHex: string;
  expiresAtMs: number;
}

export interface PendingChallenge {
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
  getPublicOrigin?: () => string;
  trustedProxies?: string[];
  auditLogPath?: string;
}

export interface AuthManager {
  readonly enabled: boolean;
  readonly tokenFilePath: string;
  readonly audit: AuthAuditLog;
  readonly tokenGeneration: number;
  getToken(): string;
  getTokenGeneration(): number;
  isTokenEnvOverridden(): boolean;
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
      runtimeMode?: "local" | "hub";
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
    | { ok: false; error: string; rpId?: string }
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
  isSessionActive(sid: string): boolean;
  revokeSession(sid: string): boolean;
  revokeSessionsByMethod(method: AuthMethod, excludeSid?: string): string[];
  revokeOtherSessions(keepSid: string): number;
  revokeAllSessions(): number;
  checkRateLimit(clientIp: string): { allowed: boolean; retryAfterSec: number };
  checkPasskeyOptionsRateLimit(clientIp: string): { allowed: boolean; retryAfterSec: number };
  checkGlobalPairLimit(): { allowed: boolean; retryAfterSec: number };
  recordAuthFailure(clientIp: string): void;
  recordGlobalPairFailure(): void;
  clearAuthFailures(clientIp: string): void;
  close(): void;
}

export type { AuthAuditEntry };
