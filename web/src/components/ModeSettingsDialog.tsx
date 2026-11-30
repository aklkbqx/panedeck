import * as Dialog from "@radix-ui/react-dialog";
import * as Tabs from "@radix-ui/react-tabs";
import { Loader2, Monitor, ScrollText, ShieldCheck, SlidersHorizontal } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useI18n } from "../i18n";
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
  type LogEntry,
  type PublicMonitorConfig,
  type SplitLayout,
  type UsbDeviceInfo,
  type UsbHubStatus,
} from "../lib/api";
import { ActivityLogsPanel } from "./ActivityLogsPanel";
import { SecurityPanel } from "./SecurityPanel";
import { ModesSettingsTab } from "./settings/ModesSettingsTab";
import { WorkflowSettingsTab } from "./settings/WorkflowSettingsTab";
import { SegmentedTabsList } from "./ui/FieldPrimitives";
import { ModalBody, ModalFooter, ModalHeader, ModalShell } from "./ui/ModalShell";
import type { SelectOption } from "./ui/SelectField";
import { SettingsModalSkeleton } from "./ui/Skeleton";

export type SettingsTab = "workflow" | "modes" | "security" | "logs";

interface ModeSettingsDialogProps {
  open: boolean;
  initialTab?: SettingsTab;
  onOpenChange: (open: boolean) => void;
  config: PublicMonitorConfig | null;
  usbHub?: UsbHubStatus | null;
  busyAction?: string | null;
  onRouteUsb?: (target: "mac" | "windows") => void;
  latestLogEntry?: LogEntry | null;
  onSaved: (next: PublicMonitorConfig) => void;
  onPinChanged?: (pinEnabled: boolean) => void;
  onPasskeyCountChanged?: (count: number, tokenLoginAllowed: boolean) => void;
  onLoggedOut?: () => void;
}

const TAB_ORDER: Record<SettingsTab, number> = { workflow: 0, modes: 1, security: 2, logs: 3 };

export function ModeSettingsDialog({
  open,
  initialTab = "workflow",
  onOpenChange,
  config,
  usbHub = null,
  busyAction = null,
  onRouteUsb,
  latestLogEntry,
  onSaved,
  onPinChanged,
  onPasskeyCountChanged,
  onLoggedOut,
}: ModeSettingsDialogProps) {
  const { t } = useI18n();

  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const prevTabRef = useRef<SettingsTab>(initialTab);
  const tabDir = TAB_ORDER[tab] >= TAB_ORDER[prevTabRef.current] ? 1 : -1;

  useEffect(() => {
    if (open) {
      prevTabRef.current = initialTab;
      setTab(initialTab);
    }
  }, [open, initialTab]);

  const handleTabChange = (next: SettingsTab) => {
    prevTabRef.current = tab;
    setTab(next);
  };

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
    if (!config || !open) return;
    setMacInput(String(config.modes.mac.inputVcp));
    setMacBounce(
      config.modes.mac.usbBounceInputVcp !== null &&
        config.modes.mac.usbBounceInputVcp !== undefined
        ? String(config.modes.mac.usbBounceInputVcp)
        : ""
    );
    setMacUsbVcp(config.modes.mac.usbVcp ?? "");
    setMacUsbVal(
      config.modes.mac.usbValue !== null && config.modes.mac.usbValue !== undefined
        ? String(config.modes.mac.usbValue)
        : ""
    );
    setMacBright(
      config.modes.mac.brightness !== null && config.modes.mac.brightness !== undefined
        ? String(config.modes.mac.brightness)
        : ""
    );
    setMacSmart(
      config.modes.mac.smartImage !== null && config.modes.mac.smartImage !== undefined
        ? String(config.modes.mac.smartImage)
        : ""
    );
    setMacColor(
      config.modes.mac.colorTemp !== null && config.modes.mac.colorTemp !== undefined
        ? String(config.modes.mac.colorTemp)
        : ""
    );

    setWinInput(String(config.modes.windows.inputVcp));
    setWinBounce(
      config.modes.windows.usbBounceInputVcp !== null &&
        config.modes.windows.usbBounceInputVcp !== undefined
        ? String(config.modes.windows.usbBounceInputVcp)
        : ""
    );
    setWinUsbVcp(config.modes.windows.usbVcp ?? "");
    setWinUsbVal(
      config.modes.windows.usbValue !== null && config.modes.windows.usbValue !== undefined
        ? String(config.modes.windows.usbValue)
        : ""
    );
    setWinBright(
      config.modes.windows.brightness !== null && config.modes.windows.brightness !== undefined
        ? String(config.modes.windows.brightness)
        : ""
    );
    setWinSmart(
      config.modes.windows.smartImage !== null && config.modes.windows.smartImage !== undefined
        ? String(config.modes.windows.smartImage)
        : ""
    );
    setWinColor(
      config.modes.windows.colorTemp !== null && config.modes.windows.colorTemp !== undefined
        ? String(config.modes.windows.colorTemp)
        : ""
    );

    setSplitLayout(config.split?.layout ?? "mac-left");
    setAutoWatchPbp(config.split?.autoWatchPbp ?? true);
    setAutoManageDeskflow(config.split?.autoManageDeskflow ?? true);
    setAutoStartDeskflowOnSplit(config.split?.autoStartDeskflowOnSplit ?? false);
    setSwapCmdCtrl(config.split?.swapCmdCtrlOnWindows ?? true);
    setAutoManageAudio(config.audio?.autoManageWithMode ?? true);
    setAudioOnWindowsMode(config.audio?.audioOnWindowsMode ?? true);
    setRestoreMonitorAudioOnOff(config.audio?.restoreMonitorAudioOnOff ?? true);
    setPbpOnVcp(config.split?.pbpOnVcp ?? "");
    setPbpOnValue(
      config.split?.pbpOnValue !== null && config.split?.pbpOnValue !== undefined
        ? String(config.split.pbpOnValue)
        : ""
    );
    setPbpOffVcp(config.split?.pbpOffVcp ?? "");
    setPbpOffValue(
      config.split?.pbpOffValue !== null && config.split?.pbpOffValue !== undefined
        ? String(config.split.pbpOffValue)
        : ""
    );
    setPbpSwapVcp(config.split?.pbpSwapVcp ?? "");
    setPbpSwapValue(
      config.split?.pbpSwapValue !== null && config.split?.pbpSwapValue !== undefined
        ? String(config.split.pbpSwapValue)
        : ""
    );

    setPeerEnabled(Boolean(config.peerRelay.enabled));
    setPeerUrl(config.peerRelay.windowsUrl || "");
    setPeerToken("");
    setModPbp(config.modules?.pbp ?? true);
    setModKvm(config.modules?.kvm ?? true);
    setKvmProvider(config.modules?.kvmProvider ?? "deskflow");
    setModAudio(config.modules?.audio ?? true);
    setAudioProvider(config.modules?.audioProvider ?? "sonobus-aoo");
    setMacLabel(config.modes.mac.label);
    setWinLabel(config.modes.windows.label);
    setSelectedVidPid(config.usbHubBinding?.vidPid ?? "");
  }, [config, open]);

  const primaryLabel = config?.modes.mac.label || t("settingsDlg.primaryFallback");
  const peerLabel = config?.modes.windows.label || t("settingsDlg.peerFallback");

  const layoutOptions: SelectOption[] = useMemo(
    () => [
      {
        value: "mac-left",
        label: t("settingsDlg.layoutOrder", { left: primaryLabel, right: peerLabel }),
      },
      {
        value: "mac-right",
        label: t("settingsDlg.layoutOrder", { left: peerLabel, right: primaryLabel }),
      },
    ],
    [t, primaryLabel, peerLabel]
  );

  const inputOptions: SelectOption[] = useMemo(
    () =>
      (config?.inputs ?? []).map((inp) => ({
        value: String(inp.vcpValue),
        label: `${inp.portLabel} (${inp.hex})`,
      })),
    [config?.inputs]
  );

  const bounceOptions: SelectOption[] = useMemo(
    () => [{ value: "", label: t("settingsDlg.noBounce") }, ...inputOptions],
    [t, inputOptions]
  );

  const smartImageOptions: SelectOption[] = useMemo(
    () => [
      { value: "", label: t("settingsDlg.unchanged") },
      ...SMART_IMAGE_MODES.map((m) => ({ value: String(m.value), label: m.label })),
    ],
    [t]
  );

  const colorTempOptions: SelectOption[] = useMemo(
    () => [
      { value: "", label: t("settingsDlg.unchanged") },
      ...COLOR_TEMP_MODES.map((m) => ({ value: String(m.value), label: m.label })),
    ],
    [t]
  );

  const optNum = (s: string): number | null => {
    const trimmed = s.trim();
    if (!trimmed) return null;
    const n = Number.parseInt(trimmed, trimmed.toLowerCase().startsWith("0x") ? 16 : 10);
    return Number.isInteger(n) ? n : null;
  };

  const handleDetectUsb = async () => {
    if (usbDevicesLoading) return;
    setUsbDevicesLoading(true);
    const res = await fetchUsbDevices();
    setUsbDevicesLoading(false);
    if (res.ok && Array.isArray(res.devices)) {
      setUsbDevices(res.devices);
      if (!selectedVidPid && res.devices[0]) {
        setSelectedVidPid(res.devices[0].vidPid);
      }
      if (res.devices.length === 0) {
        toast.info(t("settingsDlg.noUsbDevices"));
      }
    } else {
      toast.error(t("settingsDlg.usbInspectFailed"));
    }
  };

  const handleBindUsbHub = async (clear = false) => {
    if (usbLearning) return;
    if (!clear && !selectedVidPid) return;
    setUsbLearning(true);
    const matchedDev = usbDevices.find((d) => d.vidPid === selectedVidPid);
    const res = await postLearnUsbHub(
      clear ? { clear: true } : { vidPid: selectedVidPid, label: matchedDev?.name }
    );
    setUsbLearning(false);
    if (res.ok && res.config) {
      onSaved(res.config);
      if (clear) setSelectedVidPid("");
      toast.success(
        clear
          ? t("settingsDlg.usbCleared")
          : t("settingsDlg.usbBound", { vidPid: res.usbHubBinding?.vidPid ?? selectedVidPid })
      );
    } else {
      toast.error(res.error ?? t("settingsDlg.usbBindFailed"));
    }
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
      toast.success(
        t("settingsDlg.resetDone", { profile: res.profileId ?? res.config.profileId })
      );
    } else {
      toast.error(t("settingsDlg.resetFailed"));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!config || saving || tab === "security" || tab === "logs") return;
    setSaving(true);
    const res = await putConfig({
      modules: {
        pbp: modPbp,
        kvm: modKvm,
        kvmProvider,
        audio: modAudio,
        audioProvider,
        peerRelay: peerEnabled,
      },
      modes: {
        mac: {
          ...config.modes.mac,
          label: macLabel.trim() || config.modes.mac.label,
          inputVcp: Number(macInput),
          usbBounceInputVcp: optNum(macBounce),
          usbVcp: macUsbVcp.trim(),
          usbValue: optNum(macUsbVal),
          brightness: optNum(macBright),
          smartImage: optNum(macSmart),
          colorTemp: optNum(macColor),
        },
        windows: {
          ...config.modes.windows,
          label: winLabel.trim() || config.modes.windows.label,
          inputVcp: Number(winInput),
          usbBounceInputVcp: optNum(winBounce),
          usbVcp: winUsbVcp.trim(),
          usbValue: optNum(winUsbVal),
          brightness: optNum(winBright),
          smartImage: optNum(winSmart),
          colorTemp: optNum(winColor),
        },
      },
      split: {
        ...config.split,
        layout: splitLayout,
        autoWatchPbp,
        autoManageDeskflow,
        autoStartDeskflowOnSplit,
        swapCmdCtrlOnWindows: swapCmdCtrl,
        pbpOnVcp: pbpOnVcp.trim(),
        pbpOnValue: optNum(pbpOnValue),
        pbpOffVcp: pbpOffVcp.trim(),
        pbpOffValue: optNum(pbpOffValue),
        pbpSwapVcp: pbpSwapVcp.trim(),
        pbpSwapValue: optNum(pbpSwapValue),
      },
      audio: {
        ...config.audio,
        autoManageWithMode: autoManageAudio,
        audioOnWindowsMode,
        restoreMonitorAudioOnOff,
      },
      peerRelay: {
        enabled: peerEnabled,
        windowsUrl: peerUrl.trim(),
        ...(peerToken.trim() ? { token: peerToken.trim() } : {}),
      },
    });
    setSaving(false);
    if (res.ok && res.config) {
      onSaved(res.config);
      onOpenChange(false);
      toast.success(t("settingsDlg.saved"));
    } else {
      toast.error(t("settingsDlg.saveFailed"));
    }
  };

  return (
    <ModalShell
      open={open}
      onOpenChange={onOpenChange}
      maxWidthClass="w-[min(560px,calc(100vw-24px))]"
    >
      <ModalHeader
        title={t("settingsDlg.title")}
        description={t("settingsDlg.subtitle")}
        closeLabel={t("settingsDlg.close")}
      />

      <Tabs.Root
        value={tab}
        onValueChange={(v) => handleTabChange(v as SettingsTab)}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="shrink-0 px-3 pb-3 sm:px-5">
          <SegmentedTabsList
            activeValue={tab}
            items={[
              {
                value: "workflow",
                label: t("settingsDlg.tabPbp"),
                icon: <SlidersHorizontal className="hidden h-3.5 w-3.5 shrink-0 sm:inline" />,
              },
              {
                value: "modes",
                label: t("settingsDlg.tabDisplays"),
                icon: <Monitor className="hidden h-3.5 w-3.5 shrink-0 sm:inline" />,
              },
              {
                value: "security",
                label: t("settingsDlg.tabSecurity"),
                icon: <ShieldCheck className="hidden h-3.5 w-3.5 shrink-0 sm:inline" />,
              },
              {
                value: "logs",
                label: t("settingsDlg.tabLogs"),
                icon: <ScrollText className="hidden h-3.5 w-3.5 shrink-0 sm:inline" />,
              },
            ]}
          />
        </div>

        <div className="h-px w-full shrink-0 bg-line/70" />

        <ModalBody>
          {!config ? (
            <SettingsModalSkeleton />
          ) : (
            <>
              <form
                id="panedeck-settings-form"
                onSubmit={handleSubmit}
                hidden={tab === "security" || tab === "logs"}
                className="flex flex-col gap-5"
              >
                <WorkflowSettingsTab
                  tabDir={tabDir}
                  config={config}
                  usbHub={usbHub}
                  busyAction={busyAction}
                  onRouteUsb={onRouteUsb}
                  layoutOptions={layoutOptions}
                  modPbp={modPbp}
                  setModPbp={setModPbp}
                  modKvm={modKvm}
                  setModKvm={setModKvm}
                  kvmProvider={kvmProvider}
                  setKvmProvider={setKvmProvider}
                  modAudio={modAudio}
                  setModAudio={setModAudio}
                  audioProvider={audioProvider}
                  setAudioProvider={setAudioProvider}
                  splitLayout={splitLayout}
                  setSplitLayout={setSplitLayout}
                  autoStartDeskflowOnSplit={autoStartDeskflowOnSplit}
                  setAutoStartDeskflowOnSplit={setAutoStartDeskflowOnSplit}
                  autoWatchPbp={autoWatchPbp}
                  setAutoWatchPbp={setAutoWatchPbp}
                  autoManageDeskflow={autoManageDeskflow}
                  setAutoManageDeskflow={setAutoManageDeskflow}
                  swapCmdCtrl={swapCmdCtrl}
                  setSwapCmdCtrl={setSwapCmdCtrl}
                  pbpOnVcp={pbpOnVcp}
                  setPbpOnVcp={setPbpOnVcp}
                  pbpOnValue={pbpOnValue}
                  setPbpOnValue={setPbpOnValue}
                  pbpOffVcp={pbpOffVcp}
                  setPbpOffVcp={setPbpOffVcp}
                  pbpOffValue={pbpOffValue}
                  setPbpOffValue={setPbpOffValue}
                  pbpSwapVcp={pbpSwapVcp}
                  setPbpSwapVcp={setPbpSwapVcp}
                  pbpSwapValue={pbpSwapValue}
                  setPbpSwapValue={setPbpSwapValue}
                  autoManageAudio={autoManageAudio}
                  setAutoManageAudio={setAutoManageAudio}
                  audioOnWindowsMode={audioOnWindowsMode}
                  setAudioOnWindowsMode={setAudioOnWindowsMode}
                  restoreMonitorAudioOnOff={restoreMonitorAudioOnOff}
                  setRestoreMonitorAudioOnOff={setRestoreMonitorAudioOnOff}
                  usbDevices={usbDevices}
                  usbDevicesLoading={usbDevicesLoading}
                  selectedVidPid={selectedVidPid}
                  setSelectedVidPid={setSelectedVidPid}
                  usbLearning={usbLearning}
                  onDetectUsb={handleDetectUsb}
                  onBindUsbHub={handleBindUsbHub}
                />

                <ModesSettingsTab
                  tabDir={tabDir}
                  config={config}
                  primaryLabel={primaryLabel}
                  peerLabel={peerLabel}
                  inputOptions={inputOptions}
                  bounceOptions={bounceOptions}
                  smartImageOptions={smartImageOptions}
                  colorTempOptions={colorTempOptions}
                  macLabel={macLabel}
                  setMacLabel={setMacLabel}
                  macInput={macInput}
                  setMacInput={setMacInput}
                  macBounce={macBounce}
                  setMacBounce={setMacBounce}
                  macBright={macBright}
                  setMacBright={setMacBright}
                  macSmart={macSmart}
                  setMacSmart={setMacSmart}
                  macColor={macColor}
                  setMacColor={setMacColor}
                  macUsbVcp={macUsbVcp}
                  setMacUsbVcp={setMacUsbVcp}
                  macUsbVal={macUsbVal}
                  setMacUsbVal={setMacUsbVal}
                  winLabel={winLabel}
                  setWinLabel={setWinLabel}
                  winInput={winInput}
                  setWinInput={setWinInput}
                  winBounce={winBounce}
                  setWinBounce={setWinBounce}
                  winBright={winBright}
                  setWinBright={setWinBright}
                  winSmart={winSmart}
                  setWinSmart={setWinSmart}
                  winColor={winColor}
                  setWinColor={setWinColor}
                  winUsbVcp={winUsbVcp}
                  setWinUsbVcp={setWinUsbVcp}
                  winUsbVal={winUsbVal}
                  setWinUsbVal={setWinUsbVal}
                  peerEnabled={peerEnabled}
                  setPeerEnabled={setPeerEnabled}
                  peerUrl={peerUrl}
                  setPeerUrl={setPeerUrl}
                  peerToken={peerToken}
                  setPeerToken={setPeerToken}
                  discoveringPeers={discoveringPeers}
                  discoveredPeers={discoveredPeers}
                  onDiscoverPeers={handleDiscoverPeers}
                  resetting={resetting}
                  onResetDisplayDefaults={handleResetDisplayDefaults}
                />
              </form>

              <Tabs.Content value="security" className="outline-none">
                <div
                  key="tab-security"
                  className={tabDir >= 0 ? "view-enter-right" : "view-enter-left"}
                >
                  <SecurityPanel
                    active={open && tab === "security"}
                    config={config}
                    onConfigSaved={onSaved}
                    onPinChanged={onPinChanged}
                    onPasskeyCountChanged={onPasskeyCountChanged}
                    onLoggedOut={onLoggedOut}
                  />
                </div>
              </Tabs.Content>

              <Tabs.Content value="logs" className="outline-none">
                <div
                  key="tab-logs"
                  className={tabDir >= 0 ? "view-enter-right" : "view-enter-left"}
                >
                  <ActivityLogsPanel
                    active={open && tab === "logs"}
                    latestEntry={latestLogEntry}
                  />
                </div>
              </Tabs.Content>
            </>
          )}
        </ModalBody>

        <div className="h-px w-full shrink-0 bg-line/70" />

        <ModalFooter>
          {tab === "security" || tab === "logs" ? (
            <Dialog.Close className="tactile inline-flex h-10 items-center justify-center rounded-[10px] bg-bay px-5 text-[13px] font-medium text-ink hover:bg-keycap-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-signal/60">
              {t("settingsDlg.done")}
            </Dialog.Close>
          ) : (
            <>
              <Dialog.Close className="tactile inline-flex h-10 items-center justify-center rounded-[10px] bg-bay px-4 text-[13px] font-medium text-ink-2 hover:bg-keycap-hover hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-signal/60">
                {t("settingsDlg.cancel")}
              </Dialog.Close>
              <button
                type="submit"
                form="panedeck-settings-form"
                disabled={saving || !config}
                aria-busy={saving || undefined}
                className="tactile inline-flex h-10 items-center justify-center gap-2 rounded-[10px] bg-signal px-5 text-[13px] font-semibold text-signal-fg hover:opacity-92 focus:outline-none focus-visible:ring-2 focus-visible:ring-signal/60 disabled:opacity-50"
              >
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>
                  {saving ? t("settingsDlg.saving") : t("settingsDlg.saveChanges")}
                </span>
              </button>
            </>
          )}
        </ModalFooter>
      </Tabs.Root>
    </ModalShell>
  );
}
