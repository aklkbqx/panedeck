import { treaty } from "@elysiajs/eden";
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/browser";
import type {
  ActiveMode,
  App,
  LogCategory,
  LogEntry,
  LogLevel,
  LogStats,
  ModeDiagnosticHint,
  ModeInputDiagnostics,
  ModeSyncState,
} from "../../../backend/src/app";
import type { AudioDirection, AudioState, AudioStatus } from "../../../backend/src/audio";
import type {
  AuthAuditEntry,
  AuthMethod,
  PublicPasskeyView,
  PublicSessionView,
} from "../../../backend/src/auth";
import type {
  AudioProvider,
  AudioShareConfig,
  AuthAccessConfig,
  DisplayConfig,
  HostNode,
  HostOs,
  InputEntry,
  KvmProvider,
  ModulesConfig,
  MonitorConfig,
  PresetAction,
  PresetEntry,
  PublicMonitorConfig,
  SecurityTier,
  SplitLayout,
  SplitModeConfig,
  UsbHubBinding,
  WorkspaceMode,
  WorkspaceScene,
} from "../../../backend/src/config";
import type {
  ConnectedDisplay,
  DdcStatusResponse,
  DiscoveredPeer,
  DisplaySummary,
  PeerHealth,
  UsbDeviceInfo,
  UsbHubStatus,
} from "../../../backend/src/ddc";
import type { KvmStatus } from "../../../backend/src/kvm";
import type { AudioDeviceInventory } from "../../../backend/src/platform";
import type {
  MonitorProfile,
  ProfileMatchResult,
  VcpDiffEntry,
} from "../../../backend/src/profiles";
import { demoFetch, isBrowserDemoMode, subscribeDemoEvents } from "./demo-transport";

export type {
  ActiveMode,
  AudioDeviceInventory,
  AudioDirection,
  AudioProvider,
  AudioShareConfig,
  AudioState,
  AudioStatus,
  AuthAccessConfig,
  AuthAuditEntry,
  AuthMethod,
  ConnectedDisplay,
  DdcStatusResponse,
  DiscoveredPeer,
  DisplayConfig,
  DisplaySummary,
  HostNode,
  HostOs,
  InputEntry,
  KvmProvider,
  KvmStatus,
  LogCategory,
  LogEntry,
  LogLevel,
  LogStats,
  ModeDiagnosticHint,
  ModeInputDiagnostics,
  ModeSyncState,
  ModulesConfig,
  MonitorConfig,
  MonitorProfile,
  PeerHealth,
  PresetAction,
  PresetEntry,
  ProfileMatchResult,
  PublicMonitorConfig,
  PublicPasskeyView,
  UsbDeviceInfo,
  UsbHubBinding,
  WorkspaceScene,
  PublicSessionView,
  SecurityTier,
  SplitLayout,
  SplitModeConfig,
  UsbHubStatus,
  VcpDiffEntry,
  WorkspaceMode,
};

export interface MonitorStatePayload {
  ok: true;
  timestamp: string;
  host: string;
  urls: {
    publicHost: string;
    lan: string[];
    zerotier: string[];
  };
  activeMode: ActiveMode;
  syncState?: ModeSyncState;
  matchedProfile?: ProfileMatchResult;
  peerHealth: PeerHealth;
  display: DisplaySummary;
  displays?: ConnectedDisplay[];
  selectedServiceIndex?: number | null;
  usbHub: UsbHubStatus;
  kvm: KvmStatus;
  audio: AudioStatus;
  ddc: DdcStatusResponse;
  timings?: {
    totalMs: number;
    ddcMs: number;
    displayMs: number;
    usbMs: number;
    kvmMs: number;
    audioMs: number;
    peerMs: number;
  };
  config: PublicMonitorConfig;
}

let cachedCsrfToken = "";
let stepUpRequester: (() => Promise<boolean>) | null = null;

export function setStepUpRequester(fn: (() => Promise<boolean>) | null) {
  stepUpRequester = fn;
}

export function readCsrfToken(): string {
  if (typeof document !== "undefined") {
    for (const name of ["__Host-panedeck-csrf", "panedeck_dev_csrf"]) {
      for (const part of document.cookie.split(";")) {
        const eq = part.indexOf("=");
        if (eq > 0 && part.slice(0, eq).trim() === name) {
          try {
            const v = decodeURIComponent(part.slice(eq + 1).trim());
            if (v) {
              cachedCsrfToken = v;
              return v;
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }
  return cachedCsrfToken;
}

export function setCsrfToken(token?: string) {
  if (token) cachedCsrfToken = token;
}

const activeFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
  isBrowserDemoMode() ? demoFetch(input, init) : fetch(input, init)) as typeof fetch;

const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3190";
export const client = treaty<App>(origin, {
  fetcher: activeFetch,
  fetch: {
    credentials: "same-origin",
  },
  headers: () => {
    const csrf = readCsrfToken();
    return csrf ? { "x-panedeck-csrf": csrf } : {};
  },
});

async function deckFetch<T>(
  path: string,
  init: { method?: string; body?: unknown; skipStepUpRetry?: boolean } = {}
): Promise<{ status: number; data: T }> {
  const method = init.method ?? "GET";
  const headers: Record<string, string> = {};
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
    const csrf = readCsrfToken();
    if (csrf) headers["X-PaneDeck-CSRF"] = csrf;
  }

  const doCall = async (): Promise<{ status: number; data: T }> => {
    try {
      const res = await activeFetch(`${origin}${path}`, {
        method,
        credentials: "same-origin",
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
      const text = await res.text();
      let parsed: unknown = {};
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { ok: false, error: text || "invalid_response" };
      }
      return { status: res.status, data: parsed as T };
    } catch {
      return { status: 0, data: { ok: false, error: "network_error" } as T };
    }
  };

  const first = await doCall();
  const maybeErr = first.data as { code?: string; error?: string } | null;
  if (
    first.status === 403 &&
    maybeErr?.code === "STEP_UP_REQUIRED" &&
    !init.skipStepUpRetry &&
    stepUpRequester
  ) {
    const verified = await stepUpRequester();
    if (verified) {
      const csrf = readCsrfToken();
      if (csrf && !["GET", "HEAD", "OPTIONS"].includes(method)) {
        headers["X-PaneDeck-CSRF"] = csrf;
      }
      return doCall();
    }
  }
  return first;
}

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
  const { data } = await deckFetch<{ ok: boolean; rotated?: boolean; error?: string }>(
    "/api/auth/token/rotate",
    { method: "POST" }
  );
  return data;
}

export async function fetchAuthAudit() {
  const { data } = await deckFetch<{ ok: boolean; events?: AuthAuditEntry[] }>("/api/auth/audit");
  return data;
}

export const SMART_IMAGE_MODES = [
  { value: 0x00, label: "Standard" },
  { value: 0x0b, label: "Off / Custom" },
  { value: 0x01, label: "EasyRead" },
  { value: 0x02, label: "Office" },
  { value: 0x03, label: "Photo" },
  { value: 0x05, label: "Movie" },
  { value: 0x08, label: "Game" },
  { value: 0x0e, label: "LowBlue" },
] as const;

export const COLOR_TEMP_MODES = [
  { value: 0x01, label: "sRGB" },
  { value: 0x04, label: "5000K" },
  { value: 0x05, label: "6500K" },
  { value: 0x06, label: "7500K" },
  { value: 0x08, label: "9300K" },
  { value: 0x0b, label: "User" },
] as const;

export const VENDOR_CODES = ["0xE0", "0xE6", "0xE9", "0xEB", "0xF0"] as const;

export async function fetchState(opts?: {
  full?: boolean;
  serviceIndex?: number | null;
}): Promise<{
  state: MonitorStatePayload | null;
  unauthorized: boolean;
}> {
  try {
    const query: Record<string, string> = {};
    if (opts?.full) query.full = "1";
    if (typeof opts?.serviceIndex === "number") query.service = String(opts.serviceIndex);
    const { data, error, status } = await client.api.state.get({ query });
    if (status === 401) return { state: null, unauthorized: true };
    if (error || !data) return { state: null, unauthorized: false };
    return { state: data as unknown as MonitorStatePayload, unauthorized: false };
  } catch {
    return { state: null, unauthorized: false };
  }
}

export async function fetchLogs(params?: {
  level?: LogLevel;
  category?: LogCategory;
  q?: string;
  limit?: number;
}) {
  const qs = new URLSearchParams();
  if (params?.level) qs.set("level", params.level);
  if (params?.category) qs.set("category", params.category);
  if (params?.q && params.q.trim()) qs.set("q", params.q.trim());
  if (params?.limit) qs.set("limit", String(params.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  const { data } = await deckFetch<{
    ok: boolean;
    entries?: LogEntry[];
    stats?: LogStats;
    error?: string;
  }>(`/api/logs${suffix}`);
  return data;
}

export async function deleteLogs() {
  const { data } = await deckFetch<{
    ok: boolean;
    stats?: LogStats;
    error?: string;
  }>("/api/logs", { method: "DELETE" });
  return data;
}

export function getLogsExportUrl(): string {
  return `${origin}/api/logs/export`;
}

export async function postVcp(
  code: string | number,
  value: string | number,
  opts?: {
    serviceIndex?: number | null;
    syncAllDisplays?: boolean;
  }
) {
  const o = opts ?? {};
  const { data } = await deckFetch<{
    ok: boolean;
    error?: string;
    message?: string;
    current?: number;
    syncedCount?: number;
  }>("/api/vcp", {
    method: "POST",
    body: {
      code,
      value,
      ...(typeof o.serviceIndex === "number" ? { serviceIndex: o.serviceIndex } : {}),
      ...(o.syncAllDisplays ? { syncAllDisplays: true } : {}),
    },
  });
  return data;
}

export async function postDisplayGamma(brightness: number, displayId?: string) {
  const { data } = await deckFetch<{
    ok: boolean;
    brightness?: number;
    transport?: string;
    error?: string;
    durationMs?: number;
  }>("/api/display/gamma", {
    method: "POST",
    body: {
      brightness,
      ...(displayId ? { displayId } : {}),
    },
  });
  return data;
}

export async function getVcpDirect(code: string) {
  const { data, error } = await client.api.vcp({ code }).get();
  if (error) return { ok: false, error: String(error.value ?? "request_failed") };
  return data as Record<string, unknown>;
}

export async function postMode(
  modeId: "mac" | "split" | "windows",
  opts?: number | { inputVcp?: number; sync?: boolean }
) {
  const payload =
    typeof opts === "number"
      ? { inputVcp: opts }
      : opts
        ? {
            ...(opts.inputVcp !== undefined ? { inputVcp: opts.inputVcp } : {}),
            ...(opts.sync !== undefined ? { sync: opts.sync } : {}),
          }
        : {};
  const { data, error } = await client.api.mode({ modeId }).post(payload);
  if (error) return { ok: false, error: String(error.value ?? "mode_switch_failed") };
  return data as {
    ok: boolean;
    mode?: "mac" | "split" | "windows";
    syncing?: boolean;
    syncId?: number;
    syncTargets?: { usb: boolean; kvm: boolean; audio: boolean };
    phase1DisplayMs?: number;
    phase2SyncMs?: number;
    inputVcp?: number;
    inputHex?: string;
    pbpVcpSent?: boolean;
    pbpExited?: boolean;
    mirroredFixed?: boolean;
    usbBounced?: boolean;
    hubAttachedToMac?: boolean;
    moved?: boolean;
    usedRelay?: boolean;
    deskflowRunning?: boolean;
    deskflowStopped?: boolean;
    deskflowFallback?: boolean;
    deskflowClientConnected?: boolean;
    deskflowError?: string;
    audioActive?: boolean;
    audioStopped?: boolean;
    audioState?: AudioState;
    audioError?: string;
    usbLockedReason?: string;
    inputDiagnostics?: ModeInputDiagnostics;
    pbpDetected?: boolean;
    manualPbpHint?: boolean;
    windowsReachable?: boolean;
    layout?: SplitLayout;
    kvm?: KvmStatus;
    audio?: AudioStatus;
    usbHub?: UsbHubStatus;
    display?: DisplaySummary;
    durationMs?: number;
    timings?: Record<string, number>;
    error?: string;
  };
}

export async function postFixMirror() {
  const { data, error } = await client.api.display.mirror.post();
  if (error) return { ok: false, error: String(error.value ?? "mirror_failed") };
  return data as { ok: boolean; mirroredCount?: number; panelCount?: number; error?: string };
}

export async function postKvmStart() {
  const { data, error } = await client.api.kvm.start.post();
  if (error) return { ok: false, running: false, error: String(error.value ?? "kvm_start_failed") };
  return data as {
    ok: boolean;
    running: boolean;
    windowsSynced?: boolean;
    kvm?: KvmStatus;
    error?: string;
  };
}

export async function postKvmStop() {
  const { data, error } = await client.api.kvm.stop.post();
  if (error) return { ok: false, running: false, error: String(error.value ?? "kvm_stop_failed") };
  return data as {
    ok: boolean;
    running: boolean;
    windowsSynced?: boolean;
    kvm?: KvmStatus;
    error?: string;
  };
}

export async function postAudioStart() {
  const { data, error } = await client.api.audio.start.post();
  if (error)
    return {
      ok: false,
      active: false,
      state: "stopped" as AudioState,
      error: String(error.value ?? "audio_start_failed"),
    };
  return data as {
    ok: boolean;
    active: boolean;
    state: AudioState;
    direction?: AudioDirection;
    windowsSynced?: boolean;
    audio?: AudioStatus;
    error?: string;
  };
}

export async function postAudioStop() {
  const { data, error } = await client.api.audio.stop.post();
  if (error)
    return {
      ok: false,
      active: false,
      state: "stopped" as AudioState,
      error: String(error.value ?? "audio_stop_failed"),
    };
  return data as {
    ok: boolean;
    active: boolean;
    state: AudioState;
    windowsSynced?: boolean;
    windowsRestoredMonitor?: boolean;
    audio?: AudioStatus;
    error?: string;
  };
}

export async function postWorkflowStopAll() {
  const { data, error } = await client.api.workflow["stop-all"].post();
  if (error) return { ok: false, error: String(error.value ?? "workflow_stop_failed") };
  return data as { ok: boolean; kvm?: KvmStatus; audio?: AudioStatus; error?: string };
}

export async function postKvmSwapLayout() {
  const { data, error } = await client.api.kvm["swap-layout"].post();
  if (error) return { ok: false, error: String(error.value ?? "swap_failed") };
  return data as {
    ok: boolean;
    layout?: SplitLayout;
    pbpSwapped?: boolean;
    usbMovedToPeer?: boolean;
    usbHub?: UsbHubStatus;
    audio?: AudioStatus;
    kvm?: KvmStatus;
    config?: PublicMonitorConfig;
    error?: string;
  };
}

export async function postWakeWindows() {
  const { data, error } = await client.api.windows.wake.post();
  if (error) return { ok: false, via: "error", error: String(error.value ?? "wake_failed") };
  return data as { ok: boolean; via: string; output?: string; error?: string };
}

export async function postUsbRoute(target: "mac" | "windows", returnToInput?: number) {
  const { data, error } = await client.api["usb-route"].post({
    target,
    ...(returnToInput !== undefined ? { returnToInput } : {}),
  });
  if (error) return { ok: false, moved: false, error: String(error.value ?? "usb_route_failed") };
  return data as {
    ok: boolean;
    target?: "mac" | "windows";
    bouncedVia?: string;
    finalInputHex?: string;
    hubAttachedToMac?: boolean;
    moved: boolean;
    reason?: string;
    usbHub?: UsbHubStatus;
    error?: string;
  };
}

export async function postMacro(
  actions: PresetAction[],
  opts?: { serviceIndex?: number | null }
) {
  const { data } = await deckFetch<{ ok: boolean; error?: string }>("/api/macro", {
    method: "POST",
    body: {
      actions,
      ...(typeof opts?.serviceIndex === "number" ? { serviceIndex: opts.serviceIndex } : {}),
    },
  });
  return data;
}

export async function postScan() {
  const { data, error } = await client.api.scan.post();
  if (error) return { ok: false, error: String(error.value ?? "scan_failed") };
  return data as {
    ok: boolean;
    values?: Record<string, { current: number; max: number }>;
    results?: Array<Record<string, unknown>>;
    error?: string;
  };
}

export async function fetchCapabilities(refresh = false) {
  const { data, error } = await client.api.capabilities.get({
    query: refresh ? { refresh: "1" } : {},
  });
  if (error) return { ok: false, error: String(error.value ?? "caps_failed") };
  return data as { ok: boolean; capabilities?: string; cached?: boolean; error?: string };
}
export const getCapabilities = fetchCapabilities;

export async function putConfig(patch: Record<string, unknown>) {
  const { data } = await deckFetch<{ ok: boolean; config?: PublicMonitorConfig; error?: string }>(
    "/api/config",
    { method: "PUT", body: patch }
  );
  return data;
}

export async function fetchProfiles() {
  const { data } = await deckFetch<{
    ok: boolean;
    display?: DisplaySummary;
    matched?: ProfileMatchResult;
    profiles?: MonitorProfile[];
    hardBlocklist?: string[];
    safeInspectorCodes?: string[];
    error?: string;
  }>("/api/profiles");
  return data;
}

export async function postInspectorSnapshot() {
  const { data } = await deckFetch<{
    ok: boolean;
    readOnly?: boolean;
    elapsedMs?: number;
    hardBlocklist?: string[];
    values?: Record<string, { current: number; max?: number }>;
    error?: string;
  }>("/api/inspector/snapshot", { method: "POST" });
  return data;
}

export async function postInspectorDiff(payload: {
  before: Record<string, { current: number; max?: number }>;
  after: Record<string, { current: number; max?: number }>;
  displayName?: string;
  vendor?: string;
  edidPnp?: string;
  aspectRatio?: string;
  nativeWidth?: number;
  nativeHeight?: number;
}) {
  const { data } = await deckFetch<{
    ok: boolean;
    diffs?: VcpDiffEntry[];
    yaml?: string;
    hardBlocklist?: string[];
    error?: string;
  }>("/api/inspector/diff", { method: "POST", body: payload });
  return data;
}

export async function postSetupComplete(payload: {
  securityTier?: SecurityTier;
  profileId?: string;
  monitorName?: string;
  applyProfile?: boolean;
  modules?: Partial<ModulesConfig>;
}) {
  const { data } = await deckFetch<{
    ok: boolean;
    config?: PublicMonitorConfig;
    error?: string;
  }>("/api/setup/complete", { method: "POST", body: payload });
  return data;
}

export async function fetchPlatformInfo() {
  const { data } = await deckFetch<{
    ok: boolean;
    platform?: "darwin" | "win32" | "linux";
    displayName?: string;
    modules?: ModulesConfig;
    usbHubBinding?: UsbHubBinding;
    kvmProviders?: { deskflow: boolean; inputLeap: boolean };
    audio?: AudioDeviceInventory;
    error?: string;
  }>("/api/platform");
  return data;
}

export async function fetchUsbDevices() {
  const { data } = await deckFetch<{
    ok: boolean;
    devices?: UsbDeviceInfo[];
    binding?: UsbHubBinding;
    error?: string;
  }>("/api/usb/devices");
  return data;
}

export async function postLearnUsbHub(payload: {
  vidPid?: string;
  label?: string;
  clear?: boolean;
}) {
  const { data } = await deckFetch<{
    ok: boolean;
    usbHubBinding?: UsbHubBinding;
    usbHub?: UsbHubStatus;
    config?: PublicMonitorConfig;
    error?: string;
  }>("/api/usb/learn", { method: "POST", body: payload });
  return data;
}

export async function fetchAudioDevices() {
  const { data } = await deckFetch<{
    ok: boolean;
    platform?: string;
    defaultOutput?: string;
    outputs?: string[];
    inputs?: string[];
    error?: string;
  }>("/api/audio/devices");
  return data;
}

export async function postSetAudioOutput(device: string, persist = true) {
  const { data } = await deckFetch<{
    ok: boolean;
    previous?: string;
    selected?: string;
    error?: string;
  }>("/api/audio/output", { method: "POST", body: { device, persist } });
  return data;
}

export async function discoverPeers() {
  const { data } = await deckFetch<{
    ok: boolean;
    peers?: DiscoveredPeer[];
    error?: string;
  }>("/api/peers/discover");
  return data;
}

export async function pairPeerRelay(url: string, token?: string, enabled = true) {
  const { data } = await deckFetch<{
    ok: boolean;
    peerHealth?: PeerHealth;
    config?: PublicMonitorConfig;
    error?: string;
  }>("/api/peers/pair", {
    method: "POST",
    body: { url, ...(token ? { token } : {}), enabled },
  });
  return data;
}

export function subscribeEvents(
  onEvent: (type: string, payload: Record<string, unknown>) => void
): () => void {
  if (isBrowserDemoMode()) {
    return subscribeDemoEvents(onEvent);
  }
  if (typeof window === "undefined" || typeof EventSource === "undefined") {
    return () => {};
  }
  const es = new EventSource(`${origin}/api/events`, { withCredentials: true });
  const handle = (type: string) => (ev: MessageEvent) => {
    try {
      const parsed = ev.data ? (JSON.parse(ev.data) as Record<string, unknown>) : {};
      onEvent(type, parsed);
    } catch {
      onEvent(type, {});
    }
  };
  const types = [
    "connected",
    "state_changed",
    "vcp_confirmed",
    "kvm_changed",
    "audio_changed",
    "action_progress",
    "sync_status",
    "mode_diagnostics",
    "log_entry",
  ];
  const listeners = types.map((t) => {
    const fn = handle(t);
    es.addEventListener(t, fn as EventListener);
    return { t, fn };
  });
  return () => {
    for (const { t, fn } of listeners) {
      es.removeEventListener(t, fn as EventListener);
    }
    es.close();
  };
}
