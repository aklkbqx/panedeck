import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const IS_COMPILED_BUN = import.meta.dir.startsWith("/$bunfs") || import.meta.dir.startsWith("\\$bunfs");
const EXEC_DIR = dirname(process.execPath);
const STANDALONE_ROOT = process.env.PANEDECK_ROOT?.trim() || EXEC_DIR;

export const BACKEND_ROOT = IS_COMPILED_BUN ? join(STANDALONE_ROOT, "backend") : join(import.meta.dir, "..");
export const REPO_ROOT = IS_COMPILED_BUN ? STANDALONE_ROOT : join(BACKEND_ROOT, "..");
export const DATA_DIR = IS_COMPILED_BUN ? STANDALONE_ROOT : join(BACKEND_ROOT, "data");
export const DEFAULT_CONFIG_PATH =
  process.env.PANEDECK_DEFAULT_CONFIG_PATH?.trim() ||
  (existsSync(join(DATA_DIR, "config.default.json"))
    ? join(DATA_DIR, "config.default.json")
    : join(REPO_ROOT, "config.default.json"));
export const LEGACY_USER_CONFIG_PATH = join(DATA_DIR, "config.json");

export function resolveUserConfigDir(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir()
): string {
  const dirOverride = env.PANEDECK_CONFIG_DIR?.trim();
  if (dirOverride) return dirOverride;
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    return join(appData, "PaneDeck");
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  return join(xdgConfig, "panedeck");
}

export function resolveUserConfigPath(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir()
): string {
  const override = env.PANEDECK_CONFIG_PATH?.trim();
  if (override) return override;
  return join(resolveUserConfigDir(env, platform, home), "config.json");
}

export const USER_CONFIG_PATH = resolveUserConfigPath();
export const APP_VERSION = "3.5.0";

/** Kernel/IPC-enforced factory-reset VCP blocklist. */
export const DANGEROUS_VCP_CODES = new Set([0x04, 0x05, 0x06, 0x08, 0x0a, 0xb0]);
export const DEFAULT_WINDOWS_TOOLS_DIR = "C:\\Tools\\panedeck";

export function sanitizeWindowsToolsDir(raw: unknown, fallback = DEFAULT_WINDOWS_TOOLS_DIR): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim().replace(/\\+$/, "");
  return /^[A-Za-z]:\\[A-Za-z0-9_\\.-]{1,120}$/.test(trimmed) ? trimmed : fallback;
}

export type SplitLayout = "mac-left" | "mac-right";
export type SecurityTier = "localhost" | "lan" | "tunnel";
export type KvmProvider = "deskflow" | "input-leap" | "hardware-usb" | "none";
export type AudioProvider = "native-os" | "sonobus-aoo" | "none";
export type HostOs = "macos" | "windows" | "linux" | "console" | "unknown";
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
export type RemotePreferredCodec = "auto" | "h264" | "hevc" | "av1";
export type RemoteMaxFps = 30 | 60 | 90 | 120;
export type HostPowerState = "online" | "offline" | "waking" | "sleeping" | "unknown";
export type WakeStage =
  | "idle"
  | "sending_magic"
  | "probing_network"
  | "agent_ready"
  | "remote_ready"
  | "failed";

/** Ports disallowed from passive wake probing & host remote targets (admin/DB/Docker/CDP). */
export const BLOCKED_WAKE_PROBE_PORTS = new Set([2375, 2376, 3190, 5432, 6379, 9222, 9223]);

export interface HostRemoteConfig {
  enabled: boolean;
  provider: RemoteProvider;
  port?: number;
  certFingerprintSha256?: string;
  virtualDisplay?: boolean;
  dimPhysicalMonitor?: boolean;
  preferredCodec?: RemotePreferredCodec;
  maxBitrateKbps?: number;
  maxFps?: RemoteMaxFps;
  audioEnabled?: boolean;
}

export interface HostRuntimeStatus {
  hostId: string;
  powerState: HostPowerState;
  wakeStage: WakeStage;
  wakeId?: string;
  wakeAttempt?: number;
  wakeElapsedMs?: number;
  wakeError?: string;
  wakeRecoveryHint?: string;
  networkReachable: boolean;
  agentReachable: boolean;
  remoteReady: boolean;
  touchpadReady?: boolean;
  openRemotePorts?: number[];
  remoteProvider: RemoteProvider;
  lockScreenActive?: boolean | null;
  capabilities: HostPowerCapability[];
  detectedDisplay?: { width: number; height: number; aspectRatio: string };
  latencyMs?: number;
  checkedAt: string;
}

export interface ModulesConfig {
  pbp: boolean;
  kvm: boolean;
  kvmProvider: KvmProvider;
  audio: boolean;
  audioProvider: AudioProvider;
  peerRelay: boolean;
  wol: boolean;
  remote: boolean;
  remoteProvider: RemoteProvider;
}

export interface UsbHubBinding {
  vidPid: string;
  label?: string;
}

export interface DisplayConfig {
  id: string;
  fingerprint?: string;
  name: string;
  profileId: string;
  preferSoftwareDimming?: boolean;
  serviceIndex?: number | null;
}

export interface HostNode {
  id: string;
  label: string;
  os: HostOs;
  role: "primary" | "peer";
  inputVcp: number;
  usbBounceInputVcp?: number | null;
  usbVcp?: string;
  usbValue?: number | null;
  peerUrl?: string;
  ip?: string;
  wolMac?: string;
  broadcastIp?: string;
  wolPort?: 7 | 9;
  wolRelayHostId?: string;
  wakeProbePorts?: number[];
  wakeTimeoutMs?: number;
  powerCapabilities?: HostPowerCapability[];
  remote?: HostRemoteConfig;
  usbHubVidPid?: string;
}

export interface WorkspaceScene {
  id: string;
  label: string;
  subtitle?: string;
  kind: "single-host" | "split-pbp" | "multi-display";
  primaryHostId?: string;
  secondaryHostId?: string;
  pbpEnabled?: boolean;
  brightness?: number | null;
  contrast?: number | null;
  smartImage?: number | null;
  colorTemp?: number | null;
}

export interface InputEntry {
  id: string;
  vcpValue: number;
  hex: string;
  portLabel: string;
  deviceName: string;
  note?: string;
}

export interface UsbControlEntry {
  id: string;
  label: string;
  subtitle?: string;
  vcp: string;
  value: number;
  verified?: boolean;
}

export interface PresetAction {
  vcp: string;
  value: number;
  delayMs?: number;
}

export interface PresetEntry {
  id: string;
  name: string;
  badge?: string;
  actions: PresetAction[];
}

export interface WorkspaceMode {
  id: "mac" | "windows";
  label: string;
  subtitle: string;
  inputVcp: number;
  usbBounceInputVcp?: number | null;
  usbVcp?: string;
  usbValue?: number | null;
  brightness?: number | null;
  contrast?: number | null;
  smartImage?: number | null;
  colorTemp?: number | null;
}

export interface SplitModeConfig {
  label: string;
  subtitle: string;
  layout: SplitLayout;
  pbpOnVcp: string;
  pbpOnValue: number | null;
  pbpOffVcp: string;
  pbpOffValue: number | null;
  pbpSwapVcp: string;
  pbpSwapValue: number | null;
  pbpSubInputVcp?: string;
  pbpSubInputValue?: number | null;
  autoWatchPbp: boolean;
  autoManageDeskflow: boolean;
  autoStartDeskflowOnSplit: boolean;
  autoGameLock?: boolean;
  swapCmdCtrlOnWindows: boolean;
  macScreenName: string;
  windowsScreenName: string;
  deskflowPort: number;
  windowsHost: string;
  windowsToolsDir?: string;
  launchAgentLabel: string;
}

export interface PeerRelayConfig {
  enabled: boolean;
  windowsUrl: string;
  token?: string;
}

export interface PrimaryRelayConfig {
  enabled: boolean;
  url: string;
  token?: string;
}

export interface AuthAccessConfig {
  autoUnlockLocalhost: boolean;
  autoUnlockLan: boolean;
}

export interface AudioShareConfig {
  autoManageWithMode: boolean;
  audioOnWindowsMode: boolean;
  restoreMonitorAudioOnOff: boolean;
  windowsSshAlias: string;
  windowsHost: string;
  windowsToolsDir?: string;
  serverPort: number;
  macUdpPort: number;
  windowsUdpPort: number;
  outputDevice: string;
  macLoopbackDevice?: string;
  serverLabel: string;
  receiverLabel: string;
  windowsTaskName: string;
}

export interface MonitorConfig {
  schemaVersion: 2;
  monitorName: string;
  publicHost: string;
  securityTier: SecurityTier;
  profileId: string;
  setupCompleted: boolean;
  authAccess: AuthAccessConfig;
  modules: ModulesConfig;
  usbHubBinding: UsbHubBinding;
  modes: {
    mac: WorkspaceMode;
    windows: WorkspaceMode;
  };
  split: SplitModeConfig;
  audio: AudioShareConfig;
  peerRelay: PeerRelayConfig;
  primaryRelay?: PrimaryRelayConfig;
  displays: DisplayConfig[];
  hosts: HostNode[];
  scenes: WorkspaceScene[];
  inputs: InputEntry[];
  usbControls: UsbControlEntry[];
  presets: PresetEntry[];
}

export interface RedactedPeerRelayConfig {
  enabled: boolean;
  windowsUrl: string;
  hasToken: boolean;
}

export interface RedactedPrimaryRelayConfig {
  enabled: boolean;
  url: string;
  hasToken: boolean;
}

export type PublicMonitorConfig = Omit<MonitorConfig, "peerRelay" | "primaryRelay"> & {
  peerRelay: RedactedPeerRelayConfig;
  primaryRelay: RedactedPrimaryRelayConfig;
};
