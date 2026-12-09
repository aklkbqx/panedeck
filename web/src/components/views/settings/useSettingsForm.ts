import { useEffect, useMemo, useRef, useState, type Dispatch, type FormEvent, type SetStateAction } from "react";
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
  type RemoteProvider,
  type SplitLayout,
  type UsbDeviceInfo,
} from "../../../lib/api";
import { postDetectHostMac } from "../../../lib/api-remote";
import { useConfirm } from "../../../state";
import type { SelectOption } from "../../ui/SelectField";
import {
  buildSettingsPutPayload,
  defaultRemotePortForProvider,
  hostNodeToDraft,
  isValidDirectedBroadcastIpv4,
  isValidHostIpOrMdns,
  isValidRelayUrl,
  isValidRemotePort,
  isValidWakeProbePortsRaw,
  normalizeMacOrNull,
  type HostDraft,
} from "./settingsPayload";

export function sanitizePercentInput(raw: string): string {
  const digits = raw.replace(/\D/g, "").slice(0, 3);
  if (!digits) return "";
  return String(Math.min(100, Number.parseInt(digits, 10)));
}

const strOpt = (v: number | null | undefined) => (v !== null && v !== undefined ? String(v) : "");

function wrapDirtySetters<T extends Record<string, (...args: never[]) => void>>(
  setters: T,
  onDirty: () => void
): T {
  const out = {} as T;
  for (const key of Object.keys(setters) as Array<keyof T>) {
    const fn = setters[key];
    out[key] = ((...args: Parameters<T[keyof T]>) => {
      onDirty();
      return fn(...args);
    }) as T[keyof T];
  }
  return out;
}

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
  const requestConfirm = useConfirm();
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
  const [autoGameLock, setAutoGameLock] = useState(true);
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
  const [modWol, setModWol] = useState(true);
  const [modRemote, setModRemote] = useState(true);
  const [remoteProvider, setRemoteProvider] = useState<RemoteProvider>("apollo-webrtc");
  const [hosts, setHosts] = useState<HostDraft[]>([]);
  const [detectingMacHostId, setDetectingMacHostId] = useState<string | null>(null);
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
  const [isDirty, setIsDirty] = useState(false);
  const dirtyRef = useRef(false);
  const hostsDirtyRef = useRef(false);
  const wasActiveRef = useRef(false);
  const forceHydrateRef = useRef(false);

  const rawSetters = useMemo(
    () => ({
      setMacInput, setMacBounce, setMacUsbVcp, setMacUsbVal, setMacBright, setMacSmart, setMacColor,
      setWinInput, setWinBounce, setWinUsbVcp, setWinUsbVal, setWinBright, setWinSmart, setWinColor,
      setSplitLayout, setAutoWatchPbp, setAutoManageDeskflow, setAutoStartDeskflowOnSplit, setAutoGameLock, setSwapCmdCtrl,
      setAutoManageAudio, setAudioOnWindowsMode, setRestoreMonitorAudioOnOff,
      setPbpOnVcp, setPbpOnValue, setPbpOffVcp, setPbpOffValue, setPbpSwapVcp, setPbpSwapValue,
      setPeerEnabled, setPeerUrl, setPeerToken,
      setPrimaryRelayEnabled, setPrimaryRelayUrl, setPrimaryRelayToken,
      setModPbp, setModKvm, setKvmProvider, setModAudio, setAudioProvider,
      setModWol, setModRemote, setRemoteProvider, setHosts, setMacLabel, setWinLabel,
    }),
    []
  );

  const tracked = useMemo(
    () =>
      wrapDirtySetters(rawSetters, () => {
        if (!dirtyRef.current) setIsDirty(true);
        dirtyRef.current = true;
      }),
    [rawSetters]
  );

  useEffect(() => {
    if (!active) {
      wasActiveRef.current = false;
      return;
    }
    const justActivated = !wasActiveRef.current;
    wasActiveRef.current = true;
    if (!config) return;
    if (!justActivated && !forceHydrateRef.current && dirtyRef.current) return;

    dirtyRef.current = false;
    setIsDirty(false);
    hostsDirtyRef.current = false;
    forceHydrateRef.current = false;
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
    setAutoGameLock(config.split?.autoGameLock ?? true);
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
    const defaultRemoteProv = config.modules?.remoteProvider ?? "apollo-webrtc";
    setModWol(config.modules?.wol ?? true);
    setModRemote(config.modules?.remote ?? true);
    setRemoteProvider(defaultRemoteProv);
    setHosts((config.hosts ?? []).map((h) => hostNodeToDraft(h, defaultRemoteProv)));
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
      const nextVidPid = res.usbHubBinding?.vidPid ?? (clear ? "" : selectedVidPid);
      // Keep draft primary host USB binding synced even while other settings fields are dirty.
      setHosts((prev) =>
        prev.map((h) =>
          h.id === "primary" || h.role === "primary"
            ? { ...h, usbHubVidPid: nextVidPid || undefined }
            : h
        )
      );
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
      dirtyRef.current = false;
      setIsDirty(false);
      hostsDirtyRef.current = false;
      forceHydrateRef.current = true;
      onSaved(res.config);
      toast.success(t("settingsDlg.resetDone", { profile: res.profileId ?? res.config.profileId }));
    } else toast.error(t("settingsDlg.resetFailed"));
  };

  const updateHostDraft = (hostId: string, updater: (prev: HostDraft) => HostDraft) => {
    hostsDirtyRef.current = true;
    tracked.setHosts((prev) => prev.map((h) => (h.id === hostId ? updater(h) : h)));
  };

  const addHostDraft = () => {
    hostsDirtyRef.current = true;
    const id = `host-${Date.now().toString(36)}`;
    const prov = remoteProvider === "none" ? "apollo-webrtc" : remoteProvider;
    tracked.setHosts((prev) => [
      ...prev,
      {
        id,
        label: `Workstation ${prev.length + 1}`,
        os: "windows",
        role: "peer",
        inputVcp: String(config?.modes.windows.inputVcp ?? 17),
        peerUrl: "",
        ip: "",
        wolMac: "",
        broadcastIp: "",
        wolPort: 9,
        wolRelayHostId: "",
        wakeProbePortsRaw: "3850, 47984",
        powerCapabilities: ["wol", "lock", "sleep", "remote"],
        remoteCustomized: false,
        remote: {
          enabled: true,
          provider: prov,
          port: defaultRemotePortForProvider(prov),
          virtualDisplay: true,
          dimPhysicalMonitor: false,
          preferredCodec: "auto",
          maxBitrateKbps: "",
          maxFps: 60,
          audioEnabled: true,
        },
      },
    ]);
  };

  const removeHostDraft = (hostId: string) => {
    hostsDirtyRef.current = true;
    tracked.setHosts((prev) => prev.filter((h) => h.id !== hostId));
  };

  const handleDetectHostMac = async (hostId: string) => {
    if (detectingMacHostId) return;
    const draft = hosts.find((h) => h.id === hostId);
    if (!draft) return;
    setDetectingMacHostId(hostId);
    const res = await postDetectHostMac({
      hostId,
      ...(draft.ip.trim() ? { host: draft.ip.trim() } : {}),
      ...(draft.peerUrl.trim() ? { peerUrl: draft.peerUrl.trim() } : {}),
    });
    setDetectingMacHostId(null);
    if (res.ok && res.mac) {
      updateHostDraft(hostId, (prev) => ({
        ...prev,
        wolMac: res.mac ?? prev.wolMac,
        broadcastIp: res.broadcastIp && !prev.broadcastIp ? res.broadcastIp : prev.broadcastIp,
      }));
      toast.success(t("hosts.macDetected", { mac: res.mac }));
    } else {
      toast.error(t("hosts.macDetectFailed"));
    }
  };

  const handleSubmit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!config || saving) return;
    if (!isValidRelayUrl(primaryRelayUrl)) {
      toast.error(t("settingsDlg.invalidPrimaryRelayUrl"));
      return;
    }
    if (!isValidRelayUrl(peerUrl)) {
      toast.error(t("settingsDlg.invalidPeerRelayUrl"));
      return;
    }
    for (const h of hosts) {
      if (!isValidHostIpOrMdns(h.ip)) {
        toast.error(t("hosts.invalidIp"));
        return;
      }
      if (!isValidRelayUrl(h.peerUrl)) {
        toast.error(t("hosts.invalidPeerUrl"));
        return;
      }
      if (h.wolMac.trim() && normalizeMacOrNull(h.wolMac) === null) {
        toast.error(t("hosts.invalidMac"));
        return;
      }
      if (!isValidDirectedBroadcastIpv4(h.broadcastIp)) {
        toast.error(t("hosts.invalidBroadcast"));
        return;
      }
      if (!isValidWakeProbePortsRaw(h.wakeProbePortsRaw)) {
        toast.error(t("hosts.invalidProbePorts"));
        return;
      }
      if (!isValidRemotePort(h.remote.port, Boolean(h.remoteCustomized && h.remote.enabled))) {
        toast.error(t("hosts.invalidRemotePort"));
        return;
      }
    }
    const confirmed = await requestConfirm({
      tone: "warning",
      title: t("confirm.saveSettingsTitle"),
      description: t("confirm.saveSettingsDesc"),
      confirmLabel: t("confirm.saveSettingsBtn"),
    });
    if (!confirmed) return;
    setSaving(true);
    const payload = buildSettingsPutPayload(
      config,
      {
        macLabel, macInput, macBounce, macUsbVcp, macUsbVal, macBright, macSmart, macColor,
        winLabel, winInput, winBounce, winUsbVcp, winUsbVal, winBright, winSmart, winColor,
        splitLayout, autoWatchPbp, autoManageDeskflow, autoStartDeskflowOnSplit, autoGameLock, swapCmdCtrl,
        autoManageAudio, audioOnWindowsMode, restoreMonitorAudioOnOff,
        pbpOnVcp, pbpOnValue, pbpOffVcp, pbpOffValue, pbpSwapVcp, pbpSwapValue,
        peerEnabled, peerUrl, peerToken,
        primaryRelayEnabled, primaryRelayUrl, primaryRelayToken,
        modPbp, modKvm, kvmProvider, modAudio, audioProvider,
        modWol, modRemote, remoteProvider, hosts,
      },
      { includeHosts: hostsDirtyRef.current }
    );
    const res = await putConfig(payload);
    setSaving(false);
    if (res.ok && res.config) {
      dirtyRef.current = false;
      setIsDirty(false);
      hostsDirtyRef.current = false;
      forceHydrateRef.current = true;
      onSaved(res.config);
      onAfterSave?.();
      toast.success(t("settingsDlg.saved"));
    } else toast.error(t("settingsDlg.saveFailed"));
  };

  return {
    primaryLabel, peerLabel, layoutOptions, inputOptions, bounceOptions, smartImageOptions, colorTempOptions,
    macInput, setMacInput: tracked.setMacInput, macBounce, setMacBounce: tracked.setMacBounce,
    macUsbVcp, setMacUsbVcp: tracked.setMacUsbVcp, macUsbVal, setMacUsbVal: tracked.setMacUsbVal,
    macBright, setMacBright: tracked.setMacBright, macSmart, setMacSmart: tracked.setMacSmart,
    macColor, setMacColor: tracked.setMacColor, macLabel, setMacLabel: tracked.setMacLabel,
    winInput, setWinInput: tracked.setWinInput, winBounce, setWinBounce: tracked.setWinBounce,
    winUsbVcp, setWinUsbVcp: tracked.setWinUsbVcp, winUsbVal, setWinUsbVal: tracked.setWinUsbVal,
    winBright, setWinBright: tracked.setWinBright, winSmart, setWinSmart: tracked.setWinSmart,
    winColor, setWinColor: tracked.setWinColor, winLabel, setWinLabel: tracked.setWinLabel,
    splitLayout, setSplitLayout: tracked.setSplitLayout,
    autoWatchPbp, setAutoWatchPbp: tracked.setAutoWatchPbp,
    autoManageDeskflow, setAutoManageDeskflow: tracked.setAutoManageDeskflow,
    autoStartDeskflowOnSplit, setAutoStartDeskflowOnSplit: tracked.setAutoStartDeskflowOnSplit,
    autoGameLock, setAutoGameLock: tracked.setAutoGameLock,
    swapCmdCtrl, setSwapCmdCtrl: tracked.setSwapCmdCtrl,
    autoManageAudio, setAutoManageAudio: tracked.setAutoManageAudio,
    audioOnWindowsMode, setAudioOnWindowsMode: tracked.setAudioOnWindowsMode,
    restoreMonitorAudioOnOff, setRestoreMonitorAudioOnOff: tracked.setRestoreMonitorAudioOnOff,
    pbpOnVcp, setPbpOnVcp: tracked.setPbpOnVcp, pbpOnValue, setPbpOnValue: tracked.setPbpOnValue,
    pbpOffVcp, setPbpOffVcp: tracked.setPbpOffVcp, pbpOffValue, setPbpOffValue: tracked.setPbpOffValue,
    pbpSwapVcp, setPbpSwapVcp: tracked.setPbpSwapVcp, pbpSwapValue, setPbpSwapValue: tracked.setPbpSwapValue,
    peerEnabled, setPeerEnabled: tracked.setPeerEnabled, peerUrl, setPeerUrl: tracked.setPeerUrl,
    peerToken, setPeerToken: tracked.setPeerToken,
    primaryRelayEnabled, setPrimaryRelayEnabled: tracked.setPrimaryRelayEnabled,
    primaryRelayUrl, setPrimaryRelayUrl: tracked.setPrimaryRelayUrl,
    primaryRelayToken, setPrimaryRelayToken: tracked.setPrimaryRelayToken,
    modPbp, setModPbp: tracked.setModPbp, modKvm, setModKvm: tracked.setModKvm,
    kvmProvider, setKvmProvider: tracked.setKvmProvider,
    modAudio, setModAudio: tracked.setModAudio, audioProvider, setAudioProvider: tracked.setAudioProvider,
    modWol, setModWol: tracked.setModWol, modRemote, setModRemote: tracked.setModRemote,
    remoteProvider, setRemoteProvider: tracked.setRemoteProvider,
    hosts, updateHostDraft, addHostDraft, removeHostDraft, detectingMacHostId, handleDetectHostMac,
    usbDevices, usbDevicesLoading, selectedVidPid, setSelectedVidPid, usbLearning,
    discoveredPeers, discoveringPeers, saving, resetting, isDirty,
    handleDetectUsb, handleBindUsbHub, handleDiscoverPeers, handleResetDisplayDefaults, handleSubmit,
  };
}

export type SettingsFormHandle = ReturnType<typeof useSettingsForm>;
