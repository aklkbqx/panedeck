import { toast } from "sonner";
import { postAuthLogout, postMode } from "../lib/api";
import type { ConsoleActionDeps } from "./console-action-deps";

type ModeSwitchRes = Awaited<ReturnType<typeof postMode>>;

export async function runLogout(cs: ConsoleActionDeps) {
  const {
    t,
    busyAction,
    setBusyAction,
    hasStateRef,
    setState,
    setSettingsOpen,
    setSetupOpen,
    setAuthState,
    refreshAuthMeta,
  } = cs;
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
}

function applyOptimisticModeState(
  cs: ConsoleActionDeps,
  modeId: "mac" | "split" | "windows",
  res: ModeSwitchRes
) {
  cs.setState((prev) => {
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
}

function notifyModeSwitchResult(
  cs: ConsoleActionDeps,
  modeId: "mac" | "split" | "windows",
  res: ModeSwitchRes,
  toastId: string | number
) {
  const {
    t,
    latestSyncIdRef,
    completedSyncIdsRef,
    activeSyncToastRef,
    setSyncState,
    setWinDiagnostic,
  } = cs;
  const durText =
    typeof res.durationMs === "number" ? ` (${(res.durationMs / 1000).toFixed(1)}s)` : "";

  if (res.syncing && typeof res.syncId === "number") {
    if (res.syncId > latestSyncIdRef.current) latestSyncIdRef.current = res.syncId;
    if (!completedSyncIdsRef.current.has(res.syncId)) {
      setSyncState({
        active: true,
        syncId: res.syncId,
        mode: modeId,
        phase: modeId === "windows" ? "verifying_usb" : "syncing_bridges",
        startedAt: Date.now(),
        targets: res.syncTargets ?? { usb: modeId === "windows", kvm: true, audio: true },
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
      return;
    }
    activeSyncToastRef.current = null;
    toast.success(
      modeId === "split"
        ? t("appToast.splitActive", { dur: durText, dfOff: "" })
        : modeId === "windows"
          ? t("appToast.switchedPeer", { hex: res.inputHex ?? "0x11", dur: durText })
          : t("appToast.switchedPrimary", { hex: res.inputHex ?? "0x0F", dur: durText }),
      { id: toastId }
    );
    return;
  }

  if (modeId === "windows" && res.inputDiagnostics && !res.inputDiagnostics.usbMoved) {
    setSyncState(null);
    setWinDiagnostic(res.inputDiagnostics);
    toast.warning(t("appToast.winUsbStuck", { dur: durText }), { id: toastId, duration: 6000 });
    return;
  }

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

export async function runActivateMode(
  cs: ConsoleActionDeps,
  modeId: "mac" | "split" | "windows",
  opts?: { repairSources?: boolean }
) {
  const { t, busyAction, busyActionRef, setBusyAction, setProgressPhase, setWinDiagnostic, scheduleQuietRefresh } = cs;
  if (busyAction || busyActionRef.current) return;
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

  let res: ModeSwitchRes;
  try {
    const svc = cs.activeDisplayRef.current.serviceIndex;
    const reqOpts =
      typeof svc === "number" || opts?.repairSources
        ? {
            ...(typeof svc === "number" ? { serviceIndex: svc } : {}),
            ...(opts?.repairSources ? { repairSources: true } : {}),
          }
        : undefined;
    res = await postMode(modeId, reqOpts);
  } catch {
    res = { ok: false, error: "network_error" };
  } finally {
    setBusyAction(null);
  }

  if (res.ok) {
    applyOptimisticModeState(cs, modeId, res);
    notifyModeSwitchResult(cs, modeId, res, toastId);
    scheduleQuietRefresh(650);
  } else {
    const errMsg =
      res.error === "peer_relay_unreachable_while_asleep"
        ? t("appToast.peerRelayUnreachableWhileAsleep")
        : t("appToast.modeFailed", { error: res.error ?? "display_unresponsive" });
    toast.error(errMsg, { id: toastId, duration: 6000 });
  }
}
