import { useCallback, useEffect, useMemo, useRef, type MutableRefObject } from "react";
import { toast } from "sonner";
import { useI18n } from "../i18n";
import type {
  CursorLockMode,
  CursorTargetScreen,
  HostPowerAction,
  InputEntry,
  PresetEntry,
} from "../lib/api";
import { postHostPower, postHostWake } from "../lib/api-remote";
import { useConfirm, useConsoleAuth, useConsoleControls, useConsoleNav, useConsoleTelemetry } from "../state";
import {
  buildPresetConfirm,
  buildRouteUsbConfirm,
  buildSelectAudioConfirm,
  buildSendVcpConfirm,
  buildSimpleActionConfirm,
  buildSwitchInputConfirm,
  buildSwitchModeConfirm,
  buildToggleAudioConfirm,
  buildToggleDeskflowConfirm,
  buildWakeHostConfirm,
} from "./console-action-confirms";
import type { ConsoleActionDeps } from "./console-action-deps";
import {
  runCursorLock,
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
  return Boolean(
    target.closest('[role="dialog"], [role="alertdialog"], [aria-modal="true"], [data-remote-input-capture="true"]')
  );
}

function isAnyModalOpen(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector('[role="alertdialog"], [role="dialog"][aria-modal="true"]'));
}

function isRemoteCaptureActive(activeView: string): boolean {
  if (activeView === "remote") return true;
  if (typeof document !== "undefined") {
    return Boolean(document.querySelector('[data-remote-input-capture="true"]'));
  }
  return false;
}

async function runWakeHost(
  d: ConsoleActionDeps,
  hostId: string,
  opts?: { wait?: boolean; awaitRemote?: boolean }
): Promise<void> {
  if (d.busyActionRef.current) return;
  d.setBusyAction(`wake:${hostId}`);
  d.setProgressPhase("waking_peer");
  const toastId = toast.loading(d.t("appToast.wakeLoading"));
  let res: Awaited<ReturnType<typeof postHostWake>>;
  try {
    res = await postHostWake(hostId, {
      wait: opts?.wait ?? false,
      awaitRemote: opts?.awaitRemote ?? false,
    });
  } catch {
    res = { ok: false, error: "network_error" };
  } finally {
    d.setBusyAction(null);
  }
  if (res.status) {
    const nextStatus = res.status;
    d.setState((prev) =>
      prev ? { ...prev, hostsStatus: { ...prev.hostsStatus, [hostId]: nextStatus } } : prev
    );
  }
  if (res.ok) {
    toast.success(d.t("appToast.wakeDone"), { id: toastId });
    d.scheduleQuietRefresh(1500);
    return;
  }
  toast.error(d.t("appToast.wakeFailed", { error: res.error ?? "wol_unavailable" }), {
    id: toastId,
  });
}

async function runHostPower(
  d: ConsoleActionDeps,
  hostId: string,
  hostLabel: string,
  action: HostPowerAction
): Promise<void> {
  if (d.busyActionRef.current) return;
  d.setBusyAction(`power:${hostId}:${action}`);
  const actionLabel = d.t(
    action === "lock"
      ? "hosts.powerLock"
      : action === "sleep"
        ? "hosts.powerSleep"
        : action === "reboot"
          ? "hosts.powerReboot"
          : "hosts.powerShutdown"
  );
  let res: Awaited<ReturnType<typeof postHostPower>>;
  try {
    res = await postHostPower(hostId, action, {
      confirm: action === "reboot" || action === "shutdown",
    });
  } catch {
    res = { ok: false, error: "network_error" };
  } finally {
    d.setBusyAction(null);
  }
  if (res.ok) {
    toast.success(d.t("hosts.powerDone", { action: actionLabel, host: hostLabel }));
    d.scheduleQuietRefresh(1000);
    return;
  }
  toast.error(d.t("hosts.powerFailed", { error: res.error ?? "power_failed" }));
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
      if (isAnyModalOpen()) return;
      if (isRemoteCaptureActive(d.activeView)) return;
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
  const requestConfirm = useConfirm();
  const depsRef = useRef<ConsoleActionDeps>(deps);
  useEffect(() => {
    depsRef.current = deps;
  }, [deps]);

  const guarded = useCallback(
    async (opts: Parameters<typeof requestConfirm>[0], run: () => Promise<void> | void) => {
      if (await requestConfirm(opts)) await run();
    },
    [requestConfirm]
  );

  const handleLogout = useCallback(
    () => guarded(buildSimpleActionConfirm(depsRef.current, "logout"), () => runLogout(depsRef.current)),
    [guarded]
  );
  const handleActivateMode = useCallback(
    (modeId: "mac" | "split" | "windows") =>
      guarded(buildSwitchModeConfirm(depsRef.current, modeId), () => runActivateMode(depsRef.current, modeId)),
    [guarded]
  );
  const handleToggleDeskflow = useCallback(
    () => guarded(buildToggleDeskflowConfirm(depsRef.current), () => runToggleDeskflow(depsRef.current)),
    [guarded]
  );
  const handleSelectAudioOutput = useCallback(
    (deviceName: string) =>
      guarded(buildSelectAudioConfirm(depsRef.current, deviceName), () => runSelectAudioOutput(depsRef.current, deviceName)),
    [guarded]
  );
  const handleToggleAudio = useCallback(
    () => guarded(buildToggleAudioConfirm(depsRef.current), () => runToggleAudio(depsRef.current)),
    [guarded]
  );
  const handleStopAllWorkflow = useCallback(() => runStopAllWorkflow(depsRef.current), []);
  const handleSwapLayout = useCallback(
    () => guarded(buildSimpleActionConfirm(depsRef.current, "swapLayout"), () => runSwapLayout(depsRef.current)),
    [guarded]
  );
  const handleSyncLayoutOnly = useCallback(
    () => runSwapLayout(depsRef.current, { layoutOnly: true }),
    []
  );
  const handleRepairSplitSources = useCallback(
    () =>
      guarded(buildSimpleActionConfirm(depsRef.current, "repairSplitSources"), () =>
        runActivateMode(depsRef.current, "split", { repairSources: true })
      ),
    [guarded]
  );
  const handleSetCursorLock = useCallback(
    (mode: CursorLockMode, target?: CursorTargetScreen) => runCursorLock(depsRef.current, mode, target),
    []
  );
  const handleWakeWindows = useCallback(
    () => guarded(buildSimpleActionConfirm(depsRef.current, "wakeWindows"), () => runWakeWindows(depsRef.current)),
    [guarded]
  );
  const handleSwitchInput = useCallback(
    (inp: InputEntry) =>
      guarded(buildSwitchInputConfirm(depsRef.current, inp), () => runSwitchInput(depsRef.current, inp)),
    [guarded]
  );
  const handleRouteUsb = useCallback(
    (target: "mac" | "windows") =>
      guarded(buildRouteUsbConfirm(depsRef.current, target), () => runRouteUsb(depsRef.current, target)),
    [guarded]
  );
  const handleFixMirror = useCallback(
    () => guarded(buildSimpleActionConfirm(depsRef.current, "fixMirror"), () => runFixMirror(depsRef.current)),
    [guarded]
  );
  const handleRetrainDisplay = useCallback(() => runRetrainDisplay(depsRef.current), []);
  const handleSliderChange = useCallback(
    (vcp: "0x10" | "0x12" | "0x62", val: number) => scheduleSliderChange(depsRef.current, vcp, val),
    []
  );
  const handleToggleMute = useCallback(
    () => guarded(buildSimpleActionConfirm(depsRef.current, "toggleMute"), () => runToggleMute(depsRef.current)),
    [guarded]
  );
  const handleSendVcp = useCallback(
    (code: string, value: number, label: string) =>
      guarded(buildSendVcpConfirm(depsRef.current, code, value, label), () => runSendVcp(depsRef.current, code, value, label)),
    [guarded]
  );
  const handleRunPreset = useCallback(
    (preset: PresetEntry) =>
      guarded(buildPresetConfirm(depsRef.current, preset), () => runPreset(depsRef.current, preset)),
    [guarded]
  );
  const handleResetPicture = useCallback(() => runResetPicture(depsRef.current), []);
  const handleWakeHost = useCallback(
    (hostId: string, opts?: { wait?: boolean; awaitRemote?: boolean }) =>
      guarded(buildWakeHostConfirm(depsRef.current, hostId), () => runWakeHost(depsRef.current, hostId, opts)),
    [guarded]
  );
  const handleHostPower = useCallback(
    (hostId: string, hostLabel: string, action: HostPowerAction) =>
      runHostPower(depsRef.current, hostId, hostLabel, action),
    []
  );

  useConsoleShortcuts(depsRef, handleActivateMode);

  return {
    handleLogout,
    handleActivateMode,
    handleToggleDeskflow,
    handleSelectAudioOutput,
    handleToggleAudio,
    handleStopAllWorkflow,
    handleSwapLayout,
    handleSyncLayoutOnly,
    handleRepairSplitSources,
    handleSetCursorLock,
    handleWakeWindows,
    handleWakeHost,
    handleHostPower,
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
