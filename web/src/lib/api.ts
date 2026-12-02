import { client, deckFetch, origin } from "./api-client";
import type {
  AudioDirection,
  AudioState,
  AudioStatus,
  DisplaySummary,
  KvmStatus,
  LogCategory,
  LogEntry,
  LogLevel,
  LogStats,
  ModeInputDiagnostics,
  MonitorStatePayload,
  PresetAction,
  PublicMonitorConfig,
  SplitLayout,
  UsbHubStatus,
} from "./api-types";

export * from "./api-client";
export * from "./api-auth";
export * from "./api-system";
export * from "./api-types";

export async function fetchState(opts?: {
  full?: boolean;
  serviceIndex?: number | null;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{
  state: MonitorStatePayload | null;
  unauthorized: boolean;
  aborted?: boolean;
  timedOut?: boolean;
}> {
  const qs = new URLSearchParams();
  if (opts?.full) qs.set("full", "1");
  if (typeof opts?.serviceIndex === "number") qs.set("service", String(opts.serviceIndex));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  const { status, data, aborted, timedOut } = await deckFetch<MonitorStatePayload>(
    `/api/state${suffix}`,
    {
      signal: opts?.signal,
      timeoutMs: opts?.timeoutMs,
      skipStepUpRetry: true,
    }
  );
  if (aborted) return { state: null, unauthorized: false, aborted: true };
  if (status === 401) return { state: null, unauthorized: true };
  if (status !== 200 || !data || !data.ok) {
    return { state: null, unauthorized: false, ...(timedOut ? { timedOut: true } : {}) };
  }
  return { state: data, unauthorized: false };
}

export async function fetchLogs(params?: {
  level?: LogLevel;
  category?: LogCategory;
  q?: string;
  limit?: number;
}) {
  const qs = new URLSearchParams();
  if (params?.level) qs.set("level", params.level);
  if (params?.category) qs.set("category", params.category);
  if (params?.q && params.q.trim()) qs.set("q", params.q.trim());
  if (params?.limit) qs.set("limit", String(params.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  const { data } = await deckFetch<{
    ok: boolean;
    entries?: LogEntry[];
    stats?: LogStats;
    error?: string;
  }>(`/api/logs${suffix}`);
  return data;
}

export async function deleteLogs() {
  const { data } = await deckFetch<{
    ok: boolean;
    stats?: LogStats;
    error?: string;
  }>("/api/logs", { method: "DELETE" });
  return data;
}

export function getLogsExportUrl(): string {
  return `${origin}/api/logs/export`;
}

export async function postVcp(
  code: string | number,
  value: string | number,
  opts?: {
    serviceIndex?: number | null;
    syncAllDisplays?: boolean;
  }
) {
  const o = opts ?? {};
  const { data } = await deckFetch<{
    ok: boolean;
    error?: string;
    message?: string;
    current?: number;
    syncedCount?: number;
  }>("/api/vcp", {
    method: "POST",
    body: {
      code,
      value,
      ...(typeof o.serviceIndex === "number" ? { serviceIndex: o.serviceIndex } : {}),
      ...(o.syncAllDisplays ? { syncAllDisplays: true } : {}),
    },
  });
  return data;
}

export async function postDisplayGamma(brightness: number, displayId?: string) {
  const { data } = await deckFetch<{
    ok: boolean;
    brightness?: number;
    transport?: string;
    error?: string;
    durationMs?: number;
  }>("/api/display/gamma", {
    method: "POST",
    body: {
      brightness,
      ...(displayId ? { displayId } : {}),
    },
  });
  return data;
}

export function extractEdenError(errValue: unknown, fallback: string): string {
  if (typeof errValue === "string" && errValue.trim()) return errValue.trim();
  if (errValue && typeof errValue === "object") {
    const obj = errValue as Record<string, unknown>;
    if (typeof obj.error === "string" && obj.error.trim()) return obj.error.trim();
    if (typeof obj.message === "string" && obj.message.trim()) return obj.message.trim();
  }
  return fallback;
}

export async function getVcpDirect(code: string) {
  const { data, error } = await client.api.vcp({ code }).get();
  if (error) return { ok: false, error: extractEdenError(error.value, "request_failed") };
  return data as Record<string, unknown>;
}

export async function postMode(
  modeId: "mac" | "split" | "windows",
  opts?: number | { inputVcp?: number; sync?: boolean }
) {
  const payload =
    typeof opts === "number"
      ? { inputVcp: opts }
      : opts
        ? {
            ...(opts.inputVcp !== undefined ? { inputVcp: opts.inputVcp } : {}),
            ...(opts.sync !== undefined ? { sync: opts.sync } : {}),
          }
        : {};
  const { data, error } = await client.api.mode({ modeId }).post(payload);
  if (error) return { ok: false, error: extractEdenError(error.value, "mode_switch_failed") };
  return data as {
    ok: boolean;
    mode?: "mac" | "split" | "windows";
    syncing?: boolean;
    syncId?: number;
    syncTargets?: { usb: boolean; kvm: boolean; audio: boolean };
    phase1DisplayMs?: number;
    phase2SyncMs?: number;
    inputVcp?: number;
    inputHex?: string;
    pbpVcpSent?: boolean;
    pbpExited?: boolean;
    mirroredFixed?: boolean;
    usbBounced?: boolean;
    hubAttachedToMac?: boolean;
    moved?: boolean;
    usedRelay?: boolean;
    deskflowRunning?: boolean;
    deskflowStopped?: boolean;
    deskflowFallback?: boolean;
    deskflowClientConnected?: boolean;
    deskflowError?: string;
    audioActive?: boolean;
    audioStopped?: boolean;
    audioState?: AudioState;
    audioError?: string;
    usbLockedReason?: string;
    inputDiagnostics?: ModeInputDiagnostics;
    pbpDetected?: boolean;
    manualPbpHint?: boolean;
    windowsReachable?: boolean;
    layout?: SplitLayout;
    kvm?: KvmStatus;
    audio?: AudioStatus;
    usbHub?: UsbHubStatus;
    display?: DisplaySummary;
    durationMs?: number;
    timings?: Record<string, number>;
    error?: string;
  };
}

export async function postFixMirror() {
  const { data, error } = await client.api.display.mirror.post();
  if (error) return { ok: false, error: extractEdenError(error.value, "mirror_failed") };
  return data as { ok: boolean; mirroredCount?: number; panelCount?: number; error?: string };
}

export async function postRetrainDisplay() {
  const { data } = await deckFetch<{
    ok: boolean;
    recovered?: boolean;
    dpmsBounced?: boolean;
    display?: DisplaySummary;
    durationMs?: number;
    error?: string;
  }>("/api/display/retrain", { method: "POST", timeoutMs: 18_000 });
  return data;
}

export async function postKvmStart() {
  const { data, error } = await client.api.kvm.start.post();
  if (error) {
    const val = (error.value && typeof error.value === "object" ? error.value : {}) as {
      kvm?: KvmStatus;
    };
    return {
      ok: false,
      running: Boolean(val.kvm?.serverRunning),
      ...(val.kvm ? { kvm: val.kvm } : {}),
      error: extractEdenError(error.value, "kvm_start_failed"),
    };
  }
  return data as {
    ok: boolean;
    running: boolean;
    windowsSynced?: boolean;
    kvm?: KvmStatus;
    error?: string;
  };
}

export async function postKvmStop() {
  const { data, error } = await client.api.kvm.stop.post();
  if (error) return { ok: false, running: false, error: extractEdenError(error.value, "kvm_stop_failed") };
  return data as {
    ok: boolean;
    running: boolean;
    windowsSynced?: boolean;
    kvm?: KvmStatus;
    error?: string;
  };
}

export async function postAudioStart() {
  const { data, error } = await client.api.audio.start.post();
  if (error) {
    const val = (error.value && typeof error.value === "object" ? error.value : {}) as {
      audio?: AudioStatus;
      active?: boolean;
      state?: AudioState;
    };
    return {
      ok: false,
      active: Boolean(val.active),
      state: (val.state ?? "stopped") as AudioState,
      ...(val.audio ? { audio: val.audio } : {}),
      error: extractEdenError(error.value, "audio_start_failed"),
    };
  }
  return data as {
    ok: boolean;
    active: boolean;
    state: AudioState;
    direction?: AudioDirection;
    windowsSynced?: boolean;
    audio?: AudioStatus;
    error?: string;
  };
}

export async function postAudioStop() {
  const { data, error } = await client.api.audio.stop.post();
  if (error)
    return {
      ok: false,
      active: false,
      state: "stopped" as AudioState,
      error: extractEdenError(error.value, "audio_stop_failed"),
    };
  return data as {
    ok: boolean;
    active: boolean;
    state: AudioState;
    windowsSynced?: boolean;
    windowsRestoredMonitor?: boolean;
    audio?: AudioStatus;
    error?: string;
  };
}

export async function postWorkflowStopAll() {
  const { data, error } = await client.api.workflow["stop-all"].post();
  if (error) return { ok: false, error: extractEdenError(error.value, "workflow_stop_failed") };
  return data as { ok: boolean; kvm?: KvmStatus; audio?: AudioStatus; error?: string };
}

export async function postKvmSwapLayout() {
  const { data, error } = await client.api.kvm["swap-layout"].post();
  if (error) return { ok: false, error: extractEdenError(error.value, "swap_failed") };
  return data as {
    ok: boolean;
    layout?: SplitLayout;
    pbpSwapped?: boolean;
    usbMovedToPeer?: boolean;
    usbHub?: UsbHubStatus;
    audio?: AudioStatus;
    kvm?: KvmStatus;
    config?: PublicMonitorConfig;
    error?: string;
  };
}

export async function postWakeWindows() {
  const { data, error } = await client.api.windows.wake.post();
  if (error) return { ok: false, via: "error", error: extractEdenError(error.value, "wake_failed") };
  return data as { ok: boolean; via: string; output?: string; error?: string };
}

export async function postUsbRoute(target: "mac" | "windows", returnToInput?: number) {
  const { data, error } = await client.api["usb-route"].post({
    target,
    ...(returnToInput !== undefined ? { returnToInput } : {}),
  });
  if (error) return { ok: false, moved: false, error: extractEdenError(error.value, "usb_route_failed") };
  return data as {
    ok: boolean;
    target?: "mac" | "windows";
    bouncedVia?: string;
    finalInputHex?: string;
    hubAttachedToMac?: boolean;
    moved: boolean;
    reason?: string;
    usbHub?: UsbHubStatus;
    error?: string;
  };
}

export async function postMacro(
  actions: PresetAction[],
  opts?: { serviceIndex?: number | null }
) {
  const { data } = await deckFetch<{ ok: boolean; error?: string }>("/api/macro", {
    method: "POST",
    body: {
      actions,
      ...(typeof opts?.serviceIndex === "number" ? { serviceIndex: opts.serviceIndex } : {}),
    },
  });
  return data;
}

export async function postScan() {
  const { data, error } = await client.api.scan.post();
  if (error) return { ok: false, error: extractEdenError(error.value, "scan_failed") };
  return data as {
    ok: boolean;
    values?: Record<string, { current: number; max: number }>;
    results?: Array<Record<string, unknown>>;
    error?: string;
  };
}

export async function fetchCapabilities(refresh = false) {
  const { data, error } = await client.api.capabilities.get({
    query: refresh ? { refresh: "1" } : {},
  });
  if (error) return { ok: false, error: extractEdenError(error.value, "caps_failed") };
  return data as { ok: boolean; capabilities?: string; cached?: boolean; error?: string };
}
export const getCapabilities = fetchCapabilities;
