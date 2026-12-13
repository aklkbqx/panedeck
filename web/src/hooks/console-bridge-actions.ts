import { toast } from "sonner";
import {
  type CursorLockMode,
  type CursorTargetScreen,
  postAudioStart,
  postAudioStop,
  postKvmCursorLock,
  postKvmStart,
  postKvmStop,
  postKvmSwapLayout,
  postSetAudioOutput,
  postWakeWindows,
  postWorkflowStopAll,
} from "../lib/api";
import type { ConsoleActionDeps } from "./console-action-deps";

export async function runToggleDeskflow(cs: ConsoleActionDeps) {
  const { t, state, busyActionRef, setBusyAction, setProgressPhase, setState } = cs;
  if (busyActionRef.current) return;
  const running = Boolean(state?.kvm?.serverRunning);
  setBusyAction("kvm:toggle");
  setProgressPhase(running ? "stopping_kvm" : "starting_kvm");
  const toastId = toast.loading(running ? t("appToast.kvmStopping") : t("appToast.kvmStarting"));
  let res: Awaited<ReturnType<typeof postKvmStart>>;
  try {
    res = running ? await postKvmStop() : await postKvmStart();
  } catch {
    res = { ok: false, running, error: "network_error" };
  } finally {
    setBusyAction(null);
  }
  if (res.kvm) setState((prev) => (prev ? { ...prev, kvm: res.kvm! } : prev));
  if (res.ok) {
    toast.success(running ? t("appToast.kvmStopped") : t("appToast.kvmStarted"), { id: toastId });
  } else {
    toast.error(t("appToast.kvmFailed", { error: res.error ?? "check_deskflow" }), { id: toastId });
  }
}

export async function runSelectAudioOutput(cs: ConsoleActionDeps, deviceName: string) {
  const { t, busyActionRef, setBusyAction, scheduleQuietRefresh } = cs;
  if (!deviceName.trim() || busyActionRef.current) return;
  setBusyAction("audio:output");
  const toastId = toast.loading(t("appToast.audioOutputSwitching", { device: deviceName }));
  let res: Awaited<ReturnType<typeof postSetAudioOutput>>;
  try {
    res = await postSetAudioOutput(deviceName, true);
  } catch {
    res = { ok: false, error: "network_error" };
  } finally {
    setBusyAction(null);
  }
  if (res.ok) {
    toast.success(t("appToast.audioOutputSet", { device: res.selected ?? deviceName }), {
      id: toastId,
    });
    scheduleQuietRefresh(150);
  } else {
    toast.error(res.error ?? t("appToast.audioOutputFailed"), { id: toastId });
  }
}

export async function runToggleAudio(cs: ConsoleActionDeps) {
  const { t, state, busyActionRef, setBusyAction, setProgressPhase, setState } = cs;
  if (busyActionRef.current) return;
  const active = Boolean(state?.audio?.active);
  setBusyAction("audio:toggle");
  setProgressPhase(active ? "stopping_audio" : "starting_audio");
  const toastId = toast.loading(active ? t("appToast.audioStopping") : t("appToast.audioStarting"));
  let res: Awaited<ReturnType<typeof postAudioStart>>;
  try {
    res = active ? await postAudioStop() : await postAudioStart();
  } catch {
    res = { ok: false, active, state: state?.audio?.state ?? "stopped", error: "network_error" };
  } finally {
    setBusyAction(null);
  }
  if (res.audio) setState((prev) => (prev ? { ...prev, audio: res.audio! } : prev));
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
    toast.error(t("appToast.audioFailed", { error: res.error ?? "check_audio" }), { id: toastId });
  }
}

export async function runStopAllWorkflow(cs: ConsoleActionDeps) {
  const { t, busyActionRef, setBusyAction, setProgressPhase, setState } = cs;
  if (busyActionRef.current) return;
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
      prev ? { ...prev, kvm: res.kvm ?? prev.kvm, audio: res.audio ?? prev.audio } : prev
    );
  }
  if (res.ok) {
    toast.success(t("appToast.stopAllDone"), { id: toastId });
  } else {
    toast.error(t("appToast.stopAllFailed", { error: res.error ?? "partial_stop" }), {
      id: toastId,
    });
  }
}

export async function runSwapLayout(cs: ConsoleActionDeps, opts?: { layoutOnly?: boolean }) {
  const { t, busyActionRef, setBusyAction, setProgressPhase, setState, scheduleQuietRefresh } = cs;
  if (busyActionRef.current) return;
  setBusyAction("kvm:swap");
  setProgressPhase("swapping_sides");
  const toastId = toast.loading(t("appToast.swapLoading"));
  let res: Awaited<ReturnType<typeof postKvmSwapLayout>>;
  try {
    res = await postKvmSwapLayout(opts);
  } catch {
    res = { ok: false, error: "network_error" };
  } finally {
    setBusyAction(null);
  }
  if (res.ok && (res.pbpSwapped !== false || res.layoutOnly)) {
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
    if (res.layoutOnly) {
      toast.success(t("appToast.layoutFlipped", { layout: String(res.layout ?? "") }), { id: toastId });
    } else if (res.usbMovedToPeer) {
      toast.warning(t("appToast.swapDoneWithUsb", { layout: String(res.layout ?? "") }), {
        id: toastId,
        duration: 6500,
      });
    } else {
      toast.success(t("appToast.swapDone", { layout: String(res.layout ?? "") }), { id: toastId });
    }
    scheduleQuietRefresh(450);
  } else {
    toast.error(
      res.pbpSwapped === false && !res.error
        ? t("appToast.swapPbpFailed")
        : t("appToast.swapFailed", { error: res.error ?? "pbp_swap_failed" }),
      { id: toastId }
    );
  }
}

export async function runCursorLock(
  cs: ConsoleActionDeps,
  mode: CursorLockMode,
  target: CursorTargetScreen = "current"
) {
  const { state, t, busyActionRef, setBusyAction, setState, scheduleQuietRefresh } = cs;
  if (busyActionRef.current) return;
  setBusyAction("kvm:lock");
  let res: Awaited<ReturnType<typeof postKvmCursorLock>>;
  try {
    res = await postKvmCursorLock(mode, target);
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
            kvm: res.kvm ?? (res.gameLock ? { ...prev.kvm, gameLock: res.gameLock } : prev.kvm),
          }
        : prev
    );
    const macScreen = state?.config.split?.macScreenName ?? "mac";
    const winScreen = state?.config.split?.windowsScreenName ?? "windows";
    const macLabel = state?.config.modes.mac.label ?? "Primary";
    const winLabel = state?.config.modes.windows.label ?? "Peer";
    const screen = res.gameLock?.activeScreen?.trim().toLowerCase();
    const activeLabel =
      target === "mac" || (screen && screen === macScreen.trim().toLowerCase())
        ? macLabel
        : target === "windows" || (screen && screen === winScreen.trim().toLowerCase())
          ? winLabel
          : res.gameLock?.activeScreen || macLabel;
    const locked = res.gameLock?.locked;
    if (mode === "keep") {
      toast.success(
        locked
          ? t("appToast.cursorLockedOn", { host: activeLabel })
          : t("appToast.cursorMovedTo", { host: activeLabel })
      );
    } else if (mode === "auto") {
      toast.success(t("appToast.cursorLockAuto"));
    } else if (locked) {
      toast.success(t("appToast.cursorLockedOn", { host: activeLabel }));
    } else {
      toast.success(t("appToast.cursorUnlocked"));
    }
    scheduleQuietRefresh(300);
  } else {
    toast.error(t("appToast.cursorLockFailed", { error: res.error ?? "cursor_lock_failed" }));
  }
}

export async function runWakeWindows(cs: ConsoleActionDeps) {
  const { t, busyActionRef, setBusyAction, setProgressPhase, scheduleQuietRefresh } = cs;
  if (busyActionRef.current) return;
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
    toast.error(t("appToast.wakeFailed", { error: res.error ?? "wol_unavailable" }), {
      id: toastId,
    });
  }
}
