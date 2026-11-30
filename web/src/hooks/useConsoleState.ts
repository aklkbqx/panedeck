import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { SettingsTab } from "../components/ModeSettingsDialog";
import { useI18n, type MessageKey, type TranslationVars } from "../i18n";
import {
  fetchAuthStatus,
  fetchState,
  setStepUpRequester,
  type LogEntry,
  type ModeInputDiagnostics,
  type ModeSyncState,
  type MonitorStatePayload,
  type PublicMonitorConfig,
} from "../lib/api";
import { useConsoleRealtime, type ActiveSyncToast } from "./useConsoleRealtime";

export type MobileTab = "remote" | "picture" | "inspector" | "system";
export type DesktopView = "console" | "inspector";

function useMediaMatches(query: string, ssrDefault: boolean): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia(query).matches : ssrDefault
  );
  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = (e: MediaQueryListEvent) => setMatches(e.matches);
    setMatches(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

function useConsoleTheme() {
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    const saved = localStorage.getItem("panedeck-theme") ?? localStorage.getItem("display-theme");
    return saved === "light" ? "light" : "dark";
  });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("panedeck-theme", theme);
    const color = theme === "light" ? "#f5f4f0" : "#090a0c";
    const metas = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
    if (metas.length > 0) {
      metas.forEach((meta) => {
        meta.content = color;
      });
    } else {
      const meta = document.createElement("meta");
      meta.name = "theme-color";
      meta.content = color;
      document.head.appendChild(meta);
    }
  }, [theme]);

  const toggleTheme = () => {
    const root = document.documentElement;
    root.classList.add("theme-switching");
    setTheme((prev) => (prev === "dark" ? "light" : "dark"));
    requestAnimationFrame(() => {
      requestAnimationFrame(() => root.classList.remove("theme-switching"));
    });
  };

  return { theme, toggleTheme };
}

function useConsoleAuthMeta() {
  const [authState, setAuthState] = useState<"checking" | "locked" | "unlocked">("checking");
  const [lockRetryAfterSec, setLockRetryAfterSec] = useState(0);
  const [passkeysEnrolled, setPasskeysEnrolled] = useState(false);
  const [tokenLoginAllowed, setTokenLoginAllowed] = useState(true);
  const [pinEnabled, setPinEnabled] = useState(false);
  const [autoUnlockEligible, setAutoUnlockEligible] = useState(false);
  const [autoUnlockScope, setAutoUnlockScope] = useState<"localhost" | "lan" | null>(null);
  const [publicHttpsUrl, setPublicHttpsUrl] = useState<string | null>(null);
  const [dismissPasskeyPrompt, setDismissPasskeyPrompt] = useState(false);
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const stepUpResolverRef = useRef<((ok: boolean) => void) | null>(null);

  useEffect(() => {
    setStepUpRequester(
      () =>
        new Promise<boolean>((resolve) => {
          stepUpResolverRef.current = resolve;
          setStepUpOpen(true);
        })
    );
    return () => setStepUpRequester(null);
  }, []);

  const refreshAuthMeta = useCallback(async () => {
    const st = await fetchAuthStatus();
    if (!st) return null;
    setPasskeysEnrolled(Boolean(st.passkeysEnrolled));
    setTokenLoginAllowed(Boolean(st.tokenLoginAllowed));
    setPinEnabled(Boolean(st.pinEnabled));
    setAutoUnlockEligible(Boolean(st.autoUnlockEligible));
    setAutoUnlockScope(st.autoUnlockScope ?? null);
    setPublicHttpsUrl(st.publicHttpsUrl ?? null);
    setLockRetryAfterSec(st.retryAfterSec ?? 0);
    return st;
  }, []);

  return {
    authState,
    setAuthState,
    lockRetryAfterSec,
    passkeysEnrolled,
    setPasskeysEnrolled,
    tokenLoginAllowed,
    setTokenLoginAllowed,
    pinEnabled,
    setPinEnabled,
    autoUnlockEligible,
    autoUnlockScope,
    publicHttpsUrl,
    dismissPasskeyPrompt,
    setDismissPasskeyPrompt,
    stepUpOpen,
    setStepUpOpen,
    stepUpResolverRef,
    refreshAuthMeta,
  };
}

function useConsoleSliders() {
  const [pendingVcps, setPendingVcps] = useState<Record<string, boolean>>({});
  const pendingVcpsRef = useRef<Record<string, boolean>>({});
  pendingVcpsRef.current = pendingVcps;
  const [justCompletedPreset, setJustCompletedPreset] = useState<string | null>(null);
  const [liveBrightness, setLiveBrightness] = useState(72);
  const [liveContrast, setLiveContrast] = useState(50);
  const [liveVolume, setLiveVolume] = useState(40);
  const sliderTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const presetFlashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (presetFlashTimer.current) clearTimeout(presetFlashTimer.current);
      for (const tmr of sliderTimers.current.values()) clearTimeout(tmr);
      sliderTimers.current.clear();
    };
  }, []);

  const syncSlidersFromState = useCallback((data: MonitorStatePayload) => {
    const b = data.ddc?.values?.["0x10"]?.current;
    const c = data.ddc?.values?.["0x12"]?.current;
    const v = data.ddc?.values?.["0x62"]?.current;
    if (typeof b === "number" && !sliderTimers.current.has("0x10") && !pendingVcpsRef.current["0x10"]) {
      setLiveBrightness(b);
    }
    if (typeof c === "number" && !sliderTimers.current.has("0x12") && !pendingVcpsRef.current["0x12"]) {
      setLiveContrast(c);
    }
    if (typeof v === "number" && !sliderTimers.current.has("0x62") && !pendingVcpsRef.current["0x62"]) {
      setLiveVolume(v);
    }
  }, []);

  return {
    pendingVcps,
    setPendingVcps,
    pendingVcpsRef,
    justCompletedPreset,
    setJustCompletedPreset,
    liveBrightness,
    setLiveBrightness,
    liveContrast,
    setLiveContrast,
    liveVolume,
    setLiveVolume,
    sliderTimers,
    presetFlashTimer,
    syncSlidersFromState,
  };
}

function useConsoleActivity() {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const busyActionRef = useRef<string | null>(null);
  busyActionRef.current = busyAction;
  const [progressPhase, setProgressPhase] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [syncState, setSyncState] = useState<ModeSyncState | null>(null);
  const latestSyncIdRef = useRef(0);
  const completedSyncIdsRef = useRef<Set<number>>(new Set());
  const activeSyncToastRef = useRef<ActiveSyncToast | null>(null);
  const [winDiagnostic, setWinDiagnostic] = useState<ModeInputDiagnostics | null>(null);
  const [latestLogEntry, setLatestLogEntry] = useState<LogEntry | null>(null);

  useEffect(() => {
    if (!busyAction) {
      setElapsedSec(0);
      setProgressPhase(null);
      return;
    }
    const start = Date.now();
    setElapsedSec(0);
    const id = setInterval(() => setElapsedSec((Date.now() - start) / 1000), 100);
    return () => clearInterval(id);
  }, [busyAction]);

  const reconcileSyncState = useCallback((next: ModeSyncState | undefined) => {
    if (!next) return;
    if (next.syncId >= latestSyncIdRef.current && !completedSyncIdsRef.current.has(next.syncId)) {
      latestSyncIdRef.current = next.syncId;
      setSyncState(next.active ? next : null);
    } else if (!next.active && next.syncId >= latestSyncIdRef.current) {
      setSyncState(null);
    }
  }, []);

  return {
    busyAction,
    setBusyAction,
    busyActionRef,
    progressPhase,
    setProgressPhase,
    elapsedSec,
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
  };
}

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

function useConsoleUiState() {
  const [tab, setTab] = useState<MobileTab>("remote");
  const [desktopView, setDesktopView] = useState<DesktopView>("console");
  const [selectedServiceIndex, setSelectedServiceIndex] = useState<number | null>(null);
  const selectedServiceRef = useRef<number | null>(null);
  selectedServiceRef.current = selectedServiceIndex;
  const [syncAllBrightness, setSyncAllBrightness] = useState(false);
  const syncAllBrightnessRef = useRef(false);
  syncAllBrightnessRef.current = syncAllBrightness;
  const activeDisplayRef = useRef<{ id?: string; serviceIndex: number | null; ddcSupported: boolean }>({
    serviceIndex: null,
    ddcSupported: true,
  });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("workflow");
  const [setupOpen, setSetupOpen] = useState(false);

  const openSettingsAt = useCallback((nextTab: SettingsTab) => {
    setSettingsTab(nextTab);
    setSettingsOpen(true);
  }, []);

  return {
    tab,
    setTab,
    desktopView,
    setDesktopView,
    selectedServiceIndex,
    setSelectedServiceIndex,
    selectedServiceRef,
    syncAllBrightness,
    setSyncAllBrightness,
    syncAllBrightnessRef,
    activeDisplayRef,
    settingsOpen,
    setSettingsOpen,
    settingsTab,
    setupOpen,
    setSetupOpen,
    openSettingsAt,
  };
}

export function useConsoleState() {
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const isDesktop = useMediaMatches("(min-width: 1024px)", true);
  const isTabletOrUp = useMediaMatches("(min-width: 768px)", true);
  const { theme, toggleTheme } = useConsoleTheme();
  const auth = useConsoleAuthMeta();
  const sliders = useConsoleSliders();
  const activity = useConsoleActivity();
  const ui = useConsoleUiState();

  const [state, setState] = useState<MonitorStatePayload | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const refreshDebounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasStateRef = useRef(false);

  const load = useCallback(
    async (quiet = false, opts?: { full?: boolean; serviceIndex?: number | null }) => {
      if (!quiet) setRefreshing(true);
      const svcToLoad = opts && "serviceIndex" in opts ? opts.serviceIndex : ui.selectedServiceRef.current;
      const { state: data, unauthorized } = await fetchState({ full: opts?.full, serviceIndex: svcToLoad });
      if (!quiet) setRefreshing(false);
      if (unauthorized) {
        hasStateRef.current = false;
        setState(null);
        setLoadError(false);
        auth.setAuthState("locked");
        return;
      }
      if (!data) {
        if (!hasStateRef.current) setLoadError(true);
        if (!quiet) toast.error(t("appToast.backendUnreachable"));
        return;
      }
      hasStateRef.current = true;
      setLoadError(false);
      setState(data);
      activity.reconcileSyncState(data.syncState);
      sliders.syncSlidersFromState(data);
    },
    [activity.reconcileSyncState, auth.setAuthState, sliders.syncSlidersFromState, t, ui.selectedServiceRef]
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

  const { realtimeStatus, realtimeTransport, realtimeRef } = useConsoleRealtime({
    authState: auth.authState,
    selectedServiceRef: ui.selectedServiceRef,
    busyActionRef: activity.busyActionRef,
    tRef,
    hasStateRef,
    latestSyncIdRef: activity.latestSyncIdRef,
    completedSyncIdsRef: activity.completedSyncIdsRef,
    activeSyncToastRef: activity.activeSyncToastRef,
    sliderTimers: sliders.sliderTimers,
    pendingVcpsRef: sliders.pendingVcpsRef,
    setState,
    setLoadError,
    setProgressPhase: activity.setProgressPhase,
    setSyncState: activity.setSyncState,
    setWinDiagnostic: activity.setWinDiagnostic,
    setLatestLogEntry: activity.setLatestLogEntry,
    setLiveBrightness: sliders.setLiveBrightness,
    setLiveContrast: sliders.setLiveContrast,
    setLiveVolume: sliders.setLiveVolume,
    scheduleQuietRefresh,
  });

  useEffect(() => () => {
    if (refreshDebounceTimer.current) clearTimeout(refreshDebounceTimer.current);
  }, []);

  useEffect(() => {
    if (auth.authState !== "unlocked") return;
    if ((isDesktop && ui.desktopView === "inspector") || (!isDesktop && ui.tab === "inspector")) {
      void load(true, { full: true });
    }
  }, [auth.authState, isDesktop, ui.desktopView, ui.tab, load]);

  useEffect(() => {
    let active = true;
    auth.refreshAuthMeta().then((st) => {
      if (!active) return;
      if (!st || (st.authRequired && !st.authenticated)) {
        auth.setAuthState("locked");
        return;
      }
      auth.setAuthState("unlocked");
      void load(true);
    });
    return () => {
      active = false;
    };
  }, [auth.refreshAuthMeta, auth.setAuthState, load]);

  const handleConfigSaved = (next: PublicMonitorConfig) => {
    setState((prev) => (prev ? { ...prev, config: next } : prev));
    scheduleQuietRefresh(250);
  };

  const handleSelectDisplay = (nextVal: string) => {
    const parsed = Number.parseInt(nextVal, 10);
    if (!Number.isFinite(parsed)) return;
    ui.selectedServiceRef.current = parsed;
    ui.setSelectedServiceIndex(parsed);
    ui.setDesktopView("console");
    realtimeRef.current?.sendSubscribe(parsed);
    void load(false, { serviceIndex: parsed });
  };

  return {
    t,
    isDesktop,
    isTabletOrUp,
    ...auth,
    ...sliders,
    ...activity,
    ...ui,
    state,
    setState,
    loadError,
    refreshing,
    theme,
    toggleTheme,
    hasStateRef,
    load,
    scheduleQuietRefresh,
    realtimeStatus,
    realtimeTransport,
    progressLabel: resolveProgressLabel(activity.busyAction, activity.progressPhase, state, t),
    handleConfigSaved,
    handleSelectDisplay,
  };
}

export type ConsoleStateHandle = ReturnType<typeof useConsoleState>;
