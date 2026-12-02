import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/browser";
import type {
  AuthAuditEntry,
  AuthMethod,
  PublicPasskeyView,
  PublicSessionView,
} from "../../../backend/src/auth";
import type { SecurityTier } from "../../../backend/src/config";
import { deckFetch, setCsrfToken } from "./api-client";

export interface AuthStatusPayload {
  ok: true;
  service: string;
  version?: string;
  securityTier?: SecurityTier;
  authRequired: boolean;
  authenticated: boolean;
  passkeysEnrolled: boolean;
  passkeyCount: number;
  tokenLoginAllowed: boolean;
  pinEnabled?: boolean;
  pinUpdatedAt?: string;
  autoUnlockEligible?: boolean;
  autoUnlockScope?: "localhost" | "lan" | null;
  manualLocked?: boolean;
  publicHttpsUrl?: string;
  pairingEnabled: boolean;
  stepUpActive?: boolean;
  reauthUntil?: string;
  currentSid?: string;
  authMethod?: AuthMethod;
  csrfToken?: string;
  rateLimited: boolean;
  retryAfterSec: number;
}

export async function fetchAuthStatus(): Promise<AuthStatusPayload | null> {
  try {
    const { status, data } = await deckFetch<AuthStatusPayload>("/api/auth/status");
    if (status !== 200 || !data?.ok) return null;
    if (data.csrfToken) setCsrfToken(data.csrfToken);
    return data;
  } catch {
    return null;
  }
}

export async function postAuthLocalUnlock() {
  const { data } = await deckFetch<{
    ok: boolean;
    authenticated?: boolean;
    authMethod?: AuthMethod;
    csrfToken?: string;
    error?: string;
  }>("/api/auth/local-unlock", { method: "POST", skipStepUpRetry: true });
  if (data.csrfToken) setCsrfToken(data.csrfToken);
  return data;
}

export async function postAuthLoginPin(pin: string, deviceLabel?: string) {
  const { data } = await deckFetch<{
    ok: boolean;
    authenticated?: boolean;
    csrfToken?: string;
    promptPasskeyEnroll?: boolean;
    error?: string;
    retryAfterSec?: number;
  }>("/api/auth/pin/login", {
    method: "POST",
    body: { pin, ...(deviceLabel ? { deviceLabel } : {}) },
    skipStepUpRetry: true,
  });
  if (data.csrfToken) setCsrfToken(data.csrfToken);
  return data;
}

export async function postStepUpPin(pin: string) {
  const { data } = await deckFetch<{
    ok: boolean;
    stepUpActive?: boolean;
    reauthUntil?: string;
    error?: string;
    retryAfterSec?: number;
  }>("/api/auth/step-up/pin", {
    method: "POST",
    body: { pin },
    skipStepUpRetry: true,
  });
  return data;
}

export async function putAuthPin(pin: string) {
  const { data } = await deckFetch<{
    ok: boolean;
    pinEnabled?: boolean;
    pinUpdatedAt?: string;
    error?: string;
  }>("/api/auth/pin", {
    method: "PUT",
    body: { pin },
  });
  return data;
}

export async function deleteAuthPin() {
  const { data } = await deckFetch<{
    ok: boolean;
    pinEnabled?: boolean;
    error?: string;
  }>("/api/auth/pin", {
    method: "DELETE",
  });
  return data;
}

export async function postAuthLoginToken(token: string) {
  const { data } = await deckFetch<{
    ok: boolean;
    authenticated?: boolean;
    csrfToken?: string;
    error?: string;
    retryAfterSec?: number;
  }>("/api/auth/login", { method: "POST", body: { token }, skipStepUpRetry: true });
  if (data.csrfToken) setCsrfToken(data.csrfToken);
  return data;
}

export async function postAuthPairExchange(code: string, deviceLabel?: string) {
  const { data } = await deckFetch<{
    ok: boolean;
    authenticated?: boolean;
    csrfToken?: string;
    promptPasskeyEnroll?: boolean;
    error?: string;
    retryAfterSec?: number;
  }>("/api/auth/pair/exchange", {
    method: "POST",
    body: { code, ...(deviceLabel ? { deviceLabel } : {}) },
    skipStepUpRetry: true,
  });
  if (data.csrfToken) setCsrfToken(data.csrfToken);
  return data;
}

export async function postAuthPairIssue() {
  const { data } = await deckFetch<{
    ok: boolean;
    code?: string;
    formatted?: string;
    expiresAt?: string;
    ttlSeconds?: number;
    error?: string;
  }>("/api/auth/pair", { method: "POST" });
  return data;
}

export async function postPasskeyLoginOptions() {
  const { data } = await deckFetch<{
    ok: boolean;
    challengeId?: string;
    options?: PublicKeyCredentialRequestOptionsJSON;
    error?: string;
    rpId?: string;
  }>("/api/auth/passkey/login/options", { method: "POST", skipStepUpRetry: true });
  return data;
}

export async function postPasskeyLoginVerify(
  challengeId: string,
  response: AuthenticationResponseJSON
) {
  const { data } = await deckFetch<{
    ok: boolean;
    authenticated?: boolean;
    csrfToken?: string;
    error?: string;
  }>("/api/auth/passkey/login/verify", {
    method: "POST",
    body: { challengeId, response },
    skipStepUpRetry: true,
  });
  if (data.csrfToken) setCsrfToken(data.csrfToken);
  return data;
}

export async function fetchPasskeys() {
  const { data } = await deckFetch<{
    ok: boolean;
    passkeys?: PublicPasskeyView[];
    tokenLoginAllowed?: boolean;
    pinEnabled?: boolean;
    pinUpdatedAt?: string;
  }>("/api/auth/passkeys");
  return data;
}

export async function postPasskeyRegisterOptions() {
  const { data } = await deckFetch<{
    ok: boolean;
    challengeId?: string;
    options?: PublicKeyCredentialCreationOptionsJSON;
    error?: string;
  }>("/api/auth/passkeys/register/options", { method: "POST" });
  return data;
}

export async function postPasskeyRegisterVerify(
  challengeId: string,
  response: RegistrationResponseJSON,
  label: string
) {
  const { data } = await deckFetch<{
    ok: boolean;
    passkey?: PublicPasskeyView;
    tokenLoginAllowed?: boolean;
    error?: string;
  }>("/api/auth/passkeys/register/verify", {
    method: "POST",
    body: { challengeId, response, label },
  });
  return data;
}

export async function deletePasskey(id: string) {
  const { data } = await deckFetch<{
    ok: boolean;
    passkeys?: PublicPasskeyView[];
    tokenLoginAllowed?: boolean;
    error?: string;
  }>(`/api/auth/passkeys/${encodeURIComponent(id)}`, { method: "DELETE" });
  return data;
}

export async function postStepUpPasskeyOptions() {
  const { data } = await deckFetch<{
    ok: boolean;
    challengeId?: string;
    options?: PublicKeyCredentialRequestOptionsJSON;
    error?: string;
    rpId?: string;
  }>("/api/auth/step-up/passkey/options", { method: "POST", skipStepUpRetry: true });
  return data;
}

export async function postStepUpPasskeyVerify(
  challengeId: string,
  response: AuthenticationResponseJSON
) {
  const { data } = await deckFetch<{
    ok: boolean;
    stepUpActive?: boolean;
    reauthUntil?: string;
    error?: string;
  }>("/api/auth/step-up/passkey/verify", {
    method: "POST",
    body: { challengeId, response },
    skipStepUpRetry: true,
  });
  return data;
}

export async function postStepUpToken(token: string) {
  const { data } = await deckFetch<{
    ok: boolean;
    stepUpActive?: boolean;
    reauthUntil?: string;
    error?: string;
    retryAfterSec?: number;
  }>("/api/auth/step-up/token", {
    method: "POST",
    body: { token },
    skipStepUpRetry: true,
  });
  return data;
}

export async function fetchSessions() {
  const { data } = await deckFetch<{ ok: boolean; sessions?: PublicSessionView[] }>(
    "/api/auth/sessions"
  );
  return data;
}

export async function deleteSession(sid: string) {
  const { data } = await deckFetch<{
    ok: boolean;
    sessions?: PublicSessionView[];
    error?: string;
  }>(`/api/auth/sessions/${encodeURIComponent(sid)}`, { method: "DELETE" });
  return data;
}

export async function postAuthLogout() {
  const { data } = await deckFetch<{ ok: boolean; authenticated: boolean }>("/api/auth/logout", {
    method: "POST",
    skipStepUpRetry: true,
  });
  return data;
}

export async function postAuthLogoutOthers() {
  const { data } = await deckFetch<{
    ok: boolean;
    revoked?: number;
    sessions?: PublicSessionView[];
  }>("/api/auth/logout-others", { method: "POST" });
  return data;
}

export async function postAuthLogoutAll() {
  const { data } = await deckFetch<{ ok: boolean; authenticated?: boolean; revoked?: number }>(
    "/api/auth/logout-all",
    { method: "POST" }
  );
  return data;
}

export async function postAuthRotateToken() {
  const { data } = await deckFetch<{
    ok: boolean;
    rotated?: boolean;
    revokedTokenSessions?: number;
    envOverrideWarning?: boolean;
    error?: string;
  }>(
    "/api/auth/token/rotate",
    { method: "POST" }
  );
  return data;
}

export async function fetchAuthAudit() {
  const { data } = await deckFetch<{ ok: boolean; events?: AuthAuditEntry[] }>("/api/auth/audit");
  return data;
}
