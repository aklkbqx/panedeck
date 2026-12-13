import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_WINDOWS_TOOLS_DIR,
  LEGACY_USER_CONFIG_PATH,
  USER_CONFIG_PATH,
  type AudioShareConfig,
  type AuthAccessConfig,
  type HostNode,
  type ModulesConfig,
  type MonitorConfig,
  type PeerRelayConfig,
  type PrimaryRelayConfig,
  type PublicMonitorConfig,
  type SplitModeConfig,
  type UsbHubBinding,
  type WorkspaceMode,
} from "./config-types";
import {
  normalizeAllowedPeerUrl,
  sanitizeAudio,
  sanitizeAuthAccess,
  sanitizeDisplays,
  sanitizeHosts,
  sanitizeInputs,
  sanitizeMode,
  sanitizeModules,
  sanitizePresets,
  sanitizeScenes,
  sanitizeSplit,
  sanitizeUsbControls,
  sanitizeUsbHubBinding,
  synthesizeDisplaysFromLegacy,
  synthesizeHostsFromLegacy,
  synthesizeScenesFromLegacy,
} from "./config-sanitize";

export * from "./config-types";
export * from "./config-sanitize";

export function redactConfig(cfg: MonitorConfig): PublicMonitorConfig {
  const primary = cfg.primaryRelay ?? { enabled: false, url: "", token: "" };
  return {
    ...cfg,
    peerRelay: {
      enabled: cfg.peerRelay.enabled,
      windowsUrl: cfg.peerRelay.windowsUrl,
      hasToken: Boolean(cfg.peerRelay.token && cfg.peerRelay.token.trim().length > 0),
    },
    primaryRelay: {
      enabled: Boolean(primary.enabled),
      url: primary.url ?? "",
      hasToken: Boolean(primary.token && primary.token.trim().length > 0),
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
    autoGameLock: true,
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
  const sbDir = join(home, "Library", "Application Support", "SonoBus");
  return {
    secretFile: join(audioConfigDir, "secret"),
    roleFile: join(audioConfigDir, "role"),
    aooServerBin: join(home, ".local", "bin", "aoo-lan-server"),
    receiverRunner: join(home, ".local", "bin", "run-mac-sonobus-receiver.sh"),
    aooServerPlist: join(home, "Library", "LaunchAgents", "dev.panedeck.aooserver.plist"),
    receiverPlist: join(home, "Library", "LaunchAgents", "dev.panedeck.audio-receiver.plist"),
    setupFile: join(sbDir, "panedeck-audio-receiver.sonobus"),
    senderSetupFile: join(sbDir, "panedeck-audio-sender.sonobus"),
  };
}

export function getDeskflowPaths(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir()
) {
  let dir: string;
  if (platform === "darwin") {
    dir = join(home, "Library", "Deskflow");
  } else if (platform === "win32") {
    const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    dir = join(appData, "Deskflow");
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
    dir = join(xdgConfig, "Deskflow");
  }
  return {
    dir,
    settingsFile: join(dir, "Deskflow.conf"),
    layoutFile: join(dir, "deskflow-server.conf"),
    plistPath:
      platform === "darwin" ? join(home, "Library", "LaunchAgents", "org.deskflow.server.plist") : "",
  };
}

function normalizePublicHostUrl(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim().slice(0, 128);
  if (!trimmed) return fallback;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return fallback;
    if (!u.hostname || u.username || u.password) return fallback;
    return u.origin;
  } catch {
    return fallback;
  }
}

export function defaultAuthAccessConfig(): AuthAccessConfig {
  return { autoUnlockLocalhost: false, autoUnlockLan: false };
}

export function defaultModulesConfig(): ModulesConfig {
  return {
    pbp: true,
    kvm: true,
    kvmProvider: "deskflow",
    audio: true,
    audioProvider: "sonobus-aoo",
    peerRelay: false,
    wol: true,
    remote: true,
    remoteProvider: "apollo-webrtc",
  };
}

function inferModules(
  raw: Partial<MonitorConfig>,
  split: SplitModeConfig,
  audio: AudioShareConfig,
  peerRelay: PeerRelayConfig,
  baseModules: ModulesConfig
): ModulesConfig {
  const inferred: ModulesConfig = {
    pbp: raw.split?.pbpOnVcp !== undefined ? Boolean(raw.split.pbpOnVcp.trim()) : Boolean(split.pbpOnVcp.trim()),
    kvm:
      raw.split?.autoManageDeskflow !== undefined || raw.split?.windowsHost !== undefined
        ? Boolean(split.autoManageDeskflow || split.windowsHost)
        : baseModules.kvm,
    kvmProvider: baseModules.kvmProvider,
    audio:
      raw.audio?.autoManageWithMode !== undefined || raw.audio?.windowsHost !== undefined
        ? Boolean(audio.autoManageWithMode || audio.windowsHost)
        : baseModules.audio,
    audioProvider: baseModules.audioProvider,
    peerRelay: Boolean(peerRelay.enabled),
    wol: baseModules.wol,
    remote: baseModules.remote,
    remoteProvider: baseModules.remoteProvider,
  };
  return sanitizeModules(raw.modules, inferred);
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
    mac: sanitizeMode(raw.modes?.mac, base.modes.mac),
    windows: sanitizeMode(raw.modes?.windows, base.modes.windows),
  };
  const split: SplitModeConfig = sanitizeSplit(raw.split, base.split);
  const audio: AudioShareConfig = sanitizeAudio(raw.audio, base.audio);
  const hasPeerUrl = typeof raw.peerRelay?.windowsUrl === "string";
  const peerUrlRaw = hasPeerUrl ? raw.peerRelay!.windowsUrl!.trim() : "";
  const peerRelay: PeerRelayConfig = {
    enabled: Boolean(raw.peerRelay?.enabled ?? base.peerRelay.enabled),
    windowsUrl: hasPeerUrl
      ? peerUrlRaw === ""
        ? ""
        : (normalizeAllowedPeerUrl(peerUrlRaw) ?? base.peerRelay.windowsUrl)
      : base.peerRelay.windowsUrl,
    token: typeof raw.peerRelay?.token === "string" ? raw.peerRelay.token.trim().slice(0, 128) : (base.peerRelay.token ?? ""),
  };
  const hasPrimaryUrl = typeof raw.primaryRelay?.url === "string";
  const primaryUrlRaw = hasPrimaryUrl ? raw.primaryRelay!.url!.trim() : "";
  const primaryRelay: PrimaryRelayConfig = {
    enabled: Boolean(raw.primaryRelay?.enabled ?? base.primaryRelay?.enabled ?? false),
    url: hasPrimaryUrl
      ? primaryUrlRaw === ""
        ? ""
        : (normalizeAllowedPeerUrl(primaryUrlRaw) ?? base.primaryRelay?.url ?? "")
      : (base.primaryRelay?.url ?? ""),
    token: typeof raw.primaryRelay?.token === "string" ? raw.primaryRelay.token.trim().slice(0, 128) : (base.primaryRelay?.token ?? ""),
  };
  const modules = inferModules(raw, split, audio, peerRelay, base.modules);
  const usbHubBinding = sanitizeUsbHubBinding(raw.usbHubBinding, base.usbHubBinding);

  return {
    schemaVersion: 2,
    monitorName,
    publicHost: normalizePublicHostUrl(raw.publicHost, base.publicHost),
    securityTier:
      raw.securityTier === "localhost" || raw.securityTier === "lan" || raw.securityTier === "tunnel"
        ? raw.securityTier
        : base.securityTier,
    profileId,
    setupCompleted: typeof raw.setupCompleted === "boolean" ? raw.setupCompleted : base.setupCompleted,
    authAccess: sanitizeAuthAccess(raw.authAccess, base.authAccess),
    modules,
    usbHubBinding,
    modes,
    split,
    audio,
    peerRelay,
    primaryRelay,
    displays: sanitizeDisplays(raw.displays, synthesizeDisplaysFromLegacy({ monitorName, profileId })),
    hosts: sanitizeHosts(raw.hosts, synthesizeHostsFromLegacy({ mac: modes.mac, windows: modes.windows, peerRelay, primaryRelay, usbHubBinding })),
    scenes: sanitizeScenes(raw.scenes, synthesizeScenesFromLegacy({ mac: modes.mac, windows: modes.windows, split })),
    inputs: sanitizeInputs(raw.inputs, base.inputs),
    usbControls: sanitizeUsbControls(raw.usbControls, base.usbControls),
    presets: sanitizePresets(raw.presets, base.presets),
  };
}

let cachedDefaultConfig: MonitorConfig | null = null;

export function readDefaultConfig(): MonitorConfig {
  if (cachedDefaultConfig) return structuredClone(cachedDefaultConfig);
  const raw = JSON.parse(readFileSync(DEFAULT_CONFIG_PATH, "utf8")) as Partial<MonitorConfig>;
  const monitorName = raw.monitorName ?? "Universal Display";
  const profileId = raw.profileId ?? "generic-mccs";
  const modes = raw.modes!;
  const split = { ...defaultSplitConfig(), ...(raw.split ?? {}) };
  const audio = { ...defaultAudioConfig(), ...(raw.audio ?? {}) };
  const peerRelay = raw.peerRelay ?? { enabled: false, windowsUrl: "", token: "" };
  const primaryRelay: PrimaryRelayConfig = raw.primaryRelay ?? { enabled: false, url: "", token: "" };
  const usbHubBinding = sanitizeUsbHubBinding(raw.usbHubBinding, { vidPid: "" });
  cachedDefaultConfig = {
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
    modules: sanitizeModules(raw.modules, defaultModulesConfig()),
    usbHubBinding,
    modes,
    split,
    audio,
    peerRelay,
    primaryRelay,
    displays: sanitizeDisplays(raw.displays, synthesizeDisplaysFromLegacy({ monitorName, profileId })),
    hosts: sanitizeHosts(raw.hosts, synthesizeHostsFromLegacy({ mac: modes.mac, windows: modes.windows, peerRelay, primaryRelay, usbHubBinding })),
    scenes: sanitizeScenes(raw.scenes, synthesizeScenesFromLegacy({ mac: modes.mac, windows: modes.windows, split })),
    inputs: sanitizeInputs(raw.inputs, []),
    usbControls: sanitizeUsbControls(raw.usbControls, []),
    presets: sanitizePresets(raw.presets, []),
  };
  return structuredClone(cachedDefaultConfig);
}

function writeAtomicJson0600(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Non-POSIX filesystems ignore chmod
  }
  renameSync(tmpPath, filePath);
}

import { syncHostsAndModes } from "./config-sync";

function resolvePatchedPeerRelay(body: Partial<MonitorConfig>, cur: PeerRelayConfig): PeerRelayConfig {
  if (!body.peerRelay || typeof body.peerRelay !== "object") return cur;
  const candidateUrl =
    typeof body.peerRelay.windowsUrl === "string"
      ? body.peerRelay.windowsUrl.trim().slice(0, 128)
      : cur.windowsUrl;
  const safeUrl = candidateUrl === "" ? "" : normalizeAllowedPeerUrl(candidateUrl) ?? cur.windowsUrl;
  const incomingToken =
    typeof body.peerRelay.token === "string" ? body.peerRelay.token.trim().slice(0, 128) : undefined;
  return {
    enabled: typeof body.peerRelay.enabled === "boolean" ? body.peerRelay.enabled : cur.enabled,
    windowsUrl: safeUrl,
    token: incomingToken !== undefined ? incomingToken : (cur.token ?? ""),
  };
}

function resolvePatchedPrimaryRelay(
  body: Partial<MonitorConfig>,
  cur?: PrimaryRelayConfig
): PrimaryRelayConfig {
  const base: PrimaryRelayConfig = cur ?? { enabled: false, url: "", token: "" };
  if (!body.primaryRelay || typeof body.primaryRelay !== "object") return base;
  const candidateUrl =
    typeof body.primaryRelay.url === "string" ? body.primaryRelay.url.trim().slice(0, 128) : base.url;
  const safeUrl = candidateUrl === "" ? "" : normalizeAllowedPeerUrl(candidateUrl) ?? base.url;
  const incomingToken =
    typeof body.primaryRelay.token === "string" ? body.primaryRelay.token.trim().slice(0, 128) : undefined;
  return {
    enabled: typeof body.primaryRelay.enabled === "boolean" ? body.primaryRelay.enabled : base.enabled,
    url: safeUrl,
    token: incomingToken !== undefined ? incomingToken : (base.token ?? ""),
  };
}

function patchMonitorConfig(cur: MonitorConfig, body: Partial<MonitorConfig>): MonitorConfig {
  const nextPeer = resolvePatchedPeerRelay(body, cur.peerRelay);
  const nextPrimary = resolvePatchedPrimaryRelay(body, cur.primaryRelay);
  const nextSplit = sanitizeSplit(body.split, cur.split);
  const nextAudio = sanitizeAudio(body.audio, cur.audio);
  const nextModules = sanitizeModules(
    { ...cur.modules, ...(body.modules ?? {}), ...(body.peerRelay !== undefined && body.modules?.peerRelay === undefined ? { peerRelay: nextPeer.enabled } : {}) },
    cur.modules
  );
  const nextUsbBinding = sanitizeUsbHubBinding(body.usbHubBinding, cur.usbHubBinding);
  const nextMonitorName = typeof body.monitorName === "string" && body.monitorName.trim() ? body.monitorName.trim().slice(0, 64) : cur.monitorName;
  const nextProfileId = typeof body.profileId === "string" && body.profileId.trim() ? body.profileId.trim().slice(0, 64) : cur.profileId;
  const { nextModes, nextHosts } = syncHostsAndModes(body, cur, nextPeer, nextPrimary, nextSplit, nextUsbBinding);

  const nextDisplays =
    body.displays !== undefined
      ? sanitizeDisplays(body.displays, cur.displays)
      : body.monitorName !== undefined || body.profileId !== undefined
        ? cur.displays.map((d, idx) => (idx === 0 ? { ...d, name: nextMonitorName, profileId: nextProfileId } : d))
        : cur.displays;

  const nextScenes =
    body.scenes !== undefined
      ? sanitizeScenes(body.scenes, cur.scenes)
      : body.modes !== undefined || body.split !== undefined
        ? (() => {
            const synth = new Map(
              synthesizeScenesFromLegacy({ mac: nextModes.mac, windows: nextModes.windows, split: nextSplit }).map(
                (s) => [s.id, s]
              )
            );
            const updated = cur.scenes.map((s) => synth.get(s.id) ?? s);
            for (const [id, s] of synth) {
              if (!updated.some((u) => u.id === id)) updated.push(s);
            }
            return updated;
          })()
        : cur.scenes;

  return {
    schemaVersion: 2,
    monitorName: nextMonitorName,
    publicHost: normalizePublicHostUrl(body.publicHost, cur.publicHost),
    securityTier: body.securityTier === "localhost" || body.securityTier === "lan" || body.securityTier === "tunnel" ? body.securityTier : cur.securityTier,
    profileId: nextProfileId,
    setupCompleted: typeof body.setupCompleted === "boolean" ? body.setupCompleted : cur.setupCompleted,
    authAccess: sanitizeAuthAccess(body.authAccess, cur.authAccess),
    modules: nextModules,
    usbHubBinding: nextUsbBinding,
    modes: nextModes,
    split: nextSplit,
    audio: nextAudio,
    peerRelay: nextPeer,
    primaryRelay: nextPrimary,
    displays: nextDisplays,
    hosts: nextHosts,
    scenes: nextScenes,
    inputs: sanitizeInputs(body.inputs, cur.inputs),
    usbControls: sanitizeUsbControls(body.usbControls, cur.usbControls),
    presets: sanitizePresets(body.presets, cur.presets),
  };
}

export function createConfigStore(configPath = USER_CONFIG_PATH) {
  let cached: { mtimeMs: number; size: number; config: MonitorConfig } | null = null;

  const updateCacheFromDiskStat = (config: MonitorConfig) => {
    try {
      const st = statSync(configPath);
      cached = { mtimeMs: st.mtimeMs, size: st.size, config: structuredClone(config) };
    } catch {
      cached = null;
    }
  };

  const recoverCorruptConfig = (): MonitorConfig => {
    try {
      renameSync(configPath, `${configPath}.corrupt-${Date.now()}`);
    } catch {
      // ignore backup rename error
    }
    const def = readDefaultConfig();
    writeAtomicJson0600(configPath, def);
    updateCacheFromDiskStat(def);
    return def;
  };

  const read = (): MonitorConfig => {
    if (!existsSync(configPath)) {
      cached = null;
      if (configPath === USER_CONFIG_PATH && existsSync(LEGACY_USER_CONFIG_PATH)) {
        try {
          const migrated = migrateConfigV1ToV2(
            JSON.parse(readFileSync(LEGACY_USER_CONFIG_PATH, "utf8")) as Partial<MonitorConfig>,
            readDefaultConfig()
          );
          writeAtomicJson0600(configPath, migrated);
          updateCacheFromDiskStat(migrated);
          return migrated;
        } catch {
          // Fall back to default config below
        }
      }
      const def = readDefaultConfig();
      writeAtomicJson0600(configPath, def);
      updateCacheFromDiskStat(def);
      return def;
    }
    let st: ReturnType<typeof statSync>;
    let rawText: string;
    try {
      st = statSync(configPath);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return structuredClone(cached.config);
      }
      rawText = readFileSync(configPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        cached = null;
        const def = readDefaultConfig();
        writeAtomicJson0600(configPath, def);
        updateCacheFromDiskStat(def);
        return def;
      }
      if (cached) return structuredClone(cached.config);
      throw err;
    }
    let parsed: Partial<MonitorConfig>;
    try {
      const json: unknown = JSON.parse(rawText);
      if (!json || typeof json !== "object" || Array.isArray(json)) {
        return recoverCorruptConfig();
      }
      parsed = json as Partial<MonitorConfig>;
    } catch (err) {
      if (err instanceof SyntaxError) return recoverCorruptConfig();
      throw err;
    }
    const migrated = migrateConfigV1ToV2(parsed, readDefaultConfig());
    cached = { mtimeMs: st.mtimeMs, size: st.size, config: structuredClone(migrated) };
    return migrated;
  };

  const write = (next: MonitorConfig): MonitorConfig => {
    writeAtomicJson0600(configPath, next);
    updateCacheFromDiskStat(next);
    return next;
  };

  const patch = (body: Partial<MonitorConfig>): MonitorConfig => write(patchMonitorConfig(read(), body));

  const update = (updater: (cur: MonitorConfig) => Partial<MonitorConfig>): MonitorConfig => {
    const cur = read();
    return write(patchMonitorConfig(cur, updater(cur)));
  };

  return { read, write, patch, update };
}
