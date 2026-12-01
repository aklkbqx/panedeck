import { useCallback, useEffect, useMemo, useRef, type MutableRefObject } from "react";
import { useI18n } from "../i18n";
import type { InputEntry, PresetEntry } from "../lib/api";
import { useConsoleAuth, useConsoleControls, useConsoleNav, useConsoleTelemetry } from "../state";
import type { ConsoleActionDeps } from "./console-action-deps";
import {
  runSelectAudioOutput,
  runStopAllWorkflow,
  runSwapLayout,
  runToggleAudio,
  runToggleDeskflow,
  runWakeWindows,
} from "./console-bridge-actions";
import {
  runFixMirror,
  runPreset,
  runResetPicture,
  runRetrainDisplay,
  runRouteUsb,
  runSendVcp,
  runSwitchInput,
  runToggleMute,
  scheduleSliderChange,
} from "./console-display-actions";
import { runActivateMode, runLogout } from "./console-mode-actions";
import type { ConsoleStateHandle } from "./useConsoleState";

export type ConsoleActionsHandle = ReturnType<typeof useConsoleActions>;

function useResolvedActionDeps(cs?: ConsoleStateHandle): ConsoleActionDeps {
  const { t } = useI18n();
  const nav = useConsoleNav();
  const auth = useConsoleAuth();
  const controls = useConsoleControls();
  const telemetry = useConsoleTelemetry();

  return useMemo<ConsoleActionDeps>(
    () =>
      cs ?? {
        t,
        activeView: nav.activeView,
        mobileDrawerOpen: nav.mobileDrawerOpen,
        settingsOpen: nav.settingsOpen,
        setSettingsOpen: nav.setSettingsOpen,
        setupOpen: nav.setupOpen,
        setSetupOpen: nav.setSetupOpen,
        authState: auth.authState,
        setAuthState: auth.setAuthState,
        stepUpOpen: auth.stepUpOpen,
        refreshAuthMeta: auth.refreshAuthMeta,
        vcpStore: controls.vcpStore,
        syncAllBrightnessRef: controls.syncAllBrightnessRef,
        setJustCompletedPreset: controls.setJustCompletedPreset,
        presetFlashTimer: controls.presetFlashTimer,
        sliderTimers: controls.sliderTimers,
        setPendingVcps: controls.setPendingVcps,
        setLiveBrightness: controls.setLiveBrightness,
        setLiveContrast: controls.setLiveContrast,
        setLiveVolume: controls.setLiveVolume,
        state: telemetry.state,
        setState: telemetry.setState,
        activeDisplayRef: telemetry.activeDisplayRef,
        hasStateRef: telemetry.hasStateRef,
        busyAction: telemetry.busyAction,
        busyActionRef: telemetry.busyActionRef,
        setBusyAction: telemetry.setBusyAction,
        setProgressPhase: telemetry.setProgressPhase,
        setSyncState: telemetry.setSyncState,
        latestSyncIdRef: telemetry.latestSyncIdRef,
        completedSyncIdsRef: telemetry.completedSyncIdsRef,
        activeSyncToastRef: telemetry.activeSyncToastRef,
        setWinDiagnostic: telemetry.setWinDiagnostic,
        load: telemetry.load,
        scheduleQuietRefresh: telemetry.scheduleQuietRefresh,
      },
    [cs, t, nav, auth, controls, telemetry]
  );
}

type ShortcutHandler = (e: KeyboardEvent) => void;
const shortcutHandlers = new Map<symbol, ShortcutHandler>();

function handleGlobalShortcutKeyDown(e: KeyboardEvent) {
  const first = shortcutHandlers.values().next().value;
  first?.(e);
}

function registerShortcutHandler(id: symbol, handler: ShortcutHandler): () => void {
  const wasEmpty = shortcutHandlers.size === 0;
  shortcutHandlers.set(id, handler);
  if (wasEmpty && typeof window !== "undefined") {
    window.addEventListener("keydown", handleGlobalShortcutKeyDown);
  }
  return () => {
    shortcutHandlers.delete(id);
    if (shortcutHandlers.size === 0 && typeof window !== "undefined") {
      window.removeEventListener("keydown", handleGlobalShortcutKeyDown);
    }
  };
}

function isEditableOrModalTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || target.isContentEditable) {
    return true;
  }
  return Boolean(target.closest('[role="dialog"], [aria-modal="true"]'));
}

function useConsoleShortcuts(
  depsRef: MutableRefObject<ConsoleActionDeps>,
  handleActivateMode: (modeId: "mac" | "split" | "windows") => Promise<void>
) {
  useEffect(() => {
    const id = Symbol("console-shortcuts");
    return registerShortcutHandler(id, (e: KeyboardEvent) => {
      const d = depsRef.current;
      if (d.authState !== "unlocked") return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (d.settingsOpen || d.setupOpen || d.mobileDrawerOpen || d.stepUpOpen) return;
      if (isEditableOrModalTarget(e.target)) return;

      if (e.key === "1" || e.key === "2" || e.key === "3") {
        if (d.activeView !== "console" || d.busyActionRef.current) return;
        const mode = e.key === "1" ? "mac" : e.key === "2" ? "split" : "windows";
        void handleActivateMode(mode);
        return;
      }
      if (e.key.toLowerCase() === "r") {
        void d.load();
      }
    });
  }, [depsRef, handleActivateMode]);
}

/**
 * Stable action callbacks for console commands.
 * Can be called with `cs` (Wave 1 compat) OR zero-arg inside `<ConsoleProviders>` (Wave 2 —
 * does NOT subscribe to high-frequency VCP slider values, so dragging sliders causes zero re-renders).
 */
export function useConsoleActions(cs?: ConsoleStateHandle) {
  const deps = useResolvedActionDeps(cs);
  const depsRef = useRef<ConsoleActionDeps>(deps);
  useEffect(() => {
    depsRef.current = deps;
  }, [deps]);

  const handleLogout = useCallback(() => runLogout(depsRef.current), []);
  const handleActivateMode = useCallback(
    (modeId: "mac" | "split" | "windows") => runActivateMode(depsRef.current, modeId),
    []
  );
  const handleToggleDeskflow = useCallback(() => runToggleDeskflow(depsRef.current), []);
  const handleSelectAudioOutput = useCallback(
    (deviceName: string) => runSelectAudioOutput(depsRef.current, deviceName),
    []
  );
  const handleToggleAudio = useCallback(() => runToggleAudio(depsRef.current), []);
  const handleStopAllWorkflow = useCallback(() => runStopAllWorkflow(depsRef.current), []);
  const handleSwapLayout = useCallback(() => runSwapLayout(depsRef.current), []);
  const handleWakeWindows = useCallback(() => runWakeWindows(depsRef.current), []);
  const handleSwitchInput = useCallback(
    (inp: InputEntry) => runSwitchInput(depsRef.current, inp),
    []
  );
  const handleRouteUsb = useCallback(
    (target: "mac" | "windows") => runRouteUsb(depsRef.current, target),
    []
  );
  const handleFixMirror = useCallback(() => runFixMirror(depsRef.current), []);
  const handleRetrainDisplay = useCallback(() => runRetrainDisplay(depsRef.current), []);
  const handleSliderChange = useCallback(
    (vcp: "0x10" | "0x12" | "0x62", val: number) => scheduleSliderChange(depsRef.current, vcp, val),
    []
  );
  const handleToggleMute = useCallback(() => runToggleMute(depsRef.current), []);
  const handleSendVcp = useCallback(
    (code: string, value: number, label: string) => runSendVcp(depsRef.current, code, value, label),
    []
  );
  const handleRunPreset = useCallback(
    (preset: PresetEntry) => runPreset(depsRef.current, preset),
    []
  );
  const handleResetPicture = useCallback(() => runResetPicture(depsRef.current), []);

  useConsoleShortcuts(depsRef, handleActivateMode);

  return {
    handleLogout,
    handleActivateMode,
    handleToggleDeskflow,
    handleSelectAudioOutput,
    handleToggleAudio,
    handleStopAllWorkflow,
    handleSwapLayout,
    handleWakeWindows,
    handleSwitchInput,
    handleRouteUsb,
    handleFixMirror,
    handleRetrainDisplay,
    handleSliderChange,
    handleToggleMute,
    handleSendVcp,
    handleRunPreset,
    handleResetPicture,
  };
}
