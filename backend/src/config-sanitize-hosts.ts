import {
  BLOCKED_WAKE_PROBE_PORTS,
  DANGEROUS_VCP_CODES,
  type DisplayConfig,
  type HostNode,
  type HostOs,
  type HostPowerCapability,
  type HostRemoteConfig,
  type KvmProvider,
  type ModulesConfig,
  type PeerRelayConfig,
  type PrimaryRelayConfig,
  type RemoteMaxFps,
  type RemotePreferredCodec,
  type RemoteProvider,
  type SplitModeConfig,
  type UsbHubBinding,
  type WorkspaceMode,
  type WorkspaceScene,
  type AudioProvider,
} from "./config-types";
import {
  isPrivateLanHost,
  normalizeAllowedPeerUrl,
  parseIntStrict,
  parseIpv4Octets,
  toHexByte,
} from "./config-sanitize";

export function sanitizeVidPid(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().toLowerCase();
  return /^[0-9a-f]{4}:[0-9a-f]{4}$/.test(trimmed) ? trimmed : "";
}

export function sanitizeMacAddress(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!/^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$/.test(trimmed)) return "";
  const canonical = trimmed.replace(/-/g, ":").toUpperCase();
  if (
    canonical === "00:00:00:00:00:00" ||
    canonical === "FF:FF:FF:FF:FF:FF" ||
    canonical === "02:00:00:00:00:00"
  ) {
    return "";
  }
  const firstOctet = Number.parseInt(canonical.slice(0, 2), 16);
  if ((firstOctet & 0x01) === 1) return ""; // Reject multicast MACs (I/G bit set)
  return canonical;
}

export function isRfc1918Ipv4(raw: string): boolean {
  const octets = parseIpv4Octets(raw.trim());
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function isRfc6598Ipv4(raw: string): boolean {
  const octets = parseIpv4Octets(raw.trim());
  if (!octets) return false;
  const [a, b] = octets;
  return a === 100 && b >= 64 && b <= 127;
}

/**
 * Strictly validates a literal private-LAN or Tailscale/CGNAT IPv4 address.
 * Denies loopback (127/8), link-local (169.254/16), multicast (224/4), 0.0.0.0, public IPs, and DNS names.
 */
export function isAllowedPrivatePeerIpv4(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  return isRfc1918Ipv4(trimmed) || isRfc6598Ipv4(trimmed);
}

/**
 * Strictly validates a WoL broadcast IPv4 target: literal "255.255.255.255" or RFC1918 only.
 */
export function sanitizeBroadcastIp(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed === "255.255.255.255") return trimmed;
  return isRfc1918Ipv4(trimmed) ? trimmed : "";
}

/**
 * Validates `HostNode.ip`: allows literal RFC1918 or RFC6598 (100.64/10) IPv4, or non-localhost `.local` mDNS name.
 */
export function sanitizeHostIp(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 128) return "";
  if (isAllowedPrivatePeerIpv4(trimmed)) return trimmed;
  if (
    trimmed !== "localhost.local" &&
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(trimmed)
  ) {
    return trimmed;
  }
  return "";
}

/**
 * Validates `PANEDECK_WOL_RELAY_URL` (`http:` or `https:`) restricted strictly to RFC1918 or RFC6598 (`100.64/10`) IPv4
 * and excluding blocked admin/DB/Docker/CDP ports.
 */
export function normalizeAllowedWolRelayUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!isAllowedPrivatePeerIpv4(u.hostname)) return null;
    if (u.port) {
      const p = Number.parseInt(u.port, 10);
      if (BLOCKED_WAKE_PROBE_PORTS.has(p)) return null;
    }
    return u.origin;
  } catch {
    // Malformed WoL relay URL; fail-closed rejecting untrusted endpoint
    return null;
  }
}

/**
 * Validates a `HostNode.peerUrl` (`http:` or `https:`): requires a non-loopback private LAN / Tailscale IPv4
 * or non-localhost `.local` host and blocks admin/DB/Docker/CDP ports (`BLOCKED_WAKE_PROBE_PORTS`).
 */
export function normalizeAllowedHostRelayUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = normalizeAllowedPeerUrl(raw);
  if (!normalized) return null;
  try {
    const u = new URL(normalized);
    if (!sanitizeHostIp(u.hostname)) return null;
    if (u.port) {
      const p = Number.parseInt(u.port, 10);
      if (BLOCKED_WAKE_PROBE_PORTS.has(p)) return null;
    }
    return u.origin;
  } catch {
    // Fail-closed: malformed URL cannot be trusted as a LAN host relay.
    return null;
  }
}

const VALID_REMOTE_PROVIDERS = new Set<RemoteProvider>([
  "apollo-webrtc",
  "sunshine-webrtc",
  "guacd-rdp-vnc",
  "ironrdp-sidecar",
  "touchpad-only",
  "ipkvm",
  "none",
]);

const VALID_POWER_CAPS = new Set<HostPowerCapability>([
  "wol",
  "sleep",
  "lock",
  "reboot",
  "shutdown",
  "touchpad",
  "remote",
]);

const VALID_CODECS = new Set<RemotePreferredCodec>(["auto", "h264", "hevc", "av1"]);
const VALID_MAX_FPS = new Set<RemoteMaxFps>([30, 60, 90, 120]);

export function sanitizeRemoteProvider(raw: unknown, fallback: RemoteProvider = "apollo-webrtc"): RemoteProvider {
  return typeof raw === "string" && VALID_REMOTE_PROVIDERS.has(raw as RemoteProvider)
    ? (raw as RemoteProvider)
    : fallback;
}

export function sanitizeWakeProbePorts(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: number[] = [];
  for (const item of raw) {
    const port = parseIntStrict(item, 1, 65535);
    if (port === null || BLOCKED_WAKE_PROBE_PORTS.has(port) || out.includes(port)) continue;
    out.push(port);
    if (out.length >= 4) break;
  }
  return out.length > 0 ? out : undefined;
}

export function sanitizePowerCapabilities(raw: unknown): HostPowerCapability[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: HostPowerCapability[] = [];
  for (const item of raw) {
    if (typeof item === "string" && VALID_POWER_CAPS.has(item as HostPowerCapability)) {
      const cap = item as HostPowerCapability;
      if (!out.includes(cap)) out.push(cap);
    }
  }
  return out;
}

export function sanitizeCertFingerprintSha256(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().replace(/:/g, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(cleaned) ? cleaned : undefined;
}

/**
 * Sanitizes per-host remote streaming settings.
 * Explicitly strips unknown fields (e.g. `gatewayUrl`, `password`, `privateKey`) to enforce zero-secret & SSRF hygiene.
 */
export function sanitizeHostRemote(raw: unknown): HostRemoteConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const provider = sanitizeRemoteProvider(r.provider, "none");
  const enabled = typeof r.enabled === "boolean" ? r.enabled : provider !== "none";
  const parsedPort = parseIntStrict(r.port, 1, 65535);
  const port = parsedPort !== null && !BLOCKED_WAKE_PROBE_PORTS.has(parsedPort) ? parsedPort : undefined;
  const certFingerprintSha256 = sanitizeCertFingerprintSha256(r.certFingerprintSha256);
  const preferredCodec =
    typeof r.preferredCodec === "string" && VALID_CODECS.has(r.preferredCodec as RemotePreferredCodec)
      ? (r.preferredCodec as RemotePreferredCodec)
      : undefined;
  const parsedBitrate = parseIntStrict(r.maxBitrateKbps, 500, 80_000);
  const parsedFps = parseIntStrict(r.maxFps, 30, 120);
  const maxFps =
    parsedFps !== null && VALID_MAX_FPS.has(parsedFps as RemoteMaxFps)
      ? (parsedFps as RemoteMaxFps)
      : undefined;

  return {
    enabled,
    provider,
    ...(port !== undefined ? { port } : {}),
    ...(certFingerprintSha256 ? { certFingerprintSha256 } : {}),
    ...(typeof r.virtualDisplay === "boolean" ? { virtualDisplay: r.virtualDisplay } : {}),
    ...(typeof r.dimPhysicalMonitor === "boolean" ? { dimPhysicalMonitor: r.dimPhysicalMonitor } : {}),
    ...(preferredCodec ? { preferredCodec } : {}),
    ...(parsedBitrate !== null ? { maxBitrateKbps: parsedBitrate } : {}),
    ...(maxFps !== undefined ? { maxFps } : {}),
    ...(typeof r.audioEnabled === "boolean" ? { audioEnabled: r.audioEnabled } : {}),
  };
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
    wol: typeof input.wol === "boolean" ? input.wol : fallback.wol,
    remote: typeof input.remote === "boolean" ? input.remote : fallback.remote,
    remoteProvider: sanitizeRemoteProvider(input.remoteProvider, fallback.remoteProvider),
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

function sanitizeSingleHost(item: unknown, existing?: HostNode): HostNode | null {
  if (!item || typeof item !== "object") return null;
  const h = item as Partial<HostNode>;
  const id = typeof h.id === "string" && h.id.trim() ? h.id.trim().slice(0, 48) : "";
  const label = typeof h.label === "string" && h.label.trim() ? h.label.trim().slice(0, 48) : "";
  if (!id || !label) return null;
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
  const existingValidPeerUrl = existing?.peerUrl
    ? normalizeAllowedHostRelayUrl(existing.peerUrl) ?? undefined
    : undefined;
  let peerUrl: string | undefined;
  if (typeof h.peerUrl === "string") {
    const trimmedPeerUrl = h.peerUrl.trim();
    peerUrl = trimmedPeerUrl
      ? normalizeAllowedHostRelayUrl(trimmedPeerUrl) ?? existingValidPeerUrl
      : undefined;
  } else if (h.peerUrl === undefined || h.peerUrl === null) {
    peerUrl = undefined;
  } else {
    peerUrl = existingValidPeerUrl;
  }

  const existingValidIp = existing?.ip ? sanitizeHostIp(existing.ip) || undefined : undefined;
  let ip: string | undefined;
  if (typeof h.ip === "string") {
    const trimmedIp = h.ip.trim();
    ip = trimmedIp ? sanitizeHostIp(trimmedIp) || existingValidIp : undefined;
  } else if (h.ip === undefined || h.ip === null) {
    ip = undefined;
  } else {
    ip = existingValidIp;
  }
  const wolMac = h.wolMac ? sanitizeMacAddress(h.wolMac) || undefined : undefined;
  const broadcastIp = h.broadcastIp ? sanitizeBroadcastIp(h.broadcastIp) || undefined : undefined;
  const wolPortRaw = parseIntStrict(h.wolPort, 7, 9);
  const wolPort: 7 | 9 | undefined = wolPortRaw === 7 || wolPortRaw === 9 ? wolPortRaw : undefined;
  const wolRelayHostId =
    typeof h.wolRelayHostId === "string" && h.wolRelayHostId.trim()
      ? h.wolRelayHostId.trim().replace(/[^A-Za-z0-9._-]/g, "").slice(0, 48) || undefined
      : undefined;
  const wakeProbePorts = sanitizeWakeProbePorts(h.wakeProbePorts);
  const wakeTimeoutMs =
    h.wakeTimeoutMs !== undefined
      ? parseIntStrict(h.wakeTimeoutMs, 15_000, 180_000) ?? undefined
      : undefined;
  const powerCapabilities = sanitizePowerCapabilities(h.powerCapabilities);
  const remote = sanitizeHostRemote(h.remote);
  const usbHubVidPid = h.usbHubVidPid ? sanitizeVidPid(h.usbHubVidPid) || undefined : undefined;
  return {
    id,
    label,
    os,
    role,
    inputVcp,
    ...(usbBounceInputVcp !== null ? { usbBounceInputVcp } : {}),
    ...(usbCodeNum !== null && usbValNum !== null ? { usbVcp: toHexByte(usbCodeNum), usbValue: usbValNum } : {}),
    ...(peerUrl ? { peerUrl } : {}),
    ...(ip ? { ip } : {}),
    ...(wolMac ? { wolMac } : {}),
    ...(broadcastIp ? { broadcastIp } : {}),
    ...(wolPort !== undefined ? { wolPort } : {}),
    ...(wolRelayHostId ? { wolRelayHostId } : {}),
    ...(wakeProbePorts ? { wakeProbePorts } : {}),
    ...(wakeTimeoutMs !== undefined ? { wakeTimeoutMs } : {}),
    ...(powerCapabilities !== undefined ? { powerCapabilities } : {}),
    ...(remote ? { remote } : {}),
    ...(usbHubVidPid ? { usbHubVidPid } : {}),
  };
}

export function sanitizeHosts(input: unknown, fallback: HostNode[]): HostNode[] {
  if (!Array.isArray(input)) return fallback;
  const out: HostNode[] = [];
  for (const item of input.slice(0, 8)) {
    const rawId =
      item && typeof item === "object" && typeof (item as Partial<HostNode>).id === "string"
        ? (item as Partial<HostNode>).id!.trim().slice(0, 48)
        : "";
    const existing = rawId ? fallback.find((f) => f.id === rawId) : undefined;
    const clean = sanitizeSingleHost(item, existing);
    if (clean) out.push(clean);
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
  primaryRelay?: PrimaryRelayConfig;
  usbHubBinding: UsbHubBinding;
}): HostNode[] {
  const peerSafeUrl = normalizeAllowedPeerUrl(cfg.peerRelay.windowsUrl) ?? undefined;
  const primarySafeUrl = normalizeAllowedPeerUrl(cfg.primaryRelay?.url ?? "") ?? undefined;
  const inferredPrimaryOs: HostOs =
    process.platform === "linux" && (cfg.primaryRelay?.enabled || primarySafeUrl)
      ? /mac/i.test(cfg.mac.label)
        ? "macos"
        : "unknown"
      : defaultOsForCurrentProcess();
  return [
    {
      id: "primary",
      label: cfg.mac.label,
      os: inferredPrimaryOs,
      role: "primary",
      inputVcp: cfg.mac.inputVcp,
      usbBounceInputVcp: cfg.mac.usbBounceInputVcp ?? null,
      usbVcp: cfg.mac.usbVcp ?? "",
      usbValue: cfg.mac.usbValue ?? null,
      ...(primarySafeUrl ? { peerUrl: primarySafeUrl } : {}),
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

export { isPrivateLanHost };
