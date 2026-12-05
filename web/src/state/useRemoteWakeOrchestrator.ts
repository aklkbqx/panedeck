import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { HostRuntimeStatus, WakeStage } from "../lib/api";
import { computeWakeClientTimeoutMs, deleteHostWake, postHostWake } from "../lib/api-remote";
import type { RemoteLifecycleStatus, WakeProgressInfo } from "./remote-context-types";
import { subscribeRemoteRealtimeEvent } from "./remote-telemetry-store";

interface UseRemoteWakeOrchestratorOptions {
  setActiveHostId: (hostId: string | null) => void;
  setStatus: (next: RemoteLifecycleStatus | ((cur: RemoteLifecycleStatus) => RemoteLifecycleStatus)) => void;
  setErrorMessage: (err: string | null) => void;
  unlockAudio: () => void;
  connectHost: (hostId: string, opts?: { touchpadOnly?: boolean; takeover?: boolean }) => Promise<boolean>;
  getHostWakeTimeoutMs?: (hostId: string) => number | undefined;
  getConnectSeq?: () => number;
  isSessionActive?: () => boolean;
  onBeforeAutoConnect?: () => Promise<number | void>;
}

export interface WakeHostTransitionDeps {
  bumpHostGen: (hostId: string) => number;
  clearWakeTimer: (hostId: string) => void;
  isStale: (hostId: string, gen: number, epoch: number) => boolean;
  getEpoch: () => number;
  setAutoConnectEntry: (
    hostId: string,
    entry: { auto: boolean; touchpadOnly?: boolean } | null
  ) => void;
  getAutoConnectEntry: (hostId: string) => { auto: boolean; touchpadOnly?: boolean } | undefined;
  setWakeProgressByHost: Dispatch<SetStateAction<Record<string, WakeProgressInfo>>>;
  scheduleWakeClear: (hostId: string, delayMs?: number) => void;
  setActiveHostId: (hostId: string | null) => void;
  setStatus: (next: RemoteLifecycleStatus | ((cur: RemoteLifecycleStatus) => RemoteLifecycleStatus)) => void;
  setErrorMessage: (err: string | null) => void;
  unlockAudio: () => void;
  connectHost: (hostId: string, opts?: { touchpadOnly?: boolean; takeover?: boolean }) => Promise<boolean>;
  getHostWakeTimeoutMs?: (hostId: string) => number | undefined;
  getConnectSeq?: () => number;
  isSessionActive?: () => boolean;
  onBeforeAutoConnect?: () => Promise<number | void>;
  dispatchWake?: typeof postHostWake;
  cancelBackendWake?: typeof deleteHostWake;
}

/**
 * Executes a single Wake-on-LAN transition while isolating active remote sessions from
 * state clobbering (`Wake Only` preserves active sessions; `Wake & Remote` tears down
 * any prior session first via `onBeforeAutoConnect` and aborts cleanly if superseded).
 */
export async function executeWakeHostTransition(
  deps: WakeHostTransitionDeps,
  hostId: string,
  opts?: { autoConnectRemote?: boolean; touchpadOnly?: boolean }
): Promise<boolean> {
  const autoConnect = Boolean(opts?.autoConnectRemote);
  if (autoConnect) deps.unlockAudio();
  deps.clearWakeTimer(hostId);
  const gen = deps.bumpHostGen(hostId);
  const epoch = deps.getEpoch();
  const isStale = () => deps.isStale(hostId, gen, epoch);

  let wakeSeq = deps.getConnectSeq?.();
  if (autoConnect && deps.onBeforeAutoConnect) {
    const preparedSeq = await deps.onBeforeAutoConnect();
    if (typeof preparedSeq === "number") wakeSeq = preparedSeq;
    if (isStale() || deps.isSessionActive?.()) return false;
    if (wakeSeq !== undefined && deps.getConnectSeq?.() !== wakeSeq) return false;
  }

  const canOwnLifecycle = () =>
    !deps.isSessionActive?.() && (wakeSeq === undefined || deps.getConnectSeq?.() === wakeSeq);

  deps.setAutoConnectEntry(hostId, { auto: autoConnect, touchpadOnly: opts?.touchpadOnly });
  if (canOwnLifecycle()) {
    deps.setActiveHostId(hostId);
    deps.setErrorMessage(null);
    if (autoConnect) deps.setStatus("waking");
  }

  const startedAt = Date.now();
  deps.setWakeProgressByHost((prev) => ({
    ...prev,
    [hostId]: {
      hostId,
      stage: "sending_magic",
      elapsedMs: 0,
      startedAt,
      attempt: 1,
      maxAttempts: 30,
      autoConnectRemote: autoConnect,
      touchpadOnly: opts?.touchpadOnly,
    },
  }));

  const hostWakeTimeoutMs = deps.getHostWakeTimeoutMs?.(hostId);
  const clientTimeoutMs = computeWakeClientTimeoutMs(hostWakeTimeoutMs);
  const wakeFn = deps.dispatchWake ?? postHostWake;
  const res = await wakeFn(hostId, {
    wait: true,
    awaitRemote: autoConnect,
    ...(typeof hostWakeTimeoutMs === "number" ? { timeoutMs: hostWakeTimeoutMs } : {}),
    clientTimeoutMs,
  });
  if (isStale()) return false;

  if (!res.ok) {
    if (res.timedOut) {
      const cancelFn = deps.cancelBackendWake ?? deleteHostWake;
      void cancelFn(hostId).catch(() => undefined);
    }
    if (res.error === "cancelled") return false;
    const recoveryHint = res.status?.wakeRecoveryHint ?? res.recoveryHint;
    deps.setWakeProgressByHost((prev) => ({
      ...prev,
      [hostId]: {
        ...(prev[hostId] ?? {
          hostId,
          elapsedMs: Date.now() - startedAt,
          startedAt,
          attempt: 1,
          maxAttempts: 30,
          autoConnectRemote: autoConnect,
        }),
        wakeId: res.wakeId ?? prev[hostId]?.wakeId,
        stage: "failed",
        error: res.error ?? "wol_no_response",
        recoveryHint,
      },
    }));
    if (autoConnect && canOwnLifecycle()) {
      deps.setStatus((cur) => (cur === "waking" ? "error" : cur));
      deps.setErrorMessage(res.error ?? "wol_no_response");
    }
    return false;
  }

  deps.setWakeProgressByHost((prev) => ({
    ...prev,
    [hostId]: {
      ...(prev[hostId] ?? {
        hostId,
        elapsedMs: Date.now() - startedAt,
        startedAt,
        attempt: 1,
        maxAttempts: 30,
        autoConnectRemote: autoConnect,
      }),
      wakeId: res.wakeId ?? prev[hostId]?.wakeId,
      stage: res.status?.wakeStage ?? "remote_ready",
      via: res.via ?? prev[hostId]?.via,
    },
  }));

  if (autoConnect && deps.getAutoConnectEntry(hostId)?.auto) {
    deps.setAutoConnectEntry(hostId, null);
    deps.setWakeProgressByHost((prev) => {
      const next = { ...prev };
      delete next[hostId];
      return next;
    });
    if (!canOwnLifecycle()) return false;
    return deps.connectHost(hostId, { touchpadOnly: opts?.touchpadOnly });
  }
  deps.scheduleWakeClear(hostId, 1500);
  return true;
}

/**
 * Orchestrates Wake-on-LAN Magic Packet dispatch, 5-step WS `host_wake_progress`
 * updates, automatic Remote connection upon `remote_ready`, and wake cancellation.
 */
export function useRemoteWakeOrchestrator({
  setActiveHostId,
  setStatus,
  setErrorMessage,
  unlockAudio,
  connectHost,
  getHostWakeTimeoutMs,
  getConnectSeq,
  isSessionActive,
  onBeforeAutoConnect,
}: UseRemoteWakeOrchestratorOptions) {
  const [wakeProgressByHost, setWakeProgressByHost] = useState<Record<string, WakeProgressInfo>>({});
  const wakeAutoConnectRef = useRef<Record<string, { auto: boolean; touchpadOnly?: boolean }>>({});
  const wakeClearTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const wakeGenByHostRef = useRef<Map<string, number>>(new Map());
  const wakeClearEpochRef = useRef(0);

  const bumpHostGen = useCallback((hostId: string): number => {
    const next = (wakeGenByHostRef.current.get(hostId) ?? 0) + 1;
    wakeGenByHostRef.current.set(hostId, next);
    return next;
  }, []);

  const clearWakeTimer = useCallback((hostId: string) => {
    const tmr = wakeClearTimersRef.current.get(hostId);
    if (tmr) {
      clearTimeout(tmr);
      wakeClearTimersRef.current.delete(hostId);
    }
  }, []);

  const scheduleWakeClear = useCallback(
    (hostId: string, delayMs = 1500) => {
      clearWakeTimer(hostId);
      wakeClearTimersRef.current.set(
        hostId,
        setTimeout(() => {
          wakeClearTimersRef.current.delete(hostId);
          setWakeProgressByHost((prev) => {
            const cur = prev[hostId];
            if (!cur || cur.stage === "failed") return prev;
            const next = { ...prev };
            delete next[hostId];
            return next;
          });
        }, delayMs)
      );
    },
    [clearWakeTimer]
  );

  const wakeHost = useCallback(
    (hostId: string, opts?: { autoConnectRemote?: boolean; touchpadOnly?: boolean }): Promise<boolean> =>
      executeWakeHostTransition(
        {
          bumpHostGen,
          clearWakeTimer,
          isStale: (id, gen, epoch) =>
            wakeClearEpochRef.current !== epoch || wakeGenByHostRef.current.get(id) !== gen,
          getEpoch: () => wakeClearEpochRef.current,
          setAutoConnectEntry: (id, entry) => {
            if (entry) wakeAutoConnectRef.current[id] = entry;
            else delete wakeAutoConnectRef.current[id];
          },
          getAutoConnectEntry: (id) => wakeAutoConnectRef.current[id],
          setWakeProgressByHost,
          scheduleWakeClear,
          setActiveHostId,
          setStatus,
          setErrorMessage,
          unlockAudio,
          connectHost,
          getHostWakeTimeoutMs,
          getConnectSeq,
          isSessionActive,
          onBeforeAutoConnect,
        },
        hostId,
        opts
      ),
    [
      bumpHostGen,
      clearWakeTimer,
      connectHost,
      getConnectSeq,
      getHostWakeTimeoutMs,
      isSessionActive,
      onBeforeAutoConnect,
      scheduleWakeClear,
      setActiveHostId,
      setErrorMessage,
      setStatus,
      unlockAudio,
    ]
  );

  const startWakeOnly = useCallback(
    async (hostId: string) => {
      await wakeHost(hostId, { autoConnectRemote: false });
    },
    [wakeHost]
  );

  const cancelWake = useCallback(
    async (hostId: string) => {
      bumpHostGen(hostId);
      clearWakeTimer(hostId);
      delete wakeAutoConnectRef.current[hostId];
      setWakeProgressByHost((prev) => {
        const next = { ...prev };
        delete next[hostId];
        return next;
      });
      setStatus((cur) => (cur === "waking" ? "idle" : cur));
      await deleteHostWake(hostId).catch(() => undefined);
    },
    [bumpHostGen, clearWakeTimer, setStatus]
  );

  const clearAllWakes = useCallback(() => {
    wakeClearEpochRef.current += 1;
    for (const tmr of wakeClearTimersRef.current.values()) clearTimeout(tmr);
    wakeClearTimersRef.current.clear();
    wakeAutoConnectRef.current = {};
    setWakeProgressByHost((prev) => (Object.keys(prev).length === 0 ? prev : {}));
  }, []);

  useEffect(() => {
    const unsub = subscribeRemoteRealtimeEvent((eventType, payload) => {
      if (eventType === "host_wake_progress") {
        const hostId = String(payload.hostId ?? "");
        if (!hostId) return;
        const stage = (payload.stage as WakeStage) ?? "probing_network";
        const evWakeId = typeof payload.wakeId === "string" ? payload.wakeId : undefined;
        if (stage === "failed" && payload.error === "cancelled") {
          setWakeProgressByHost((prev) => {
            if (!prev[hostId]) return prev;
            const next = { ...prev };
            delete next[hostId];
            return next;
          });
          return;
        }
        setWakeProgressByHost((prev) => {
          const existing = prev[hostId];
          if (
            existing?.wakeId &&
            evWakeId &&
            existing.wakeId !== evWakeId &&
            stage !== "sending_magic"
          ) {
            return prev;
          }
          return {
            ...prev,
            [hostId]: {
              hostId,
              wakeId: evWakeId ?? existing?.wakeId,
              stage,
              elapsedMs: typeof payload.elapsedMs === "number" ? payload.elapsedMs : existing?.elapsedMs ?? 0,
              startedAt: existing?.startedAt ?? Date.now(),
              attempt: typeof payload.attempt === "number" ? payload.attempt : existing?.attempt ?? 1,
              maxAttempts: typeof payload.maxAttempts === "number" ? payload.maxAttempts : existing?.maxAttempts ?? 30,
              via: typeof payload.via === "string" ? payload.via : existing?.via,
              error: typeof payload.error === "string" ? payload.error : undefined,
              recoveryHint: typeof payload.recoveryHint === "string" ? payload.recoveryHint : undefined,
              autoConnectRemote: existing?.autoConnectRemote ?? Boolean(wakeAutoConnectRef.current[hostId]?.auto),
              touchpadOnly: existing?.touchpadOnly,
            },
          };
        });
      } else if (eventType === "host_status_changed") {
        const hostId = String(payload.hostId ?? "");
        const st = payload.status as HostRuntimeStatus | undefined;
        if (
          hostId &&
          st &&
          st.powerState === "online" &&
          (st.wakeStage === "remote_ready" || st.wakeStage === "agent_ready" || st.wakeStage === "idle")
        ) {
          clearWakeTimer(hostId);
          setWakeProgressByHost((prev) => {
            if (!prev[hostId] || prev[hostId].stage === "failed") return prev;
            const next = { ...prev };
            delete next[hostId];
            return next;
          });
        }
      }
    });
    return () => {
      unsub();
      for (const tmr of wakeClearTimersRef.current.values()) clearTimeout(tmr);
      wakeClearTimersRef.current.clear();
    };
  }, [clearWakeTimer]);

  return useMemo(
    () => ({ wakeProgressByHost, wakeHost, startWakeOnly, cancelWake, clearAllWakes }),
    [cancelWake, clearAllWakes, startWakeOnly, wakeHost, wakeProgressByHost]
  );
}
