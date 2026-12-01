import { homedir } from "node:os";
import { join } from "node:path";

export const BACKEND_ROOT = join(import.meta.dir, "..");
export const REPO_ROOT = join(BACKEND_ROOT, "..");
export const DATA_DIR = join(BACKEND_ROOT, "data");
export const DEFAULT_CONFIG_PATH = join(DATA_DIR, "config.default.json");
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

export interface ModulesConfig {
  pbp: boolean;
  kvm: boolean;
  kvmProvider: KvmProvider;
  audio: boolean;
  audioProvider: AudioProvider;
  peerRelay: boolean;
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
  wolMac?: string;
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
  autoWatchPbp: boolean;
  autoManageDeskflow: boolean;
  autoStartDeskflowOnSplit: boolean;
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
