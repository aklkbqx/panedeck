import type {
  AudioProvider,
  HostNode,
  HostPowerCapability,
  HostRemoteConfig,
  KvmProvider,
  PublicMonitorConfig,
  RemoteProvider,
  SplitLayout,
} from "../../../lib/api";

export interface HostDraft {
  id: string;
  label: string;
  os: HostNode["os"];
  role: HostNode["role"];
  inputVcp: string;
  peerUrl: string;
  ip: string;
  wolMac: string;
  broadcastIp: string;
  wolPort: 7 | 9;
  wolRelayHostId: string;
  wakeProbePortsRaw: string;
  wakeTimeoutMs?: number;
  powerCapabilities: HostPowerCapability[];
  usbHubVidPid?: string;
  usbBounceInputVcp?: number | null;
  usbVcp?: string;
  usbValue?: number | null;
  remoteCustomized?: boolean;
  remote: {
    enabled: boolean;
    provider: RemoteProvider;
    port: string;
    certFingerprintSha256?: string;
    virtualDisplay: boolean;
    dimPhysicalMonitor: boolean;
    preferredCodec: NonNullable<HostRemoteConfig["preferredCodec"]>;
    maxBitrateKbps: string;
    maxFps: NonNullable<HostRemoteConfig["maxFps"]>;
    audioEnabled: boolean;
  };
}

export interface SettingsDraftValues {
  macLabel: string;
  macInput: string;
  macBounce: string;
  macUsbVcp: string;
  macUsbVal: string;
  macBright: string;
  macSmart: string;
  macColor: string;
  winLabel: string;
  winInput: string;
  winBounce: string;
  winUsbVcp: string;
  winUsbVal: string;
  winBright: string;
  winSmart: string;
  winColor: string;
  splitLayout: SplitLayout;
  autoWatchPbp: boolean;
  autoManageDeskflow: boolean;
  autoStartDeskflowOnSplit: boolean;
  autoGameLock?: boolean;
  swapCmdCtrl: boolean;
  autoManageAudio: boolean;
  audioOnWindowsMode: boolean;
  restoreMonitorAudioOnOff: boolean;
  pbpOnVcp: string;
  pbpOnValue: string;
  pbpOffVcp: string;
  pbpOffValue: string;
  pbpSwapVcp: string;
  pbpSwapValue: string;
  peerEnabled: boolean;
  peerUrl: string;
  peerToken: string;
  primaryRelayEnabled: boolean;
  primaryRelayUrl: string;
  primaryRelayToken: string;
  modPbp: boolean;
  modKvm: boolean;
  kvmProvider: KvmProvider;
  modAudio: boolean;
  audioProvider: AudioProvider;
  modWol: boolean;
  modRemote: boolean;
  remoteProvider: RemoteProvider;
  hosts: HostDraft[];
}

const BLOCKED_PROBE_PORTS = new Set([2375, 2376, 3190, 5432, 6379, 9222, 9223]);

export function defaultRemotePortForProvider(provider: RemoteProvider): string {
  switch (provider) {
    case "apollo-webrtc":
    case "sunshine-webrtc":
      return "47984";
    case "guacd-rdp-vnc":
    case "ironrdp-sidecar":
      return "3389";
    case "ipkvm":
      return "443";
    default:
      return "";
  }
}

export function normalizeMacOrNull(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const hex = trimmed.replace(/[:-]/g, "").toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(hex)) return null;
  if (hex === "000000000000" || hex === "FFFFFFFFFFFF") return null;
  const firstOctet = Number.parseInt(hex.slice(0, 2), 16);
  if ((firstOctet & 0x01) === 1) return null;
  return hex.match(/.{2}/g)!.join(":");
}

function parseIpv4Quad(trimmed: string): [number, number, number, number] | null {
  const parts = trimmed.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPrivateOrCgnatIpv4(trimmed: string): boolean {
  const quad = parseIpv4Quad(trimmed);
  if (!quad) return false;
  const [a, b] = quad;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function isValidMdnsLocalHost(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === "localhost.local" || trimmed.length > 128) return false;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(trimmed);
}

export function isValidDirectedBroadcastIpv4(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (trimmed === "255.255.255.255") return true;
  const quad = parseIpv4Quad(trimmed);
  if (!quad) return false;
  const [a, b] = quad;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function isValidHostIpOrMdns(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return true;
  return isPrivateOrCgnatIpv4(trimmed) || isValidMdnsLocalHost(trimmed);
}

export function isValidRelayUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    // Invalid URL syntax; reject as non-relay URL
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  if (!host || host === "localhost" || host === "localhost.local" || host === "::1") return false;
  const isPrivateHost =
    isPrivateOrCgnatIpv4(host) ||
    isValidMdnsLocalHost(host) ||
    /^fe[89ab][0-9a-f]:/i.test(host) ||
    /^f[cd][0-9a-f]{2}:/i.test(host);
  if (!isPrivateHost) return false;
  if (u.port) {
    if (!/^\d+$/.test(u.port)) return false;
    const port = Number.parseInt(u.port, 10);
    if (port < 1 || port > 65535 || BLOCKED_PROBE_PORTS.has(port)) return false;
  }
  return true;
}

export function isValidRemotePort(raw: string, enabled = true): boolean {
  if (!enabled) return true;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (!/^\d+$/.test(trimmed)) return false;
  const p = Number.parseInt(trimmed, 10);
  return p >= 1 && p <= 65535 && !BLOCKED_PROBE_PORTS.has(p);
}

export function isValidWakeProbePortsRaw(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  const tokens = trimmed
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0 || tokens.length > 4) return false;
  for (const tok of tokens) {
    if (!/^\d+$/.test(tok)) return false;
    const p = Number.parseInt(tok, 10);
    if (p < 1 || p > 65535 || BLOCKED_PROBE_PORTS.has(p)) return false;
  }
  return true;
}

export function parseProbePorts(raw: string): number[] | undefined {
  const tokens = raw
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) return undefined;
  const ports: number[] = [];
  for (const tok of tokens) {
    if (!/^\d+$/.test(tok)) continue;
    const p = Number.parseInt(tok, 10);
    if (p >= 1 && p <= 65535 && !BLOCKED_PROBE_PORTS.has(p) && !ports.includes(p)) {
      ports.push(p);
    }
    if (ports.length >= 4) break;
  }
  return ports.length > 0 ? ports : undefined;
}

export function hostNodeToDraft(
  host: HostNode,
  defaultRemoteProvider: RemoteProvider
): HostDraft {
  const rem = host.remote;
  const provider = rem?.provider ?? defaultRemoteProvider;
  return {
    id: host.id,
    label: host.label,
    os: host.os,
    role: host.role,
    inputVcp: String(host.inputVcp ?? 15),
    peerUrl: host.peerUrl ?? "",
    ip: host.ip ?? "",
    wolMac: host.wolMac ?? "",
    broadcastIp: host.broadcastIp ?? "",
    wolPort: host.wolPort === 7 ? 7 : 9,
    wolRelayHostId: host.wolRelayHostId ?? "",
    wakeProbePortsRaw: (host.wakeProbePorts ?? []).join(", "),
    wakeTimeoutMs: host.wakeTimeoutMs,
    powerCapabilities: host.powerCapabilities ?? ["wol", "lock", "sleep", "remote"],
    usbHubVidPid: host.usbHubVidPid,
    usbBounceInputVcp: host.usbBounceInputVcp,
    usbVcp: host.usbVcp,
    usbValue: host.usbValue,
    remoteCustomized: Boolean(host.remote),
    remote: {
      enabled: rem?.enabled ?? provider !== "none",
      provider,
      port: rem?.port ? String(rem.port) : defaultRemotePortForProvider(provider),
      certFingerprintSha256: rem?.certFingerprintSha256,
      virtualDisplay: rem?.virtualDisplay ?? host.os === "windows",
      dimPhysicalMonitor: rem?.dimPhysicalMonitor ?? false,
      preferredCodec: rem?.preferredCodec ?? "auto",
      maxBitrateKbps: rem?.maxBitrateKbps ? String(rem.maxBitrateKbps) : "",
      maxFps: rem?.maxFps ?? 60,
      audioEnabled: rem?.audioEnabled ?? true,
    },
  };
}

function optNum(s: string): number | null {
  const trimmed = s.trim();
  if (!trimmed) return null;
  const n = Number.parseInt(trimmed, trimmed.toLowerCase().startsWith("0x") ? 16 : 10);
  return Number.isInteger(n) ? n : null;
}

function buildHostNodePayload(draft: HostDraft): HostNode {
  const normMac = normalizeMacOrNull(draft.wolMac);
  const portNum = optNum(draft.remote.port);
  const bitrateNum = optNum(draft.remote.maxBitrateKbps);
  const probePorts = parseProbePorts(draft.wakeProbePortsRaw);

  return {
    id: draft.id,
    label: draft.label.trim() || draft.id,
    os: draft.os,
    role: draft.role,
    inputVcp: Number(draft.inputVcp) || 15,
    ...(draft.usbBounceInputVcp !== undefined ? { usbBounceInputVcp: draft.usbBounceInputVcp } : {}),
    ...(draft.usbVcp ? { usbVcp: draft.usbVcp } : {}),
    ...(draft.usbValue !== undefined ? { usbValue: draft.usbValue } : {}),
    ...(draft.usbHubVidPid ? { usbHubVidPid: draft.usbHubVidPid } : {}),
    ...(draft.peerUrl.trim() ? { peerUrl: draft.peerUrl.trim() } : {}),
    ...(draft.ip.trim() ? { ip: draft.ip.trim() } : {}),
    ...(normMac ? { wolMac: normMac } : {}),
    ...(draft.broadcastIp.trim() ? { broadcastIp: draft.broadcastIp.trim() } : {}),
    wolPort: draft.wolPort,
    ...(draft.wolRelayHostId ? { wolRelayHostId: draft.wolRelayHostId } : {}),
    ...(probePorts ? { wakeProbePorts: probePorts } : {}),
    ...(typeof draft.wakeTimeoutMs === "number" ? { wakeTimeoutMs: draft.wakeTimeoutMs } : {}),
    powerCapabilities: draft.powerCapabilities,
    ...(draft.remoteCustomized
      ? {
          remote: {
            enabled: draft.remote.enabled,
            provider: draft.remote.provider,
            ...(portNum && portNum >= 1 && portNum <= 65535 ? { port: portNum } : {}),
            ...(draft.remote.certFingerprintSha256
              ? { certFingerprintSha256: draft.remote.certFingerprintSha256 }
              : {}),
            virtualDisplay: draft.remote.virtualDisplay,
            dimPhysicalMonitor: draft.remote.dimPhysicalMonitor,
            preferredCodec: draft.remote.preferredCodec,
            ...(bitrateNum && bitrateNum >= 500 && bitrateNum <= 80000
              ? { maxBitrateKbps: bitrateNum }
              : {}),
            maxFps: draft.remote.maxFps,
            audioEnabled: draft.remote.audioEnabled,
          },
        }
      : {}),
  };
}

export function buildSettingsPutPayload(
  config: PublicMonitorConfig,
  d: SettingsDraftValues,
  opts?: { includeHosts?: boolean }
) {
  const includeHosts = opts?.includeHosts !== false;
  return {
    modules: {
      pbp: d.modPbp,
      kvm: d.modKvm,
      kvmProvider: d.kvmProvider,
      audio: d.modAudio,
      audioProvider: d.audioProvider,
      peerRelay: d.peerEnabled,
      wol: d.modWol,
      remote: d.modRemote,
      remoteProvider: d.remoteProvider,
    },
    ...(includeHosts ? { hosts: d.hosts.map(buildHostNodePayload) } : {}),
    modes: {
      mac: {
        ...config.modes.mac,
        label: d.macLabel.trim() || config.modes.mac.label,
        inputVcp: Number(d.macInput),
        usbBounceInputVcp: optNum(d.macBounce),
        usbVcp: d.macUsbVcp.trim(),
        usbValue: optNum(d.macUsbVal),
        brightness: optNum(d.macBright),
        smartImage: optNum(d.macSmart),
        colorTemp: optNum(d.macColor),
      },
      windows: {
        ...config.modes.windows,
        label: d.winLabel.trim() || config.modes.windows.label,
        inputVcp: Number(d.winInput),
        usbBounceInputVcp: optNum(d.winBounce),
        usbVcp: d.winUsbVcp.trim(),
        usbValue: optNum(d.winUsbVal),
        brightness: optNum(d.winBright),
        smartImage: optNum(d.winSmart),
        colorTemp: optNum(d.winColor),
      },
    },
    split: {
      ...config.split,
      layout: d.splitLayout,
      autoWatchPbp: d.autoWatchPbp,
      autoManageDeskflow: d.autoManageDeskflow,
      autoStartDeskflowOnSplit: d.autoStartDeskflowOnSplit,
      autoGameLock: d.autoGameLock ?? config.split.autoGameLock ?? true,
      swapCmdCtrlOnWindows: d.swapCmdCtrl,
      pbpOnVcp: d.pbpOnVcp.trim(),
      pbpOnValue: optNum(d.pbpOnValue),
      pbpOffVcp: d.pbpOffVcp.trim(),
      pbpOffValue: optNum(d.pbpOffValue),
      pbpSwapVcp: d.pbpSwapVcp.trim(),
      pbpSwapValue: optNum(d.pbpSwapValue),
    },
    audio: {
      ...config.audio,
      autoManageWithMode: d.autoManageAudio,
      audioOnWindowsMode: d.audioOnWindowsMode,
      restoreMonitorAudioOnOff: d.restoreMonitorAudioOnOff,
    },
    peerRelay: {
      enabled: d.peerEnabled,
      windowsUrl: d.peerUrl.trim(),
      ...(d.peerToken.trim() ? { token: d.peerToken.trim() } : {}),
    },
    primaryRelay: {
      enabled: d.primaryRelayEnabled,
      url: d.primaryRelayUrl.trim(),
      ...(d.primaryRelayToken.trim() ? { token: d.primaryRelayToken.trim() } : {}),
    },
  };
}
