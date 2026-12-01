import { hostname as osHostname } from "node:os";
import { resolve } from "node:path";
import { createAudioController, type AudioController } from "../audio";
import {
  createAuthManager,
  registerSessionEvictionHook,
  type AuthContext,
  type AuthManager,
} from "../auth";
import {
  APP_VERSION,
  BACKEND_ROOT,
  createConfigStore,
  isPrivateLanHost,
  normalizeAllowedPeerUrl,
  parseIntStrict,
  toHexByte,
  type MonitorConfig,
} from "../config";
import {
  callPeerRelayAction,
  createNativeDdcRunner,
  discoverLanPeers,
  getLocalInterfaceIps,
  inspectConnectedDisplays,
  inspectDisplaySummary,
  sendPeerVcp,
  type ConnectedDisplay,
  type DdcRunner,
  type DdcStatusResponse,
  type DiscoveredPeer,
  type DisplaySummary,
  type PeerHealth,
  type UsbHubStatus,
  type VcpValueEntry,
} from "../ddc";
import { createKvmController, type KvmController } from "../kvm";
import { createRealtimeHub, MAX_SSE_CLIENTS } from "./realtime-hub";
import {
  SystemLogger,
  type LogCategory,
  type LogEntry,
  type LogLevel,
  type LogStats,
} from "../logger";
import { createPlatformAdapter, type PlatformAdapter } from "../platform";

export type { LogCategory, LogEntry, LogLevel, LogStats };

export type ModeDiagnosticHint =
  | "set_osd_kvm_auto"
  | "check_usb_b_cable"
  | "configure_usb_vcp"
  | "deskflow_cursor_edge"
  | "deskflow_client_offline"
  | "enable_peer_relay";

export interface ModeInputDiagnostics {
  videoSwitched: boolean;
  usbMoved: boolean;
  hubAttachedToMac: boolean;
  attachedPeripherals: string[];
  usbVcpConfigured: boolean;
  usbVcpSent: boolean;
  usbLockedReason?: "osd_kvm_locked_on_mac";
  deskflowFallbackActive: boolean;
  deskflowClientConnected: boolean;
  deskflowError?: string;
  windowsReachable: boolean;
  peerRelayEnabled: boolean;
  hints: ModeDiagnosticHint[];
}

export interface ModeSyncState {
  active: boolean;
  syncId: number;
  mode: "mac" | "split" | "windows" | null;
  phase: string | null;
  startedAt: number | null;
  targets: {
    usb: boolean;
    kvm: boolean;
    audio: boolean;
  };
}

export interface AppDeps {
  ddc?: DdcRunner;
  kvm?: KvmController;
  audio?: AudioController;
  platformAdapter?: PlatformAdapter;
  auth?: AuthManager;
  logger?: SystemLogger;
  logPath?: string;
  authDisabled?: boolean;
  authToken?: string;
  trustedProxies?: string[];
  getPeerIp?: (request: Request) => string | null;
  port?: number;
  configPath?: string;
  fetchImpl?: typeof fetch;
  usbInspector?: () => Promise<UsbHubStatus>;
  displayInspector?: () => Promise<DisplaySummary>;
  displaysInspector?: () => Promise<ConnectedDisplay[]>;
  peerDiscoverer?: (timeoutMs?: number) => Promise<DiscoveredPeer[]>;
  holdDisplayWake?: (seconds?: number) => () => void;
  sleepMs?: (ms: number) => Promise<void>;
  isDraining?: () => boolean;
  onModeTransitionStart?: (mode: "mac" | "split" | "windows") => void;
  onModeTransition?: (mode: "mac" | "split" | "windows") => void;
  onModeTransitionEnd?: (mode: "mac" | "split" | "windows", ok: boolean) => void;
  onAppReady?: (hooks: { emitStateChanged: (reason: string) => void; shutdownRealtime: () => void }) => void;
  webDistDir?: string;
  runtimeMode?: "local" | "hub";
  primaryHealthInspector?: () => Promise<PeerHealth>;
}

export type ActiveMode = "mac" | "split" | "windows" | null;

export const WEB_DIST_DIR = resolve(BACKEND_ROOT, "..", "web", "dist");

export const LINK_PREVIEW_CRAWLERS =
  /Linespider|line-poker|facebookexternalhit|Slackbot|Twitterbot|Discordbot|WhatsApp|TelegramBot|LinkedInBot|SkypeUriPreview|bingpreview/i;

export const CSP_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

export const PUBLIC_API_PATHS = new Set([
  "/api/auth/status",
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/local-unlock",
  "/api/auth/pin/login",
  "/api/auth/pair/exchange",
  "/api/auth/ticket/exchange",
  "/api/auth/passkey/login/options",
  "/api/auth/passkey/login/verify",
]);

export { MAX_SSE_CLIENTS };

const LOCAL_DDC_SILENT_TTL_MS = 600_000;

export function contentTypeFor(filePath: string): string {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (filePath.endsWith(".json")) return "application/json; charset=utf-8";
  if (filePath.endsWith(".svg")) return "image/svg+xml";
  if (filePath.endsWith(".woff2")) return "font/woff2";
  if (filePath.endsWith(".woff")) return "font/woff";
  if (filePath.endsWith(".png")) return "image/png";
  if (filePath.endsWith(".ico")) return "image/x-icon";
  return "application/octet-stream";
}

export function normalizeHostname(hostHeader: string | null): string {
  if (!hostHeader) return "";
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end > 0 ? trimmed.slice(1, end) : trimmed;
  }
  return trimmed.split(":")[0] ?? "";
}

export function statusServiceIdxFrom(raw?: Record<string, unknown>): number | undefined {
  return typeof raw?.serviceIndex === "number" ? raw.serviceIndex : undefined;
}

export function isPbpVcpActive(
  split: MonitorConfig["split"],
  values: DdcStatusResponse["values"]
): boolean {
  if (!split.pbpOnVcp || split.pbpOnValue === null) return false;
  const cur = values?.[split.pbpOnVcp]?.current;
  if (typeof cur !== "number") return false;
  // Philips 499P9H writes 0x0200 (512) to 0xA5 and reads back 0x0100 (256) while PBP is active
  if (split.pbpOnVcp.toUpperCase() === "0XA5") return cur > 0;
  return cur === split.pbpOnValue;
}

export function hostLabel(): string {
  return osHostname().replace(/\.local$/i, "") || "Primary Host";
}

export function createAppContext(deps: AppDeps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const platform = deps.platformAdapter ?? createPlatformAdapter();
  const ddc = deps.ddc ?? createNativeDdcRunner();
  const kvm = deps.kvm ?? createKvmController({ fetchImpl, platformAdapter: platform });
  const audio = deps.audio ?? createAudioController({ fetchImpl, platformAdapter: platform });
  const port = deps.port ?? Number(process.env.PORT ?? 3190);
  const store = createConfigStore(deps.configPath);
  const logger =
    deps.logger ??
    new SystemLogger({
      filePath: deps.logPath !== undefined ? deps.logPath : deps.configPath ? "" : undefined,
    });
  const checkUsb =
    deps.usbInspector ?? (() => platform.inspectUsbHub(store.read().usbHubBinding));
  const checkDisplay = deps.displayInspector ?? (() => inspectDisplaySummary(ddc));
  const discoverPeers = deps.peerDiscoverer ?? discoverLanPeers;
  const checkDisplays =
    deps.displaysInspector ??
    (deps.displayInspector
      ? async (): Promise<ConnectedDisplay[]> => {
          const d = await checkDisplay();
          return [
            {
              id: "mock-0",
              index: 0,
              serviceIndex: 0,
              name: d.name,
              edidPnp: d.edidPnp,
              modelHex: d.edidProductCode,
              pixelWidth: d.pixelWidth,
              pixelHeight: d.pixelHeight,
              refreshHz: d.refreshHz,
              aspectRatio: d.aspectRatio ?? "16:9",
              builtin: false,
              isMain: true,
              asleep: d.asleep,
              mirrored: d.mirrored,
              ddcSupported: true,
              transport: "mock",
            },
          ];
        }
      : () => inspectConnectedDisplays(ddc));
  const holdWake =
    deps.holdDisplayWake ??
    (deps.ddc ? () => () => {} : (secs?: number) => platform.holdDisplayWake(secs));
  const waitMs = deps.sleepMs ?? ((ms: number) => Bun.sleep(ms));
  const isDraining = deps.isDraining ?? (() => false);
  const distDir = deps.webDistDir ?? WEB_DIST_DIR;

  const envToken = (
    deps.authToken ??
    process.env.PANEDECK_WEB_TOKEN ??
    process.env.DISPLAY_CONTROL_TOKEN ??
    ""
  ).trim();

  const envTrustedProxies = process.env.PANEDECK_TRUSTED_PROXIES
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const auth =
    deps.auth ??
    createAuthManager({
      enabled: deps.authDisabled ? false : true,
      tokenOverride: envToken || undefined,
      publicOrigin: store.read().publicHost,
      trustedProxies: deps.trustedProxies ?? (envTrustedProxies?.length ? envTrustedProxies : undefined),
    });

  const sseEncoder = new TextEncoder();
  const realtimeHub = createRealtimeHub();
  registerSessionEvictionHook(auth, (sid, reason) => {
    realtimeHub.closeBySid(sid, reason === "max_sessions" ? "session_evicted" : "session_replaced");
  });
  const sseClients = realtimeHub.sseClients;
  let onStateChangedHook: (() => void) | null = null;
  const setStateChangedHook = (fn: (() => void) | null) => {
    onStateChangedHook = fn;
  };
  const emitEvent = (eventType: string, payload: Record<string, unknown>) => {
    realtimeHub.emit(eventType, payload);
    if (eventType === "state_changed" || eventType === "kvm_changed" || eventType === "audio_changed") {
      onStateChangedHook?.();
    }
  };

  const emitProgress = (action: string, phase: string, startedAt: number) => {
    emitEvent("action_progress", {
      action,
      phase,
      elapsedMs: Date.now() - startedAt,
    });
  };

  logger.subscribe((entry) => {
    if (
      entry.level === "warn" ||
      entry.level === "error" ||
      entry.category === "mode" ||
      entry.category === "kvm" ||
      entry.category === "audio" ||
      entry.category === "usb" ||
      entry.category === "relay" ||
      entry.category === "pbp-watcher"
    ) {
      emitEvent("log_entry", { entry });
    }
  });

  const runtime = {
    inflightState: new Map<string, Promise<Record<string, unknown>>>(),
    lastConfirmedMode: null as ActiveMode,
    transitionGen: 0,
    activeSyncState: {
      active: false,
      syncId: 0,
      mode: null,
      phase: null,
      startedAt: null,
      targets: { usb: false, kvm: false, audio: false },
    } as ModeSyncState,
    localDdcSilentUntil: 0,
    localDdcQuietUntil: 0,
    lastAwakeMonitorSignature: "",
    cachedCaps: null as { capabilities: string; fetchedAt: number } | null,
    cachedFastDdc: null as { key: string; value: Record<string, unknown>; at: number } | null,
    cachedDisplays: null as { key: string; value: ConnectedDisplay[]; at: number } | null,
  };

  const emitSyncStatus = (next: ModeSyncState, extra?: Record<string, unknown>) => {
    runtime.activeSyncState = next;
    emitEvent("sync_status", { syncState: next, ...(extra ?? {}) });
  };

  const resolvePeerIp = (
    request: Request,
    server?: { requestIP?: (r: Request) => { address: string } | null } | null
  ): string | null => {
    if (deps.getPeerIp) return deps.getPeerIp(request);
    try {
      return server?.requestIP?.(request)?.address ?? null;
    } catch {
      return null;
    }
  };

  const applySetCookies = (
    headers: Record<string, string | number | string[] | undefined>,
    cookies: string[]
  ) => {
    if (cookies.length === 1) {
      headers["set-cookie"] = cookies[0]!;
    } else if (cookies.length > 1) {
      headers["set-cookie"] = cookies;
    }
  };

  const requireStepUp = (
    ctx: AuthContext,
    set: { status?: number | string }
  ): { ok: false; error: "step_up_required"; code: "STEP_UP_REQUIRED" } | null => {
    if (!auth.enabled || ctx.viaBearer) return null;
    if (auth.isSessionSteppedUp(ctx.session)) return null;
    set.status = 403;
    return { ok: false, error: "step_up_required", code: "STEP_UP_REQUIRED" };
  };

  const invalidateDdcCache = () => {
    runtime.cachedFastDdc = null;
    runtime.cachedDisplays = null;
  };

  const isPeerRelayConfigured = (cfg: MonitorConfig): boolean =>
    cfg.peerRelay.enabled && Boolean(normalizeAllowedPeerUrl(cfg.peerRelay.windowsUrl));

  const isLocalDdcQuiet = (): boolean => Date.now() < runtime.localDdcQuietUntil;

  const armLocalDdcQuietWindow = (ms = 5500) => {
    const clamped = Math.max(0, Math.min(20_000, Math.round(ms)));
    runtime.localDdcQuietUntil = Math.max(runtime.localDdcQuietUntil, Date.now() + clamped);
  };

  const clearLocalDdcQuietWindow = () => {
    runtime.localDdcQuietUntil = 0;
  };

  const isLocalDdcSilentFast = (cfg: MonitorConfig): boolean =>
    Date.now() < runtime.localDdcSilentUntil && isPeerRelayConfigured(cfg);

  const markLocalDdcSilent = () => {
    runtime.localDdcSilentUntil = Date.now() + LOCAL_DDC_SILENT_TTL_MS;
  };

  const markLocalDdcAlive = () => {
    runtime.localDdcSilentUntil = 0;
  };

  const syncDisplaySignature = (d: DisplaySummary) => {
    if (d.edidMissing) {
      // Keep local DP AUX quiet while EDID is zero/fallback so DDC I2C cannot interfere with recovery
      armLocalDdcQuietWindow(4000);
      return;
    }
    if (d.asleep || d.physicalCount === 0) return;
    const sig = `${d.name}|${d.edidPnp ?? ""}|${d.physicalCount}`;
    if (runtime.lastAwakeMonitorSignature && sig !== runtime.lastAwakeMonitorSignature) {
      markLocalDdcAlive();
    }
    runtime.lastAwakeMonitorSignature = sig;
  };

  const readPeerVcp = async (
    config: MonitorConfig,
    codeHex: string,
    timeoutMs = 900
  ): Promise<{ ok: true; code: number; current: number; max: number } | null> => {
    if (!config.peerRelay.enabled || !normalizeAllowedPeerUrl(config.peerRelay.windowsUrl)) {
      return null;
    }
    const res = await callPeerRelayAction(
      config.peerRelay,
      `/vcp?code=${encodeURIComponent(codeHex)}`,
      { method: "GET", timeoutMs, fetchImpl }
    );
    if (!res.ok || typeof res.data?.current !== "number") return null;
    const codeNum = parseIntStrict(codeHex, 0, 255) ?? 0;
    return {
      ok: true,
      code: typeof res.data.code === "number" ? res.data.code : codeNum,
      current: res.data.current,
      max: typeof res.data.max === "number" ? res.data.max : 100,
    };
  };

  const readPeerVcpBatch = async (
    config: MonitorConfig,
    codes: string[],
    timeoutMs = 1800
  ): Promise<Record<string, VcpValueEntry> | null> => {
    if (!config.peerRelay.enabled || !normalizeAllowedPeerUrl(config.peerRelay.windowsUrl)) {
      return null;
    }
    const normalized: string[] = [];
    for (const raw of codes) {
      const n = parseIntStrict(raw, 0, 255);
      if (n === null) continue;
      const hex = toHexByte(n);
      if (!normalized.includes(hex)) normalized.push(hex);
    }
    if (normalized.length === 0) return null;

    const batchRes = await callPeerRelayAction(
      config.peerRelay,
      `/vcp/batch?codes=${encodeURIComponent(normalized.join(","))}`,
      { method: "GET", timeoutMs, fetchImpl }
    );
    if (batchRes.ok && batchRes.data?.values && typeof batchRes.data.values === "object") {
      const out: Record<string, VcpValueEntry> = {};
      for (const [rawKey, rawItem] of Object.entries(
        batchRes.data.values as Record<string, unknown>
      )) {
        if (!rawItem || typeof rawItem !== "object") continue;
        const item = rawItem as { code?: unknown; current?: unknown; max?: unknown };
        if (typeof item.current !== "number") continue;
        const n = parseIntStrict(typeof item.code === "number" ? item.code : rawKey, 0, 255);
        if (n === null) continue;
        out[toHexByte(n)] = {
          code: n,
          current: item.current,
          max: typeof item.max === "number" ? item.max : 100,
          type: 0,
        };
      }
      if (Object.keys(out).length > 0) return out;
    }

    if (batchRes.status === 401 || batchRes.status === 403 || batchRes.status === 0) {
      return null;
    }

    // Fallback for older relays (404 on /vcp/batch) or mocks returning without `values`
    const out: Record<string, VcpValueEntry> = {};
    for (let i = 0; i < normalized.length; i++) {
      const hex = normalized[i]!;
      const item = await readPeerVcp(config, hex, 700);
      if (!item && i === 0) return null;
      if (item) {
        out[hex] = { code: item.code, current: item.current, max: item.max, type: 0 };
      }
    }
    return Object.keys(out).length > 0 ? out : null;
  };

  /** Reads a VCP register using Peer-First routing while local DDC is known silent, with automatic fallback. */
  const readBestVcp = async (
    config: MonitorConfig,
    codeHex: string,
    opts?: { forceLocalFirst?: boolean; preferPeer?: boolean; timeoutMs?: number; learnSilent?: boolean }
  ): Promise<{
    ok: boolean;
    via: "local" | "windows-relay";
    current?: number;
    max?: number;
    raw?: Record<string, unknown>;
    error?: string;
  }> => {
    const peerConfigured = isPeerRelayConfigured(config);
    const localQuiet = isLocalDdcQuiet();
    const peerFirst =
      !opts?.forceLocalFirst && peerConfigured && (opts?.preferPeer || localQuiet || isLocalDdcSilentFast(config));
    if (peerFirst) {
      const pr = await readPeerVcp(config, codeHex, opts?.timeoutMs ?? 1100);
      if (pr) {
        return { ok: true, via: "windows-relay", current: pr.current, max: pr.max };
      }
      if (!opts?.preferPeer && !localQuiet) markLocalDdcAlive();
    }
    if (localQuiet && !opts?.forceLocalFirst) {
      return {
        ok: false,
        via: "local",
        error: "local_ddc_quiet_window",
      };
    }
    const local = await ddc.run(["get", codeHex]);
    if (local.ok !== false && typeof local.current === "number") {
      // Never clear localDdcSilent from a lone 0x60 read: degraded Apple Silicon USB-C DDC can return phantom 0x60 while 0x10/0xA5 fail
      if (codeHex.toUpperCase() !== "0X60") markLocalDdcAlive();
      return {
        ok: true,
        via: "local",
        current: local.current,
        max: typeof local.max === "number" ? local.max : undefined,
        raw: local,
      };
    }
    if (!peerFirst && peerConfigured) {
      const pr = await readPeerVcp(config, codeHex, opts?.timeoutMs ?? 1100);
      if (pr) {
        const localErrStr = typeof local.error === "string" ? local.error : "";
        const localEndpointDead = /No responsive external DDC endpoint/i.test(localErrStr);
        if (
          opts?.learnSilent === true ||
          (opts?.learnSilent !== false && (codeHex.toUpperCase() !== "0X60" || localEndpointDead))
        ) {
          markLocalDdcSilent();
        }
        return { ok: true, via: "windows-relay", current: pr.current, max: pr.max };
      }
    }
    return {
      ok: false,
      via: "local",
      raw: local,
      error: typeof local.error === "string" ? local.error : "ddc_read_failed",
    };
  };

  /** Writes a VCP register using Peer-First routing when preferred or local DDC is silent, keeping fallback intact. */
  const writeBestVcp = async (
    config: MonitorConfig,
    codeHex: string,
    value: number,
    opts?: { preferPeer?: boolean; serviceIndex?: number; learnSilent?: boolean }
  ): Promise<{
    ok: boolean;
    via: "local" | "windows-relay";
    durationMs: number;
    error?: string;
    localError?: unknown;
    peerError?: string;
    peerDurationMs?: number;
    raw?: Record<string, unknown>;
  }> => {
    const t0 = Date.now();
    if (typeof opts?.serviceIndex === "number" && opts.serviceIndex > 0) {
      const local = await ddc.run(["set", codeHex, String(value), "--service", String(opts.serviceIndex)]);
      if (local.ok !== false) markLocalDdcAlive();
      return {
        ok: local.ok !== false,
        via: "local",
        durationMs: Date.now() - t0,
        error: local.ok === false ? String(local.error ?? "ddc_failed") : undefined,
        raw: local,
      };
    }

    const peerConfigured = isPeerRelayConfigured(config);
    const peerFirst = (opts?.preferPeer || isLocalDdcSilentFast(config)) && peerConfigured;
    let peerErrOnFirst: string | undefined;
    let peerDurOnFirst: number | undefined;

    if (peerFirst) {
      const pr = await sendPeerVcp(config.peerRelay, codeHex, value, fetchImpl);
      if (pr.ok) {
        return { ok: true, via: "windows-relay", durationMs: Date.now() - t0 };
      }
      peerErrOnFirst = pr.error ?? "unreachable";
      peerDurOnFirst = pr.durationMs;
      markLocalDdcAlive();
    }

    const localArgs =
      typeof opts?.serviceIndex === "number" && opts.serviceIndex === 0
        ? ["set", codeHex, String(value), "--service", "0"]
        : ["set", codeHex, String(value)];
    const local = await ddc.run(localArgs);
    if (local.ok !== false) {
      if (codeHex.toUpperCase() !== "0X60" || !isLocalDdcSilentFast(config)) {
        markLocalDdcAlive();
      }
      return {
        ok: true,
        via: "local",
        durationMs: Date.now() - t0,
        peerError: peerErrOnFirst,
        peerDurationMs: peerDurOnFirst,
        raw: local,
      };
    }

    if (!peerFirst && peerConfigured) {
      const pr = await sendPeerVcp(config.peerRelay, codeHex, value, fetchImpl);
      if (pr.ok) {
        const localErrStr = typeof local.error === "string" ? local.error : "";
        const localEndpointDead = /No responsive external DDC endpoint/i.test(localErrStr);
        if (opts?.learnSilent !== false && (codeHex.toUpperCase() !== "0X60" || localEndpointDead)) {
          markLocalDdcSilent();
        }
        return { ok: true, via: "windows-relay", durationMs: Date.now() - t0 };
      }
      return {
        ok: false,
        via: "windows-relay",
        durationMs: Date.now() - t0,
        error: pr.error ?? String(local.error ?? "ddc_failed"),
        localError: local.error,
        peerError: pr.error ?? "unreachable",
        peerDurationMs: pr.durationMs,
        raw: local,
      };
    }

    return {
      ok: false,
      via: "local",
      durationMs: Date.now() - t0,
      error: String(local.error ?? "ddc_failed"),
      localError: local.error,
      peerError: peerErrOnFirst,
      peerDurationMs: peerDurOnFirst,
      raw: local,
    };
  };

  const getAllowedHosts = (): Set<string> => {
    const hosts = new Set<string>(["localhost", "127.0.0.1", "::1", "panedeck.local"]);
    for (const ip of getLocalInterfaceIps()) hosts.add(ip);
    try {
      const pub = new URL(store.read().publicHost);
      hosts.add(pub.hostname.toLowerCase());
    } catch {
      // ignore invalid custom publicHost
    }
    const extra = (process.env.PANEDECK_ALLOWED_HOSTS ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    for (const h of extra) hosts.add(h);
    return hosts;
  };

  const isHostAllowed = (reqHostname: string): boolean => {
    if (!reqHostname) return true;
    if (getAllowedHosts().has(reqHostname)) return true;
    if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(reqHostname)) return true;
    return false;
  };

  const isAllowedOrigin = (originHeader: string | null, requestHost?: string | null): boolean => {
    if (!originHeader) return false;
    try {
      const u = new URL(originHeader);
      if (u.protocol !== "https:" && u.protocol !== "http:") return false;
      const host = u.hostname.toLowerCase();
      try {
        const pub = new URL(store.read().publicHost);
        if (u.origin === pub.origin) return true;
      } catch {
        // ignore
      }
      if (requestHost && u.host.toLowerCase() === requestHost.trim().toLowerCase() && isHostAllowed(host)) {
        return true;
      }
      if (host === "localhost" || host === "127.0.0.1") {
        return u.port === "" || u.port === String(port) || u.port === "8190";
      }
      if (isPrivateLanHost(host) && (u.port === "" || u.port === String(port) || u.port === "8190")) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  const buildLogoutCookies = (request: Request, peerIp: string | null) => {
    const secure = auth.isHttpsRequest(request, peerIp);
    const cookies = auth.buildClearCookies(secure);
    const cfg = store.read();
    const scope = auth.resolveAutoUnlockScope(request, peerIp, {
      securityTier: cfg.securityTier,
      ...cfg.authAccess,
    });
    if (scope) {
      cookies.push(auth.buildManualLockCookie(secure));
    }
    return cookies;
  };

  return {
    deps,
    runtimeMode: deps.runtimeMode ?? "local",
    checkPrimaryHealth:
      deps.primaryHealthInspector ??
      (async (): Promise<PeerHealth> => ({ configured: false, reachable: false })),
    fetchImpl,
    platform,
    ddc,
    kvm,
    audio,
    port,
    store,
    logger,
    auth,
    checkUsb,
    checkDisplay,
    checkDisplays,
    discoverPeers,
    holdWake,
    waitMs,
    isDraining,
    distDir,
    sseEncoder,
    sseClients,
    realtimeHub,
    setStateChangedHook,
    emitEvent,
    emitProgress,
    emitSyncStatus,
    runtime,
    resolvePeerIp,
    applySetCookies,
    requireStepUp,
    invalidateDdcCache,
    isPeerRelayConfigured,
    isLocalDdcQuiet,
    armLocalDdcQuietWindow,
    clearLocalDdcQuietWindow,
    isLocalDdcSilentFast,
    markLocalDdcSilent,
    markLocalDdcAlive,
    syncDisplaySignature,
    readPeerVcp,
    readPeerVcpBatch,
    readBestVcp,
    writeBestVcp,
    getAllowedHosts,
    isHostAllowed,
    isAllowedOrigin,
    buildLogoutCookies,
  };
}

export type AppContext = ReturnType<typeof createAppContext>;
