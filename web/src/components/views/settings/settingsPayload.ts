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

export function isValidDirectedBroadcastIpv4(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (trimmed === "255.255.255.255") return true;
  const parts = trimmed.split(".");
  if (parts.length !== 4) return false;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return false;
    nums.push(n);
  }
  const [a, b] = nums as [number, number, number, number];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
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
