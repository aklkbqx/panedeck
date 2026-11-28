import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { SettingsTab } from "../components/ModeSettingsDialog";
import { useI18n } from "../i18n";
import {
  fetchAuthStatus,
  fetchState,
  setStepUpRequester,
  subscribeEvents,
  type AudioStatus,
  type DisplaySummary,
  type KvmStatus,
  type LogEntry,
  type ModeInputDiagnostics,
  type ModeSyncState,
  type MonitorStatePayload,
  type PublicMonitorConfig,
  type UsbHubStatus,
} from "../lib/api";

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

export function useConsoleState() {
  const { t } = useI18n();
  const isDesktop = useMediaMatches("(min-width: 1024px)", true);
  const isTabletOrUp = useMediaMatches("(min-width: 768px)", true);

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

  const [state, setState] = useState<MonitorStatePayload | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [tab, setTab] = useState<MobileTab>("remote");
  const [desktopView, setDesktopView] = useState<DesktopView>("console");
  const [selectedServiceIndex, setSelectedServiceIndex] = useState<number | null>(null);
  const selectedServiceRef = useRef<number | null>(null);
  selectedServiceRef.current = selectedServiceIndex;
  const [syncAllBrightness, setSyncAllBrightness] = useState(false);
  const syncAllBrightnessRef = useRef(false);
  syncAllBrightnessRef.current = syncAllBrightness;
  const activeDisplayRef = useRef<{
    id?: string;
    serviceIndex: number | null;
    ddcSupported: boolean;
  }>({ serviceIndex: null, ddcSupported: true });

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const busyActionRef = useRef<string | null>(null);
  busyActionRef.current = busyAction;
  const tRef = useRef(t);
  tRef.current = t;
  const [progressPhase, setProgressPhase] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [syncState, setSyncState] = useState<ModeSyncState | null>(null);
  const latestSyncIdRef = useRef(0);
  const completedSyncIdsRef = useRef<Set<number>>(new Set());
  const activeSyncToastRef = useRef<{
    syncId: number;
    toastId: string | number;
    mode: "mac" | "split" | "windows";
  } | null>(null);
  const [winDiagnostic, setWinDiagnostic] = useState<ModeInputDiagnostics | null>(null);
  const [latestLogEntry, setLatestLogEntry] = useState<LogEntry | null>(null);

  const [pendingVcps, setPendingVcps] = useState<Record<string, boolean>>({});
  const [justCompletedPreset, setJustCompletedPreset] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("workflow");
  const [setupOpen, setSetupOpen] = useState(false);
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    const saved = localStorage.getItem("panedeck-theme") ?? localStorage.getItem("display-theme");
    return saved === "light" ? "light" : "dark";
  });

  const [liveBrightness, setLiveBrightness] = useState(72);
  const [liveContrast, setLiveContrast] = useState(50);
  const [liveVolume, setLiveVolume] = useState(40);
  const sliderTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const presetFlashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshDebounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasStateRef = useRef(false);

  const openSettingsAt = useCallback((nextTab: SettingsTab) => {
    setSettingsTab(nextTab);
    setSettingsOpen(true);
  }, []);

  const load = useCallback(
    async (quiet = false, opts?: { full?: boolean; serviceIndex?: number | null }) => {
      if (!quiet) setRefreshing(true);
      const svcToLoad =
        opts && "serviceIndex" in opts ? opts.serviceIndex : selectedServiceRef.current;
      const { state: data, unauthorized } = await fetchState({
        full: opts?.full,
        serviceIndex: svcToLoad,
      });
      if (!quiet) setRefreshing(false);
      if (unauthorized) {
        hasStateRef.current = false;
        setState(null);
        setLoadError(false);
        setAuthState("locked");
        return;
      }
      if (!data) {
        if (!hasStateRef.current) setLoadError(true);
        if (!quiet) {
          toast.error(t("appToast.backendUnreachable"));
        }
        return;
      }
      hasStateRef.current = true;
      setLoadError(false);
      setState(data);
      if (data.syncState) {
        if (
          data.syncState.syncId >= latestSyncIdRef.current &&
          !completedSyncIdsRef.current.has(data.syncState.syncId)
        ) {
          latestSyncIdRef.current = data.syncState.syncId;
          setSyncState(data.syncState.active ? data.syncState : null);
        } else if (!data.syncState.active && data.syncState.syncId >= latestSyncIdRef.current) {
          setSyncState(null);
        }
      }
      const b = data.ddc?.values?.["0x10"]?.current;
      const c = data.ddc?.values?.["0x12"]?.current;
      const v = data.ddc?.values?.["0x62"]?.current;
      if (typeof b === "number") setLiveBrightness(b);
      if (typeof c === "number") setLiveContrast(c);
      if (typeof v === "number") setLiveVolume(v);
    },
    [t]
  );

  useEffect(() => {
    return () => {
      if (refreshDebounceTimer.current) clearTimeout(refreshDebounceTimer.current);
      if (presetFlashTimer.current) clearTimeout(presetFlashTimer.current);
      for (const tmr of sliderTimers.current.values()) clearTimeout(tmr);
      sliderTimers.current.clear();
    };
  }, []);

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
    if (!busyAction) {
      setElapsedSec(0);
      setProgressPhase(null);
      return;
    }
    const start = Date.now();
    setElapsedSec(0);
    const id = setInterval(() => {
      setElapsedSec((Date.now() - start) / 1000);
    }, 100);
    return () => clearInterval(id);
  }, [busyAction]);

  // Load full VCP map when entering Monitor Inspector
  useEffect(() => {
    if (authState !== "unlocked") return;
    if ((isDesktop && desktopView === "inspector") || (!isDesktop && tab === "inspector")) {
      void load(true, { full: true });
    }
  }, [authState, isDesktop, desktopView, tab]);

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

  useEffect(() => {
    let active = true;
    refreshAuthMeta().then((st) => {
      if (!active) return;
      if (!st) {
        setAuthState("locked");
        return;
      }
      if (!st.authRequired || st.authenticated) {
        setAuthState("unlocked");
        void load(true);
      } else {
        setAuthState("locked");
      }
    });
    return () => {
      active = false;
    };
  }, [refreshAuthMeta]);

  useEffect(() => {
    if (authState !== "unlocked") return;
    return subscribeEvents((eventType, payload) => {
      if (eventType === "vcp_confirmed") {
        const code = String(payload.code ?? "").toUpperCase();
        const val = typeof payload.value === "number" ? payload.value : null;
        if (val !== null) {
          if (code === "0X10") setLiveBrightness(val);
          else if (code === "0X12") setLiveContrast(val);
          else if (code === "0X62") setLiveVolume(val);
        }
        return;
      }
      if (eventType === "action_progress") {
        const curBusy = busyActionRef.current;
        const evAction = typeof payload.action === "string" ? payload.action : null;
        if (
          curBusy &&
          typeof payload.phase === "string" &&
          (!evAction || evAction === curBusy)
        ) {
          setProgressPhase(payload.phase);
        }
        return;
      }
      if (eventType === "sync_status" && payload.syncState) {
        const nextSync = payload.syncState as ModeSyncState;
        if (nextSync.syncId < latestSyncIdRef.current) return;
        latestSyncIdRef.current = nextSync.syncId;
        if (!nextSync.active) {
          completedSyncIdsRef.current.add(nextSync.syncId);
          if (completedSyncIdsRef.current.size > 32) {
            const oldest = completedSyncIdsRef.current.values().next().value;
            if (oldest !== undefined) completedSyncIdsRef.current.delete(oldest);
          }
        }
        setSyncState(nextSync.active ? nextSync : null);

        const nextKvm = payload.kvm as KvmStatus | undefined;
        const nextAudio = payload.audio as AudioStatus | undefined;
        const nextUsb = payload.usbHub as UsbHubStatus | undefined;
        const nextDisplay = payload.display as DisplaySummary | undefined;
        if (nextKvm || nextAudio || nextUsb || nextDisplay) {
          setState((prev) =>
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
          setWinDiagnostic(diag.usbMoved ? null : diag);
        }

        if (!nextSync.active && activeSyncToastRef.current?.syncId === nextSync.syncId) {
          const tracked = activeSyncToastRef.current;
          activeSyncToastRef.current = null;
          const tr = tRef.current;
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
        return;
      }
      if (eventType === "mode_diagnostics" && payload.diagnostics) {
        const evSyncId = typeof payload.syncId === "number" ? payload.syncId : 0;
        if (evSyncId && evSyncId < latestSyncIdRef.current) return;
        const diag = payload.diagnostics as ModeInputDiagnostics;
        if (payload.mode === "windows") {
          setWinDiagnostic(diag.usbMoved ? null : diag);
        }
        return;
      }
      if (eventType === "log_entry" && payload.entry) {
        setLatestLogEntry(payload.entry as LogEntry);
        return;
      }
      if (eventType === "kvm_changed" && payload.kvm) {
        setState((prev) => (prev ? { ...prev, kvm: payload.kvm as KvmStatus } : prev));
        return;
      }
      if (eventType === "audio_changed" && payload.audio) {
        setState((prev) => (prev ? { ...prev, audio: payload.audio as AudioStatus } : prev));
        return;
      }
      if (eventType === "state_changed") {
        scheduleQuietRefresh(350);
      }
    });
  }, [authState, scheduleQuietRefresh]);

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

  const progressLabel = (() => {
    if (!busyAction) return null;
    switch (progressPhase) {
      case "checking_display":
        return t("progress.checking_display");
      case "checking_usb":
        return t("progress.checking_usb");
      case "exiting_pbp":
        return t("progress.exiting_pbp");
      case "enabling_pbp":
        return t("progress.enabling_pbp");
      case "routing_usb_vcp":
        return t("progress.routing_usb_vcp");
      case "usb_bounce":
        return t("progress.usb_bounce");
      case "switching_input":
        return t("progress.switching_input");
      case "aligning_mirror":
        return t("progress.aligning_mirror");
      case "verifying_usb":
        return t("progress.verifying_usb");
      case "syncing_bridges":
        return t("progress.syncing_bridges");
      case "starting_kvm":
        return t("progress.starting_kvm");
      case "stopping_kvm":
        return t("progress.stopping_kvm");
      case "starting_audio":
        return t("progress.starting_audio");
      case "stopping_audio":
        return t("progress.stopping_audio");
      case "stopping_bridges":
        return t("progress.stopping_bridges");
      case "swapping_sides":
        return t("progress.swapping_sides");
      case "routing_usb":
        return t("progress.routing_usb");
      case "waking_peer":
        return t("progress.waking_peer");
      case "applying_preset":
        return t("progress.applying_preset");
      default:
        break;
    }
    if (busyAction === "mode:split") return t("progress.enabling_pbp");
    if (busyAction === "mode:windows" || busyAction === "mode:mac") {
      return t("progress.switching_input");
    }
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
  })();

  const handleConfigSaved = (next: PublicMonitorConfig) => {
    setState((prev) => (prev ? { ...prev, config: next } : prev));
    scheduleQuietRefresh(250);
  };

  const handleSelectDisplay = (nextVal: string) => {
    const parsed = Number.parseInt(nextVal, 10);
    if (!Number.isFinite(parsed)) return;
    selectedServiceRef.current = parsed;
    setSelectedServiceIndex(parsed);
    setDesktopView("console");
    void load(false, { serviceIndex: parsed });
  };

  return {
    t,
    isDesktop,
    isTabletOrUp,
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
    state,
    setState,
    loadError,
    tab,
    setTab,
    desktopView,
    setDesktopView,
    selectedServiceIndex,
    syncAllBrightness,
    setSyncAllBrightness,
    syncAllBrightnessRef,
    activeDisplayRef,
    busyAction,
    setBusyAction,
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
    pendingVcps,
    setPendingVcps,
    justCompletedPreset,
    setJustCompletedPreset,
    refreshing,
    settingsOpen,
    setSettingsOpen,
    settingsTab,
    setupOpen,
    setSetupOpen,
    theme,
    toggleTheme,
    liveBrightness,
    setLiveBrightness,
    liveContrast,
    setLiveContrast,
    liveVolume,
    setLiveVolume,
    sliderTimers,
    presetFlashTimer,
    hasStateRef,
    openSettingsAt,
    load,
    scheduleQuietRefresh,
    refreshAuthMeta,
    progressLabel,
    handleConfigSaved,
    handleSelectDisplay,
  };
}

export type ConsoleStateHandle = ReturnType<typeof useConsoleState>;
