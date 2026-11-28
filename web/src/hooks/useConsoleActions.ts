import { useCallback, useEffect } from "react";
import { toast } from "sonner";
import {
  postAudioStart,
  postAudioStop,
  postAuthLogout,
  postDisplayGamma,
  postFixMirror,
  postKvmStart,
  postKvmStop,
  postKvmSwapLayout,
  postMacro,
  postMode,
  postSetAudioOutput,
  postUsbRoute,
  postVcp,
  postWakeWindows,
  postWorkflowStopAll,
  type InputEntry,
  type PresetEntry,
} from "../lib/api";
import type { ConsoleStateHandle } from "./useConsoleState";

export function useConsoleActions(cs: ConsoleStateHandle) {
  const {
    t,
    authState,
    setAuthState,
    settingsOpen,
    setSettingsOpen,
    setupOpen,
    setSetupOpen,
    state,
    setState,
    busyAction,
    setBusyAction,
    setProgressPhase,
    setSyncState,
    latestSyncIdRef,
    completedSyncIdsRef,
    activeSyncToastRef,
    setWinDiagnostic,
    setPendingVcps,
    setJustCompletedPreset,
    syncAllBrightnessRef,
    activeDisplayRef,
    setLiveBrightness,
    setLiveContrast,
    setLiveVolume,
    sliderTimers,
    presetFlashTimer,
    hasStateRef,
    load,
    scheduleQuietRefresh,
    refreshAuthMeta,
  } = cs;

  const handleLogout = useCallback(async () => {
    if (busyAction) return;
    setBusyAction("auth:logout");
    try {
      await postAuthLogout();
      await refreshAuthMeta();
    } finally {
      setBusyAction(null);
    }
    hasStateRef.current = false;
    setState(null);
    setSettingsOpen(false);
    setSetupOpen(false);
    setAuthState("locked");
    toast.info(t("appToast.locked"));
  }, [busyAction, hasStateRef, refreshAuthMeta, setAuthState, setBusyAction, setSettingsOpen, setSetupOpen, setState, t]);

  const handleActivateMode = useCallback(
    async (modeId: "mac" | "split" | "windows") => {
      if (busyAction) return;
      setBusyAction(`mode:${modeId}`);
      setProgressPhase(modeId === "split" ? "checking_usb" : "checking_display");
      if (modeId !== "windows") setWinDiagnostic(null);

      const toastId = toast.loading(
        modeId === "split"
          ? t("appToast.switchingSplit")
          : modeId === "windows"
            ? t("appToast.switchingPeer")
            : t("appToast.switchingPrimary")
      );

      let res: Awaited<ReturnType<typeof postMode>>;
      try {
        res = await postMode(modeId);
      } catch {
        res = { ok: false, error: "network_error" };
      } finally {
        setBusyAction(null);
      }

      if (res.ok) {
        // Reconcile optimistic hardware state immediately
        setState((prev) => {
          if (!prev) return prev;
          const nextValues =
            typeof res.inputVcp === "number" && prev.ddc?.values
              ? {
                  ...prev.ddc.values,
                  "0x60": {
                    code: 0x60,
                    current: res.inputVcp,
                    max: prev.ddc.values["0x60"]?.max ?? 255,
                    type: prev.ddc.values["0x60"]?.type ?? 0,
                  },
                }
              : prev.ddc?.values;
          return {
            ...prev,
            activeMode: modeId,
            kvm: res.kvm ?? prev.kvm,
            audio: res.audio ?? prev.audio,
            usbHub: res.usbHub ?? prev.usbHub,
            display: res.display ?? prev.display,
            ddc: prev.ddc ? { ...prev.ddc, values: nextValues } : prev.ddc,
            config: res.layout
              ? { ...prev.config, split: { ...prev.config.split, layout: res.layout } }
              : prev.config,
          };
        });

        const durText =
          typeof res.durationMs === "number" ? ` (${(res.durationMs / 1000).toFixed(1)}s)` : "";

        if (res.syncing && typeof res.syncId === "number") {
          if (res.syncId > latestSyncIdRef.current) {
            latestSyncIdRef.current = res.syncId;
          }
          if (!completedSyncIdsRef.current.has(res.syncId)) {
            setSyncState({
              active: true,
              syncId: res.syncId,
              mode: modeId,
              phase: modeId === "windows" ? "verifying_usb" : "syncing_bridges",
              startedAt: Date.now(),
              targets: res.syncTargets ?? {
                usb: modeId === "windows",
                kvm: true,
                audio: true,
              },
            });
            activeSyncToastRef.current = { syncId: res.syncId, toastId, mode: modeId };
            toast.success(
              modeId === "split"
                ? t("appToast.splitSyncing", { dur: durText })
                : modeId === "windows"
                  ? t("appToast.peerSyncing", { dur: durText })
                  : t("appToast.primarySyncing", { dur: durText }),
              { id: toastId }
            );
          } else {
            activeSyncToastRef.current = null;
            toast.success(
              modeId === "split"
                ? t("appToast.splitActive", { dur: durText, dfOff: "" })
                : modeId === "windows"
                  ? t("appToast.switchedPeer", { hex: res.inputHex ?? "0x11", dur: durText })
                  : t("appToast.switchedPrimary", { hex: res.inputHex ?? "0x0F", dur: durText }),
              { id: toastId }
            );
          }
        } else if (modeId === "windows" && res.inputDiagnostics && !res.inputDiagnostics.usbMoved) {
          setSyncState(null);
          setWinDiagnostic(res.inputDiagnostics);
          toast.warning(t("appToast.winUsbStuck", { dur: durText }), {
            id: toastId,
            duration: 6000,
          });
        } else {
          setSyncState(null);
          setWinDiagnostic(null);
          toast.success(
            modeId === "split"
              ? t("appToast.splitActive", {
                  dur: durText,
                  dfOff: res.deskflowRunning ? "" : t("appToast.deskflowOffSuffix"),
                })
              : modeId === "windows"
                ? t("appToast.switchedPeerUsb", { hex: res.inputHex ?? "0x11", dur: durText })
                : t("appToast.switchedPrimary", { hex: res.inputHex ?? "0x0F", dur: durText }),
            { id: toastId }
          );
        }
        scheduleQuietRefresh(650);
      } else {
        toast.error(
          t("appToast.modeFailed", { error: res.error ?? "display_unresponsive" }),
          { id: toastId }
        );
      }
    },
    [
      activeSyncToastRef,
      busyAction,
      completedSyncIdsRef,
      latestSyncIdRef,
      scheduleQuietRefresh,
      setBusyAction,
      setProgressPhase,
      setState,
      setSyncState,
      setWinDiagnostic,
      t,
    ]
  );

  const handleToggleDeskflow = useCallback(async () => {
    if (busyAction) return;
    const running = Boolean(state?.kvm?.serverRunning);
    setBusyAction("kvm:toggle");
    setProgressPhase(running ? "stopping_kvm" : "starting_kvm");
    const toastId = toast.loading(
      running ? t("appToast.kvmStopping") : t("appToast.kvmStarting")
    );
    let res: Awaited<ReturnType<typeof postKvmStart>>;
    try {
      res = running ? await postKvmStop() : await postKvmStart();
    } catch {
      res = { ok: false, running, error: "network_error" };
    } finally {
      setBusyAction(null);
    }
    if (res.kvm) {
      setState((prev) => (prev ? { ...prev, kvm: res.kvm! } : prev));
    }
    if (res.ok) {
      toast.success(
        running ? t("appToast.kvmStopped") : t("appToast.kvmStarted"),
        { id: toastId }
      );
    } else {
      toast.error(
        t("appToast.kvmFailed", { error: res.error ?? "check_deskflow" }),
        { id: toastId }
      );
    }
  }, [busyAction, setBusyAction, setProgressPhase, setState, state, t]);

  const handleSelectAudioOutput = useCallback(
    async (deviceName: string) => {
      if (!deviceName.trim() || busyAction) return;
      setBusyAction("audio:output");
      const toastId = toast.loading(
        t("appToast.audioOutputSwitching", { device: deviceName })
      );
      let res: Awaited<ReturnType<typeof postSetAudioOutput>>;
      try {
        res = await postSetAudioOutput(deviceName, true);
      } catch {
        res = { ok: false, error: "network_error" };
      } finally {
        setBusyAction(null);
      }
      if (res.ok) {
        toast.success(
          t("appToast.audioOutputSet", { device: res.selected ?? deviceName }),
          { id: toastId }
        );
        scheduleQuietRefresh(150);
      } else {
        toast.error(res.error ?? t("appToast.audioOutputFailed"), { id: toastId });
      }
    },
    [busyAction, scheduleQuietRefresh, setBusyAction, t]
  );

  const handleToggleAudio = useCallback(async () => {
    if (busyAction) return;
    const active = Boolean(state?.audio?.active);
    setBusyAction("audio:toggle");
    setProgressPhase(active ? "stopping_audio" : "starting_audio");
    const toastId = toast.loading(
      active ? t("appToast.audioStopping") : t("appToast.audioStarting")
    );
    let res: Awaited<ReturnType<typeof postAudioStart>>;
    try {
      res = active ? await postAudioStop() : await postAudioStart();
    } catch {
      res = { ok: false, active, state: state?.audio?.state ?? "stopped", error: "network_error" };
    } finally {
      setBusyAction(null);
    }
    if (res.audio) {
      setState((prev) => (prev ? { ...prev, audio: res.audio! } : prev));
    }
    if (res.ok) {
      const dirBadge =
        res.direction === "mac-to-win"
          ? " (Mac → Win)"
          : res.direction === "win-to-mac"
            ? " (Win → Mac)"
            : "";
      toast.success(
        active ? t("appToast.audioStopped") : t("appToast.audioStarted", { dir: dirBadge }),
        { id: toastId }
      );
    } else if (res.error === "mac_loopback_missing") {
      toast.warning(t("appToast.blackholeMissing"), { id: toastId, duration: 7000 });
    } else {
      toast.error(
        t("appToast.audioFailed", { error: res.error ?? "check_audio" }),
        { id: toastId }
      );
    }
  }, [busyAction, setBusyAction, setProgressPhase, setState, state, t]);

  const handleStopAllWorkflow = useCallback(async () => {
    if (busyAction) return;
    setBusyAction("workflow:stop-all");
    setProgressPhase("stopping_bridges");
    const toastId = toast.loading(t("appToast.stopAllLoading"));
    let res: Awaited<ReturnType<typeof postWorkflowStopAll>>;
    try {
      res = await postWorkflowStopAll();
    } catch {
      res = { ok: false, error: "network_error" };
    } finally {
      setBusyAction(null);
    }
    if (res.kvm || res.audio) {
      setState((prev) =>
        prev
          ? {
              ...prev,
              kvm: res.kvm ?? prev.kvm,
              audio: res.audio ?? prev.audio,
            }
          : prev
      );
    }
    if (res.ok) {
      toast.success(t("appToast.stopAllDone"), { id: toastId });
    } else {
      toast.error(
        t("appToast.stopAllFailed", { error: res.error ?? "partial_stop" }),
        { id: toastId }
      );
    }
  }, [busyAction, setBusyAction, setProgressPhase, setState, t]);

  const handleSwapLayout = useCallback(async () => {
    if (busyAction) return;
    setBusyAction("kvm:swap");
    setProgressPhase("swapping_sides");
    const toastId = toast.loading(t("appToast.swapLoading"));
    let res: Awaited<ReturnType<typeof postKvmSwapLayout>>;
    try {
      res = await postKvmSwapLayout();
    } catch {
      res = { ok: false, error: "network_error" };
    } finally {
      setBusyAction(null);
    }
    if (res.ok) {
      setState((prev) =>
        prev
          ? {
              ...prev,
              kvm: res.kvm ?? prev.kvm,
              audio: res.audio ?? prev.audio,
              usbHub: res.usbHub ?? prev.usbHub,
              config: res.config ?? prev.config,
            }
          : prev
      );
      if (res.usbMovedToPeer) {
        toast.warning(
          t("appToast.swapDoneWithUsb", { layout: String(res.layout ?? "") }),
          { id: toastId, duration: 6500 }
        );
      } else {
        toast.success(
          t("appToast.swapDone", { layout: String(res.layout ?? "") }),
          { id: toastId }
        );
      }
      scheduleQuietRefresh(450);
    } else {
      toast.error(
        t("appToast.swapFailed", { error: res.error ?? "error" }),
        { id: toastId }
      );
    }
  }, [busyAction, scheduleQuietRefresh, setBusyAction, setProgressPhase, setState, t]);

  const handleWakeWindows = useCallback(async () => {
    if (busyAction) return;
    setBusyAction("win:wake");
    setProgressPhase("waking_peer");
    const toastId = toast.loading(t("appToast.wakeLoading"));
    let res: Awaited<ReturnType<typeof postWakeWindows>>;
    try {
      res = await postWakeWindows();
    } catch {
      res = { ok: false, via: "error", error: "network_error" };
    } finally {
      setBusyAction(null);
    }
    if (res.ok) {
      toast.success(t("appToast.wakeDone"), { id: toastId });
      scheduleQuietRefresh(4000);
    } else {
      toast.error(
        t("appToast.wakeFailed", { error: res.error ?? "wol_unavailable" }),
        { id: toastId }
      );
    }
  }, [busyAction, scheduleQuietRefresh, setBusyAction, setProgressPhase, t]);

  useEffect(() => {
    if (authState !== "unlocked") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || settingsOpen || setupOpen) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      if (e.key === "1") void handleActivateMode("mac");
      else if (e.key === "2") void handleActivateMode("split");
      else if (e.key === "3") void handleActivateMode("windows");
      else if (e.key.toLowerCase() === "r") void load();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [authState, handleActivateMode, load, settingsOpen, setupOpen]);

  const handleSwitchInput = async (inp: InputEntry) => {
    if (busyAction) return;
    setBusyAction(`input:${inp.id}`);
    setProgressPhase("switching_input");
    const toastId = toast.loading(
      t("appToast.inputLoading", { port: inp.portLabel, hex: inp.hex })
    );
    let res: Awaited<ReturnType<typeof postVcp>>;
    try {
      res = await postVcp("0x60", inp.vcpValue, {
        serviceIndex: activeDisplayRef.current.serviceIndex,
      });
    } catch {
      res = { ok: false, error: "network_error" };
    } finally {
      setBusyAction(null);
    }
    if (res.ok) {
      setState((prev) => {
        if (!prev?.ddc?.values) return prev;
        return {
          ...prev,
          ddc: {
            ...prev.ddc,
            values: {
              ...prev.ddc.values,
              "0x60": {
                code: 0x60,
                current: inp.vcpValue,
                max: prev.ddc.values["0x60"]?.max ?? 255,
                type: prev.ddc.values["0x60"]?.type ?? 0,
              },
            },
          },
        };
      });
      toast.success(t("appToast.inputDone", { port: inp.portLabel }), { id: toastId });
      scheduleQuietRefresh(700);
    } else {
      toast.error(
        t("appToast.inputFailed", { error: res.error ?? "error" }),
        { id: toastId }
      );
    }
  };

  const handleRouteUsb = async (target: "mac" | "windows") => {
    if (busyAction) return;
    setBusyAction(`usb:${target}`);
    setProgressPhase("routing_usb");
    const targetName = target === "mac" ? "Mac" : "Windows";
    const toastId = toast.loading(t("appToast.usbLoading", { target: targetName }));
    let res: Awaited<ReturnType<typeof postUsbRoute>>;
    try {
      res = await postUsbRoute(target);
    } catch {
      res = { ok: false, moved: false, error: "network_error" };
    } finally {
      setBusyAction(null);
    }
    if (res.usbHub) {
      setState((prev) => (prev ? { ...prev, usbHub: res.usbHub! } : prev));
    }
    if (res.ok && res.moved) {
      if (target === "windows") setWinDiagnostic(null);
      toast.success(t("appToast.usbDone", { target: targetName }), { id: toastId });
      scheduleQuietRefresh(500);
    } else if (res.ok && res.moved === false) {
      toast.warning(t("appToast.usbLockedOsd"), { id: toastId, duration: 6000 });
      scheduleQuietRefresh(500);
    } else {
      toast.error(
        t("appToast.usbFailed", { error: res.error ?? "error" }),
        { id: toastId }
      );
    }
  };

  const handleFixMirror = async () => {
    if (busyAction) return;
    setBusyAction("display:mirror");
    setProgressPhase("aligning_mirror");
    const toastId = toast.loading(t("appToast.mirrorLoading"));
    let res: Awaited<ReturnType<typeof postFixMirror>>;
    try {
      res = await postFixMirror();
    } catch {
      res = { ok: false, error: "network_error" };
    } finally {
      setBusyAction(null);
    }
    if (res.ok) {
      toast.success(t("appToast.mirrorDone"), { id: toastId });
      scheduleQuietRefresh(500);
    } else {
      toast.error(t("appToast.mirrorFailed"), { id: toastId });
    }
  };

  const handleSliderChange = (vcp: "0x10" | "0x12" | "0x62", val: number) => {
    const clamped = Math.max(0, Math.min(100, val));
    if (vcp === "0x10") setLiveBrightness(clamped);
    else if (vcp === "0x12") setLiveContrast(clamped);
    else if (vcp === "0x62") setLiveVolume(clamped);

    const prev = sliderTimers.current.get(vcp);
    if (prev) clearTimeout(prev);
    sliderTimers.current.set(
      vcp,
      setTimeout(async () => {
        setPendingVcps((cur) => ({ ...cur, [vcp]: true }));
        const target = activeDisplayRef.current;
        if (vcp === "0x10" && !target.ddcSupported) {
          const gRes = await postDisplayGamma(clamped, target.id);
          setPendingVcps((cur) => ({ ...cur, [vcp]: false }));
          if (!gRes.ok) {
            toast.error(t("appToast.softBrightFailed"));
          }
          return;
        }
        const res = await postVcp(vcp, clamped, {
          serviceIndex: target.serviceIndex,
          syncAllDisplays: vcp === "0x10" && syncAllBrightnessRef.current,
        });
        setPendingVcps((cur) => ({ ...cur, [vcp]: false }));
        if (!res.ok) {
          toast.error(t("appToast.vcpFailed", { vcp }));
        }
      }, 65)
    );
  };

  const handleToggleMute = async () => {
    if (busyAction) return;
    const currentlyMuted = state?.ddc?.values?.["0x8D"]?.current === 1;
    setBusyAction("vcp:mute");
    setProgressPhase(null);
    const nextMuteVal = currentlyMuted ? 2 : 1;
    let res: Awaited<ReturnType<typeof postVcp>>;
    try {
      res = await postVcp("0x8D", nextMuteVal, {
        serviceIndex: activeDisplayRef.current.serviceIndex,
      });
    } catch {
      res = { ok: false, error: "network_error" };
    } finally {
      setBusyAction(null);
    }
    if (res.ok) {
      setState((prev) => {
        if (!prev?.ddc?.values) return prev;
        return {
          ...prev,
          ddc: {
            ...prev.ddc,
            values: {
              ...prev.ddc.values,
              "0x8D": {
                code: 0x8d,
                current: nextMuteVal,
                max: prev.ddc.values["0x8D"]?.max ?? 2,
                type: prev.ddc.values["0x8D"]?.type ?? 0,
              },
            },
          },
        };
      });
      toast.success(currentlyMuted ? t("appToast.unmuted") : t("appToast.muted"));
    } else {
      toast.error(t("appToast.muteFailed"));
    }
  };

  const handleSendVcp = async (code: string, value: number, label: string) => {
    if (busyAction) return;
    setBusyAction(`vcp:${code}`);
    setProgressPhase(null);
    const toastId = toast.loading(t("appToast.vcpLoading", { label }));
    let res: Awaited<ReturnType<typeof postVcp>>;
    try {
      res = await postVcp(code, value, {
        serviceIndex: activeDisplayRef.current.serviceIndex,
      });
    } catch {
      res = { ok: false, error: "network_error" };
    } finally {
      setBusyAction(null);
    }
    if (res.ok) {
      toast.success(label, { id: toastId });
      scheduleQuietRefresh(350);
    } else {
      toast.error(t("appToast.vcpSendFailed", { code }), { id: toastId });
    }
  };

  const handleRunPreset = async (preset: PresetEntry) => {
    if (busyAction) return;
    setBusyAction(`preset:${preset.id}`);
    setProgressPhase("applying_preset");
    const toastId = toast.loading(t("appToast.presetLoading", { name: preset.name }));
    let res: Awaited<ReturnType<typeof postMacro>>;
    try {
      res = await postMacro(preset.actions, {
        serviceIndex: activeDisplayRef.current.serviceIndex,
      });
    } catch {
      res = { ok: false, error: "network_error" };
    } finally {
      setBusyAction(null);
    }
    if (res.ok) {
      toast.success(t("appToast.presetDone", { name: preset.name }), { id: toastId });
      setJustCompletedPreset(preset.id);
      if (presetFlashTimer.current) clearTimeout(presetFlashTimer.current);
      presetFlashTimer.current = setTimeout(() => setJustCompletedPreset(null), 1100);
      scheduleQuietRefresh(400);
    } else {
      toast.error(t("appToast.presetFailed"), { id: toastId });
    }
  };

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
    handleSliderChange,
    handleToggleMute,
    handleSendVcp,
    handleRunPreset,
  };
}
