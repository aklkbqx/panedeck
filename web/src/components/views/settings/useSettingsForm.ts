import { useEffect, useMemo, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { useI18n } from "../../../i18n";
import {
  COLOR_TEMP_MODES,
  SMART_IMAGE_MODES,
  discoverPeers,
  fetchUsbDevices,
  postConfigReset,
  postLearnUsbHub,
  putConfig,
  type AudioProvider,
  type DiscoveredPeer,
  type KvmProvider,
  type PublicMonitorConfig,
  type SplitLayout,
  type UsbDeviceInfo,
} from "../../../lib/api";
import type { SelectOption } from "../../ui/SelectField";
import { buildSettingsPutPayload } from "./settingsPayload";

export function sanitizePercentInput(raw: string): string {
  const digits = raw.replace(/\D/g, "").slice(0, 3);
  if (!digits) return "";
  return String(Math.min(100, Number.parseInt(digits, 10)));
}

const strOpt = (v: number | null | undefined) => (v !== null && v !== undefined ? String(v) : "");

interface UseSettingsFormOptions {
  config: PublicMonitorConfig | null;
  active?: boolean;
  onSaved: (next: PublicMonitorConfig) => void;
  onAfterSave?: () => void;
}

export function useSettingsForm({
  config,
  active = true,
  onSaved,
  onAfterSave,
}: UseSettingsFormOptions) {
  const { t } = useI18n();
  const [macInput, setMacInput] = useState("15");
  const [macBounce, setMacBounce] = useState("16");
  const [macUsbVcp, setMacUsbVcp] = useState("");
  const [macUsbVal, setMacUsbVal] = useState("");
  const [macBright, setMacBright] = useState("");
  const [macSmart, setMacSmart] = useState("");
  const [macColor, setMacColor] = useState("");
  const [winInput, setWinInput] = useState("17");
  const [winBounce, setWinBounce] = useState("");
  const [winUsbVcp, setWinUsbVcp] = useState("");
  const [winUsbVal, setWinUsbVal] = useState("");
  const [winBright, setWinBright] = useState("");
  const [winSmart, setWinSmart] = useState("");
  const [winColor, setWinColor] = useState("");
  const [splitLayout, setSplitLayout] = useState<SplitLayout>("mac-left");
  const [autoWatchPbp, setAutoWatchPbp] = useState(true);
  const [autoManageDeskflow, setAutoManageDeskflow] = useState(true);
  const [autoStartDeskflowOnSplit, setAutoStartDeskflowOnSplit] = useState(false);
  const [swapCmdCtrl, setSwapCmdCtrl] = useState(true);
  const [autoManageAudio, setAutoManageAudio] = useState(true);
  const [audioOnWindowsMode, setAudioOnWindowsMode] = useState(true);
  const [restoreMonitorAudioOnOff, setRestoreMonitorAudioOnOff] = useState(true);
  const [pbpOnVcp, setPbpOnVcp] = useState("");
  const [pbpOnValue, setPbpOnValue] = useState("");
  const [pbpOffVcp, setPbpOffVcp] = useState("");
  const [pbpOffValue, setPbpOffValue] = useState("");
  const [pbpSwapVcp, setPbpSwapVcp] = useState("");
  const [pbpSwapValue, setPbpSwapValue] = useState("");
  const [peerEnabled, setPeerEnabled] = useState(false);
  const [peerUrl, setPeerUrl] = useState("");
  const [peerToken, setPeerToken] = useState("");
  const [primaryRelayEnabled, setPrimaryRelayEnabled] = useState(false);
  const [primaryRelayUrl, setPrimaryRelayUrl] = useState("");
  const [primaryRelayToken, setPrimaryRelayToken] = useState("");
  const [modPbp, setModPbp] = useState(true);
  const [modKvm, setModKvm] = useState(true);
  const [kvmProvider, setKvmProvider] = useState<KvmProvider>("deskflow");
  const [modAudio, setModAudio] = useState(true);
  const [audioProvider, setAudioProvider] = useState<AudioProvider>("sonobus-aoo");
  const [macLabel, setMacLabel] = useState("Primary Host");
  const [winLabel, setWinLabel] = useState("Peer Host");
  const [usbDevices, setUsbDevices] = useState<UsbDeviceInfo[]>([]);
  const [usbDevicesLoading, setUsbDevicesLoading] = useState(false);
  const [selectedVidPid, setSelectedVidPid] = useState("");
  const [usbLearning, setUsbLearning] = useState(false);
  const [discoveredPeers, setDiscoveredPeers] = useState<DiscoveredPeer[]>([]);
  const [discoveringPeers, setDiscoveringPeers] = useState(false);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);

  useEffect(() => {
    if (!config || !active) return;
    setMacInput(String(config.modes.mac.inputVcp));
    setMacBounce(strOpt(config.modes.mac.usbBounceInputVcp));
    setMacUsbVcp(config.modes.mac.usbVcp ?? "");
    setMacUsbVal(strOpt(config.modes.mac.usbValue));
    setMacBright(strOpt(config.modes.mac.brightness));
    setMacSmart(strOpt(config.modes.mac.smartImage));
    setMacColor(strOpt(config.modes.mac.colorTemp));
    setWinInput(String(config.modes.windows.inputVcp));
    setWinBounce(strOpt(config.modes.windows.usbBounceInputVcp));
    setWinUsbVcp(config.modes.windows.usbVcp ?? "");
    setWinUsbVal(strOpt(config.modes.windows.usbValue));
    setWinBright(strOpt(config.modes.windows.brightness));
    setWinSmart(strOpt(config.modes.windows.smartImage));
    setWinColor(strOpt(config.modes.windows.colorTemp));
    setSplitLayout(config.split?.layout ?? "mac-left");
    setAutoWatchPbp(config.split?.autoWatchPbp ?? true);
    setAutoManageDeskflow(config.split?.autoManageDeskflow ?? true);
    setAutoStartDeskflowOnSplit(config.split?.autoStartDeskflowOnSplit ?? false);
    setSwapCmdCtrl(config.split?.swapCmdCtrlOnWindows ?? true);
    setAutoManageAudio(config.audio?.autoManageWithMode ?? true);
    setAudioOnWindowsMode(config.audio?.audioOnWindowsMode ?? true);
    setRestoreMonitorAudioOnOff(config.audio?.restoreMonitorAudioOnOff ?? true);
    setPbpOnVcp(config.split?.pbpOnVcp ?? "");
    setPbpOnValue(strOpt(config.split?.pbpOnValue));
    setPbpOffVcp(config.split?.pbpOffVcp ?? "");
    setPbpOffValue(strOpt(config.split?.pbpOffValue));
    setPbpSwapVcp(config.split?.pbpSwapVcp ?? "");
    setPbpSwapValue(strOpt(config.split?.pbpSwapValue));
    setPeerEnabled(Boolean(config.peerRelay.enabled));
    setPeerUrl(config.peerRelay.windowsUrl || "");
    setPeerToken("");
    setPrimaryRelayEnabled(Boolean(config.primaryRelay?.enabled));
    setPrimaryRelayUrl(config.primaryRelay?.url || "");
    setPrimaryRelayToken("");
    setModPbp(config.modules?.pbp ?? true);
    setModKvm(config.modules?.kvm ?? true);
    setKvmProvider(config.modules?.kvmProvider ?? "deskflow");
    setModAudio(config.modules?.audio ?? true);
    setAudioProvider(config.modules?.audioProvider ?? "sonobus-aoo");
    setMacLabel(config.modes.mac.label);
    setWinLabel(config.modes.windows.label);
    setSelectedVidPid(config.usbHubBinding?.vidPid ?? "");
  }, [config, active]);

  const primaryLabel = config?.modes.mac.label || t("settingsDlg.primaryFallback");
  const peerLabel = config?.modes.windows.label || t("settingsDlg.peerFallback");

  const layoutOptions: SelectOption[] = useMemo(
    () => [
      { value: "mac-left", label: t("settingsDlg.layoutOrder", { left: primaryLabel, right: peerLabel }) },
      { value: "mac-right", label: t("settingsDlg.layoutOrder", { left: peerLabel, right: primaryLabel }) },
    ],
    [t, primaryLabel, peerLabel]
  );

  const inputOptions: SelectOption[] = useMemo(
    () => (config?.inputs ?? []).map((i) => ({ value: String(i.vcpValue), label: `${i.portLabel} (${i.hex})` })),
    [config?.inputs]
  );

  const bounceOptions: SelectOption[] = useMemo(
    () => [{ value: "", label: t("settingsDlg.noBounce") }, ...inputOptions],
    [t, inputOptions]
  );

  const smartImageOptions: SelectOption[] = useMemo(
    () => [{ value: "", label: t("settingsDlg.unchanged") }, ...SMART_IMAGE_MODES.map((m) => ({ value: String(m.value), label: m.label }))],
    [t]
  );

  const colorTempOptions: SelectOption[] = useMemo(
    () => [{ value: "", label: t("settingsDlg.unchanged") }, ...COLOR_TEMP_MODES.map((m) => ({ value: String(m.value), label: m.label }))],
    [t]
  );

  const handleDetectUsb = async () => {
    if (usbDevicesLoading) return;
    setUsbDevicesLoading(true);
    const res = await fetchUsbDevices();
    setUsbDevicesLoading(false);
    if (res.ok && Array.isArray(res.devices)) {
      setUsbDevices(res.devices);
      if (!selectedVidPid && res.devices[0]) setSelectedVidPid(res.devices[0].vidPid);
      if (res.devices.length === 0) toast.info(t("settingsDlg.noUsbDevices"));
    } else toast.error(t("settingsDlg.usbInspectFailed"));
  };

  const handleBindUsbHub = async (clear = false) => {
    if (usbLearning || (!clear && !selectedVidPid)) return;
    setUsbLearning(true);
    const matchedDev = usbDevices.find((d) => d.vidPid === selectedVidPid);
    const res = await postLearnUsbHub(clear ? { clear: true } : { vidPid: selectedVidPid, label: matchedDev?.name });
    setUsbLearning(false);
    if (res.ok && res.config) {
      onSaved(res.config);
      if (clear) setSelectedVidPid("");
      toast.success(clear ? t("settingsDlg.usbCleared") : t("settingsDlg.usbBound", { vidPid: res.usbHubBinding?.vidPid ?? selectedVidPid }));
    } else toast.error(res.error ?? t("settingsDlg.usbBindFailed"));
  };

  const handleDiscoverPeers = async () => {
    setDiscoveringPeers(true);
    const res = await discoverPeers();
    setDiscoveringPeers(false);
    if (res.ok && Array.isArray(res.peers)) {
      setDiscoveredPeers(res.peers);
      if (res.peers.length === 0) toast.info(t("peer.noPeers"));
    }
  };

  const handleResetDisplayDefaults = async () => {
    if (!config || resetting || saving) return;
    setResetting(true);
    const res = await postConfigReset({ scope: "display" });
    setResetting(false);
    if (res.ok && res.config) {
      onSaved(res.config);
      toast.success(t("settingsDlg.resetDone", { profile: res.profileId ?? res.config.profileId }));
    } else toast.error(t("settingsDlg.resetFailed"));
  };

  const handleSubmit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!config || saving) return;
    setSaving(true);
    const payload = buildSettingsPutPayload(config, {
      macLabel, macInput, macBounce, macUsbVcp, macUsbVal, macBright, macSmart, macColor,
      winLabel, winInput, winBounce, winUsbVcp, winUsbVal, winBright, winSmart, winColor,
      splitLayout, autoWatchPbp, autoManageDeskflow, autoStartDeskflowOnSplit, swapCmdCtrl,
      autoManageAudio, audioOnWindowsMode, restoreMonitorAudioOnOff,
      pbpOnVcp, pbpOnValue, pbpOffVcp, pbpOffValue, pbpSwapVcp, pbpSwapValue,
      peerEnabled, peerUrl, peerToken,
      primaryRelayEnabled, primaryRelayUrl, primaryRelayToken,
      modPbp, modKvm, kvmProvider, modAudio, audioProvider,
    });
    const res = await putConfig(payload);
    setSaving(false);
    if (res.ok && res.config) {
      onSaved(res.config);
      onAfterSave?.();
      toast.success(t("settingsDlg.saved"));
    } else toast.error(t("settingsDlg.saveFailed"));
  };

  return {
    primaryLabel, peerLabel, layoutOptions, inputOptions, bounceOptions, smartImageOptions, colorTempOptions,
    macInput, setMacInput, macBounce, setMacBounce, macUsbVcp, setMacUsbVcp, macUsbVal, setMacUsbVal,
    macBright, setMacBright, macSmart, setMacSmart, macColor, setMacColor, macLabel, setMacLabel,
    winInput, setWinInput, winBounce, setWinBounce, winUsbVcp, setWinUsbVcp, winUsbVal, setWinUsbVal,
    winBright, setWinBright, winSmart, setWinSmart, winColor, setWinColor, winLabel, setWinLabel,
    splitLayout, setSplitLayout, autoWatchPbp, setAutoWatchPbp, autoManageDeskflow, setAutoManageDeskflow,
    autoStartDeskflowOnSplit, setAutoStartDeskflowOnSplit, swapCmdCtrl, setSwapCmdCtrl,
    autoManageAudio, setAutoManageAudio, audioOnWindowsMode, setAudioOnWindowsMode,
    restoreMonitorAudioOnOff, setRestoreMonitorAudioOnOff,
    pbpOnVcp, setPbpOnVcp, pbpOnValue, setPbpOnValue, pbpOffVcp, setPbpOffVcp, pbpOffValue, setPbpOffValue,
    pbpSwapVcp, setPbpSwapVcp, pbpSwapValue, setPbpSwapValue,
    peerEnabled, setPeerEnabled, peerUrl, setPeerUrl, peerToken, setPeerToken,
    primaryRelayEnabled, setPrimaryRelayEnabled, primaryRelayUrl, setPrimaryRelayUrl, primaryRelayToken, setPrimaryRelayToken,
    modPbp, setModPbp, modKvm, setModKvm, kvmProvider, setKvmProvider,
    modAudio, setModAudio, audioProvider, setAudioProvider,
    usbDevices, usbDevicesLoading, selectedVidPid, setSelectedVidPid, usbLearning,
    discoveredPeers, discoveringPeers, saving, resetting,
    handleDetectUsb, handleBindUsbHub, handleDiscoverPeers, handleResetDisplayDefaults, handleSubmit,
  };
}

export type SettingsFormHandle = ReturnType<typeof useSettingsForm>;
