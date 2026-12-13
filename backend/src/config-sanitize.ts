import {
  BLOCKED_WAKE_PROBE_PORTS,
  DANGEROUS_VCP_CODES,
  sanitizeWindowsToolsDir,
  type AudioShareConfig,
  type AuthAccessConfig,
  type InputEntry,
  type PresetAction,
  type PresetEntry,
  type SplitLayout,
  type SplitModeConfig,
  type UsbControlEntry,
  type WorkspaceMode,
} from "./config-types";

import {
  defaultOsForCurrentProcess,
  isAllowedPrivatePeerIpv4,
  isRfc1918Ipv4,
  isRfc6598Ipv4,
  normalizeAllowedWolRelayUrl,
  sanitizeBroadcastIp,
  sanitizeCertFingerprintSha256,
  sanitizeDisplays,
  sanitizeHostIp,
  sanitizeHostRemote,
  sanitizeHosts,
  sanitizeMacAddress,
  sanitizeModules,
  sanitizePowerCapabilities,
  sanitizeRemoteProvider,
  sanitizeScenes,
  sanitizeUsbHubBinding,
  sanitizeVidPid,
  sanitizeWakeProbePorts,
  synthesizeDisplaysFromLegacy,
  synthesizeHostsFromLegacy,
  synthesizeScenesFromLegacy,
} from "./config-sanitize-hosts";

export {
  defaultOsForCurrentProcess,
  isAllowedPrivatePeerIpv4,
  isRfc1918Ipv4,
  isRfc6598Ipv4,
  normalizeAllowedWolRelayUrl,
  sanitizeBroadcastIp,
  sanitizeCertFingerprintSha256,
  sanitizeDisplays,
  sanitizeHostIp,
  sanitizeHostRemote,
  sanitizeHosts,
  sanitizeMacAddress,
  sanitizeModules,
  sanitizePowerCapabilities,
  sanitizeRemoteProvider,
  sanitizeScenes,
  sanitizeUsbHubBinding,
  sanitizeVidPid,
  sanitizeWakeProbePorts,
  synthesizeDisplaysFromLegacy,
  synthesizeHostsFromLegacy,
  synthesizeScenesFromLegacy,
};

function cleanLanHostIp(raw: unknown, def: string): string {
  if (typeof raw !== "string") return def;
  const t = raw.trim();
  return t === "" ? "" : sanitizeHostIp(t) || def;
}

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

export function parseIpv4Octets(host: string): [number, number, number, number] | null {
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

function isLoopbackLanHostname(rawHost: string): boolean {
  const host = rawHost.trim().replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  if (!host) return false;
  return (
    host === "localhost" ||
    host === "localhost.local" ||
    host === "::1" ||
    /^127\./.test(host) ||
    /^::ffff:127\./.test(host)
  );
}

/**
 * Restrict peer relay URLs to non-loopback private LAN / VPN / mDNS endpoints,
 * excluding blocked admin/DB/Docker/CDP ports, to prevent SSRF.
 */
export function normalizeAllowedPeerUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    if (isLoopbackLanHostname(u.hostname)) return null;
    if (!isPrivateLanHost(u.hostname)) return null;
    if (u.port) {
      const portNum = Number.parseInt(u.port, 10);
      if (BLOCKED_WAKE_PROBE_PORTS.has(portNum)) return null;
    }
    return u.origin;
  } catch {
    return null;
  }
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
  const usbTouched = input.usbVcp !== undefined || input.usbValue !== undefined;
  const usbVcpRaw =
    input.usbVcp !== undefined
      ? typeof input.usbVcp === "string"
        ? input.usbVcp.trim()
        : ""
      : (fallback.usbVcp ?? "");
  const usbCodeNum = usbVcpRaw ? parseIntStrict(usbVcpRaw, 0, 255) : null;
  const rawUsbVal = input.usbValue !== undefined ? input.usbValue : fallback.usbValue;
  const usbValue = usbTouched
    ? usbCodeNum !== null && !DANGEROUS_VCP_CODES.has(usbCodeNum)
      ? parseIntStrict(rawUsbVal, 0, 65535)
      : null
    : (fallback.usbValue ?? null);
  const optByte = (v: unknown, prev: number | null | undefined, max = 100): number | null => {
    if (v === undefined) return prev ?? null;
    if (v === null || v === "") return null;
    return parseIntStrict(v, 0, max);
  };
  return {
    id: fallback.id,
    label: typeof input.label === "string" && input.label.trim() ? input.label.trim().slice(0, 40) : fallback.label,
    subtitle: typeof input.subtitle === "string" ? input.subtitle.trim().slice(0, 80) : fallback.subtitle,
    inputVcp,
    usbBounceInputVcp: optByte(input.usbBounceInputVcp, fallback.usbBounceInputVcp, 255),
    usbVcp: usbTouched
      ? usbCodeNum !== null && usbValue !== null
        ? toHexByte(usbCodeNum)
        : ""
      : (fallback.usbVcp ?? ""),
    usbValue,
    brightness: optByte(input.brightness, fallback.brightness, 100),
    contrast: optByte(input.contrast, fallback.contrast, 100),
    smartImage: optByte(input.smartImage, fallback.smartImage, 255),
    colorTemp: optByte(input.colorTemp, fallback.colorTemp, 255),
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

const DEFAULT_SPLIT_SUBTITLE_LEFT = "Primary Left · Peer Right + LAN KVM";
const DEFAULT_SPLIT_SUBTITLE_RIGHT = "Peer Left · Primary Right + LAN KVM";

function mergeOptVcpPair(
  rawCode: unknown,
  rawVal: unknown,
  fallbackCode: string,
  fallbackVal: number | null
): { vcp: string; value: number | null } {
  if (rawCode === undefined && rawVal === undefined) {
    return { vcp: fallbackCode, value: fallbackVal };
  }
  const code = rawCode !== undefined ? rawCode : fallbackCode;
  const val = rawVal !== undefined ? rawVal : fallbackVal;
  return sanitizeOptVcpPair(code, val);
}

function cleanServiceLabel(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed) ? trimmed : fallback;
}

export function sanitizeSplit(
  input: Partial<SplitModeConfig> | undefined,
  fallback: SplitModeConfig
): SplitModeConfig {
  if (!input || typeof input !== "object") return fallback;
  const layout: SplitLayout =
    input.layout === "mac-right" || input.layout === "mac-left" ? input.layout : fallback.layout;
  const onPair = mergeOptVcpPair(input.pbpOnVcp, input.pbpOnValue, fallback.pbpOnVcp, fallback.pbpOnValue);
  const offPair = mergeOptVcpPair(input.pbpOffVcp, input.pbpOffValue, fallback.pbpOffVcp, fallback.pbpOffValue);
  const swapPair = mergeOptVcpPair(input.pbpSwapVcp, input.pbpSwapValue, fallback.pbpSwapVcp, fallback.pbpSwapValue);
  const subPair = mergeOptVcpPair(
    input.pbpSubInputVcp,
    input.pbpSubInputValue,
    fallback.pbpSubInputVcp ?? "",
    fallback.pbpSubInputValue ?? null
  );
  const cleanScreen = (raw: unknown, def: string) => {
    if (typeof raw !== "string") return def;
    const t = raw.trim().replace(/[^A-Za-z0-9._-]/g, "");
    return t.length > 0 ? t.slice(0, 48) : def;
  };
  const isDefaultFallbackSubtitle =
    !fallback.subtitle ||
    fallback.subtitle === DEFAULT_SPLIT_SUBTITLE_LEFT ||
    fallback.subtitle === DEFAULT_SPLIT_SUBTITLE_RIGHT;
  const resolvedSubtitle =
    typeof input.subtitle === "string" && input.subtitle.trim()
      ? input.subtitle.trim().slice(0, 80)
      : !isDefaultFallbackSubtitle
        ? fallback.subtitle
        : layout === "mac-left"
          ? DEFAULT_SPLIT_SUBTITLE_LEFT
          : DEFAULT_SPLIT_SUBTITLE_RIGHT;
  return {
    label: typeof input.label === "string" && input.label.trim() ? input.label.trim().slice(0, 40) : fallback.label,
    subtitle: resolvedSubtitle,
    layout,
    pbpOnVcp: onPair.vcp,
    pbpOnValue: onPair.value,
    pbpOffVcp: offPair.vcp,
    pbpOffValue: offPair.value,
    pbpSwapVcp: swapPair.vcp,
    pbpSwapValue: swapPair.value,
    ...(subPair.vcp ? { pbpSubInputVcp: subPair.vcp, pbpSubInputValue: subPair.value } : {}),
    autoWatchPbp: typeof input.autoWatchPbp === "boolean" ? input.autoWatchPbp : fallback.autoWatchPbp,
    autoManageDeskflow: typeof input.autoManageDeskflow === "boolean" ? input.autoManageDeskflow : fallback.autoManageDeskflow,
    autoStartDeskflowOnSplit: typeof input.autoStartDeskflowOnSplit === "boolean" ? input.autoStartDeskflowOnSplit : fallback.autoStartDeskflowOnSplit,
    autoGameLock:
      typeof input.autoGameLock === "boolean"
        ? input.autoGameLock
        : typeof fallback.autoGameLock === "boolean"
          ? fallback.autoGameLock
          : true,
    swapCmdCtrlOnWindows: typeof input.swapCmdCtrlOnWindows === "boolean" ? input.swapCmdCtrlOnWindows : fallback.swapCmdCtrlOnWindows,
    macScreenName: cleanScreen(input.macScreenName, fallback.macScreenName),
    windowsScreenName: cleanScreen(input.windowsScreenName, fallback.windowsScreenName),
    deskflowPort: parseIntStrict(input.deskflowPort, 1024, 65535) ?? fallback.deskflowPort,
    windowsHost: cleanLanHostIp(input.windowsHost, fallback.windowsHost),
    windowsToolsDir: sanitizeWindowsToolsDir(input.windowsToolsDir, fallback.windowsToolsDir),
    launchAgentLabel: cleanServiceLabel(input.launchAgentLabel, fallback.launchAgentLabel),
  };
}

export function sanitizeAudio(input: Partial<AudioShareConfig> | undefined, fallback: AudioShareConfig): AudioShareConfig {
  if (!input || typeof input !== "object") return fallback;
  const cleanAlias = (raw: unknown, def: string) =>
    typeof raw === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(raw.trim()) ? raw.trim() : def;
  return {
    autoManageWithMode: typeof input.autoManageWithMode === "boolean" ? input.autoManageWithMode : fallback.autoManageWithMode,
    audioOnWindowsMode: typeof input.audioOnWindowsMode === "boolean" ? input.audioOnWindowsMode : fallback.audioOnWindowsMode,
    restoreMonitorAudioOnOff: typeof input.restoreMonitorAudioOnOff === "boolean" ? input.restoreMonitorAudioOnOff : fallback.restoreMonitorAudioOnOff,
    windowsSshAlias: cleanAlias(input.windowsSshAlias, fallback.windowsSshAlias),
    windowsHost: cleanLanHostIp(input.windowsHost, fallback.windowsHost),
    windowsToolsDir: sanitizeWindowsToolsDir(input.windowsToolsDir, fallback.windowsToolsDir),
    serverPort: parseIntStrict(input.serverPort, 1024, 65535) ?? fallback.serverPort,
    macUdpPort: parseIntStrict(input.macUdpPort, 1024, 65535) ?? fallback.macUdpPort,
    windowsUdpPort: parseIntStrict(input.windowsUdpPort, 1024, 65535) ?? fallback.windowsUdpPort,
    outputDevice: typeof input.outputDevice === "string" && input.outputDevice.trim() ? input.outputDevice.trim().slice(0, 64) : fallback.outputDevice,
    macLoopbackDevice: typeof input.macLoopbackDevice === "string" && input.macLoopbackDevice.trim() ? input.macLoopbackDevice.trim().slice(0, 64) : fallback.macLoopbackDevice ?? "BlackHole 2ch",
    serverLabel: cleanServiceLabel(input.serverLabel, fallback.serverLabel),
    receiverLabel: cleanServiceLabel(input.receiverLabel, fallback.receiverLabel),
    windowsTaskName: cleanServiceLabel(input.windowsTaskName, fallback.windowsTaskName),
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
