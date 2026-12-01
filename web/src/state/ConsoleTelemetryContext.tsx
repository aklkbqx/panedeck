import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type SetStateAction,
} from "react";
import { toast } from "sonner";
import { useI18n, type MessageKey, type TranslationVars } from "../i18n";
import {
  fetchState,
  type ConnectedDisplay,
  type LogEntry,
  type ModeInputDiagnostics,
  type ModeSyncState,
  type MonitorStatePayload,
  type PublicMonitorConfig,
  type RealtimeStatus,
  type RealtimeTransport,
} from "../lib/api";
import { useConsoleRealtime, type ActiveSyncToast } from "../hooks/useConsoleRealtime";
import { useConsoleAuth, type AuthState } from "./ConsoleAuthContext";
import { useConsoleControls } from "./ConsoleControlsContext";
import { useConsoleNav } from "./ConsoleNavContext";
import type { VcpStore } from "./vcp-store";

const EMPTY_DISPLAYS: ConnectedDisplay[] = [];

const PROGRESS_PHASE_KEYS: Record<string, MessageKey> = {
  checking_display: "progress.checking_display",
  checking_usb: "progress.checking_usb",
  exiting_pbp: "progress.exiting_pbp",
  enabling_pbp: "progress.enabling_pbp",
  routing_usb_vcp: "progress.routing_usb_vcp",
  usb_bounce: "progress.usb_bounce",
  switching_input: "progress.switching_input",
  aligning_mirror: "progress.aligning_mirror",
  verifying_usb: "progress.verifying_usb",
  syncing_bridges: "progress.syncing_bridges",
  starting_kvm: "progress.starting_kvm",
  stopping_kvm: "progress.stopping_kvm",
  starting_audio: "progress.starting_audio",
  stopping_audio: "progress.stopping_audio",
  stopping_bridges: "progress.stopping_bridges",
  swapping_sides: "progress.swapping_sides",
  routing_usb: "progress.routing_usb",
  waking_peer: "progress.waking_peer",
  applying_preset: "progress.applying_preset",
};

export interface ActiveDisplayTarget {
  id?: string;
  serviceIndex: number | null;
  ddcSupported: boolean;
  transport?: string;
}

export interface ConsoleTelemetryContextValue {
  state: MonitorStatePayload | null;
  setState: Dispatch<SetStateAction<MonitorStatePayload | null>>;
  displays: ConnectedDisplay[];
  activeDisplay: ConnectedDisplay | null;
  activeServiceIndex: number | null;
  activeDisplayTarget: ActiveDisplayTarget;
  selectedServiceIndex: number | null;
  setSelectedServiceIndex: Dispatch<SetStateAction<number | null>>;
  selectedServiceRef: MutableRefObject<number | null>;
  activeDisplayRef: MutableRefObject<ActiveDisplayTarget>;
  loadError: boolean;
  refreshing: boolean;
  hasStateRef: MutableRefObject<boolean>;
  realtimeStatus: RealtimeStatus;
  realtimeTransport: RealtimeTransport;
  busyAction: string | null;
  setBusyAction: Dispatch<SetStateAction<string | null>>;
  busyActionRef: MutableRefObject<string | null>;
  /** Epoch ms when current busyAction started (null when idle). Pass to useElapsedSeconds() in leaf components. */
  busyStartedAt: number | null;
  progressPhase: string | null;
  setProgressPhase: Dispatch<SetStateAction<string | null>>;
  progressLabel: string | null;
  syncState: ModeSyncState | null;
  setSyncState: Dispatch<SetStateAction<ModeSyncState | null>>;
  latestSyncIdRef: MutableRefObject<number>;
  completedSyncIdsRef: MutableRefObject<Set<number>>;
  activeSyncToastRef: MutableRefObject<ActiveSyncToast | null>;
  winDiagnostic: ModeInputDiagnostics | null;
  setWinDiagnostic: Dispatch<SetStateAction<ModeInputDiagnostics | null>>;
  latestLogEntry: LogEntry | null;
  setLatestLogEntry: Dispatch<SetStateAction<LogEntry | null>>;
  reconcileSyncState: (next: ModeSyncState | undefined) => void;
  load: (quiet?: boolean, opts?: { full?: boolean; serviceIndex?: number | null }) => Promise<void>;
  scheduleQuietRefresh: (delayMs?: number) => void;
  handleConfigSaved: (next: PublicMonitorConfig) => void;
  handleSelectDisplay: (nextVal: string) => void;
}

function resolveProgressLabel(
  busyAction: string | null,
  progressPhase: string | null,
  state: MonitorStatePayload | null,
  t: (key: MessageKey, vars?: TranslationVars) => string
): string | null {
  if (!busyAction) return null;
  if (progressPhase && PROGRESS_PHASE_KEYS[progressPhase]) {
    return t(PROGRESS_PHASE_KEYS[progressPhase]);
  }
  if (busyAction === "mode:split") return t("progress.enabling_pbp");
  if (busyAction === "mode:windows" || busyAction === "mode:mac") return t("progress.switching_input");
  if (busyAction === "kvm:toggle") {
    return state?.kvm?.serverRunning ? t("progress.stopping_kvm") : t("progress.starting_kvm");
  }
  if (busyAction === "audio:toggle") {
    return state?.audio?.active ? t("progress.stopping_audio") : t("progress.starting_audio");
  }
  if (busyAction === "workflow:stop-all") return t("progress.stopping_bridges");
  if (busyAction === "kvm:swap") return t("progress.swapping_sides");
  if (busyAction === "display:mirror") return t("progress.aligning_mirror");
  if (busyAction === "win:wake") return t("progress.waking_peer");
  if (busyAction.startsWith("preset:")) return t("progress.applying_preset");
  if (busyAction.startsWith("usb:")) return t("progress.routing_usb");
  if (busyAction.startsWith("input:")) return t("progress.switching_input");
  return t("appToast.applyingHardware");
}

function deriveActiveDisplay(
  state: MonitorStatePayload | null,
  selectedServiceIndex: number | null
): {
  displays: ConnectedDisplay[];
  activeDisplay: ConnectedDisplay | null;
  activeServiceIndex: number | null;
  activeDisplayTarget: ActiveDisplayTarget;
} {
  const displays = state?.displays ?? EMPTY_DISPLAYS;
  const activeDisplay =
    displays.find((d) =>
      selectedServiceIndex !== null
        ? (d.serviceIndex ?? d.index) === selectedServiceIndex
        : (d.serviceIndex ?? d.index) === state?.selectedServiceIndex
    ) ??
    displays.find((d) => d.isMain && !d.builtin) ??
    displays[0] ??
    null;

  const activeServiceIndex =
    selectedServiceIndex ?? activeDisplay?.serviceIndex ?? state?.selectedServiceIndex ?? null;
  const targetServiceIndex = displays.length > 1 ? activeServiceIndex : null;
  const ddcOnline = Boolean(state?.ddc?.ok && state?.ddc?.responsive !== false);
  const relayDdcForPrimary =
    ddcOnline &&
    state?.ddc?.via === "windows-relay" &&
    (selectedServiceIndex === null || selectedServiceIndex === 0);
  const ddcSupported = (activeDisplay ? activeDisplay.ddcSupported : true) || relayDdcForPrimary;
  const transport = activeDisplay?.ddcSupported
    ? activeDisplay.transport
    : relayDdcForPrimary
      ? "windows-relay"
      : (activeDisplay?.transport ?? state?.ddc?.transport);

  return {
    displays,
    activeDisplay,
    activeServiceIndex,
    activeDisplayTarget: {
      id: activeDisplay?.id,
      serviceIndex: targetServiceIndex,
      ddcSupported,
      transport,
    },
  };
}

function useTelemetryActivity() {
  const [busyAction, setBusyActionState] = useState<string | null>(null);
  const [busyStartedAt, setBusyStartedAt] = useState<number | null>(null);
  const busyActionRef = useRef<string | null>(null);
  const [progressPhase, setProgressPhase] = useState<string | null>(null);
  const [syncState, setSyncState] = useState<ModeSyncState | null>(null);
  const latestSyncIdRef = useRef(0);
  const completedSyncIdsRef = useRef<Set<number>>(new Set());
  const activeSyncToastRef = useRef<ActiveSyncToast | null>(null);
  const [winDiagnostic, setWinDiagnostic] = useState<ModeInputDiagnostics | null>(null);
  const [latestLogEntry, setLatestLogEntry] = useState<LogEntry | null>(null);

  const setBusyAction = useCallback<Dispatch<SetStateAction<string | null>>>((next) => {
    const prev = busyActionRef.current;
    const resolved = typeof next === "function" ? next(prev) : next;
    busyActionRef.current = resolved;
    setBusyActionState(resolved);
    if (!resolved) {
      setBusyStartedAt(null);
      setProgressPhase(null);
    } else if (resolved !== prev) {
      setBusyStartedAt(Date.now());
    }
  }, []);

  const reconcileSyncState = useCallback((next: ModeSyncState | undefined) => {
    if (!next) return;
    if (next.syncId >= latestSyncIdRef.current && !completedSyncIdsRef.current.has(next.syncId)) {
      latestSyncIdRef.current = next.syncId;
      setSyncState(next.active ? next : null);
    } else if (!next.active && next.syncId >= latestSyncIdRef.current) {
      setSyncState(null);
    }
  }, []);

  return useMemo(
    () => ({
      busyAction,
      setBusyAction,
      busyActionRef,
      busyStartedAt,
      progressPhase,
      setProgressPhase,
      syncState,
      setSyncState,
      latestSyncIdRef,
      completedSyncIdsRef,
      activeSyncToastRef,
      winDiagnostic,
      setWinDiagnostic,
      latestLogEntry,
      setLatestLogEntry,
      reconcileSyncState,
    }),
    [
      busyAction,
      setBusyAction,
      busyStartedAt,
      progressPhase,
      syncState,
      winDiagnostic,
      latestLogEntry,
      reconcileSyncState,
    ]
  );
}

function useTelemetryLoader(opts: {
  authState: AuthState;
  setAuthState: Dispatch<SetStateAction<AuthState>>;
  selectedServiceRef: MutableRefObject<number | null>;
  reconcileSyncState: (next: ModeSyncState | undefined) => void;
  vcpStore: VcpStore;
  tRef: MutableRefObject<(key: MessageKey, vars?: TranslationVars) => string>;
}) {
  const { authState, setAuthState, selectedServiceRef, reconcileSyncState, vcpStore, tRef } = opts;
  const [state, setState] = useState<MonitorStatePayload | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const hasStateRef = useRef(false);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const refreshDebounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(
    async (quiet = false, loadOpts?: { full?: boolean; serviceIndex?: number | null }) => {
      const seq = ++loadSeqRef.current;
      loadAbortRef.current?.abort();
      const controller = new AbortController();
      loadAbortRef.current = controller;

      if (!quiet) setRefreshing(true);
      const svcToLoad =
        loadOpts && "serviceIndex" in loadOpts ? loadOpts.serviceIndex : selectedServiceRef.current;
      const { state: data, unauthorized, aborted } = await fetchState({
        full: loadOpts?.full,
        serviceIndex: svcToLoad,
        signal: controller.signal,
      });

      if (aborted || controller.signal.aborted || seq !== loadSeqRef.current) return;
      setRefreshing(false);

      if (unauthorized) {
        hasStateRef.current = false;
        setState(null);
        setLoadError(false);
        setAuthState("locked");
        return;
      }
      if (!data) {
        if (!hasStateRef.current) setLoadError(true);
        if (!quiet) toast.error(tRef.current("appToast.backendUnreachable"));
        return;
      }
      if (
        selectedServiceRef.current !== null &&
        typeof data.selectedServiceIndex === "number" &&
        data.selectedServiceIndex !== selectedServiceRef.current
      ) {
        return;
      }
      hasStateRef.current = true;
      setLoadError(false);
      setState(data);
      reconcileSyncState(data.syncState);
      vcpStore.syncFromState(data);
    },
    [reconcileSyncState, selectedServiceRef, setAuthState, tRef, vcpStore]
  );

  const scheduleQuietRefresh = useCallback(
    (delayMs = 350) => {
      if (refreshDebounceTimer.current) clearTimeout(refreshDebounceTimer.current);
      refreshDebounceTimer.current = setTimeout(() => {
        refreshDebounceTimer.current = null;
        void load(true);
      }, delayMs);
    },
    [load]
  );

  useEffect(() => {
    if (authState === "unlocked") {
      void load(true);
      return;
    }
    if (authState === "locked") {
      loadAbortRef.current?.abort();
      if (refreshDebounceTimer.current) {
        clearTimeout(refreshDebounceTimer.current);
        refreshDebounceTimer.current = null;
      }
      hasStateRef.current = false;
      setRefreshing(false);
      setState(null);
      setLoadError(false);
    }
  }, [authState, load]);

  useEffect(() => {
    return () => {
      loadAbortRef.current?.abort();
      if (refreshDebounceTimer.current) clearTimeout(refreshDebounceTimer.current);
    };
  }, []);

  return { state, setState, loadError, setLoadError, refreshing, hasStateRef, load, scheduleQuietRefresh };
}

const ConsoleTelemetryContext = createContext<ConsoleTelemetryContextValue | null>(null);

export function ConsoleTelemetryProvider({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const { authState, setAuthState, refreshAuthMeta } = useConsoleAuth();
  const { activeView, isDesktop, desktopView, tab, setDesktopView } = useConsoleNav();
  const { vcpStore, sliderTimers, pendingVcpsRef, setLiveBrightness, setLiveContrast, setLiveVolume } =
    useConsoleControls();
  const activity = useTelemetryActivity();

  const [selectedServiceIndex, setSelectedServiceIndex] = useState<number | null>(null);
  const selectedServiceRef = useRef<number | null>(null);
  const activeDisplayRef = useRef<ActiveDisplayTarget>({ serviceIndex: null, ddcSupported: true });

  const loader = useTelemetryLoader({
    authState,
    setAuthState,
    selectedServiceRef,
    reconcileSyncState: activity.reconcileSyncState,
    vcpStore,
    tRef,
  });

  const derived = useMemo(
    () => deriveActiveDisplay(loader.state, selectedServiceIndex),
    [loader.state, selectedServiceIndex]
  );

  useEffect(() => {
    selectedServiceRef.current = selectedServiceIndex;
  }, [selectedServiceIndex]);

  useEffect(() => {
    activeDisplayRef.current = derived.activeDisplayTarget;
  }, [derived.activeDisplayTarget]);

  const handleSessionRevoked = useCallback(() => {
    loader.hasStateRef.current = false;
    loader.setState(null);
    loader.setLoadError(false);
    vcpStore.resetForDisplaySwitch();
    void refreshAuthMeta();
    setAuthState("locked");
  }, [loader.hasStateRef, loader.setLoadError, loader.setState, refreshAuthMeta, setAuthState, vcpStore]);

  const { realtimeStatus, realtimeTransport, realtimeRef } = useConsoleRealtime({
    authState,
    selectedServiceRef,
    busyActionRef: activity.busyActionRef,
    tRef,
    hasStateRef: loader.hasStateRef,
    latestSyncIdRef: activity.latestSyncIdRef,
    completedSyncIdsRef: activity.completedSyncIdsRef,
    activeSyncToastRef: activity.activeSyncToastRef,
    sliderTimers,
    pendingVcpsRef,
    vcpStore,
    setState: loader.setState,
    setLoadError: loader.setLoadError,
    setProgressPhase: activity.setProgressPhase,
    setSyncState: activity.setSyncState,
    setWinDiagnostic: activity.setWinDiagnostic,
    setLatestLogEntry: activity.setLatestLogEntry,
    setLiveBrightness,
    setLiveContrast,
    setLiveVolume,
    scheduleQuietRefresh: loader.scheduleQuietRefresh,
    onSessionRevoked: handleSessionRevoked,
  });

  useEffect(() => {
    if (authState !== "unlocked") return;
    const isInspector =
      activeView === "inspector" ||
      (isDesktop && desktopView === "inspector") ||
      (!isDesktop && tab === "inspector");
    if (isInspector) void loader.load(true, { full: true });
  }, [authState, activeView, isDesktop, desktopView, tab, loader.load]);

  const handleConfigSaved = useCallback(
    (next: PublicMonitorConfig) => {
      loader.setState((prev) => (prev ? { ...prev, config: next } : prev));
      loader.scheduleQuietRefresh(250);
    },
    [loader.setState, loader.scheduleQuietRefresh]
  );

  const handleSelectDisplay = useCallback(
    (nextVal: string) => {
      const parsed = Number.parseInt(nextVal, 10);
      if (!Number.isFinite(parsed)) return;
      vcpStore.resetForDisplaySwitch();
      selectedServiceRef.current = parsed;
      setSelectedServiceIndex(parsed);
      setDesktopView("console");
      realtimeRef.current?.sendSubscribe(parsed);
      void loader.load(false, { serviceIndex: parsed });
    },
    [loader.load, realtimeRef, setDesktopView, vcpStore]
  );

  const progressLabel = useMemo(
    () => resolveProgressLabel(activity.busyAction, activity.progressPhase, loader.state, t),
    [activity.busyAction, activity.progressPhase, loader.state, t]
  );

  const value = useMemo<ConsoleTelemetryContextValue>(
    () => ({
      state: loader.state,
      setState: loader.setState,
      displays: derived.displays,
      activeDisplay: derived.activeDisplay,
      activeServiceIndex: derived.activeServiceIndex,
      activeDisplayTarget: derived.activeDisplayTarget,
      selectedServiceIndex,
      setSelectedServiceIndex,
      selectedServiceRef,
      activeDisplayRef,
      loadError: loader.loadError,
      refreshing: loader.refreshing,
      hasStateRef: loader.hasStateRef,
      realtimeStatus,
      realtimeTransport,
      ...activity,
      progressLabel,
      load: loader.load,
      scheduleQuietRefresh: loader.scheduleQuietRefresh,
      handleConfigSaved,
      handleSelectDisplay,
    }),
    [
      loader.state,
      loader.setState,
      loader.loadError,
      loader.refreshing,
      loader.hasStateRef,
      loader.load,
      loader.scheduleQuietRefresh,
      derived,
      selectedServiceIndex,
      realtimeStatus,
      realtimeTransport,
      activity,
      progressLabel,
      handleConfigSaved,
      handleSelectDisplay,
    ]
  );

  return (
    <ConsoleTelemetryContext.Provider value={value}>{children}</ConsoleTelemetryContext.Provider>
  );
}

export function useConsoleTelemetry(): ConsoleTelemetryContextValue {
  const ctx = useContext(ConsoleTelemetryContext);
  if (!ctx) throw new Error("useConsoleTelemetry must be used within ConsoleTelemetryProvider");
  return ctx;
}
