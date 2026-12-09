import type {
  ActiveMode,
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
  HostNode as BackendHostNode,
  HostOs,
  InputEntry,
  KvmProvider,
  ModulesConfig as BackendModulesConfig,
  MonitorConfig as BackendMonitorConfig,
  PresetAction,
  PresetEntry,
  PublicMonitorConfig as BackendPublicMonitorConfig,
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
  DiscoveredPeer as BackendDiscoveredPeer,
  DisplaySummary,
  PeerHealth,
  UsbDeviceInfo,
  UsbHubStatus,
} from "../../../backend/src/ddc";
import type { CursorLockMode, CursorTargetScreen, KvmGameLockStatus, KvmStatus } from "../../../backend/src/kvm";
import type { AudioDeviceInventory } from "../../../backend/src/platform";
import type {
  MonitorProfile,
  ProfileMatchResult,
  VcpDiffEntry,
} from "../../../backend/src/profiles";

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
  DisplayConfig,
  DisplaySummary,
  CursorLockMode,
  CursorTargetScreen,
  HostOs,
  InputEntry,
  KvmGameLockStatus,
  KvmProvider,
  KvmStatus,
  LogCategory,
  LogEntry,
  LogLevel,
  LogStats,
  ModeDiagnosticHint,
  ModeInputDiagnostics,
  ModeSyncState,
  MonitorProfile,
  PeerHealth,
  PresetAction,
  PresetEntry,
  ProfileMatchResult,
  PublicPasskeyView,
  PublicSessionView,
  SecurityTier,
  SplitLayout,
  SplitModeConfig,
  UsbDeviceInfo,
  UsbHubBinding,
  UsbHubStatus,
  VcpDiffEntry,
  WorkspaceMode,
  WorkspaceScene,
};

export type HostPowerAction = "lock" | "sleep" | "reboot" | "shutdown";
export type HostPowerCapability =
  | "wol"
  | "sleep"
  | "lock"
  | "reboot"
  | "shutdown"
  | "touchpad"
  | "remote";
export type RemoteProvider =
  | "apollo-webrtc"
  | "sunshine-webrtc"
  | "guacd-rdp-vnc"
  | "ironrdp-sidecar"
  | "touchpad-only"
  | "ipkvm"
  | "none";

export interface HostRemoteConfig {
  enabled: boolean;
  provider: RemoteProvider;
  port?: number;
  certFingerprintSha256?: string;
  virtualDisplay?: boolean;
  dimPhysicalMonitor?: boolean;
  preferredCodec?: "auto" | "h264" | "hevc" | "av1";
  maxBitrateKbps?: number;
  maxFps?: 30 | 60 | 90 | 120;
  audioEnabled?: boolean;
}

export type ModulesConfig = Omit<
  BackendModulesConfig,
  "wol" | "remote" | "remoteProvider"
> & {
  wol?: boolean;
  remote?: boolean;
  remoteProvider?: RemoteProvider;
};

export type HostNode = Omit<
  BackendHostNode,
  | "ip"
  | "broadcastIp"
  | "wolPort"
  | "wolRelayHostId"
  | "wakeProbePorts"
  | "wakeTimeoutMs"
  | "powerCapabilities"
  | "remote"
> & {
  ip?: string;
  broadcastIp?: string;
  wolPort?: 7 | 9;
  wolRelayHostId?: string;
  wakeProbePorts?: number[];
  wakeTimeoutMs?: number;
  powerCapabilities?: HostPowerCapability[];
  remote?: HostRemoteConfig;
};

export type MonitorConfig = Omit<BackendMonitorConfig, "modules" | "hosts"> & {
  modules: ModulesConfig;
  hosts: HostNode[];
};

export type PublicMonitorConfig = Omit<BackendPublicMonitorConfig, "modules" | "hosts"> & {
  modules: ModulesConfig;
  hosts: HostNode[];
};

export type DiscoveredPeer = Omit<BackendDiscoveredPeer, "mac" | "broadcastIp"> & {
  mac?: string;
  broadcastIp?: string;
};

export type HostPowerState = "online" | "offline" | "waking" | "sleeping" | "unknown";
export type WakeStage =
  | "idle"
  | "sending_magic"
  | "probing_network"
  | "agent_ready"
  | "remote_ready"
  | "failed";

export interface HostRuntimeStatus {
  hostId: string;
  powerState: HostPowerState;
  wakeStage: WakeStage;
  wakeId?: string;
  wakeAttempt?: number;
  wakeMaxAttempts?: number;
  wakeElapsedMs?: number;
  wakeError?: string;
  wakeRecoveryHint?: string;
  wakeVia?: string;
  networkReachable: boolean;
  agentReachable: boolean;
  remoteReady: boolean;
  touchpadReady?: boolean;
  openRemotePorts?: number[];
  remoteProvider: RemoteProvider;
  lockScreenActive?: boolean | null;
  capabilities: HostPowerCapability[];
  detectedDisplay?: {
    width: number;
    height: number;
    aspectRatio?: string;
    refreshHz?: number;
  };
  latencyMs?: number;
  checkedAt: string;
}

export interface HostWakeProgressEvent {
  hostId: string;
  wakeId: string;
  stage: WakeStage;
  prevStage?: WakeStage;
  elapsedMs: number;
  attempt: number;
  maxAttempts: number;
  via?: string;
  error?: string;
  recoveryHint?: string;
}

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface RemoteSessionView {
  id: string;
  hostId: string;
  hostLabel: string;
  provider: RemoteProvider;
  transport: "webrtc-direct" | "webrtc-turn" | "wss-webcodecs" | "touchpad" | "demo";
  state: "pending" | "active" | "paused" | "grace" | "closed";
  startedAt: string;
  lastActivityAt: string;
  clientIp?: string;
  current?: boolean;
}

export interface RemoteTelemetryStats {
  rttMs: number;
  fps: number;
  decodeMs: number;
  encodeMs: number;
  jitterMs: number;
  bitrateKbps: number;
  codec: string;
  packetLossPct: number;
  transport: "webrtc-direct" | "webrtc-turn" | "wss-webcodecs" | "touchpad" | "demo";
  iceState: string;
  resolution: string;
  virtualDisplayActive: boolean;
  audioUnlocked: boolean;
  audioMuted: boolean;
}

export interface MonitorStatePayload {
  ok: true;
  timestamp: string;
  host: string;
  runtimeMode?: "local" | "hub";
  urls: {
    publicHost: string;
    lan: string[];
    zerotier: string[];
  };
  activeMode: ActiveMode;
  syncState?: ModeSyncState;
  matchedProfile?: ProfileMatchResult;
  peerHealth: PeerHealth;
  primaryHealth?: PeerHealth;
  hostsStatus?: Record<string, HostRuntimeStatus>;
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
    hostsMs?: number;
  };
  config: PublicMonitorConfig;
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
