import type { SecurityTier, UsbHubBinding } from "../../../backend/src/config";
import type { DisplaySummary, PeerHealth, UsbDeviceInfo, UsbHubStatus } from "../../../backend/src/ddc";
import type { AudioDeviceInventory } from "../../../backend/src/platform";
import type {
  MonitorProfile,
  ProfileMatchResult,
  VcpDiffEntry,
} from "../../../backend/src/profiles";
import type { DiscoveredPeer, ModulesConfig, PublicMonitorConfig } from "./api";
import { deckFetch, origin } from "./api-client";
import { isBrowserDemoMode, subscribeDemoEvents } from "./demo-transport";

export async function putConfig(patch: Record<string, unknown>) {
  const { data } = await deckFetch<{ ok: boolean; config?: PublicMonitorConfig; error?: string }>(
    "/api/config",
    { method: "PUT", body: patch }
  );
  return data;
}

export async function postResetPicture(opts?: {
  serviceIndex?: number | null;
  displayId?: string;
  syncAllDisplays?: boolean;
}) {
  const o = opts ?? {};
  const { data } = await deckFetch<{
    ok: boolean;
    transport?: "ddc" | "software-gamma";
    values?: Partial<{
      brightness: number;
      contrast: number;
      volume: number;
      mute: number;
      smartImage: number;
      colorTemp: number;
    }>;
    error?: string;
  }>("/api/display/reset-picture", {
    method: "POST",
    body: {
      ...(typeof o.serviceIndex === "number" ? { serviceIndex: o.serviceIndex } : {}),
      ...(o.displayId ? { displayId: o.displayId } : {}),
      ...(o.syncAllDisplays ? { syncAllDisplays: true } : {}),
    },
  });
  return data;
}

export async function postConfigReset(
  payload: {
    scope?: "display" | "all";
    profileId?: string;
  } = {}
) {
  const { data } = await deckFetch<{
    ok: boolean;
    scope?: "display" | "all";
    profileId?: string;
    config?: PublicMonitorConfig;
    error?: string;
  }>("/api/config/reset", { method: "POST", body: payload });
  return data;
}

export async function fetchProfiles() {
  const { data } = await deckFetch<{
    ok: boolean;
    display?: DisplaySummary;
    matched?: ProfileMatchResult;
    profiles?: MonitorProfile[];
    hardBlocklist?: string[];
    safeInspectorCodes?: string[];
    error?: string;
  }>("/api/profiles");
  return data;
}

export async function postInspectorSnapshot(opts?: { serviceIndex?: number | null }) {
  const qs =
    typeof opts?.serviceIndex === "number" ? `?service=${opts.serviceIndex}` : "";
  const { data } = await deckFetch<{
    ok: boolean;
    readOnly?: boolean;
    elapsedMs?: number;
    hardBlocklist?: string[];
    values?: Record<string, { current: number; max?: number }>;
    error?: string;
  }>(`/api/inspector/snapshot${qs}`, { method: "POST" });
  return data;
}

export async function postInspectorDiff(payload: {
  before: Record<string, { current: number; max?: number }>;
  after: Record<string, { current: number; max?: number }>;
  displayName?: string;
  vendor?: string;
  edidPnp?: string;
  aspectRatio?: string;
  nativeWidth?: number;
  nativeHeight?: number;
}) {
  const { data } = await deckFetch<{
    ok: boolean;
    diffs?: VcpDiffEntry[];
    yaml?: string;
    hardBlocklist?: string[];
    error?: string;
  }>("/api/inspector/diff", { method: "POST", body: payload });
  return data;
}

export async function postSetupComplete(payload: {
  securityTier?: SecurityTier;
  profileId?: string;
  monitorName?: string;
  applyProfile?: boolean;
  modules?: Partial<ModulesConfig>;
}) {
  const { data } = await deckFetch<{
    ok: boolean;
    config?: PublicMonitorConfig;
    error?: string;
  }>("/api/setup/complete", { method: "POST", body: payload });
  return data;
}

export async function fetchPlatformInfo() {
  const { data } = await deckFetch<{
    ok: boolean;
    platform?: "darwin" | "win32" | "linux";
    displayName?: string;
    modules?: ModulesConfig;
    usbHubBinding?: UsbHubBinding;
    kvmProviders?: { deskflow: boolean; inputLeap: boolean };
    audio?: AudioDeviceInventory;
    error?: string;
  }>("/api/platform");
  return data;
}

export async function fetchUsbDevices() {
  const { data } = await deckFetch<{
    ok: boolean;
    devices?: UsbDeviceInfo[];
    binding?: UsbHubBinding;
    error?: string;
  }>("/api/usb/devices");
  return data;
}

export async function postLearnUsbHub(payload: {
  vidPid?: string;
  label?: string;
  clear?: boolean;
}) {
  const { data } = await deckFetch<{
    ok: boolean;
    usbHubBinding?: UsbHubBinding;
    usbHub?: UsbHubStatus;
    config?: PublicMonitorConfig;
    error?: string;
  }>("/api/usb/learn", { method: "POST", body: payload });
  return data;
}

export async function fetchAudioDevices() {
  const { data } = await deckFetch<{
    ok: boolean;
    platform?: string;
    defaultOutput?: string;
    outputs?: string[];
    inputs?: string[];
    error?: string;
  }>("/api/audio/devices");
  return data;
}

export async function postSetAudioOutput(device: string, persist = true) {
  const { data } = await deckFetch<{
    ok: boolean;
    previous?: string;
    selected?: string;
    error?: string;
  }>("/api/audio/output", { method: "POST", body: { device, persist } });
  return data;
}

export async function discoverPeers() {
  const { data } = await deckFetch<{
    ok: boolean;
    peers?: DiscoveredPeer[];
    error?: string;
  }>("/api/peers/discover");
  return data;
}

export async function pairPeerRelay(url: string, token?: string, enabled = true) {
  const { data } = await deckFetch<{
    ok: boolean;
    peerHealth?: PeerHealth;
    config?: PublicMonitorConfig;
    error?: string;
  }>("/api/peers/pair", {
    method: "POST",
    body: { url, ...(token ? { token } : {}), enabled },
  });
  return data;
}

export function subscribeEvents(
  onEvent: (type: string, payload: Record<string, unknown>) => void
): () => void {
  if (isBrowserDemoMode()) {
    return subscribeDemoEvents(onEvent);
  }
  if (typeof window === "undefined" || typeof EventSource === "undefined") {
    return () => {};
  }
  const es = new EventSource(`${origin}/api/events`, { withCredentials: true });
  const handle = (type: string) => (ev: MessageEvent) => {
    try {
      const parsed = ev.data ? (JSON.parse(ev.data) as Record<string, unknown>) : {};
      onEvent(type, parsed);
    } catch {
      onEvent(type, {});
    }
  };
  const types = [
    "connected",
    "state_changed",
    "vcp_confirmed",
    "kvm_changed",
    "audio_changed",
    "action_progress",
    "sync_status",
    "mode_diagnostics",
    "log_entry",
    "host_wake_progress",
    "host_status_changed",
    "remote_sessions_changed",
  ];
  const listeners = types.map((t) => {
    const fn = handle(t);
    es.addEventListener(t, fn as EventListener);
    return { t, fn };
  });
  return () => {
    for (const { t, fn } of listeners) {
      es.removeEventListener(t, fn as EventListener);
    }
    es.close();
  };
}

export {
  buildWsUrl,
  nextBackoffMs,
  subscribeRealtime,
  type RealtimeHandle,
  type RealtimeStatus,
  type RealtimeTransport,
  type SubscribeRealtimeOptions,
} from "./realtime-client";
