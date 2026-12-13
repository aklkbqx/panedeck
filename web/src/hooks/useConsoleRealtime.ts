import { useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { toast } from "sonner";
import type { MessageKey, TranslationVars } from "../i18n";
import {
  subscribeRealtime,
  type AudioStatus,
  type DisplaySummary,
  type HostRuntimeStatus,
  type HostWakeProgressEvent,
  type KvmStatus,
  type LogEntry,
  type ModeInputDiagnostics,
  type ModeSyncState,
  type MonitorStatePayload,
  type RealtimeHandle,
  type RealtimeStatus,
  type RealtimeTransport,
  type UsbHubStatus,
} from "../lib/api";
import { emitRemoteRealtimeEvent } from "../state/remote-telemetry-store";
import { normalizeVcpKey, shouldApplyVcpConfirmedEvent, type VcpStore } from "../state/vcp-store";

export { shouldApplyVcpConfirmedEvent };

export interface ActiveSyncToast {
  syncId: number;
  toastId: string | number;
  mode: "mac" | "split" | "windows";
}

export interface ConsoleRealtimeBindings {
  authState: "checking" | "locked" | "unlocked";
  selectedServiceRef: MutableRefObject<number | null>;
  activeServiceRef?: MutableRefObject<number | null>;
  busyActionRef: MutableRefObject<string | null>;
  tRef: MutableRefObject<(key: MessageKey, vars?: TranslationVars) => string>;
  hasStateRef: MutableRefObject<boolean>;
  snapshotSeqRef?: MutableRefObject<number>;
  latestSyncIdRef: MutableRefObject<number>;
  completedSyncIdsRef: MutableRefObject<Set<number>>;
  activeSyncToastRef: MutableRefObject<ActiveSyncToast | null>;
  sliderTimers: MutableRefObject<Map<string, ReturnType<typeof setTimeout>>>;
  pendingVcpsRef: MutableRefObject<Record<string, boolean>>;
  vcpStore?: VcpStore;
  setState: Dispatch<SetStateAction<MonitorStatePayload | null>>;
  setLoadError: Dispatch<SetStateAction<boolean>>;
  setProgressPhase: Dispatch<SetStateAction<string | null>>;
  setSyncState: Dispatch<SetStateAction<ModeSyncState | null>>;
  setWinDiagnostic: Dispatch<SetStateAction<ModeInputDiagnostics | null>>;
  setLatestLogEntry: Dispatch<SetStateAction<LogEntry | null>>;
  setLiveBrightness: Dispatch<SetStateAction<number>>;
  setLiveContrast: Dispatch<SetStateAction<number>>;
  setLiveVolume: Dispatch<SetStateAction<number>>;
  scheduleQuietRefresh: (delayMs?: number) => void;
  onSessionRevoked?: (reason?: string) => void;
}

function applySnapshotWithSliderGuard(
  nextState: MonitorStatePayload,
  b: ConsoleRealtimeBindings
) {
  if (
    b.selectedServiceRef.current !== null &&
    typeof nextState.selectedServiceIndex === "number" &&
    nextState.selectedServiceIndex !== b.selectedServiceRef.current
  ) {
    return;
  }

  b.hasStateRef.current = true;
  if (b.snapshotSeqRef) b.snapshotSeqRef.current += 1;
  b.setLoadError(false);
  b.setState(nextState);

  if (nextState.syncState) {
    if (
      nextState.syncState.syncId >= b.latestSyncIdRef.current &&
      !b.completedSyncIdsRef.current.has(nextState.syncState.syncId)
    ) {
      b.latestSyncIdRef.current = nextState.syncState.syncId;
      b.setSyncState(nextState.syncState.active ? nextState.syncState : null);
    } else if (!nextState.syncState.active && nextState.syncState.syncId >= b.latestSyncIdRef.current) {
      b.setSyncState(null);
    }
  }

  if (b.vcpStore) {
    b.vcpStore.syncFromState(nextState);
    return;
  }

  const isEditing = (vcp: "0x10" | "0x12" | "0x62") =>
    b.sliderTimers.current.has(vcp) || Boolean(b.pendingVcpsRef.current[vcp]);

  const bright = nextState.ddc?.values?.["0x10"]?.current;
  const contrast = nextState.ddc?.values?.["0x12"]?.current;
  const vol = nextState.ddc?.values?.["0x62"]?.current;
  if (typeof bright === "number" && !isEditing("0x10")) b.setLiveBrightness(bright);
  if (typeof contrast === "number" && !isEditing("0x12")) b.setLiveContrast(contrast);
  if (typeof vol === "number" && !isEditing("0x62")) b.setLiveVolume(vol);
}

export function handleVcpConfirmedEvent(payload: Record<string, unknown>, b: ConsoleRealtimeBindings) {
  const rawCode = String(payload.code ?? "").trim();
  const val = typeof payload.value === "number" ? payload.value : null;
  if (!rawCode || val === null) return;

  if (
    !shouldApplyVcpConfirmedEvent(
      payload.serviceIndex,
      b.selectedServiceRef.current,
      b.activeServiceRef?.current
    )
  ) {
    return;
  }

  const normCode = normalizeVcpKey(rawCode);
  const isEditing =
    b.sliderTimers.current.has(normCode) ||
    Boolean(b.pendingVcpsRef.current[normCode]) ||
    Boolean(b.vcpStore?.hasActiveTimer(normCode)) ||
    Boolean(b.vcpStore?.isPending(normCode));

  if (b.vcpStore) {
    b.vcpStore.applyConfirmedVcp(normCode, val);
  } else if (!isEditing) {
    if (normCode === "0x10") b.setLiveBrightness(val);
    else if (normCode === "0x12") b.setLiveContrast(val);
    else if (normCode === "0x62") b.setLiveVolume(val);
  }

  // Patch state.ddc.values[code].current in-place so PrecisionFader's green confirmed tick updates immediately.
  b.setState((prev) => {
    if (!prev?.ddc) return prev;
    const existingValues = prev.ddc.values ?? {};
    const existing = existingValues[normCode];
    if (existing && existing.current === val) return prev;
    const numericCode = Number.parseInt(normCode, 16);
    return {
      ...prev,
      ddc: {
        ...prev.ddc,
        values: {
          ...existingValues,
          [normCode]: {
            code: existing?.code ?? (Number.isFinite(numericCode) ? numericCode : 0),
            current: val,
            max: existing?.max ?? 100,
            type: existing?.type ?? 0,
          },
        },
      },
    };
  });
}

function handleSyncStatusEvent(payload: Record<string, unknown>, b: ConsoleRealtimeBindings) {
  const nextSync = payload.syncState as ModeSyncState;
  if (nextSync.syncId < b.latestSyncIdRef.current) return;
  b.latestSyncIdRef.current = nextSync.syncId;
  if (!nextSync.active) {
    b.completedSyncIdsRef.current.add(nextSync.syncId);
    if (b.completedSyncIdsRef.current.size > 32) {
      const oldest = b.completedSyncIdsRef.current.values().next().value;
      if (oldest !== undefined) b.completedSyncIdsRef.current.delete(oldest);
    }
  }
  b.setSyncState(nextSync.active ? nextSync : null);

  const nextKvm = payload.kvm as KvmStatus | undefined;
  const nextAudio = payload.audio as AudioStatus | undefined;
  const nextUsb = payload.usbHub as UsbHubStatus | undefined;
  const nextDisplay = payload.display as DisplaySummary | undefined;
  if (nextKvm || nextAudio || nextUsb || nextDisplay) {
    b.setState((prev) =>
      prev
        ? {
            ...prev,
            kvm: nextKvm ?? prev.kvm,
            audio: nextAudio ?? prev.audio,
            usbHub: nextUsb ?? prev.usbHub,
            display: nextDisplay ?? prev.display,
          }
        : prev
    );
  }

  const diag = payload.inputDiagnostics as ModeInputDiagnostics | undefined;
  if (!nextSync.active && nextSync.mode === "windows" && diag) {
    b.setWinDiagnostic(diag.usbMoved ? null : diag);
  }

  if (!nextSync.active && b.activeSyncToastRef.current?.syncId === nextSync.syncId) {
    const tracked = b.activeSyncToastRef.current;
    b.activeSyncToastRef.current = null;
    const tr = b.tRef.current;
    const p1Ms = typeof payload.phase1DisplayMs === "number" ? payload.phase1DisplayMs : null;
    const p2Ms = typeof payload.phase2SyncMs === "number" ? payload.phase2SyncMs : null;
    const totalText =
      p1Ms !== null && p2Ms !== null ? ` (${((p1Ms + p2Ms) / 1000).toFixed(1)}s)` : "";

    if (tracked.mode === "windows" && diag && !diag.usbMoved) {
      toast.warning(
        tr("appToast.syncWinUsbStuck", {
          fallback: diag.deskflowFallbackActive ? tr("appToast.deskflowFallbackSuffix") : "",
        }),
        { id: tracked.toastId, duration: 6000 }
      );
    } else if (tracked.mode === "split") {
      const dfRunning = Boolean(payload.deskflowRunning);
      toast.success(
        tr("appToast.splitSynced", {
          total: totalText,
          dfOff: dfRunning ? "" : tr("appToast.deskflowOffSuffix"),
        }),
        { id: tracked.toastId }
      );
    } else if (tracked.mode === "windows") {
      toast.success(tr("appToast.winUsbReady", { total: totalText }), { id: tracked.toastId });
    } else {
      toast.success(tr("appToast.primarySynced", { total: totalText }), { id: tracked.toastId });
    }
  }
}

function handleHostWakeProgressEvent(
  payload: Record<string, unknown>,
  b: ConsoleRealtimeBindings
) {
  const ev = payload as Partial<HostWakeProgressEvent>;
  if (!ev.hostId || !ev.stage) return;
  const hostId = ev.hostId;
  const stage = ev.stage;

  b.setState((prev) => {
    if (!prev) return prev;
    const prevMap = prev.hostsStatus ?? {};
    const existing = prevMap[hostId];
    const hostCfg = prev.config.hosts.find((h) => h.id === hostId);
    const nextPower =
      stage === "agent_ready" || stage === "remote_ready"
        ? "online"
        : stage === "sending_magic" || stage === "probing_network"
          ? "waking"
          : existing?.powerState === "waking"
            ? "offline"
            : (existing?.powerState ?? "offline");

    const updated: HostRuntimeStatus = existing
      ? {
          ...existing,
          powerState: nextPower,
          wakeStage: stage,
          wakeId: ev.wakeId ?? existing.wakeId,
          wakeAttempt: ev.attempt ?? existing.wakeAttempt,
          wakeMaxAttempts: ev.maxAttempts ?? existing.wakeMaxAttempts,
          wakeElapsedMs: ev.elapsedMs ?? existing.wakeElapsedMs,
          wakeVia: ev.via ?? existing.wakeVia,
          wakeError: stage === "failed" ? (ev.error ?? existing.wakeError) : undefined,
          wakeRecoveryHint:
            stage === "failed" ? (ev.recoveryHint ?? existing.wakeRecoveryHint) : undefined,
          agentReachable:
            stage === "agent_ready" || stage === "remote_ready"
              ? true
              : existing.agentReachable,
          remoteReady: stage === "remote_ready" ? true : existing.remoteReady,
          checkedAt: new Date().toISOString(),
        }
      : {
          hostId,
          powerState: nextPower,
          wakeStage: stage,
          wakeId: ev.wakeId,
          wakeAttempt: ev.attempt,
          wakeMaxAttempts: ev.maxAttempts,
          wakeElapsedMs: ev.elapsedMs,
          wakeVia: ev.via,
          wakeError: stage === "failed" ? ev.error : undefined,
          wakeRecoveryHint: stage === "failed" ? ev.recoveryHint : undefined,
          networkReachable: stage === "agent_ready" || stage === "remote_ready",
          agentReachable: stage === "agent_ready" || stage === "remote_ready",
          remoteReady: stage === "remote_ready",
          remoteProvider: hostCfg?.remote?.provider ?? prev.config.modules.remoteProvider ?? "none",
          capabilities: hostCfg?.powerCapabilities ?? [],
          checkedAt: new Date().toISOString(),
        };

    return {
      ...prev,
      hostsStatus: {
        ...prevMap,
        [hostId]: updated,
      },
    };
  });

  emitRemoteRealtimeEvent("host_wake_progress", payload);
}

function handleHostStatusChangedEvent(
  payload: Record<string, unknown>,
  b: ConsoleRealtimeBindings
) {
  const hostId = typeof payload.hostId === "string" ? payload.hostId : null;
  const status = payload.status as HostRuntimeStatus | undefined;
  if (hostId && status && typeof status === "object") {
    b.setState((prev) =>
      prev
        ? {
            ...prev,
            hostsStatus: {
              ...prev.hostsStatus,
              [hostId]: status,
            },
          }
        : prev
    );
  }
  emitRemoteRealtimeEvent("host_status_changed", payload);
}

function dispatchRealtimeEvent(
  eventType: string,
  payload: Record<string, unknown>,
  transportRef: MutableRefObject<RealtimeTransport>,
  b: ConsoleRealtimeBindings
) {
  if (eventType === "session_revoked") {
    b.onSessionRevoked?.(typeof payload.reason === "string" ? payload.reason : undefined);
    return;
  }
  if (eventType === "host_wake_progress") {
    handleHostWakeProgressEvent(payload, b);
    return;
  }
  if (eventType === "host_status_changed") {
    handleHostStatusChangedEvent(payload, b);
    return;
  }
  if (eventType === "remote_sessions_changed") {
    emitRemoteRealtimeEvent("remote_sessions_changed", payload);
    return;
  }
  if (eventType === "state_snapshot" && payload.state && typeof payload.state === "object") {
    applySnapshotWithSliderGuard(payload.state as MonitorStatePayload, b);
    return;
  }
  if (eventType === "vcp_confirmed") {
    handleVcpConfirmedEvent(payload, b);
    return;
  }
  if (eventType === "action_progress") {
    const curBusy = b.busyActionRef.current;
    const evAction = typeof payload.action === "string" ? payload.action : null;
    if (curBusy && typeof payload.phase === "string" && (!evAction || evAction === curBusy)) {
      b.setProgressPhase(payload.phase);
    }
    return;
  }
  if (eventType === "sync_status" && payload.syncState) {
    handleSyncStatusEvent(payload, b);
    return;
  }
  if (eventType === "mode_diagnostics" && payload.diagnostics) {
    const evSyncId = typeof payload.syncId === "number" ? payload.syncId : 0;
    if (evSyncId && evSyncId < b.latestSyncIdRef.current) return;
    const diag = payload.diagnostics as ModeInputDiagnostics;
    if (payload.mode === "windows") b.setWinDiagnostic(diag.usbMoved ? null : diag);
    return;
  }
  if (eventType === "log_entry" && payload.entry) {
    b.setLatestLogEntry(payload.entry as LogEntry);
    return;
  }
  if (eventType === "kvm_changed" && payload.kvm) {
    b.setState((prev) => (prev ? { ...prev, kvm: payload.kvm as KvmStatus } : prev));
    return;
  }
  if (eventType === "audio_changed" && payload.audio) {
    b.setState((prev) => (prev ? { ...prev, audio: payload.audio as AudioStatus } : prev));
    return;
  }
  if (eventType === "state_changed" && transportRef.current !== "ws") {
    b.scheduleQuietRefresh(350);
  }
}

export function useConsoleRealtime(bindings: ConsoleRealtimeBindings) {
  const [realtimeStatus, setRealtimeStatus] = useState<RealtimeStatus>("connecting");
  const [realtimeTransport, setRealtimeTransport] = useState<RealtimeTransport>("ws");
  const transportRef = useRef<RealtimeTransport>("ws");
  const realtimeRef = useRef<RealtimeHandle | null>(null);
  const bindingsRef = useRef(bindings);

  useEffect(() => {
    bindingsRef.current = bindings;
  }, [bindings]);

  useEffect(() => {
    if (bindings.authState !== "unlocked") {
      realtimeRef.current?.close();
      realtimeRef.current = null;
      return;
    }
    const handle = subscribeRealtime({
      serviceIndex: bindingsRef.current.selectedServiceRef.current,
      onStatusChange: (status, transport) => {
        transportRef.current = transport;
        setRealtimeStatus(status);
        setRealtimeTransport(transport);
      },
      onEvent: (eventType, payload) => {
        dispatchRealtimeEvent(eventType, payload, transportRef, bindingsRef.current);
      },
    });
    realtimeRef.current = handle;
    return () => {
      handle.close();
      if (realtimeRef.current === handle) realtimeRef.current = null;
    };
  }, [bindings.authState]);

  return { realtimeStatus, realtimeTransport, realtimeRef };
}
