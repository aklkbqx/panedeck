import { toast } from "sonner";
import {
  postDisplayGamma,
  postFixMirror,
  postMacro,
  postResetPicture,
  postRetrainDisplay,
  postUsbRoute,
  postVcp,
  type InputEntry,
  type PresetEntry,
} from "../lib/api";
import type { ConsoleActionDeps } from "./console-action-deps";

export async function runSwitchInput(cs: ConsoleActionDeps, inp: InputEntry) {
  const {
    t,
    busyAction,
    setBusyAction,
    setProgressPhase,
    activeDisplayRef,
    setState,
    scheduleQuietRefresh,
  } = cs;
  if (busyAction) return;
  setBusyAction(`input:${inp.id}`);
  setProgressPhase("switching_input");
  const toastId = toast.loading(t("appToast.inputLoading", { port: inp.portLabel, hex: inp.hex }));
  let res: Awaited<ReturnType<typeof postVcp>>;
  try {
    res = await postVcp("0x60", inp.vcpValue, { serviceIndex: activeDisplayRef.current.serviceIndex });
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
    toast.error(t("appToast.inputFailed", { error: res.error ?? "error" }), { id: toastId });
  }
}

export async function runRouteUsb(cs: ConsoleActionDeps, target: "mac" | "windows") {
  const {
    t,
    busyAction,
    setBusyAction,
    setProgressPhase,
    setState,
    setWinDiagnostic,
    scheduleQuietRefresh,
  } = cs;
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
  if (res.usbHub) setState((prev) => (prev ? { ...prev, usbHub: res.usbHub! } : prev));
  if (res.ok && res.moved) {
    if (target === "windows") setWinDiagnostic(null);
    toast.success(t("appToast.usbDone", { target: targetName }), { id: toastId });
    scheduleQuietRefresh(500);
  } else if (res.ok && res.moved === false) {
    toast.warning(t("appToast.usbLockedOsd"), { id: toastId, duration: 6000 });
    scheduleQuietRefresh(500);
  } else {
    toast.error(t("appToast.usbFailed", { error: res.error ?? "error" }), { id: toastId });
  }
}

export async function runFixMirror(cs: ConsoleActionDeps) {
  const { t, busyAction, setBusyAction, setProgressPhase, scheduleQuietRefresh } = cs;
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
}

export async function runRetrainDisplay(cs: ConsoleActionDeps) {
  const { t, busyAction, setBusyAction, setProgressPhase, scheduleQuietRefresh } = cs;
  if (busyAction) return;
  setBusyAction("display:retrain");
  setProgressPhase("retraining_display");
  const toastId = toast.loading(t("appToast.retrainLoading"));
  let res: Awaited<ReturnType<typeof postRetrainDisplay>>;
  try {
    res = await postRetrainDisplay();
  } catch {
    res = { ok: false, error: "network_error" };
  } finally {
    setBusyAction(null);
  }
  if (res.ok && res.recovered !== false) {
    toast.success(t("appToast.retrainDone"), { id: toastId });
    scheduleQuietRefresh(500);
  } else {
    toast.error(t("appToast.retrainFailed"), { id: toastId });
    scheduleQuietRefresh(500);
  }
}

export function scheduleSliderChange(
  cs: ConsoleActionDeps,
  vcp: "0x10" | "0x12" | "0x62",
  val: number
) {
  const {
    t,
    vcpStore,
    sliderTimers,
    activeDisplayRef,
    syncAllBrightnessRef,
  } = cs;
  const clamped = Math.max(0, Math.min(100, val));
  const target = { ...activeDisplayRef.current };
  const epoch = vcpStore.getDisplayEpoch();
  vcpStore.setLiveValue(vcp, clamped);

  const isStillSameDisplay = () =>
    vcpStore.getDisplayEpoch() === epoch &&
    activeDisplayRef.current.serviceIndex === target.serviceIndex &&
    activeDisplayRef.current.id === target.id;

  const prev = sliderTimers.current.get(vcp);
  if (prev) clearTimeout(prev);
  sliderTimers.current.set(
    vcp,
    setTimeout(async () => {
      sliderTimers.current.delete(vcp);
      if (!isStillSameDisplay()) return;
      const writeSeq = vcpStore.beginWrite(vcp);
      if (vcp === "0x10" && !target.ddcSupported) {
        const gRes = await postDisplayGamma(clamped, target.id, {
          syncAllDisplays: syncAllBrightnessRef.current,
        });
        if (!isStillSameDisplay()) return;
        const confirmed = gRes.ok
          ? (typeof gRes.brightness === "number" ? gRes.brightness : clamped)
          : null;
        vcpStore.completeWrite(vcp, writeSeq, confirmed);
        if (!gRes.ok) toast.error(t("appToast.softBrightFailed"));
        return;
      }
      const res = await postVcp(vcp, clamped, {
        serviceIndex: target.serviceIndex,
        syncAllDisplays: vcp === "0x10" && syncAllBrightnessRef.current,
      });
      if (!isStillSameDisplay()) return;
      const confirmedVal =
        typeof res.current === "number"
          ? res.current
          : typeof res.written === "number"
            ? res.written
            : null;
      const confirmed = res.ok ? confirmedVal : null;
      vcpStore.completeWrite(vcp, writeSeq, confirmed);
      if (!res.ok) toast.error(t("appToast.vcpFailed", { vcp }));
    }, 65)
  );
}

export async function runToggleMute(cs: ConsoleActionDeps) {
  const { t, state, busyAction, setBusyAction, setProgressPhase, activeDisplayRef, setState } = cs;
  if (busyAction) return;
  const currentlyMuted = state?.ddc?.values?.["0x8D"]?.current === 1;
  setBusyAction("vcp:mute");
  setProgressPhase(null);
  const nextMuteVal = currentlyMuted ? 2 : 1;
  let res: Awaited<ReturnType<typeof postVcp>>;
  try {
    res = await postVcp("0x8D", nextMuteVal, { serviceIndex: activeDisplayRef.current.serviceIndex });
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
}

export async function runSendVcp(
  cs: ConsoleActionDeps,
  code: string,
  value: number,
  label: string
) {
  const { t, busyAction, setBusyAction, setProgressPhase, activeDisplayRef, scheduleQuietRefresh } =
    cs;
  if (busyAction) return;
  setBusyAction(`vcp:${code}`);
  setProgressPhase(null);
  const toastId = toast.loading(t("appToast.vcpLoading", { label }));
  let res: Awaited<ReturnType<typeof postVcp>>;
  try {
    res = await postVcp(code, value, { serviceIndex: activeDisplayRef.current.serviceIndex });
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
}

export async function runPreset(cs: ConsoleActionDeps, preset: PresetEntry) {
  const {
    t,
    busyAction,
    setBusyAction,
    setProgressPhase,
    activeDisplayRef,
    setJustCompletedPreset,
    presetFlashTimer,
    scheduleQuietRefresh,
  } = cs;
  if (busyAction) return;
  setBusyAction(`preset:${preset.id}`);
  setProgressPhase("applying_preset");
  const toastId = toast.loading(t("appToast.presetLoading", { name: preset.name }));
  let res: Awaited<ReturnType<typeof postMacro>>;
  try {
    res = await postMacro(preset.actions, { serviceIndex: activeDisplayRef.current.serviceIndex });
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
}

export async function runResetPicture(cs: ConsoleActionDeps) {
  const {
    t,
    busyAction,
    setBusyAction,
    setProgressPhase,
    activeDisplayRef,
    syncAllBrightnessRef,
    setLiveBrightness,
    setLiveContrast,
    setLiveVolume,
    scheduleQuietRefresh,
  } = cs;
  if (busyAction) return;
  setBusyAction("display:reset-picture");
  setProgressPhase(null);
  const toastId = toast.loading(t("appToast.resetPictureLoading"));
  let res: Awaited<ReturnType<typeof postResetPicture>>;
  try {
    res = await postResetPicture({
      serviceIndex: activeDisplayRef.current.serviceIndex,
      displayId: activeDisplayRef.current.id,
      syncAllDisplays: syncAllBrightnessRef.current,
    });
  } catch {
    res = { ok: false, error: "network_error" };
  } finally {
    setBusyAction(null);
  }
  if (res.ok && res.values) {
    if (typeof res.values.brightness === "number") setLiveBrightness(res.values.brightness);
    if (typeof res.values.contrast === "number") setLiveContrast(res.values.contrast);
    if (typeof res.values.volume === "number") setLiveVolume(res.values.volume);
    toast.success(t("appToast.resetPictureDone"), { id: toastId });
    scheduleQuietRefresh(350);
  } else {
    toast.error(t("appToast.resetPictureFailed"), { id: toastId });
  }
}
