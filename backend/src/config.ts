import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";

export const BACKEND_ROOT = join(import.meta.dir, "..");
export const REPO_ROOT = join(BACKEND_ROOT, "..");
export const DATA_DIR = join(BACKEND_ROOT, "data");
export const DEFAULT_CONFIG_PATH = join(DATA_DIR, "config.default.json");
export const LEGACY_USER_CONFIG_PATH = join(DATA_DIR, "config.json");

export function resolveUserConfigPath(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir()
): string {
  const override = env.PANEDECK_CONFIG_PATH?.trim();
  if (override) return override;
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    return join(appData, "PaneDeck", "config.json");
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  return join(xdgConfig, "panedeck", "config.json");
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

export type PublicMonitorConfig = Omit<MonitorConfig, "peerRelay"> & {
  peerRelay: RedactedPeerRelayConfig;
};

export function parseIntStrict(input: unknown, min: number, max: number): number | null {
  if (typeof input === "number") {
    if (!Number.isInteger(input) || input < min || input > max) return null;
    return input;
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!/^(0x[0-9a-fA-F]+|\d+)$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, trimmed.toLowerCase().startsWith("0x") ? 16 : 10);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) return null;
    return parsed;
  }
  return null;
}

export function toHexByte(n: number): string {
  return "0x" + n.toString(16).toUpperCase().padStart(2, "0");
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

/**
 * Checks whether a hostname or IP address belongs to localhost, RFC1918 LAN,
 * RFC6598 CGNAT/Tailscale (100.64.0.0/10), Link-Local, ULA IPv6, or mDNS `.local`.
 */
export function isPrivateLanHost(rawHost: string): boolean {
  const host = rawHost.trim().replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  if (!host) return false;
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  if (/^fe[89ab][0-9a-f]:/i.test(host) || /^f[cd][0-9a-f]{2}:/i.test(host)) return true;
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(host)) return true;

  const octets = parseIpv4Octets(host);
  if (!octets) return false;
  const [a, b, c] = octets;
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (Tailscale/CGNAT)
  if (a === 127) return true; // Loopback
  if (process.env.NODE_ENV === "test" || process.env.PANEDECK_ALLOW_TEST_NET === "1") {
    if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
    if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  }
  return false;
}

/**
 * Restrict peer relay URLs to private LAN / VPN / mDNS / localhost endpoints to prevent SSRF.
 */
export function normalizeAllowedPeerUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!isPrivateLanHost(u.hostname)) return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function redactConfig(cfg: MonitorConfig): PublicMonitorConfig {
  return {
    ...cfg,
    peerRelay: {
      enabled: cfg.peerRelay.enabled,
      windowsUrl: cfg.peerRelay.windowsUrl,
      hasToken: Boolean(cfg.peerRelay.token && cfg.peerRelay.token.trim().length > 0),
    },
  };
}

function defaultHostScreenName(): string {
  const h = hostname().replace(/\.local$/i, "").replace(/[^A-Za-z0-9._-]/g, "");
  return h || "primary-host";
}

export function defaultSplitConfig(): SplitModeConfig {
  return {
    label: "Split PBP",
    subtitle: "Primary Left · Peer Right + LAN KVM",
    layout: "mac-left",
    pbpOnVcp: "0xA5",
    pbpOnValue: 512,
    pbpOffVcp: "0xA5",
    pbpOffValue: 0,
    pbpSwapVcp: "0xF6",
    pbpSwapValue: 1,
    autoWatchPbp: true,
    autoManageDeskflow: true,
    autoStartDeskflowOnSplit: false,
    swapCmdCtrlOnWindows: true,
    macScreenName: defaultHostScreenName(),
    windowsScreenName: "peer-host",
    deskflowPort: 24800,
    windowsHost: "",
    windowsToolsDir: DEFAULT_WINDOWS_TOOLS_DIR,
    launchAgentLabel: "org.deskflow.server",
  };
}

export function defaultAudioConfig(): AudioShareConfig {
  return {
    autoManageWithMode: true,
    audioOnWindowsMode: true,
    restoreMonitorAudioOnOff: true,
    windowsSshAlias: "peer",
    windowsHost: "",
    windowsToolsDir: DEFAULT_WINDOWS_TOOLS_DIR,
    serverPort: 10999,
    macUdpPort: 10997,
    windowsUdpPort: 10996,
    outputDevice: "System Default",
    macLoopbackDevice: "BlackHole 2ch",
    serverLabel: "dev.panedeck.aooserver",
    receiverLabel: "dev.panedeck.audio-receiver",
    windowsTaskName: "PaneDeck-Audio-Sender",
  };
}

export function getAudioPaths() {
  const home = homedir();
  const xdgConfig = process.env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  const audioConfigDir = join(xdgConfig, "panedeck", "audio");
  const primaryAooPlist = join(home, "Library", "LaunchAgents", "dev.panedeck.aooserver.plist");
  const primaryRecvPlist = join(home, "Library", "LaunchAgents", "dev.panedeck.audio-receiver.plist");
  const sbDir = join(home, "Library", "Application Support", "SonoBus");
  return {
    secretFile: join(audioConfigDir, "secret"),
    roleFile: join(audioConfigDir, "role"),
    aooServerBin: join(home, ".local", "bin", "aoo-lan-server"),
    receiverRunner: join(home, ".local", "bin", "run-mac-sonobus-receiver.sh"),
    aooServerPlist: primaryAooPlist,
    receiverPlist: primaryRecvPlist,
    setupFile: join(sbDir, "panedeck-audio-receiver.sonobus"),
    senderSetupFile: join(sbDir, "panedeck-audio-sender.sonobus"),
  };
}

export function getDeskflowPaths() {
  const dir = join(homedir(), "Library", "Deskflow");
  return {
    dir,
    settingsFile: join(dir, "Deskflow.conf"),
    layoutFile: join(dir, "deskflow-server.conf"),
    plistPath: join(homedir(), "Library", "LaunchAgents", "org.deskflow.server.plist"),
  };
}

export function defaultAuthAccessConfig(): AuthAccessConfig {
  return {
    autoUnlockLocalhost: false,
    autoUnlockLan: false,
  };
}

export function defaultModulesConfig(): ModulesConfig {
  return {
    pbp: true,
    kvm: true,
    kvmProvider: "deskflow",
    audio: true,
    audioProvider: "sonobus-aoo",
    peerRelay: false,
  };
}

export function sanitizeVidPid(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().toLowerCase();
  return /^[0-9a-f]{4}:[0-9a-f]{4}$/.test(trimmed) ? trimmed : "";
}

export function sanitizeMacAddress(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!/^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$/.test(trimmed)) return "";
  return trimmed.replace(/-/g, ":").toUpperCase();
}

export function sanitizeModules(
  input: Partial<ModulesConfig> | undefined,
  fallback: ModulesConfig
): ModulesConfig {
  if (!input || typeof input !== "object") return fallback;
  const kvmProvider: KvmProvider =
    input.kvmProvider === "deskflow" ||
    input.kvmProvider === "input-leap" ||
    input.kvmProvider === "hardware-usb" ||
    input.kvmProvider === "none"
      ? input.kvmProvider
      : fallback.kvmProvider;
  const audioProvider: AudioProvider =
    input.audioProvider === "native-os" ||
    input.audioProvider === "sonobus-aoo" ||
    input.audioProvider === "none"
      ? input.audioProvider
      : fallback.audioProvider;
  return {
    pbp: typeof input.pbp === "boolean" ? input.pbp : fallback.pbp,
    kvm: typeof input.kvm === "boolean" ? input.kvm : fallback.kvm,
    kvmProvider,
    audio: typeof input.audio === "boolean" ? input.audio : fallback.audio,
    audioProvider,
    peerRelay: typeof input.peerRelay === "boolean" ? input.peerRelay : fallback.peerRelay,
  };
}

export function sanitizeUsbHubBinding(
  input: Partial<UsbHubBinding> | undefined,
  fallback: UsbHubBinding = { vidPid: "" }
): UsbHubBinding {
  if (!input || typeof input !== "object") return fallback;
  const vidPid = input.vidPid !== undefined ? sanitizeVidPid(input.vidPid) : fallback.vidPid;
  const rawLabel =
    typeof input.label === "string" ? input.label.trim().slice(0, 64) : fallback.label;
  return {
    vidPid,
    ...(vidPid && rawLabel ? { label: rawLabel } : {}),
  };
}

export function sanitizeDisplays(
  input: unknown,
  fallback: DisplayConfig[]
): DisplayConfig[] {
  if (!Array.isArray(input)) return fallback;
  const out: DisplayConfig[] = [];
  for (const item of input.slice(0, 8)) {
    if (!item || typeof item !== "object") continue;
    const d = item as Partial<DisplayConfig>;
    const id = typeof d.id === "string" && d.id.trim() ? d.id.trim().slice(0, 64) : "";
    const name = typeof d.name === "string" && d.name.trim() ? d.name.trim().slice(0, 80) : "";
    if (!id || !name) continue;
    out.push({
      id,
      ...(typeof d.fingerprint === "string" && d.fingerprint.trim()
        ? { fingerprint: d.fingerprint.trim().slice(0, 80) }
        : {}),
      name,
      profileId:
        typeof d.profileId === "string" && d.profileId.trim()
          ? d.profileId.trim().slice(0, 64)
          : "generic-mccs",
      ...(typeof d.preferSoftwareDimming === "boolean"
        ? { preferSoftwareDimming: d.preferSoftwareDimming }
        : {}),
      ...(typeof d.serviceIndex === "number" || d.serviceIndex === null
        ? { serviceIndex: d.serviceIndex }
        : {}),
    });
  }
  return out.length > 0 ? out : fallback;
}

function defaultOsForCurrentProcess(): HostOs {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  if (process.platform === "linux") return "linux";
  return "unknown";
}

export function sanitizeHosts(input: unknown, fallback: HostNode[]): HostNode[] {
  if (!Array.isArray(input)) return fallback;
  const out: HostNode[] = [];
  for (const item of input.slice(0, 8)) {
    if (!item || typeof item !== "object") continue;
    const h = item as Partial<HostNode>;
    const id = typeof h.id === "string" && h.id.trim() ? h.id.trim().slice(0, 48) : "";
    const label =
      typeof h.label === "string" && h.label.trim() ? h.label.trim().slice(0, 48) : "";
    if (!id || !label) continue;
    const os: HostOs =
      h.os === "macos" ||
      h.os === "windows" ||
      h.os === "linux" ||
      h.os === "console" ||
      h.os === "unknown"
        ? h.os
        : id === "primary"
          ? defaultOsForCurrentProcess()
          : "unknown";
    const role = h.role === "primary" || h.role === "peer" ? h.role : id === "primary" ? "primary" : "peer";
    const inputVcp = parseIntStrict(h.inputVcp, 0, 255) ?? 15;
    const usbBounceInputVcp =
      h.usbBounceInputVcp === null || h.usbBounceInputVcp === undefined
        ? null
        : parseIntStrict(h.usbBounceInputVcp, 0, 255);
    const usbRaw = typeof h.usbVcp === "string" ? h.usbVcp.trim() : "";
    const usbCodeNum = usbRaw ? parseIntStrict(usbRaw, 0, 255) : null;
    const usbValNum =
      usbCodeNum !== null && !DANGEROUS_VCP_CODES.has(usbCodeNum)
        ? parseIntStrict(h.usbValue, 0, 65535)
        : null;
    const peerUrl =
      typeof h.peerUrl === "string" && h.peerUrl.trim()
        ? normalizeAllowedPeerUrl(h.peerUrl.trim()) ?? undefined
        : undefined;
    const wolMac = h.wolMac ? sanitizeMacAddress(h.wolMac) || undefined : undefined;
    const usbHubVidPid = h.usbHubVidPid ? sanitizeVidPid(h.usbHubVidPid) || undefined : undefined;
    out.push({
      id,
      label,
      os,
      role,
      inputVcp,
      ...(usbBounceInputVcp !== null ? { usbBounceInputVcp } : {}),
      ...(usbCodeNum !== null && usbValNum !== null
        ? { usbVcp: toHexByte(usbCodeNum), usbValue: usbValNum }
        : {}),
      ...(peerUrl ? { peerUrl } : {}),
      ...(wolMac ? { wolMac } : {}),
      ...(usbHubVidPid ? { usbHubVidPid } : {}),
    });
  }
  return out.length > 0 ? out : fallback;
}

export function sanitizeScenes(input: unknown, fallback: WorkspaceScene[]): WorkspaceScene[] {
  if (!Array.isArray(input)) return fallback;
  const out: WorkspaceScene[] = [];
  for (const item of input.slice(0, 12)) {
    if (!item || typeof item !== "object") continue;
    const s = item as Partial<WorkspaceScene>;
    const id = typeof s.id === "string" && s.id.trim() ? s.id.trim().slice(0, 48) : "";
    const label =
      typeof s.label === "string" && s.label.trim() ? s.label.trim().slice(0, 48) : "";
    if (!id || !label) continue;
    const kind =
      s.kind === "single-host" || s.kind === "split-pbp" || s.kind === "multi-display"
        ? s.kind
        : "single-host";
    const optByte = (v: unknown, max = 100): number | null => {
      if (v === null || v === undefined) return null;
      return parseIntStrict(v, 0, max);
    };
    out.push({
      id,
      label,
      ...(typeof s.subtitle === "string" && s.subtitle.trim()
        ? { subtitle: s.subtitle.trim().slice(0, 80) }
        : {}),
      kind,
      ...(typeof s.primaryHostId === "string" && s.primaryHostId.trim()
        ? { primaryHostId: s.primaryHostId.trim().slice(0, 48) }
        : {}),
      ...(typeof s.secondaryHostId === "string" && s.secondaryHostId.trim()
        ? { secondaryHostId: s.secondaryHostId.trim().slice(0, 48) }
        : {}),
      ...(typeof s.pbpEnabled === "boolean" ? { pbpEnabled: s.pbpEnabled } : {}),
      ...(s.brightness !== undefined ? { brightness: optByte(s.brightness, 100) } : {}),
      ...(s.contrast !== undefined ? { contrast: optByte(s.contrast, 100) } : {}),
      ...(s.smartImage !== undefined ? { smartImage: optByte(s.smartImage, 255) } : {}),
      ...(s.colorTemp !== undefined ? { colorTemp: optByte(s.colorTemp, 255) } : {}),
    });
  }
  return out.length > 0 ? out : fallback;
}

function synthesizeDisplaysFromLegacy(cfg: {
  monitorName: string;
  profileId: string;
}): DisplayConfig[] {
  return [
    {
      id: "primary-display",
      name: cfg.monitorName,
      profileId: cfg.profileId,
      preferSoftwareDimming: false,
      serviceIndex: 0,
    },
  ];
}

function synthesizeHostsFromLegacy(cfg: {
  mac: WorkspaceMode;
  windows: WorkspaceMode;
  peerRelay: PeerRelayConfig;
  usbHubBinding: UsbHubBinding;
}): HostNode[] {
  const peerSafeUrl = normalizeAllowedPeerUrl(cfg.peerRelay.windowsUrl) ?? undefined;
  return [
    {
      id: "primary",
      label: cfg.mac.label,
      os: defaultOsForCurrentProcess(),
      role: "primary",
      inputVcp: cfg.mac.inputVcp,
      usbBounceInputVcp: cfg.mac.usbBounceInputVcp ?? null,
      usbVcp: cfg.mac.usbVcp ?? "",
      usbValue: cfg.mac.usbValue ?? null,
      ...(cfg.usbHubBinding.vidPid ? { usbHubVidPid: cfg.usbHubBinding.vidPid } : {}),
    },
    {
      id: "peer",
      label: cfg.windows.label,
      os: "windows",
      role: "peer",
      inputVcp: cfg.windows.inputVcp,
      usbBounceInputVcp: cfg.windows.usbBounceInputVcp ?? null,
      usbVcp: cfg.windows.usbVcp ?? "",
      usbValue: cfg.windows.usbValue ?? null,
      ...(peerSafeUrl ? { peerUrl: peerSafeUrl } : {}),
    },
  ];
}

function synthesizeScenesFromLegacy(cfg: {
  mac: WorkspaceMode;
  windows: WorkspaceMode;
  split: SplitModeConfig;
}): WorkspaceScene[] {
  return [
    {
      id: "mac",
      label: cfg.mac.label,
      subtitle: cfg.mac.subtitle,
      kind: "single-host",
      primaryHostId: "primary",
      pbpEnabled: false,
      brightness: cfg.mac.brightness ?? null,
      contrast: cfg.mac.contrast ?? null,
      smartImage: cfg.mac.smartImage ?? null,
      colorTemp: cfg.mac.colorTemp ?? null,
    },
    {
      id: "split",
      label: cfg.split.label,
      subtitle: cfg.split.subtitle,
      kind: "split-pbp",
      primaryHostId: "primary",
      secondaryHostId: "peer",
      pbpEnabled: true,
    },
    {
      id: "windows",
      label: cfg.windows.label,
      subtitle: cfg.windows.subtitle,
      kind: "single-host",
      primaryHostId: "peer",
      pbpEnabled: false,
      brightness: cfg.windows.brightness ?? null,
      contrast: cfg.windows.contrast ?? null,
      smartImage: cfg.windows.smartImage ?? null,
      colorTemp: cfg.windows.colorTemp ?? null,
    },
  ];
}

/**
 * Losslessly upgrades a v1 (or partial v2) config payload to normalized schemaVersion 2,
 * preserving all existing v1 mode, split, audio, peerRelay, inputs, and presets fields.
 */
export function migrateConfigV1ToV2(
  raw: Partial<MonitorConfig>,
  def?: MonitorConfig
): MonitorConfig {
  const base = def ?? readDefaultConfig();
  const monitorName =
    typeof raw.monitorName === "string" && raw.monitorName.trim()
      ? raw.monitorName.trim()
      : base.monitorName;
  const profileId =
    typeof raw.profileId === "string" && raw.profileId.trim()
      ? raw.profileId.trim()
      : base.profileId;
  const modes = {
    mac: { ...base.modes.mac, ...(raw.modes?.mac ?? {}), id: "mac" as const },
    windows: { ...base.modes.windows, ...(raw.modes?.windows ?? {}), id: "windows" as const },
  };
  const split: SplitModeConfig = { ...base.split, ...(raw.split ?? {}) };
  const audio: AudioShareConfig = { ...base.audio, ...(raw.audio ?? {}) };
  const peerRelay: PeerRelayConfig = { ...base.peerRelay, ...(raw.peerRelay ?? {}) };

  const inferredModules: ModulesConfig = {
    pbp:
      raw.split?.pbpOnVcp !== undefined
        ? Boolean(raw.split.pbpOnVcp.trim())
        : Boolean(split.pbpOnVcp.trim()),
    kvm:
      raw.split?.autoManageDeskflow !== undefined || raw.split?.windowsHost !== undefined
        ? Boolean(split.autoManageDeskflow || split.windowsHost)
        : base.modules.kvm,
    kvmProvider: base.modules.kvmProvider,
    audio:
      raw.audio?.autoManageWithMode !== undefined || raw.audio?.windowsHost !== undefined
        ? Boolean(audio.autoManageWithMode || audio.windowsHost)
        : base.modules.audio,
    audioProvider: base.modules.audioProvider,
    peerRelay: Boolean(peerRelay.enabled),
  };

  const modules = sanitizeModules(raw.modules, inferredModules);
  const usbHubBinding = sanitizeUsbHubBinding(raw.usbHubBinding, base.usbHubBinding);
  const displays = sanitizeDisplays(
    raw.displays,
    synthesizeDisplaysFromLegacy({ monitorName, profileId })
  );
  const hosts = sanitizeHosts(
    raw.hosts,
    synthesizeHostsFromLegacy({
      mac: modes.mac,
      windows: modes.windows,
      peerRelay,
      usbHubBinding,
    })
  );
  const scenes = sanitizeScenes(
    raw.scenes,
    synthesizeScenesFromLegacy({
      mac: modes.mac,
      windows: modes.windows,
      split,
    })
  );

  return {
    schemaVersion: 2,
    monitorName,
    publicHost:
      typeof raw.publicHost === "string" && raw.publicHost.trim()
        ? raw.publicHost.trim()
        : base.publicHost,
    securityTier:
      raw.securityTier === "localhost" ||
      raw.securityTier === "lan" ||
      raw.securityTier === "tunnel"
        ? raw.securityTier
        : base.securityTier,
    profileId,
    setupCompleted:
      typeof raw.setupCompleted === "boolean" ? raw.setupCompleted : base.setupCompleted,
    authAccess: sanitizeAuthAccess(raw.authAccess, base.authAccess),
    modules,
    usbHubBinding,
    modes,
    split,
    audio,
    peerRelay,
    displays,
    hosts,
    scenes,
    inputs: sanitizeInputs(raw.inputs, base.inputs),
    usbControls: sanitizeUsbControls(raw.usbControls, base.usbControls),
    presets: sanitizePresets(raw.presets, base.presets),
  };
}

export function sanitizeAuthAccess(
  input: Partial<AuthAccessConfig> | undefined,
  fallback: AuthAccessConfig
): AuthAccessConfig {
  if (!input || typeof input !== "object") return fallback;
  return {
    autoUnlockLocalhost:
      typeof input.autoUnlockLocalhost === "boolean"
        ? input.autoUnlockLocalhost
        : fallback.autoUnlockLocalhost,
    autoUnlockLan:
      typeof input.autoUnlockLan === "boolean" ? input.autoUnlockLan : fallback.autoUnlockLan,
  };
}

function readDefaultConfig(): MonitorConfig {
  const raw = JSON.parse(readFileSync(DEFAULT_CONFIG_PATH, "utf8")) as Partial<MonitorConfig>;
  const monitorName = raw.monitorName ?? "Universal Display";
  const profileId = raw.profileId ?? "generic-mccs";
  const modes = raw.modes!;
  const split = { ...defaultSplitConfig(), ...(raw.split ?? {}) };
  const audio = { ...defaultAudioConfig(), ...(raw.audio ?? {}) };
  const peerRelay = raw.peerRelay ?? { enabled: false, windowsUrl: "", token: "" };
  const modules = sanitizeModules(raw.modules, defaultModulesConfig());
  const usbHubBinding = sanitizeUsbHubBinding(raw.usbHubBinding, { vidPid: "" });
  return {
    schemaVersion: 2,
    monitorName,
    publicHost: raw.publicHost ?? "http://127.0.0.1:3190",
    securityTier:
      raw.securityTier === "localhost" || raw.securityTier === "lan" || raw.securityTier === "tunnel"
        ? raw.securityTier
        : "lan",
    profileId,
    setupCompleted: Boolean(raw.setupCompleted),
    authAccess: sanitizeAuthAccess(raw.authAccess, defaultAuthAccessConfig()),
    modules,
    usbHubBinding,
    modes,
    split,
    audio,
    peerRelay,
    displays: sanitizeDisplays(
      raw.displays,
      synthesizeDisplaysFromLegacy({ monitorName, profileId })
    ),
    hosts: sanitizeHosts(
      raw.hosts,
      synthesizeHostsFromLegacy({
        mac: modes.mac,
        windows: modes.windows,
        peerRelay,
        usbHubBinding,
      })
    ),
    scenes: sanitizeScenes(
      raw.scenes,
      synthesizeScenesFromLegacy({ mac: modes.mac, windows: modes.windows, split })
    ),
    inputs: sanitizeInputs(raw.inputs, []),
    usbControls: sanitizeUsbControls(raw.usbControls, []),
    presets: sanitizePresets(raw.presets, []),
  };
}

function mergeWithDefaults(raw: Partial<MonitorConfig>): MonitorConfig {
  return migrateConfigV1ToV2(raw, readDefaultConfig());
}

export function sanitizeMode(
  input: Partial<WorkspaceMode> | undefined,
  fallback: WorkspaceMode
): WorkspaceMode {
  if (!input || typeof input !== "object") return fallback;
  const inputVcp = parseIntStrict(input.inputVcp, 0, 255) ?? fallback.inputVcp;
  const usbVcpRaw = typeof input.usbVcp === "string" ? input.usbVcp.trim() : "";
  const usbCodeNum = usbVcpRaw ? parseIntStrict(usbVcpRaw, 0, 255) : null;
  const usbValue =
    usbCodeNum !== null && !DANGEROUS_VCP_CODES.has(usbCodeNum)
      ? parseIntStrict(input.usbValue, 0, 65535)
      : null;

  const optByte = (v: unknown, max = 100): number | null => {
    if (v === null || v === undefined || v === "") return null;
    return parseIntStrict(v, 0, max);
  };

  return {
    id: fallback.id,
    label:
      typeof input.label === "string" && input.label.trim()
        ? input.label.trim().slice(0, 40)
        : fallback.label,
    subtitle:
      typeof input.subtitle === "string" ? input.subtitle.trim().slice(0, 80) : fallback.subtitle,
    inputVcp,
    usbBounceInputVcp: optByte(input.usbBounceInputVcp, 255),
    usbVcp: usbCodeNum !== null && usbValue !== null ? toHexByte(usbCodeNum) : "",
    usbValue,
    brightness: optByte(input.brightness, 100),
    contrast: optByte(input.contrast, 100),
    smartImage: optByte(input.smartImage, 255),
    colorTemp: optByte(input.colorTemp, 255),
  };
}

function sanitizeOptVcpPair(
  rawCode: unknown,
  rawVal: unknown
): { vcp: string; value: number | null } {
  const s = typeof rawCode === "string" ? rawCode.trim() : "";
  if (!s) return { vcp: "", value: null };
  const c = parseIntStrict(s, 0, 255);
  const v = parseIntStrict(rawVal, 0, 65535);
  if (c === null || v === null || DANGEROUS_VCP_CODES.has(c)) return { vcp: "", value: null };
  return { vcp: toHexByte(c), value: v };
}

export function sanitizeSplit(
  input: Partial<SplitModeConfig> | undefined,
  fallback: SplitModeConfig
): SplitModeConfig {
  if (!input || typeof input !== "object") return fallback;
  const layout: SplitLayout =
    input.layout === "mac-right" || input.layout === "mac-left" ? input.layout : fallback.layout;
  const onPair =
    input.pbpOnVcp !== undefined
      ? sanitizeOptVcpPair(input.pbpOnVcp, input.pbpOnValue)
      : { vcp: fallback.pbpOnVcp, value: fallback.pbpOnValue };
  const offPair =
    input.pbpOffVcp !== undefined
      ? sanitizeOptVcpPair(input.pbpOffVcp, input.pbpOffValue)
      : { vcp: fallback.pbpOffVcp, value: fallback.pbpOffValue };
  const swapPair =
    input.pbpSwapVcp !== undefined
      ? sanitizeOptVcpPair(input.pbpSwapVcp, input.pbpSwapValue)
      : { vcp: fallback.pbpSwapVcp, value: fallback.pbpSwapValue };

  const cleanHost = (raw: unknown, def: string) => {
    if (typeof raw !== "string") return def;
    const t = raw.trim();
    if (t === "") return "";
    if (isPrivateLanHost(t)) return t;
    return def;
  };
  const cleanScreen = (raw: unknown, def: string) => {
    if (typeof raw !== "string") return def;
    const t = raw.trim().replace(/[^A-Za-z0-9._-]/g, "");
    return t.length > 0 ? t.slice(0, 48) : def;
  };

  return {
    label:
      typeof input.label === "string" && input.label.trim()
        ? input.label.trim().slice(0, 40)
        : fallback.label,
    subtitle:
      typeof input.subtitle === "string" && input.subtitle.trim()
        ? input.subtitle.trim().slice(0, 80)
        : layout === "mac-left"
          ? "Primary Left · Peer Right + LAN KVM"
          : "Peer Left · Primary Right + LAN KVM",
    layout,
    pbpOnVcp: onPair.vcp,
    pbpOnValue: onPair.value,
    pbpOffVcp: offPair.vcp,
    pbpOffValue: offPair.value,
    pbpSwapVcp: swapPair.vcp,
    pbpSwapValue: swapPair.value,
    autoWatchPbp:
      typeof input.autoWatchPbp === "boolean" ? input.autoWatchPbp : fallback.autoWatchPbp,
    autoManageDeskflow:
      typeof input.autoManageDeskflow === "boolean"
        ? input.autoManageDeskflow
        : fallback.autoManageDeskflow,
    autoStartDeskflowOnSplit:
      typeof input.autoStartDeskflowOnSplit === "boolean"
        ? input.autoStartDeskflowOnSplit
        : fallback.autoStartDeskflowOnSplit,
    swapCmdCtrlOnWindows:
      typeof input.swapCmdCtrlOnWindows === "boolean"
        ? input.swapCmdCtrlOnWindows
        : fallback.swapCmdCtrlOnWindows,
    macScreenName: cleanScreen(input.macScreenName, fallback.macScreenName),
    windowsScreenName: cleanScreen(input.windowsScreenName, fallback.windowsScreenName),
    deskflowPort: parseIntStrict(input.deskflowPort, 1024, 65535) ?? fallback.deskflowPort,
    windowsHost: cleanHost(input.windowsHost, fallback.windowsHost),
    windowsToolsDir: sanitizeWindowsToolsDir(input.windowsToolsDir, fallback.windowsToolsDir),
    launchAgentLabel: fallback.launchAgentLabel,
  };
}

export function sanitizeAudio(
  input: Partial<AudioShareConfig> | undefined,
  fallback: AudioShareConfig
): AudioShareConfig {
  if (!input || typeof input !== "object") return fallback;
  const cleanAlias = (raw: unknown, def: string) => {
    if (typeof raw !== "string") return def;
    const t = raw.trim();
    return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(t) ? t : def;
  };
  const cleanHost = (raw: unknown, def: string) => {
    if (typeof raw !== "string") return def;
    const t = raw.trim();
    if (t === "") return "";
    return isPrivateLanHost(t) ? t : def;
  };
  return {
    autoManageWithMode:
      typeof input.autoManageWithMode === "boolean"
        ? input.autoManageWithMode
        : fallback.autoManageWithMode,
    audioOnWindowsMode:
      typeof input.audioOnWindowsMode === "boolean"
        ? input.audioOnWindowsMode
        : fallback.audioOnWindowsMode,
    restoreMonitorAudioOnOff:
      typeof input.restoreMonitorAudioOnOff === "boolean"
        ? input.restoreMonitorAudioOnOff
        : fallback.restoreMonitorAudioOnOff,
    windowsSshAlias: cleanAlias(input.windowsSshAlias, fallback.windowsSshAlias),
    windowsHost: cleanHost(input.windowsHost, fallback.windowsHost),
    windowsToolsDir: sanitizeWindowsToolsDir(input.windowsToolsDir, fallback.windowsToolsDir),
    serverPort: parseIntStrict(input.serverPort, 1024, 65535) ?? fallback.serverPort,
    macUdpPort: parseIntStrict(input.macUdpPort, 1024, 65535) ?? fallback.macUdpPort,
    windowsUdpPort: parseIntStrict(input.windowsUdpPort, 1024, 65535) ?? fallback.windowsUdpPort,
    outputDevice:
      typeof input.outputDevice === "string" && input.outputDevice.trim()
        ? input.outputDevice.trim().slice(0, 64)
        : fallback.outputDevice,
    macLoopbackDevice:
      typeof input.macLoopbackDevice === "string" && input.macLoopbackDevice.trim()
        ? input.macLoopbackDevice.trim().slice(0, 64)
        : fallback.macLoopbackDevice ?? "BlackHole 2ch",
    serverLabel: fallback.serverLabel,
    receiverLabel: fallback.receiverLabel,
    windowsTaskName: fallback.windowsTaskName,
  };
}

export function sanitizeInputs(input: unknown, fallback: InputEntry[]): InputEntry[] {
  if (!Array.isArray(input)) return fallback;
  const out: InputEntry[] = [];
  for (const item of input.slice(0, 8)) {
    if (!item || typeof item !== "object") continue;
    const e = item as Partial<InputEntry>;
    const id = typeof e.id === "string" && e.id.trim() ? e.id.trim().slice(0, 32) : "";
    const vcpValue = parseIntStrict(e.vcpValue, 0, 255);
    const portLabel =
      typeof e.portLabel === "string" && e.portLabel.trim() ? e.portLabel.trim().slice(0, 32) : "";
    const deviceName =
      typeof e.deviceName === "string" && e.deviceName.trim()
        ? e.deviceName.trim().slice(0, 48)
        : portLabel;
    if (!id || vcpValue === null || !portLabel) continue;
    out.push({
      id,
      vcpValue,
      hex: toHexByte(vcpValue),
      portLabel,
      deviceName,
      ...(typeof e.note === "string" && e.note.trim() ? { note: e.note.trim().slice(0, 120) } : {}),
    });
  }
  return out.length > 0 ? out : fallback;
}

export function sanitizeUsbControls(
  input: unknown,
  fallback: UsbControlEntry[]
): UsbControlEntry[] {
  if (!Array.isArray(input)) return fallback;
  const out: UsbControlEntry[] = [];
  for (const item of input.slice(0, 12)) {
    if (!item || typeof item !== "object") continue;
    const c = item as Partial<UsbControlEntry>;
    const id = typeof c.id === "string" && c.id.trim() ? c.id.trim().slice(0, 32) : "";
    const label =
      typeof c.label === "string" && c.label.trim() ? c.label.trim().slice(0, 48) : "";
    const code = parseIntStrict(c.vcp, 0, 255);
    const value = parseIntStrict(c.value, 0, 65535);
    if (!id || !label || code === null || value === null || DANGEROUS_VCP_CODES.has(code)) {
      continue;
    }
    out.push({
      id,
      label,
      ...(typeof c.subtitle === "string" && c.subtitle.trim()
        ? { subtitle: c.subtitle.trim().slice(0, 80) }
        : {}),
      vcp: toHexByte(code),
      value,
      ...(typeof c.verified === "boolean" ? { verified: c.verified } : {}),
    });
  }
  return out;
}

export function sanitizePresets(input: unknown, fallback: PresetEntry[]): PresetEntry[] {
  if (!Array.isArray(input)) return fallback;
  const out: PresetEntry[] = [];
  for (const item of input.slice(0, 12)) {
    if (!item || typeof item !== "object") continue;
    const p = item as Partial<PresetEntry>;
    const id = typeof p.id === "string" && p.id.trim() ? p.id.trim().slice(0, 32) : "";
    const name =
      typeof p.name === "string" && p.name.trim() ? p.name.trim().slice(0, 48) : "";
    if (!id || !name || !Array.isArray(p.actions)) continue;
    const actions: PresetAction[] = [];
    let blocked = false;
    for (const act of p.actions.slice(0, 12)) {
      if (!act || typeof act !== "object") continue;
      const code = parseIntStrict((act as PresetAction).vcp, 0, 255);
      const value = parseIntStrict((act as PresetAction).value, 0, 65535);
      if (code === null || value === null) continue;
      if (DANGEROUS_VCP_CODES.has(code)) {
        blocked = true;
        break;
      }
      const delayRaw = (act as PresetAction).delayMs;
      const delayMs =
        typeof delayRaw === "number" && Number.isFinite(delayRaw) && delayRaw > 0
          ? Math.min(2000, Math.round(delayRaw))
          : undefined;
      actions.push({ vcp: toHexByte(code), value, ...(delayMs !== undefined ? { delayMs } : {}) });
    }
    if (blocked || actions.length === 0) continue;
    out.push({
      id,
      name,
      ...(typeof p.badge === "string" && p.badge.trim() ? { badge: p.badge.trim().slice(0, 24) } : {}),
      actions,
    });
  }
  return out;
}

function writeAtomicJson0600(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Non-POSIX filesystems ignore chmod
  }
  renameSync(tmpPath, filePath);
}

export function createConfigStore(configPath = USER_CONFIG_PATH) {
  const read = (): MonitorConfig => {
    if (!existsSync(configPath)) {
      if (configPath === USER_CONFIG_PATH && existsSync(LEGACY_USER_CONFIG_PATH)) {
        try {
          const legacyParsed = JSON.parse(
            readFileSync(LEGACY_USER_CONFIG_PATH, "utf8")
          ) as Partial<MonitorConfig>;
          const migrated = mergeWithDefaults(legacyParsed);
          writeAtomicJson0600(configPath, migrated);
          return migrated;
        } catch {
          // Fall back to default config below
        }
      }
      const def = readDefaultConfig();
      writeAtomicJson0600(configPath, def);
      return def;
    }
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Partial<MonitorConfig>;
    return mergeWithDefaults(parsed);
  };

  const write = (next: MonitorConfig): MonitorConfig => {
    writeAtomicJson0600(configPath, next);
    return next;
  };

  const patch = (body: Partial<MonitorConfig>): MonitorConfig => {
    const cur = read();
    let nextPeer = cur.peerRelay;
    if (body.peerRelay && typeof body.peerRelay === "object") {
      const candidateUrl =
        typeof body.peerRelay.windowsUrl === "string"
          ? body.peerRelay.windowsUrl.trim().slice(0, 128)
          : cur.peerRelay.windowsUrl;
      const safeUrl =
        candidateUrl === ""
          ? ""
          : normalizeAllowedPeerUrl(candidateUrl) ?? cur.peerRelay.windowsUrl;
      const incomingToken =
        typeof body.peerRelay.token === "string"
          ? body.peerRelay.token.trim().slice(0, 128)
          : undefined;
      nextPeer = {
        enabled: Boolean(body.peerRelay.enabled),
        windowsUrl: safeUrl,
        token: incomingToken && incomingToken.length > 0 ? incomingToken : cur.peerRelay.token ?? "",
      };
    }

    let nextModes = {
      mac: sanitizeMode(body.modes?.mac, cur.modes.mac),
      windows: sanitizeMode(body.modes?.windows, cur.modes.windows),
    };
    const nextSplit = sanitizeSplit(body.split, cur.split);
    const nextAudio = sanitizeAudio(body.audio, cur.audio);
    const nextModules = sanitizeModules(
      {
        ...cur.modules,
        ...(body.modules ?? {}),
        ...(body.peerRelay !== undefined && body.modules?.peerRelay === undefined
          ? { peerRelay: nextPeer.enabled }
          : {}),
      },
      cur.modules
    );
    const nextUsbBinding = sanitizeUsbHubBinding(body.usbHubBinding, cur.usbHubBinding);
    const nextMonitorName =
      typeof body.monitorName === "string" && body.monitorName.trim()
        ? body.monitorName.trim().slice(0, 64)
        : cur.monitorName;
    const nextProfileId =
      typeof body.profileId === "string" && body.profileId.trim()
        ? body.profileId.trim().slice(0, 64)
        : cur.profileId;

    let nextHosts = body.hosts !== undefined ? sanitizeHosts(body.hosts, cur.hosts) : cur.hosts;
    if (body.hosts !== undefined && body.modes === undefined) {
      const pHost = nextHosts.find((h) => h.id === "primary" || h.role === "primary");
      const sHost = nextHosts.find((h) => h.id === "peer" || (h.role === "peer" && h !== pHost));
      if (pHost) {
        nextModes = {
          ...nextModes,
          mac: sanitizeMode(
            {
              ...nextModes.mac,
              label: pHost.label,
              inputVcp: pHost.inputVcp,
              usbBounceInputVcp: pHost.usbBounceInputVcp ?? null,
              usbVcp: pHost.usbVcp ?? "",
              usbValue: pHost.usbValue ?? null,
            },
            nextModes.mac
          ),
        };
      }
      if (sHost) {
        nextModes = {
          ...nextModes,
          windows: sanitizeMode(
            {
              ...nextModes.windows,
              label: sHost.label,
              inputVcp: sHost.inputVcp,
              usbBounceInputVcp: sHost.usbBounceInputVcp ?? null,
              usbVcp: sHost.usbVcp ?? "",
              usbValue: sHost.usbValue ?? null,
            },
            nextModes.windows
          ),
        };
      }
    } else if (body.modes !== undefined || body.peerRelay !== undefined || body.usbHubBinding !== undefined) {
      nextHosts = nextHosts.map((h) => {
        if (h.id === "primary") {
          return {
            ...h,
            label: nextModes.mac.label,
            inputVcp: nextModes.mac.inputVcp,
            usbBounceInputVcp: nextModes.mac.usbBounceInputVcp ?? null,
            usbVcp: nextModes.mac.usbVcp ?? "",
            usbValue: nextModes.mac.usbValue ?? null,
            ...(nextUsbBinding.vidPid ? { usbHubVidPid: nextUsbBinding.vidPid } : {}),
          };
        }
        if (h.id === "peer") {
          return {
            ...h,
            label: nextModes.windows.label,
            inputVcp: nextModes.windows.inputVcp,
            usbBounceInputVcp: nextModes.windows.usbBounceInputVcp ?? null,
            usbVcp: nextModes.windows.usbVcp ?? "",
            usbValue: nextModes.windows.usbValue ?? null,
            ...(nextPeer.windowsUrl ? { peerUrl: nextPeer.windowsUrl } : {}),
          };
        }
        return h;
      });
    }

    const nextDisplays =
      body.displays !== undefined
        ? sanitizeDisplays(body.displays, cur.displays)
        : body.monitorName !== undefined || body.profileId !== undefined
          ? cur.displays.map((d, idx) =>
              idx === 0 ? { ...d, name: nextMonitorName, profileId: nextProfileId } : d
            )
          : cur.displays;

    const nextScenes =
      body.scenes !== undefined
        ? sanitizeScenes(body.scenes, cur.scenes)
        : body.modes !== undefined || body.split !== undefined
          ? synthesizeScenesFromLegacy({
              mac: nextModes.mac,
              windows: nextModes.windows,
              split: nextSplit,
            })
          : cur.scenes;

    const next: MonitorConfig = {
      schemaVersion: 2,
      monitorName: nextMonitorName,
      publicHost:
        typeof body.publicHost === "string" && body.publicHost.trim()
          ? body.publicHost.trim().slice(0, 128)
          : cur.publicHost,
      securityTier:
        body.securityTier === "localhost" ||
        body.securityTier === "lan" ||
        body.securityTier === "tunnel"
          ? body.securityTier
          : cur.securityTier,
      profileId: nextProfileId,
      setupCompleted:
        typeof body.setupCompleted === "boolean" ? body.setupCompleted : cur.setupCompleted,
      authAccess: sanitizeAuthAccess(body.authAccess, cur.authAccess),
      modules: nextModules,
      usbHubBinding: nextUsbBinding,
      modes: nextModes,
      split: nextSplit,
      audio: nextAudio,
      peerRelay: nextPeer,
      displays: nextDisplays,
      hosts: nextHosts,
      scenes: nextScenes,
      inputs: sanitizeInputs(body.inputs, cur.inputs),
      usbControls: sanitizeUsbControls(body.usbControls, cur.usbControls),
      presets: sanitizePresets(body.presets, cur.presets),
    };
    return write(next);
  };

  return { read, write, patch };
}
