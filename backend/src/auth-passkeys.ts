import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { AuthAuditLog } from "./auth-audit";
import { atomicWriteJson0600, resolveRpContext } from "./auth-net";
import {
  MAX_CHALLENGES,
  WEBAUTHN_CHALLENGE_TTL_MS,
  type AuthManager,
  type PasskeyStoreFile,
  type PendingChallenge,
  type PublicPasskeyView,
  type StoredPasskey,
} from "./auth-types";

export interface PasskeyServiceDeps {
  enabled: boolean;
  passkeysFilePath: string;
  getPublicOrigin: () => string;
  getUserHandleHex: () => string;
  isHttpsRequest: (request: Request, peerIp?: string | null) => boolean;
  grantSessionStepUp: (sid: string) => string | null;
  audit: AuthAuditLog;
}

export type PasskeyService = Pick<
  AuthManager,
  | "hasPasskeys"
  | "listPasskeys"
  | "deletePasskey"
  | "beginPasskeyRegistration"
  | "finishPasskeyRegistration"
  | "beginPasskeyAuthentication"
  | "finishPasskeyAuthentication"
>;

interface PasskeyRuntimeState {
  deps: PasskeyServiceDeps;
  getPasskeys: () => StoredPasskey[];
  setPasskeys: (next: StoredPasskey[]) => void;
  persist: () => void;
  loginChallenges: Map<string, PendingChallenge>;
  authChallenges: Map<string, PendingChallenge>;
}

function loadPasskeysFromDisk(enabled: boolean, passkeysFilePath: string): StoredPasskey[] {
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
}

function toPublicPasskey(c: StoredPasskey): PublicPasskeyView {
  return {
    id: c.id,
    label: c.label,
    rpId: c.rpId,
    deviceType: c.deviceType,
    backedUp: c.backedUp,
    createdAt: c.createdAt,
    lastUsedAt: c.lastUsedAt,
  };
}

function pruneChallengesMap(challenges: Map<string, PendingChallenge>): void {
  const now = Date.now();
  for (const [id, ch] of challenges.entries()) {
    if (ch.expiresAtMs <= now) challenges.delete(id);
  }
  while (challenges.size >= MAX_CHALLENGES) {
    const oldest = challenges.keys().next().value;
    if (!oldest) break;
    challenges.delete(oldest);
  }
}

async function startPasskeyRegistration(
  state: PasskeyRuntimeState,
  request: Request,
  peerIp: string | null,
  sid?: string
) {
  pruneChallengesMap(state.authChallenges);
  const { rpID, expectedOrigins } = resolveRpContext(
    request,
    state.deps.getPublicOrigin(),
    state.deps.isHttpsRequest(request, peerIp)
  );
  const options = await generateRegistrationOptions({
    rpName: "PaneDeck",
    rpID,
    userName: "owner@panedeck",
    userDisplayName: "PaneDeck Owner",
    userID: new Uint8Array(Buffer.from(state.deps.getUserHandleHex(), "hex")),
    attestationType: "none",
    excludeCredentials: state
      .getPasskeys()
      .filter((c) => !c.rpId || c.rpId === rpID)
      .map((c) => ({ id: c.id, transports: c.transports })),
    authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
  });
  const challengeId = randomBytes(16).toString("hex");
  state.authChallenges.set(challengeId, {
    challenge: options.challenge,
    purpose: "register",
    sid,
    rpID,
    expectedOrigins,
    expiresAtMs: Date.now() + WEBAUTHN_CHALLENGE_TTL_MS,
  });
  return { challengeId, options };
}

async function completePasskeyRegistration(
  state: PasskeyRuntimeState,
  params: { challengeId: string; response: RegistrationResponseJSON; label: string; clientIp: string; sid?: string }
): Promise<{ ok: true; passkey: PublicPasskeyView } | { ok: false; error: string }> {
  const { challengeId, response, label, clientIp, sid } = params;
  const { audit } = state.deps;
  const pending = state.authChallenges.get(challengeId);
  state.authChallenges.delete(challengeId);
  if (!pending || pending.purpose !== "register" || pending.expiresAtMs <= Date.now()) {
    audit.record({ kind: "passkey_register", ok: false, clientIp, detail: "expired_challenge" });
    return { ok: false, error: "expired_or_invalid_challenge" };
  }
  if (pending.sid && pending.sid !== sid) {
    audit.record({ kind: "passkey_register", ok: false, clientIp, detail: "session_mismatch" });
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
      rpId: pending.rpID,
      publicKeyB64Url: Buffer.from(credential.publicKey).toString("base64url"),
      counter: credential.counter,
      transports: credential.transports as AuthenticatorTransport[] | undefined,
      deviceType: credentialDeviceType,
      backedUp: credentialBackedUp,
      createdAt: new Date().toISOString(),
    };
    state.setPasskeys([...state.getPasskeys().filter((c) => c.id !== stored.id), stored]);
    state.persist();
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
}

async function startPasskeyAuthentication(
  state: PasskeyRuntimeState,
  request: Request,
  peerIp: string | null,
  purpose: "login" | "stepup",
  sid?: string
) {
  const passkeys = state.getPasskeys();
  if (passkeys.length === 0) {
    return { ok: false as const, error: "no_passkeys_enrolled" };
  }
  const bucket = purpose === "login" ? state.loginChallenges : state.authChallenges;
  pruneChallengesMap(bucket);
  const { rpID, expectedOrigins } = resolveRpContext(
    request,
    state.deps.getPublicOrigin(),
    state.deps.isHttpsRequest(request, peerIp)
  );
  const matching = passkeys.filter((c) => !c.rpId || c.rpId === rpID);
  if (matching.length === 0) {
    return { ok: false as const, error: "no_passkey_for_origin", rpId: rpID };
  }
  const options = await generateAuthenticationOptions({
    rpID,
    userVerification: "required",
    allowCredentials: matching.map((c) => ({ id: c.id, transports: c.transports })),
  });
  const challengeId = randomBytes(16).toString("hex");
  bucket.set(challengeId, {
    challenge: options.challenge,
    purpose,
    sid,
    rpID,
    expectedOrigins,
    expiresAtMs: Date.now() + WEBAUTHN_CHALLENGE_TTL_MS,
  });
  return { ok: true as const, challengeId, options };
}

async function completePasskeyAuthentication(
  state: PasskeyRuntimeState,
  params: { challengeId: string; response: AuthenticationResponseJSON; purpose: "login" | "stepup"; clientIp: string; sid?: string }
) {
  const { challengeId, response, purpose, clientIp, sid } = params;
  const { audit } = state.deps;
  const bucket = purpose === "login" ? state.loginChallenges : state.authChallenges;
  const pending = bucket.get(challengeId);
  bucket.delete(challengeId);
  if (!pending || pending.purpose !== purpose || pending.expiresAtMs <= Date.now()) {
    audit.record({ kind: `passkey_${purpose}`, ok: false, clientIp, detail: "expired_challenge" });
    return { ok: false as const, error: "expired_or_invalid_challenge" };
  }
  if (purpose === "stepup" && (!sid || pending.sid !== sid)) {
    return { ok: false as const, error: "session_mismatch" };
  }
  const cred = state.getPasskeys().find((c) => c.id === response.id);
  if (!cred) {
    audit.record({ kind: `passkey_${purpose}`, ok: false, clientIp, detail: "unknown_credential" });
    return { ok: false as const, error: "unknown_credential" };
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
      return { ok: false as const, error: "verification_failed" };
    }
    const newCounter = verification.authenticationInfo.newCounter;
    // Clone detection: when an authenticator tracks a non-zero counter, it must strictly advance.
    if (cred.counter > 0 && newCounter > 0 && newCounter <= cred.counter) {
      audit.record({ kind: `passkey_${purpose}`, ok: false, clientIp, detail: "cloned_counter_detected" });
      return { ok: false as const, error: "authenticator_counter_anomaly" };
    }
    cred.counter = newCounter;
    cred.lastUsedAt = new Date().toISOString();
    state.persist();

    if (purpose === "stepup" && sid) {
      const until = state.deps.grantSessionStepUp(sid);
      audit.record({ kind: "stepup_passkey", ok: true, clientIp, sidPrefix: sid.slice(0, 8), detail: `passkey=${cred.label}` });
      return { ok: true as const, reauthUntil: until ?? undefined, passkeyId: cred.id };
    }
    audit.record({ kind: "passkey_login", ok: true, clientIp, detail: `passkey=${cred.label}` });
    return { ok: true as const, passkeyId: cred.id };
  } catch (err) {
    audit.record({
      kind: `passkey_${purpose}`,
      ok: false,
      clientIp,
      detail: err instanceof Error ? err.message.slice(0, 80) : "verify_error",
    });
    return { ok: false as const, error: "verification_failed" };
  }
}

export function createPasskeyService(deps: PasskeyServiceDeps): PasskeyService {
  let passkeys = loadPasskeysFromDisk(deps.enabled, deps.passkeysFilePath);
  const loginChallenges = new Map<string, PendingChallenge>();
  const authChallenges = new Map<string, PendingChallenge>();
  const persist = () => {
    if (!deps.enabled) return;
    const payload: PasskeyStoreFile = { version: 1, credentials: passkeys };
    atomicWriteJson0600(deps.passkeysFilePath, payload);
  };
  const state: PasskeyRuntimeState = {
    deps,
    getPasskeys: () => passkeys,
    setPasskeys: (next) => {
      passkeys = next;
    },
    persist,
    loginChallenges,
    authChallenges,
  };

  return {
    hasPasskeys: () => passkeys.length > 0,
    listPasskeys: () => passkeys.map(toPublicPasskey),
    deletePasskey: (id, clientIp, sidPrefix) => {
      const before = passkeys.length;
      passkeys = passkeys.filter((c) => c.id !== id);
      if (passkeys.length === before) return false;
      persist();
      deps.audit.record({ kind: "passkey_delete", ok: true, clientIp, sidPrefix, detail: `id=${id.slice(0, 12)}` });
      return true;
    },
    beginPasskeyRegistration: (request, peerIp, sid) => startPasskeyRegistration(state, request, peerIp, sid),
    finishPasskeyRegistration: (params) => completePasskeyRegistration(state, params),
    beginPasskeyAuthentication: (request, peerIp, purpose, sid) => startPasskeyAuthentication(state, request, peerIp, purpose, sid),
    finishPasskeyAuthentication: (params) => completePasskeyAuthentication(state, params),
  };
}
