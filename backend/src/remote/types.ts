import type { AuthManager } from "../auth";
import type {
  HostNode,
  HostRemoteConfig,
  MonitorConfig,
  RemotePreferredCodec,
  RemoteProvider,
  SecurityTier,
} from "../config-types";
import type { SystemLogger } from "../logger";
import type { AppContext } from "../server/context";

/** Binary framing opcodes shared between WebRTC DataChannels, WSS fallback, and touchpad-only mode. */
export const REMOTE_FRAME = {
  // Channel 1 — Unreliable, unordered (id: 1)
  MOUSE_REL: 0x01,
  MOUSE_ABS: 0x02,
  WHEEL: 0x03,
  TOUCH: 0x04,

  // Channel 2 — Reliable, ordered (id: 2)
  MOUSE_BTN: 0x10,
  KEY: 0x11,
  TEXT_UTF8: 0x12,
  COMBO: 0x13,
  RELEASE_ALL: 0x14,
  RESIZE_DISPLAY: 0x20,
  CLIPBOARD: 0x21,
  QUALITY_HINT: 0x22,
  DISPLAY_INFO: 0x25,
  TELEMETRY_PING: 0x30,
  TELEMETRY_PONG: 0x31,

  // Tier 5 — WSS + WebCodecs fallback media chunks
  WSS_VIDEO_CHUNK: 0x50,
  WSS_AUDIO_CHUNK: 0x51,
} as const;

export type RemoteFrameOpcode = (typeof REMOTE_FRAME)[keyof typeof REMOTE_FRAME];

// Security, timeout, and framing bounds (aligned with #9, #12, #13)
export const REMOTE_TICKET_TTL_MS = 30_000;
export const MAX_REMOTE_TICKETS = 8;
export const REMOTE_AUTH_DEADLINE_MS = 3_000;
export const DEFAULT_MAX_REMOTE_SESSIONS = 2;
export const MIN_REMOTE_SESSIONS_CAP = 1;
export const MAX_REMOTE_SESSIONS_CAP = 4;
export const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;
export const MIN_IDLE_TIMEOUT_MS = 5 * 60_000;
export const MAX_IDLE_TIMEOUT_MS = 60 * 60_000;
export const REMOTE_IDLE_WARN_BEFORE_MS = 60_000;
export const REMOTE_BACKGROUND_PAUSE_CAP_MS = 2 * 60_000;
export const REMOTE_HANDOVER_GRACE_MS = 30_000;
export const REMOTE_HARD_SESSION_CAP_MS = 4 * 60 * 60_000;
export const REMOTE_TURN_TTL_SEC = 600;
export const MAX_RESUMES_PER_SESSION = 30;
export const REMOTE_SWEEP_INTERVAL_MS = 5_000;
export const REMOTE_MAX_RATE_KEYS = 512;
export const REMOTE_MIN_GRACE_MS = 1_000;
export const REMOTE_WS_OPEN = 1;

export const DEFAULT_MOONLIGHT_PORT = 47_989;
export const DEFAULT_RDP_PORT = 3_389;
export const DEFAULT_VNC_PORT = 5_900;
export const DEFAULT_IPKVM_PORT = 443;
export const DEFAULT_REMOTE_BITRATE_KBPS = 20_000;
export const DEFAULT_REMOTE_MAX_FPS = 60;

export const REMOTE_RATE_LIMITS = {
  createIp: { limit: 6, windowMs: 60_000 },
  createSid: { limit: 12, windowMs: 10 * 60_000 },
  resumeSid: { limit: 6, windowMs: 60_000 },
  wsUpgradeIp: { limit: 12, windowMs: 60_000 },
  clipboardSession: { limit: 5, windowMs: 10_000 },
  iceRestartSession: { limit: 6, windowMs: 60_000 },
} as const;

export const MAX_SIGNAL_TEXT_BYTES = 81_920; // 80 KB (64 KB clipboard text + JSON envelope/escaping headroom)
export const MAX_TOUCHPAD_BINARY_BYTES = 4_096;
export const MAX_CLIPBOARD_BYTES = 65_536;
export const MAX_TEXT_UTF8_BYTES = 256;
export const MAX_COMBO_KEYS = 6;
export const MAX_TOUCH_POINTS = 10;
export const MAX_INPUT_FRAMES_PER_SEC = 240;
export const WSS_FALLBACK_MAX_BUFFERED_BYTES = 131_072; // 128 KB anti-HoL drop threshold
export const DEADMAN_RELEASE_MS = 1_500;

export const HID_USAGE_MIN = 0x04;
export const HID_USAGE_MAX = 0xe7;

export const DEFAULT_ICE_UDP_MIN = 50_000;
export const DEFAULT_ICE_UDP_MAX = 50_199;

// WebSocket application close codes for /api/remote/signal
export const WS_CLOSE_REMOTE_UNAUTHORIZED = 4401;
export const WS_CLOSE_REMOTE_KILLED = 4408;
export const WS_CLOSE_REMOTE_TAKEN_OVER = 4409;
export const WS_CLOSE_REMOTE_IDLE = 4410;
export const WS_CLOSE_REMOTE_EXPIRED = 4411;

export type RemoteTransportKind =
  | "webrtc-direct"
  | "webrtc-turn"
  | "wss-webcodecs"
  | "touchpad"
  | "demo";

export type RemoteSessionInternalState =
  | "pending_auth"
  | "connecting"
  | "active"
  | "paused"
  | "grace_handover"
  | "closed";

export type RemoteSessionPublicState = "pending" | "active" | "paused" | "grace" | "closed";

export interface IceServerConfig {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface RemoteViewportSpec {
  width: number;
  height: number;
  dpr?: number;
  refreshHz?: number;
  mode?: "virtual-fit" | "native";
}

export interface RemoteMonitorDescriptor {
  id: string;
  name: string;
  width: number;
  height: number;
  refreshHz?: number;
  isPrimary?: boolean;
}

export interface RemoteDisplayInfo {
  width: number;
  height: number;
  isVirtual: boolean;
  monitors: RemoteMonitorDescriptor[];
  lockScreenActive?: boolean;
}

export type RemoteQualityProfile = "auto" | "crisp-text" | "low-data-5g" | "lan-120fps";

export interface RemoteQualityHint {
  profile: RemoteQualityProfile;
  maxBitrateKbps?: number;
  maxFps?: 30 | 60 | 90 | 120;
}

export interface RemoteTelemetryStats {
  rttMs: number;
  fps: number;
  decodeMs: number;
  encodeMs: number;
  jitterMs: number;
  bitrateKbps: number;
  codec: "h264" | "hevc" | "av1" | "rdp" | "none";
  packetLossPct: number;
  transport: RemoteTransportKind;
  iceState: string;
  resolution: { width: number; height: number };
  virtualDisplayActive: boolean;
}

export interface RemoteSessionCapabilities {
  video: boolean;
  audio: boolean;
  virtualDisplay: boolean;
  dualInputChannels: boolean;
  wssWebCodecsFallback: boolean;
  clipboard: boolean;
  sasCombo: boolean;
  touchpadOnly: boolean;
}

export interface RemoteSessionView {
  id: string;
  hostId: string;
  hostLabel: string;
  provider: RemoteProvider;
  transport: RemoteTransportKind;
  state: RemoteSessionPublicState;
  startedAt: string;
  lastActivityAt: string;
  hardExpiresAt: string;
  clientIp?: string;
  deviceLabel?: string;
  current: boolean;
  resumes: number;
  lockOnDisconnect: boolean;
}

export interface RemoteTicketRecord {
  hashHex: string;
  remoteSessionId: string;
  sid: string;
  hostId: string;
  purpose: "connect" | "resume";
  expiresAtMs: number;
}

export interface RemoteSignalSocketLike {
  send(data: string | Uint8Array | ArrayBuffer): unknown;
  close(code?: number, reason?: string): unknown;
  getBufferedAmount?: () => number;
}

export interface RemoteProviderHealth {
  ok: boolean;
  provider: RemoteProvider;
  ready: boolean;
  gatewayReachable?: boolean;
  lockScreenActive?: boolean | null;
  activeDisplay?: { width: number; height: number; aspectRatio?: string };
  detail?: string;
  error?: string;
}

export interface RemoteProviderOpenParams {
  remoteSessionId: string;
  host: HostNode;
  remoteConfig: HostRemoteConfig;
  provider: RemoteProvider;
  config: MonitorConfig;
  iceServers: IceServerConfig[];
  viewport?: RemoteViewportSpec;
  preferredCodec?: RemotePreferredCodec;
  onSignalMessage: (msg: Record<string, unknown>) => void;
  onBinaryMessage: (data: Uint8Array) => void;
  onTransportChanged?: (transport: RemoteTransportKind) => void;
  onClosed?: (reason: string) => void;
}

export interface RemoteProviderSessionHandle {
  readonly provider: RemoteProvider;
  readonly transport: RemoteTransportKind;
  sendSignal(msg: Record<string, unknown>): Promise<{ ok: boolean; error?: string }>;
  sendBinary(data: Uint8Array): Promise<{ ok: boolean; error?: string }>;
  enterGraceWindow(graceMs: number): Promise<void>;
  resume(iceServers: IceServerConfig[]): Promise<{ ok: boolean; error?: string }>;
  pause(): Promise<void>;
  unpause(): Promise<void>;
  releaseAllInput(): Promise<void>;
  close(reason: string): Promise<void>;
}

export type RemoteProviderPreflightResult =
  | { ok: true }
  | { ok: false; status: 400 | 503; error: string };

export interface RemoteProviderAdapter {
  readonly providers: readonly RemoteProvider[];
  capabilities(provider: RemoteProvider, remoteConfig?: HostRemoteConfig): RemoteSessionCapabilities;
  preflight?(host: HostNode, config: MonitorConfig): RemoteProviderPreflightResult;
  probeHealth(host: HostNode, config: MonitorConfig): Promise<RemoteProviderHealth>;
  openSession(params: RemoteProviderOpenParams): Promise<
    | { ok: true; handle: RemoteProviderSessionHandle }
    | { ok: false; error: string; detail?: string }
  >;
  onSessionRevoked?(remoteSessionId: string, reason: string): Promise<void>;
  killAllSessions?(reason: string): Promise<void>;
}

export interface RemoteSessionRecord {
  remoteSessionId: string;
  hostId: string;
  hostLabel: string;
  host: HostNode;
  remoteConfig: HostRemoteConfig;
  provider: RemoteProvider;
  transport: RemoteTransportKind;
  sid: string;
  sidPrefix: string;
  viaBearer: boolean;
  bearerTokenGen: number;
  clientIp: string;
  deviceLabel?: string;
  state: RemoteSessionInternalState;
  createdAtMs: number;
  hardExpiresAtMs: number;
  lastActivityAtMs: number;
  pausedAtMs: number | null;
  graceUntilMs: number | null;
  pendingAuthDeadlineMs: number;
  idleTimeoutMs: number;
  idleWarningSent: boolean;
  resumeCount: number;
  lockOnDisconnect: boolean;
  viewport?: RemoteViewportSpec;
  signalSocket: RemoteSignalSocketLike | null;
  providerHandle: RemoteProviderSessionHandle | null;
  closeReason?: string;
}

export interface CreateRemoteSessionInput {
  host: HostNode;
  config: MonitorConfig;
  sid: string;
  viaBearer: boolean;
  clientIp: string;
  deviceLabel?: string;
  takeover?: boolean;
  touchpadOnly?: boolean;
  lockOnDisconnect?: boolean;
  viewport?: RemoteViewportSpec;
}

export type CreateRemoteSessionResult =
  | {
      ok: true;
      sessionId: string;
      ticket: string;
      ticketExpiresAt: string;
      iceServers: IceServerConfig[];
      provider: RemoteProvider;
      capabilities: RemoteSessionCapabilities;
      idleTimeoutSec: number;
      hardExpiresAt: string;
      takenOverSessionId?: string;
    }
  | {
      ok: false;
      status: number;
      error: string;
      retryAfterSec?: number;
      activeSessionId?: string;
    };

export type ResumeRemoteSessionResult =
  | {
      ok: true;
      sessionId: string;
      ticket: string;
      ticketExpiresAt: string;
      iceServers: IceServerConfig[];
    }
  | {
      ok: false;
      status: number;
      error: string;
      retryAfterSec?: number;
    };

export type ConsumeRemoteTicketResult =
  | {
      ok: true;
      session: RemoteSessionRecord;
      purpose: "connect" | "resume";
    }
  | {
      ok: false;
      error: string;
    };

export interface RemoteRateLimitResult {
  allowed: boolean;
  retryAfterSec: number;
}

export interface RemoteController {
  readonly maxSessions: number;
  readonly idleTimeoutMs: number;
  readonly gatewayConfigured: boolean;
  preflightSession(
    host: HostNode,
    config: MonitorConfig,
    touchpadOnly?: boolean
  ): { ok: true; provider: RemoteProvider } | { ok: false; status: 400 | 403 | 503; error: string };
  createSession(input: CreateRemoteSessionInput): Promise<CreateRemoteSessionResult>;
  resumeSession(opts: {
    remoteSessionId: string;
    sid: string;
    clientIp: string;
    viaBearer?: boolean;
  }): Promise<ResumeRemoteSessionResult>;
  consumeTicket(rawTicket: string, sid: string): ConsumeRemoteTicketResult;
  attachSignalSocket(
    remoteSessionId: string,
    socket: RemoteSignalSocketLike,
    config: MonitorConfig,
    isSocketClosed?: () => boolean
  ): Promise<{ ok: true; session: RemoteSessionRecord } | { ok: false; error: string }>;
  handleSignalMessage(
    remoteSessionId: string,
    msg: Record<string, unknown>
  ): Promise<{ ok: boolean; error?: string }>;
  handleSignalBinary(
    remoteSessionId: string,
    data: Uint8Array
  ): Promise<{ ok: boolean; error?: string }>;
  handleSignalDisconnect(remoteSessionId: string, socket: RemoteSignalSocketLike): Promise<void>;
  mintIceServers(sid: string, remoteSessionId: string): IceServerConfig[];
  checkWsUpgradeRateLimit(clientIp: string): RemoteRateLimitResult;
  checkClipboardRateLimit(remoteSessionId: string): RemoteRateLimitResult;
  listSessions(currentSid?: string): RemoteSessionView[];
  getSession(remoteSessionId: string): RemoteSessionRecord | undefined;
  probeHostRemoteHealth(host: HostNode, config: MonitorConfig): Promise<RemoteProviderHealth>;
  killSession(remoteSessionId: string, reason: string, closeCode?: number): Promise<boolean>;
  killBySid(sid: string, reason: string): Promise<number>;
  killExceptSid(keepSid: string, reason: string): Promise<number>;
  killBearerSessions(reason: string): Promise<number>;
  killAll(reason: string): Promise<{ killed: number; ticketsCleared: number }>;
  sweepExpired(): Promise<void>;
  close(): Promise<void>;
}

export interface MonitorPowerSaveEvent {
  action: "dim" | "restore";
  hostId: string;
  remoteSessionId: string;
  virtualDisplay: boolean;
}

export interface RemoteControllerDeps {
  providers?: RemoteProviderAdapter[];
  nowMs?: () => number;
  fetchImpl?: typeof fetch;
  turnSecret?: string;
  turnUrls?: string[];
  gatewayUrl?: string;
  gatewayToken?: string;
  maxSessions?: number;
  idleTimeoutMs?: number;
  enableSweepTimer?: boolean;
  onSessionsChanged?: (reason: string) => void;
  onLockHost?: (hostId: string) => Promise<void>;
  onMonitorPowerSave?: (ev: MonitorPowerSaveEvent) => Promise<boolean | void>;
  onRecoverPendingMonitorRestores?: () => void | Promise<void>;
  onAudit?: (entry: {
    kind: string;
    ok: boolean;
    clientIp: string;
    sidPrefix?: string;
    detail?: string;
  }) => void;
}

/**
 * Minimal context slice required by `createRemoteRoutes`.
 * Directly satisfied by `AppContext` (both before and after Wave 2 wires `remoteController`).
 */
export interface RemoteRouteContext {
  auth: AuthManager;
  store: { read(): MonitorConfig };
  logger: SystemLogger;
  fetchImpl: typeof fetch;
  resolvePeerIp: AppContext["resolvePeerIp"];
  isAllowedOrigin: AppContext["isAllowedOrigin"];
  requireStepUp: AppContext["requireStepUp"];
  emitEvent: AppContext["emitEvent"];
  remoteController?: RemoteController;
  powerManager?: {
    powerHost?(
      hostId: string,
      action: "lock" | "sleep" | "reboot" | "shutdown",
      opts?: Record<string, unknown>
    ): Promise<unknown>;
  };
  securityTierOverride?: SecurityTier;
}
