import {
  DANGEROUS_VCP_CODES,
  sanitizeWindowsToolsDir,
  type AudioProvider,
  type AudioShareConfig,
  type AuthAccessConfig,
  type DisplayConfig,
  type HostNode,
  type HostOs,
  type InputEntry,
  type KvmProvider,
  type ModulesConfig,
  type PeerRelayConfig,
  type PresetAction,
  type PresetEntry,
  type SplitLayout,
  type SplitModeConfig,
  type UsbControlEntry,
  type UsbHubBinding,
  type WorkspaceMode,
  type WorkspaceScene,
} from "./config-types";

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
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127) return true;
  if (process.env.NODE_ENV === "test" || process.env.PANEDECK_ALLOW_TEST_NET === "1") {
    if (a === 192 && b === 0 && c === 2) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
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

export function sanitizeDisplays(input: unknown, fallback: DisplayConfig[]): DisplayConfig[] {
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

export function defaultOsForCurrentProcess(): HostOs {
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
    const label = typeof h.label === "string" && h.label.trim() ? h.label.trim().slice(0, 48) : "";
    if (!id || !label) continue;
    const os: HostOs =
      h.os === "macos" || h.os === "windows" || h.os === "linux" || h.os === "console" || h.os === "unknown"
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
      ...(usbCodeNum !== null && usbValNum !== null ? { usbVcp: toHexByte(usbCodeNum), usbValue: usbValNum } : {}),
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
    const label = typeof s.label === "string" && s.label.trim() ? s.label.trim().slice(0, 48) : "";
    if (!id || !label) continue;
    const kind =
      s.kind === "single-host" || s.kind === "split-pbp" || s.kind === "multi-display"
        ? s.kind
        : "single-host";
    const optByte = (v: unknown, max = 100): number | null =>
      v === null || v === undefined ? null : parseIntStrict(v, 0, max);
    out.push({
      id,
      label,
      ...(typeof s.subtitle === "string" && s.subtitle.trim() ? { subtitle: s.subtitle.trim().slice(0, 80) } : {}),
      kind,
      ...(typeof s.primaryHostId === "string" && s.primaryHostId.trim() ? { primaryHostId: s.primaryHostId.trim().slice(0, 48) } : {}),
      ...(typeof s.secondaryHostId === "string" && s.secondaryHostId.trim() ? { secondaryHostId: s.secondaryHostId.trim().slice(0, 48) } : {}),
      ...(typeof s.pbpEnabled === "boolean" ? { pbpEnabled: s.pbpEnabled } : {}),
      ...(s.brightness !== undefined ? { brightness: optByte(s.brightness, 100) } : {}),
      ...(s.contrast !== undefined ? { contrast: optByte(s.contrast, 100) } : {}),
      ...(s.smartImage !== undefined ? { smartImage: optByte(s.smartImage, 255) } : {}),
      ...(s.colorTemp !== undefined ? { colorTemp: optByte(s.colorTemp, 255) } : {}),
    });
  }
  return out.length > 0 ? out : fallback;
}

export function synthesizeDisplaysFromLegacy(cfg: { monitorName: string; profileId: string }): DisplayConfig[] {
  return [{ id: "primary-display", name: cfg.monitorName, profileId: cfg.profileId, preferSoftwareDimming: false, serviceIndex: 0 }];
}

export function synthesizeHostsFromLegacy(cfg: {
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

export function synthesizeScenesFromLegacy(cfg: {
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
    label: typeof input.label === "string" && input.label.trim() ? input.label.trim().slice(0, 40) : fallback.label,
    subtitle: typeof input.subtitle === "string" ? input.subtitle.trim().slice(0, 80) : fallback.subtitle,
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

function sanitizeOptVcpPair(rawCode: unknown, rawVal: unknown): { vcp: string; value: number | null } {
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
  const onPair = input.pbpOnVcp !== undefined ? sanitizeOptVcpPair(input.pbpOnVcp, input.pbpOnValue) : { vcp: fallback.pbpOnVcp, value: fallback.pbpOnValue };
  const offPair = input.pbpOffVcp !== undefined ? sanitizeOptVcpPair(input.pbpOffVcp, input.pbpOffValue) : { vcp: fallback.pbpOffVcp, value: fallback.pbpOffValue };
  const swapPair = input.pbpSwapVcp !== undefined ? sanitizeOptVcpPair(input.pbpSwapVcp, input.pbpSwapValue) : { vcp: fallback.pbpSwapVcp, value: fallback.pbpSwapValue };
  const cleanHost = (raw: unknown, def: string) => {
    if (typeof raw !== "string") return def;
    const t = raw.trim();
    return t === "" ? "" : isPrivateLanHost(t) ? t : def;
  };
  const cleanScreen = (raw: unknown, def: string) => {
    if (typeof raw !== "string") return def;
    const t = raw.trim().replace(/[^A-Za-z0-9._-]/g, "");
    return t.length > 0 ? t.slice(0, 48) : def;
  };
  return {
    label: typeof input.label === "string" && input.label.trim() ? input.label.trim().slice(0, 40) : fallback.label,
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
    autoWatchPbp: typeof input.autoWatchPbp === "boolean" ? input.autoWatchPbp : fallback.autoWatchPbp,
    autoManageDeskflow: typeof input.autoManageDeskflow === "boolean" ? input.autoManageDeskflow : fallback.autoManageDeskflow,
    autoStartDeskflowOnSplit: typeof input.autoStartDeskflowOnSplit === "boolean" ? input.autoStartDeskflowOnSplit : fallback.autoStartDeskflowOnSplit,
    swapCmdCtrlOnWindows: typeof input.swapCmdCtrlOnWindows === "boolean" ? input.swapCmdCtrlOnWindows : fallback.swapCmdCtrlOnWindows,
    macScreenName: cleanScreen(input.macScreenName, fallback.macScreenName),
    windowsScreenName: cleanScreen(input.windowsScreenName, fallback.windowsScreenName),
    deskflowPort: parseIntStrict(input.deskflowPort, 1024, 65535) ?? fallback.deskflowPort,
    windowsHost: cleanHost(input.windowsHost, fallback.windowsHost),
    windowsToolsDir: sanitizeWindowsToolsDir(input.windowsToolsDir, fallback.windowsToolsDir),
    launchAgentLabel: fallback.launchAgentLabel,
  };
}

export function sanitizeAudio(input: Partial<AudioShareConfig> | undefined, fallback: AudioShareConfig): AudioShareConfig {
  if (!input || typeof input !== "object") return fallback;
  const cleanAlias = (raw: unknown, def: string) =>
    typeof raw === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(raw.trim()) ? raw.trim() : def;
  const cleanHost = (raw: unknown, def: string) => {
    if (typeof raw !== "string") return def;
    const t = raw.trim();
    return t === "" ? "" : isPrivateLanHost(t) ? t : def;
  };
  return {
    autoManageWithMode: typeof input.autoManageWithMode === "boolean" ? input.autoManageWithMode : fallback.autoManageWithMode,
    audioOnWindowsMode: typeof input.audioOnWindowsMode === "boolean" ? input.audioOnWindowsMode : fallback.audioOnWindowsMode,
    restoreMonitorAudioOnOff: typeof input.restoreMonitorAudioOnOff === "boolean" ? input.restoreMonitorAudioOnOff : fallback.restoreMonitorAudioOnOff,
    windowsSshAlias: cleanAlias(input.windowsSshAlias, fallback.windowsSshAlias),
    windowsHost: cleanHost(input.windowsHost, fallback.windowsHost),
    windowsToolsDir: sanitizeWindowsToolsDir(input.windowsToolsDir, fallback.windowsToolsDir),
    serverPort: parseIntStrict(input.serverPort, 1024, 65535) ?? fallback.serverPort,
    macUdpPort: parseIntStrict(input.macUdpPort, 1024, 65535) ?? fallback.macUdpPort,
    windowsUdpPort: parseIntStrict(input.windowsUdpPort, 1024, 65535) ?? fallback.windowsUdpPort,
    outputDevice: typeof input.outputDevice === "string" && input.outputDevice.trim() ? input.outputDevice.trim().slice(0, 64) : fallback.outputDevice,
    macLoopbackDevice: typeof input.macLoopbackDevice === "string" && input.macLoopbackDevice.trim() ? input.macLoopbackDevice.trim().slice(0, 64) : fallback.macLoopbackDevice ?? "BlackHole 2ch",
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
    const portLabel = typeof e.portLabel === "string" && e.portLabel.trim() ? e.portLabel.trim().slice(0, 32) : "";
    const deviceName = typeof e.deviceName === "string" && e.deviceName.trim() ? e.deviceName.trim().slice(0, 48) : portLabel;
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

export function sanitizeUsbControls(input: unknown, fallback: UsbControlEntry[]): UsbControlEntry[] {
  if (!Array.isArray(input)) return fallback;
  const out: UsbControlEntry[] = [];
  for (const item of input.slice(0, 12)) {
    if (!item || typeof item !== "object") continue;
    const c = item as Partial<UsbControlEntry>;
    const id = typeof c.id === "string" && c.id.trim() ? c.id.trim().slice(0, 32) : "";
    const label = typeof c.label === "string" && c.label.trim() ? c.label.trim().slice(0, 48) : "";
    const code = parseIntStrict(c.vcp, 0, 255);
    const value = parseIntStrict(c.value, 0, 65535);
    if (!id || !label || code === null || value === null || DANGEROUS_VCP_CODES.has(code)) continue;
    out.push({
      id,
      label,
      ...(typeof c.subtitle === "string" && c.subtitle.trim() ? { subtitle: c.subtitle.trim().slice(0, 80) } : {}),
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
    const name = typeof p.name === "string" && p.name.trim() ? p.name.trim().slice(0, 48) : "";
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
