import { deckFetch, origin } from "./api-client";
import type {
  AudioDirection,
  AudioState,
  AudioStatus,
  CursorLockMode,
  CursorTargetScreen,
  DisplaySummary,
  KvmGameLockStatus,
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
    written?: number;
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

export async function fetchDisplayGamma(displayId?: string) {
  const qs = displayId ? `?display=${encodeURIComponent(displayId)}` : "";
  const { data } = await deckFetch<{
    ok: boolean;
    brightness?: number;
    transport?: string;
    error?: string;
    durationMs?: number;
  }>(`/api/display/gamma${qs}`);
  return data;
}

export async function postDisplayGamma(
  brightness: number,
  displayId?: string,
  opts?: { syncAllDisplays?: boolean }
) {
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
      ...(opts?.syncAllDisplays ? { syncAllDisplays: true } : {}),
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

export async function getVcpDirect(
  code: string,
  opts?: { serviceIndex?: number | null }
) {
  const qs =
    typeof opts?.serviceIndex === "number" ? `?service=${opts.serviceIndex}` : "";
  const { data } = await deckFetch<Record<string, unknown>>(
    `/api/vcp/${encodeURIComponent(code)}${qs}`
  );
  if (!data || typeof data !== "object") {
    return { ok: false, error: "request_failed" };
  }
  return data;
}

export async function postMode(
  modeId: "mac" | "split" | "windows",
  opts?: number | { inputVcp?: number; sync?: boolean; serviceIndex?: number | null; repairSources?: boolean }
) {
  const payload =
    typeof opts === "number"
      ? { inputVcp: opts }
      : opts
        ? {
            ...(opts.inputVcp !== undefined ? { inputVcp: opts.inputVcp } : {}),
            ...(opts.sync !== undefined ? { sync: opts.sync } : {}),
            ...(typeof opts.serviceIndex === "number" ? { serviceIndex: opts.serviceIndex } : {}),
            ...(opts.repairSources === true ? { repairSources: true } : {}),
          }
        : {};
  const { data } = await deckFetch<{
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
  }>(`/api/mode/${encodeURIComponent(modeId)}`, {
    method: "POST",
    body: payload,
  });
  return data;
}

export async function postFixMirror() {
  const { data } = await deckFetch<{
    ok: boolean;
    mirroredCount?: number;
    panelCount?: number;
    error?: string;
  }>("/api/display/mirror", { method: "POST" });
  return data;
}

export async function postRetrainDisplay() {
  const { data } = await deckFetch<{
    ok: boolean;
    recovered?: boolean;
    dpmsBounced?: boolean;
    display?: DisplaySummary;
    durationMs?: number;
    error?: string;
  }>("/api/display/retrain", { method: "POST", timeoutMs: 30_000 });
  return data;
}

export async function postKvmStart() {
  const { data } = await deckFetch<{
    ok: boolean;
    running?: boolean;
    windowsSynced?: boolean;
    kvm?: KvmStatus;
    error?: string;
  }>("/api/kvm/start", { method: "POST" });
  return {
    ...data,
    ok: Boolean(data?.ok),
    running: Boolean(data?.running ?? data?.kvm?.serverRunning),
  };
}

export async function postKvmStop() {
  const { data } = await deckFetch<{
    ok: boolean;
    running?: boolean;
    windowsSynced?: boolean;
    kvm?: KvmStatus;
    error?: string;
  }>("/api/kvm/stop", { method: "POST" });
  return {
    ...data,
    ok: Boolean(data?.ok),
    running: Boolean(data?.running ?? data?.kvm?.serverRunning),
  };
}

export async function postAudioStart() {
  const { data } = await deckFetch<{
    ok: boolean;
    active?: boolean;
    state?: AudioState;
    direction?: AudioDirection;
    windowsSynced?: boolean;
    audio?: AudioStatus;
    error?: string;
  }>("/api/audio/start", { method: "POST" });
  return {
    ...data,
    ok: Boolean(data?.ok),
    active: Boolean(data?.active ?? data?.audio?.active),
    state: (data?.state ?? data?.audio?.state ?? "stopped") as AudioState,
  };
}

export async function postAudioStop() {
  const { data } = await deckFetch<{
    ok: boolean;
    active?: boolean;
    state?: AudioState;
    windowsSynced?: boolean;
    windowsRestoredMonitor?: boolean;
    audio?: AudioStatus;
    error?: string;
  }>("/api/audio/stop", { method: "POST" });
  return {
    ...data,
    ok: Boolean(data?.ok),
    active: Boolean(data?.active ?? data?.audio?.active),
    state: (data?.state ?? data?.audio?.state ?? "stopped") as AudioState,
  };
}

export async function postWorkflowStopAll() {
  const { data } = await deckFetch<{
    ok: boolean;
    kvm?: KvmStatus;
    audio?: AudioStatus;
    error?: string;
  }>("/api/workflow/stop-all", { method: "POST" });
  return data;
}

export async function postKvmSwapLayout(opts?: { layoutOnly?: boolean }) {
  const { data } = await deckFetch<{
    ok: boolean;
    layout?: SplitLayout;
    pbpSwapped?: boolean;
    layoutOnly?: boolean;
    usbMovedToPeer?: boolean;
    usbHub?: UsbHubStatus;
    audio?: AudioStatus;
    kvm?: KvmStatus;
    config?: PublicMonitorConfig;
    error?: string;
  }>("/api/kvm/swap-layout", {
    method: "POST",
    ...(opts?.layoutOnly ? { body: { layoutOnly: true } } : {}),
  });
  return data;
}

export async function postKvmCursorLock(mode: CursorLockMode, target?: CursorTargetScreen) {
  const { data } = await deckFetch<{
    ok: boolean;
    gameLock?: KvmGameLockStatus;
    kvm?: KvmStatus;
    error?: string;
  }>("/api/kvm/cursor-lock", {
    method: "POST",
    body: { mode, ...(target ? { target } : {}) },
  });
  return data;
}

export async function postWakeWindows() {
  const { data } = await deckFetch<{
    ok: boolean;
    via?: string;
    output?: string;
    error?: string;
  }>("/api/windows/wake", { method: "POST" });
  return {
    ...data,
    ok: Boolean(data?.ok),
    via: data?.via ?? (data?.ok ? "wol" : "error"),
  };
}

export async function postUsbRoute(target: "mac" | "windows", returnToInput?: number) {
  const { data } = await deckFetch<{
    ok: boolean;
    target?: "mac" | "windows";
    bouncedVia?: string;
    finalInputHex?: string;
    hubAttachedToMac?: boolean;
    moved?: boolean;
    reason?: string;
    usbHub?: UsbHubStatus;
    error?: string;
  }>("/api/usb-route", {
    method: "POST",
    body: {
      target,
      ...(returnToInput !== undefined ? { returnToInput } : {}),
    },
  });
  return {
    ...data,
    ok: Boolean(data?.ok),
    moved: Boolean(data?.moved),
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

export async function postScan(opts?: { serviceIndex?: number | null }) {
  const qs =
    typeof opts?.serviceIndex === "number" ? `?service=${opts.serviceIndex}` : "";
  const { data } = await deckFetch<{
    ok: boolean;
    values?: Record<string, { current: number; max: number }>;
    results?: Array<Record<string, unknown>>;
    error?: string;
  }>(`/api/scan${qs}`, { method: "POST" });
  return data;
}

export async function fetchCapabilities(
  refresh = false,
  opts?: { serviceIndex?: number | null }
) {
  const qs = new URLSearchParams();
  if (refresh) qs.set("refresh", "1");
  if (typeof opts?.serviceIndex === "number") qs.set("service", String(opts.serviceIndex));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  const { data } = await deckFetch<{
    ok: boolean;
    capabilities?: string;
    cached?: boolean;
    error?: string;
  }>(`/api/capabilities${suffix}`);
  return data;
}
export const getCapabilities = fetchCapabilities;
