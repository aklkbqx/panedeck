import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { useI18n } from "../i18n";
import type { HostRuntimeStatus, RemoteProvider } from "../lib/api";
import {
  deleteRemoteSession,
  postCreateRemoteSession,
  postHostPower,
  postKillAllRemoteSessions,
} from "../lib/api-remote";
import { isBrowserDemoMode } from "../lib/demo-transport";
import { DemoRemoteCanvasEngine } from "../lib/remote/demo-remote-canvas";
import type { RemoteDisplayInfo, RemoteWebRtcClient } from "../lib/remote/remote-webrtc-client";
import { useConsoleAuth } from "./ConsoleAuthContext";
import { useConsoleTelemetry } from "./ConsoleTelemetryContext";
import {
  DEFAULT_DISPLAY_INFO,
  DEFAULT_IDLE_TIMEOUT_SEC,
  IDLE_WARN_THRESHOLD_SEC,
  readStoredInputMode,
  readStoredNaturalScroll,
  writeLastRemoteHostId,
  writeStoredInputMode,
  writeStoredNaturalScroll,
  type ActiveRemoteSessionSummary,
  type ConsoleRemoteContextValue,
  type RemoteInputMode,
  type RemoteLifecycleStatus,
  type RemoteQualityProfile,
  type WakeProgressInfo,
} from "./remote-context-types";
import { createLiveRemoteClient, resolveRemoteErrorKey } from "./remote-live-client";
import { resetRemoteTelemetry, updateRemoteTelemetry } from "./remote-telemetry-store";
import { useRemoteAudioControl } from "./useRemoteAudioControl";
import { useRemoteInputBindings } from "./useRemoteInputBindings";
import { useRemoteWakeOrchestrator } from "./useRemoteWakeOrchestrator";

export type {
  ActiveRemoteSessionSummary,
  ConsoleRemoteContextValue,
  RemoteInputMode,
  RemoteLifecycleStatus,
  RemoteQualityProfile,
  WakeProgressInfo,
};

const ConsoleRemoteContext = createContext<ConsoleRemoteContextValue | null>(null);

export function ConsoleRemoteProvider({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const { authState } = useConsoleAuth();
  const { state, scheduleQuietRefresh } = useConsoleTelemetry();

  const [status, setStatus] = useState<RemoteLifecycleStatus>("idle");
  const [minimized, setMinimized] = useState(false);
  const [activeHostId, setActiveHostId] = useState<string | null>(null);
  const [activeProvider, setActiveProvider] = useState<RemoteProvider>("apollo-webrtc");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [idleWarningSecLeft, setIdleWarningSecLeft] = useState<number | null>(null);
  const [displayInfo, setDisplayInfo] = useState<RemoteDisplayInfo>(DEFAULT_DISPLAY_INFO);
  const [lockScreenDismissed, setLockScreenDismissed] = useState(false);
  const [inputMode, setInputModeRaw] = useState<RemoteInputMode>("trackpad");
  const [qualityProfile, setQualityProfileRaw] = useState<RemoteQualityProfile>("auto");
  const [touchpadSensitivity, setTouchpadSensitivity] = useState(1.15);
  const [naturalScroll, setNaturalScrollRaw] = useState(readStoredNaturalScroll);
  const [virtualDisplayEnabled, setVirtualDisplayEnabled] = useState(true);
  const [wssCanvasActive, setWssCanvasActive] = useState(false);
  const [canvasMountKey, setCanvasMountKey] = useState(0);

  const clientRef = useRef<RemoteWebRtcClient | null>(null);
  const demoEngineRef = useRef<DemoRemoteCanvasEngine | null>(null);
  const lastActivityTsRef = useRef(Date.now());
  const idleLimitSecRef = useRef(DEFAULT_IDLE_TIMEOUT_SEC);
  const sessionIdRef = useRef<string | null>(null);
  const activeHostIdRef = useRef<string | null>(null);
  const statusRef = useRef<RemoteLifecycleStatus>("idle");
  const connectSeqRef = useRef(0);

  useEffect(() => {
    sessionIdRef.current = sessionId;
    activeHostIdRef.current = activeHostId;
    statusRef.current = status;
  }, [activeHostId, sessionId, status]);

  const hosts = state?.config.hosts ?? [];
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  const activeHost = useMemo(() => hosts.find((h) => h.id === activeHostId) ?? null, [activeHostId, hosts]);
  const audio = useRemoteAudioControl(clientRef);
  const ioBindings = useRemoteInputBindings(clientRef, demoEngineRef, lastActivityTsRef);

  const teardownClient = useCallback(() => {
    clientRef.current?.close();
    clientRef.current = null;
    demoEngineRef.current?.detach();
    demoEngineRef.current = null;
    setWssCanvasActive(false);
    resetRemoteTelemetry();
  }, []);

  const setInputMode = useCallback((mode: RemoteInputMode) => {
    setInputModeRaw(mode);
    writeStoredInputMode(activeHostIdRef.current, mode);
  }, []);

  const setNaturalScroll = useCallback((next: boolean) => {
    setNaturalScrollRaw(next);
    writeStoredNaturalScroll(next);
  }, []);

  const setQualityProfile = useCallback((profile: RemoteQualityProfile) => {
    setQualityProfileRaw(profile);
    clientRef.current?.sendQualityHint(profile);
  }, []);

  const resetIdleTimer = useCallback(() => {
    lastActivityTsRef.current = Date.now();
    setIdleWarningSecLeft(null);
  }, []);

  const keepSessionAlive = useCallback(() => {
    resetIdleTimer();
    ioBindings.sendActivityKeepalive();
  }, [ioBindings, resetIdleTimer]);

  const setStatusAndRef = useCallback(
    (next: RemoteLifecycleStatus | ((cur: RemoteLifecycleStatus) => RemoteLifecycleStatus)) => {
      if (typeof next === "function") {
        setStatus((cur) => {
          const resolved = next(cur);
          statusRef.current = resolved;
          return resolved;
        });
      } else {
        statusRef.current = next;
        setStatus(next);
      }
    },
    []
  );

  const setActiveHostIdAndRef = useCallback((hostId: string | null) => {
    activeHostIdRef.current = hostId;
    setActiveHostId(hostId);
  }, []);

  const setSessionIdAndRef = useCallback((sid: string | null) => {
    sessionIdRef.current = sid;
    setSessionId(sid);
  }, []);

  const resetLocalSessionState = useCallback(
    (nextStatus: RemoteLifecycleStatus = "idle") => {
      const prevSid = sessionIdRef.current;
      const prevHostId = activeHostIdRef.current;
      setSessionIdAndRef(null);
      setStatusAndRef(nextStatus);
      teardownClient();
      setMinimized(false);
      setIdleWarningSecLeft(null);
      setLockScreenDismissed(false);
      return { prevSid, prevHostId };
    },
    [setSessionIdAndRef, setStatusAndRef, teardownClient]
  );

  const disconnect = useCallback(
    async (opts?: { lockHost?: boolean; sleepHost?: boolean }) => {
      connectSeqRef.current += 1;
      const { prevSid: curSid, prevHostId: curHost } = resetLocalSessionState("idle");
      setErrorMessage(null);
      if (curSid) void deleteRemoteSession(curSid).catch(() => undefined);
      if (curHost && (opts?.lockHost || opts?.sleepHost)) {
        const action = opts.lockHost ? "lock" : "sleep";
        const powerRes = await postHostPower(curHost, action);
        if (!powerRes.ok) {
          toast.error(
            t("remote.errDisconnectPowerFailed", { error: powerRes.error ?? "power_failed" })
          );
        }
      }
      scheduleQuietRefresh(300);
    },
    [resetLocalSessionState, scheduleQuietRefresh, t]
  );

  const connectHost = useCallback(
    async (hostId: string, opts?: { touchpadOnly?: boolean; takeover?: boolean }): Promise<boolean> => {
      const reqSeq = ++connectSeqRef.current;
      const prevSid = sessionIdRef.current;
      const prevHostId = activeHostIdRef.current;
      setSessionIdAndRef(null);

      audio.unlockAudio();
      writeLastRemoteHostId(hostId);
      const targetHost = hosts.find((h) => h.id === hostId);
      const chosenProvider: RemoteProvider = opts?.touchpadOnly
        ? "touchpad-only"
        : targetHost?.remote?.provider && targetHost.remote.provider !== "none"
          ? targetHost.remote.provider
          : state?.config.modules?.remoteProvider ?? "apollo-webrtc";

      teardownClient();
      setActiveHostIdAndRef(hostId);
      setInputModeRaw(readStoredInputMode(hostId));
      setVirtualDisplayEnabled(chosenProvider === "apollo-webrtc" ? targetHost?.remote?.virtualDisplay !== false : false);
      setMinimized(false);
      setErrorMessage(null);
      setLockScreenDismissed(false);
      setStatusAndRef("connecting");
      setActiveProvider(chosenProvider);
      resetIdleTimer();

      if (prevSid) {
        await deleteRemoteSession(prevSid).catch(() => undefined);
        if (reqSeq !== connectSeqRef.current) return false;
      }

      const takeover = opts?.takeover ?? (Boolean(prevSid) && prevHostId === hostId);
      const res = await postCreateRemoteSession({
        hostId,
        provider: chosenProvider,
        touchpadOnly: opts?.touchpadOnly,
        ...(takeover ? { takeover: true } : {}),
      });

      if (reqSeq !== connectSeqRef.current) {
        if (res.ok && res.sessionId) {
          void deleteRemoteSession(res.sessionId).catch(() => undefined);
        }
        return false;
      }

      if (!res.ok) {
        const errCode = res.error ?? "session_create_failed";
        setStatusAndRef("error");
        setErrorMessage(errCode);
        toast.error(t(resolveRemoteErrorKey(errCode)));
        return false;
      }

      if (isBrowserDemoMode()) {
        setSessionIdAndRef(res.sessionId ?? `demo-remote-${Date.now()}`);
        if (chosenProvider === "touchpad-only") {
          updateRemoteTelemetry({
            rttMs: 4, fps: 0, codec: "HID (Demo)", transport: "demo",
            iceState: "connected", resolution: "Touchpad", rendererBackend: "demo",
          });
        } else {
          const engine = new DemoRemoteCanvasEngine({
            hostLabel: targetHost?.label ?? hostId,
            virtualDisplay: chosenProvider === "apollo-webrtc" && targetHost?.remote?.virtualDisplay !== false,
            onTelemetry: updateRemoteTelemetry,
            onDisplayInfo: setDisplayInfo,
          });
          demoEngineRef.current = engine;
          setDisplayInfo(engine.getDisplayInfo());
        }
        setStatusAndRef("connected");
        return true;
      }

      if (!res.sessionId || !res.ticket) {
        const errCode = res.error ?? "session_create_failed";
        setStatusAndRef("error");
        setErrorMessage(errCode);
        toast.error(t("remote.errGeneric"));
        return false;
      }

      setSessionIdAndRef(res.sessionId);
      idleLimitSecRef.current = res.idleTimeoutSec ?? DEFAULT_IDLE_TIMEOUT_SEC;
      clientRef.current = createLiveRemoteClient(res, chosenProvider, {
        audioMuted: audio.audioMuted,
        setStatus: setStatusAndRef,
        setErrorMessage,
        setDisplayInfo,
        setSessionId: setSessionIdAndRef,
        setMinimized,
        setWssCanvasActive,
        bumpCanvasKey: () => setCanvasMountKey((k) => k + 1),
        onIdleWarning: (sec) => {
          const clamped = Math.max(1, Math.round(sec));
          setIdleWarningSecLeft(clamped);
          lastActivityTsRef.current = Date.now() - Math.max(0, (idleLimitSecRef.current - clamped) * 1000);
        },
        t,
      });
      clientRef.current.connect();
      return true;
    },
    [
      audio,
      hosts,
      resetIdleTimer,
      setActiveHostIdAndRef,
      setSessionIdAndRef,
      setStatusAndRef,
      state?.config.modules?.remoteProvider,
      t,
      teardownClient,
    ]
  );

  const prepareForAutoConnectWake = useCallback(async (): Promise<number> => {
    const wakeSeq = ++connectSeqRef.current;
    const { prevSid } = resetLocalSessionState("idle");
    if (prevSid) {
      await deleteRemoteSession(prevSid).catch(() => undefined);
    }
    return wakeSeq;
  }, [resetLocalSessionState]);

  const wake = useRemoteWakeOrchestrator({
    setActiveHostId: setActiveHostIdAndRef,
    setStatus: setStatusAndRef,
    setErrorMessage,
    unlockAudio: audio.unlockAudio,
    connectHost,
    getHostWakeTimeoutMs: useCallback((id: string) => hostsRef.current.find((h) => h.id === id)?.wakeTimeoutMs, []),
    getConnectSeq: useCallback(() => connectSeqRef.current, []),
    isSessionActive: useCallback(
      () =>
        statusRef.current === "connecting" ||
        statusRef.current === "connected" ||
        statusRef.current === "reconnecting",
      []
    ),
    onBeforeAutoConnect: prepareForAutoConnectWake,
  });

  const startRemoteSession = useCallback(
    async (hostId: string, opts?: { wakeFirst?: boolean; touchpadOnly?: boolean; takeover?: boolean }) => {
      const runtime: HostRuntimeStatus | undefined = state?.hostsStatus?.[hostId];
      const needsWake = opts?.wakeFirst || (runtime && (runtime.powerState === "offline" || runtime.powerState === "sleeping"));
      if (needsWake) await wake.wakeHost(hostId, { autoConnectRemote: true, touchpadOnly: opts?.touchpadOnly });
      else await connectHost(hostId, { touchpadOnly: opts?.touchpadOnly, takeover: opts?.takeover });
    },
    [connectHost, state?.hostsStatus, wake]
  );

  const killAllSessions = useCallback(async (): Promise<boolean> => {
    connectSeqRef.current += 1;
    resetLocalSessionState("idle");
    const res = await postKillAllRemoteSessions();
    if (res.ok) {
      toast.info(t("remote.killAll"));
    } else {
      toast.error(t("remote.errKillAllFailed", { error: res.error ?? "request_failed" }));
    }
    scheduleQuietRefresh(250);
    return Boolean(res.ok);
  }, [resetLocalSessionState, scheduleQuietRefresh, t]);

  const { clearAllWakes } = wake;
  useEffect(() => {
    if (authState === "locked") {
      connectSeqRef.current += 1;
      resetLocalSessionState("idle");
      clearAllWakes();
    }
  }, [authState, clearAllWakes, resetLocalSessionState]);

  useEffect(() => {
    if (status !== "connected") { setIdleWarningSecLeft(null); return; }
    const id = setInterval(() => {
      const remaining = idleLimitSecRef.current - Math.floor((Date.now() - lastActivityTsRef.current) / 1000);
      if (remaining <= 0) void disconnect();
      else if (remaining <= IDLE_WARN_THRESHOLD_SEC) setIdleWarningSecLeft(remaining);
      else setIdleWarningSecLeft(null);
    }, 1000);
    return () => clearInterval(id);
  }, [disconnect, status]);

  useEffect(() => teardownClient, [teardownClient]);

  const hasActiveSession = status === "connecting" || status === "connected" || status === "reconnecting";
  const isFullscreenActive = (status === "connected" || status === "reconnecting") && !minimized;
  const anyHostWaking =
    status === "waking" ||
    Object.values(wake.wakeProgressByHost).some(
      (w) => w.stage !== "idle" && w.stage !== "failed" && w.stage !== "remote_ready"
    );

  const activeSession = useMemo<ActiveRemoteSessionSummary | null>(() => {
    if (!activeHostId || status === "idle") return null;
    return {
      sessionId, hostId: activeHostId, hostLabel: activeHost?.label ?? activeHostId,
      provider: activeProvider, status, minimized, ...(errorMessage ? { error: errorMessage } : {}),
    };
  }, [activeHost?.label, activeHostId, activeProvider, errorMessage, minimized, sessionId, status]);

  const retryReconnect = useCallback(async () => {
    if (clientRef.current && status !== "error") {
      await clientRef.current.triggerIceRestart();
    } else if (activeHostIdRef.current) {
      await connectHost(activeHostIdRef.current, {
        touchpadOnly: activeProvider === "touchpad-only",
      });
    }
  }, [activeProvider, connectHost, status]);

  const dismissError = useCallback(() => {
    connectSeqRef.current += 1;
    teardownClient();
    setSessionIdAndRef(null);
    setErrorMessage(null);
    setMinimized(false);
    setStatusAndRef((cur) => (cur === "error" ? "idle" : cur));
  }, [setSessionIdAndRef, setStatusAndRef, teardownClient]);

  const value = useMemo<ConsoleRemoteContextValue>(
    () => ({
      status, minimized, setMinimized, activeHostId, activeHost, activeProvider, sessionId, activeSession,
      isFullscreenActive, isFullscreenOverlay: isFullscreenActive, hasActiveSession, anyHostWaking,
      wakeProgressByHost: wake.wakeProgressByHost, errorMessage, idleWarningSecLeft,
      lockScreenActive: displayInfo.lockScreenActive, lockScreenDismissed,
      dismissLockScreenHint: () => setLockScreenDismissed(true),
      inputMode, setInputMode, audioMuted: audio.audioMuted, audioUnlocked: audio.audioUnlocked,
      toggleAudioMute: audio.toggleAudioMute, unlockAudio: audio.unlockAudio,
      unlockAudioGesture: audio.unlockAudio, qualityProfile, setQualityProfile,
      touchpadSensitivity, setTouchpadSensitivity, naturalScroll, setNaturalScroll,
      virtualDisplayEnabled, setVirtualDisplayEnabled,
      displayInfo, isDemoEngine: isBrowserDemoMode(), wssCanvasActive, canvasMountKey,
      wakeHost: wake.wakeHost, startWakeOnly: wake.startWakeOnly, cancelWake: wake.cancelWake,
      connectHost, startRemoteSession, disconnect, disconnectSession: disconnect,
      killAllSessions, retryReconnect, dismissError, resetIdleTimer, keepSessionAlive, ...ioBindings,
    }),
    [
      status, minimized, activeHostId, activeHost, activeProvider, sessionId, activeSession,
      isFullscreenActive, hasActiveSession, anyHostWaking, wake, errorMessage, idleWarningSecLeft,
      displayInfo, lockScreenDismissed, inputMode, setInputMode, audio, qualityProfile, setQualityProfile,
      touchpadSensitivity, naturalScroll, setNaturalScroll, virtualDisplayEnabled, wssCanvasActive, canvasMountKey, connectHost,
      startRemoteSession, disconnect, killAllSessions, retryReconnect, dismissError, resetIdleTimer,
      keepSessionAlive, ioBindings,
    ]
  );

  return <ConsoleRemoteContext.Provider value={value}>{children}</ConsoleRemoteContext.Provider>;
}

export function useConsoleRemote(): ConsoleRemoteContextValue {
  const ctx = useContext(ConsoleRemoteContext);
  if (!ctx) throw new Error("useConsoleRemote must be used inside ConsoleRemoteProvider");
  return ctx;
}
