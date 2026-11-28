import * as Tabs from "@radix-ui/react-tabs";
import { Loader2, Usb } from "lucide-react";
import { useI18n } from "../../i18n";
import type {
  AudioProvider,
  KvmProvider,
  PublicMonitorConfig,
  SplitLayout,
  UsbDeviceInfo,
  UsbHubStatus,
} from "../../lib/api";
import {
  CollapsibleRow,
  FieldInput,
  SettingSection,
} from "../ui/FieldPrimitives";
import { SelectField, type SelectOption } from "../ui/SelectField";
import { SettingToggleRow } from "../ui/ToggleSwitch";

export interface WorkflowSettingsTabProps {
  tabDir: number;
  config: PublicMonitorConfig;
  usbHub: UsbHubStatus | null;
  busyAction: string | null;
  onRouteUsb?: (target: "mac" | "windows") => void;
  layoutOptions: SelectOption[];
  modPbp: boolean;
  setModPbp: (v: boolean) => void;
  modKvm: boolean;
  setModKvm: (v: boolean) => void;
  kvmProvider: KvmProvider;
  setKvmProvider: (v: KvmProvider) => void;
  modAudio: boolean;
  setModAudio: (v: boolean) => void;
  audioProvider: AudioProvider;
  setAudioProvider: (v: AudioProvider) => void;
  splitLayout: SplitLayout;
  setSplitLayout: (v: SplitLayout) => void;
  autoStartDeskflowOnSplit: boolean;
  setAutoStartDeskflowOnSplit: (v: boolean) => void;
  autoWatchPbp: boolean;
  setAutoWatchPbp: (v: boolean) => void;
  autoManageDeskflow: boolean;
  setAutoManageDeskflow: (v: boolean) => void;
  swapCmdCtrl: boolean;
  setSwapCmdCtrl: (v: boolean) => void;
  pbpOnVcp: string;
  setPbpOnVcp: (v: string) => void;
  pbpOnValue: string;
  setPbpOnValue: (v: string) => void;
  pbpOffVcp: string;
  setPbpOffVcp: (v: string) => void;
  pbpOffValue: string;
  setPbpOffValue: (v: string) => void;
  pbpSwapVcp: string;
  setPbpSwapVcp: (v: string) => void;
  pbpSwapValue: string;
  setPbpSwapValue: (v: string) => void;
  autoManageAudio: boolean;
  setAutoManageAudio: (v: boolean) => void;
  audioOnWindowsMode: boolean;
  setAudioOnWindowsMode: (v: boolean) => void;
  restoreMonitorAudioOnOff: boolean;
  setRestoreMonitorAudioOnOff: (v: boolean) => void;
  usbDevices: UsbDeviceInfo[];
  usbDevicesLoading: boolean;
  selectedVidPid: string;
  setSelectedVidPid: (v: string) => void;
  usbLearning: boolean;
  onDetectUsb: () => Promise<void>;
  onBindUsbHub: (clear?: boolean) => Promise<void>;
}

export function WorkflowSettingsTab({
  tabDir,
  config,
  usbHub,
  busyAction,
  onRouteUsb,
  layoutOptions,
  modPbp,
  setModPbp,
  modKvm,
  setModKvm,
  kvmProvider,
  setKvmProvider,
  modAudio,
  setModAudio,
  audioProvider,
  setAudioProvider,
  splitLayout,
  setSplitLayout,
  autoStartDeskflowOnSplit,
  setAutoStartDeskflowOnSplit,
  autoWatchPbp,
  setAutoWatchPbp,
  autoManageDeskflow,
  setAutoManageDeskflow,
  swapCmdCtrl,
  setSwapCmdCtrl,
  pbpOnVcp,
  setPbpOnVcp,
  pbpOnValue,
  setPbpOnValue,
  pbpOffVcp,
  setPbpOffVcp,
  pbpOffValue,
  setPbpOffValue,
  pbpSwapVcp,
  setPbpSwapVcp,
  pbpSwapValue,
  setPbpSwapValue,
  autoManageAudio,
  setAutoManageAudio,
  audioOnWindowsMode,
  setAudioOnWindowsMode,
  restoreMonitorAudioOnOff,
  setRestoreMonitorAudioOnOff,
  usbDevices,
  usbDevicesLoading,
  selectedVidPid,
  setSelectedVidPid,
  usbLearning,
  onDetectUsb,
  onBindUsbHub,
}: WorkflowSettingsTabProps) {
  const { t } = useI18n();

  return (
    <Tabs.Content value="workflow" className="outline-none">
      <div
        key="tab-workflow"
        className={`flex flex-col gap-5 ${tabDir >= 0 ? "view-enter-right" : "view-enter-left"}`}
      >
        <SettingSection title={t("modules.sectionTitle")} accent="signal">
          <div className="divide-y divide-line/60">
            <SettingToggleRow
              title={t("modules.pbp")}
              description={t("modules.pbpDesc")}
              checked={modPbp}
              onCheckedChange={setModPbp}
              tone="signal"
            />
            <SettingToggleRow
              title={t("modules.kvm")}
              description={t("modules.kvmDesc")}
              checked={modKvm}
              onCheckedChange={setModKvm}
              tone="lock"
            />
            {modKvm && (
              <div className="py-2.5">
                <SelectField
                  label={t("modules.kvmProvider")}
                  value={kvmProvider}
                  onValueChange={(v) => setKvmProvider(v as KvmProvider)}
                  options={[
                    { value: "deskflow", label: "Deskflow" },
                    { value: "input-leap", label: "Input Leap" },
                    { value: "hardware-usb", label: t("settingsDlg.kvmHwUsb") },
                  ]}
                />
              </div>
            )}
            <SettingToggleRow
              title={t("modules.audio")}
              description={t("modules.audioDesc")}
              checked={modAudio}
              onCheckedChange={setModAudio}
              tone="lock"
            />
            {modAudio && (
              <div className="py-2.5">
                <SelectField
                  label={t("modules.audioProvider")}
                  value={audioProvider}
                  onValueChange={(v) => setAudioProvider(v as AudioProvider)}
                  options={[
                    { value: "sonobus-aoo", label: t("settingsDlg.audioSonoBus") },
                    { value: "native-os", label: t("settingsDlg.audioNativeOs") },
                  ]}
                />
              </div>
            )}
          </div>
        </SettingSection>

        <SettingSection title={t("settingsDlg.splitSection")} accent="lock">
          <div className="pt-1 pb-2.5">
            <SelectField
              label={t("settingsDlg.splitLayout")}
              value={splitLayout}
              onValueChange={(v) => setSplitLayout(v as SplitLayout)}
              options={layoutOptions}
            />
          </div>

          <div className="divide-y divide-line/60">
            <SettingToggleRow
              title={t("settingsDlg.autoStartKvmTitle")}
              description={t("settingsDlg.autoStartKvmDesc")}
              checked={autoStartDeskflowOnSplit}
              onCheckedChange={setAutoStartDeskflowOnSplit}
              tone="signal"
            />
            <SettingToggleRow
              title={t("settingsDlg.autoWatchPbpTitle")}
              description={t("settingsDlg.autoWatchPbpDesc")}
              checked={autoWatchPbp}
              onCheckedChange={setAutoWatchPbp}
              tone="lock"
            />
            <SettingToggleRow
              title={t("settingsDlg.autoManageKvmTitle")}
              description={t("settingsDlg.autoManageKvmDesc")}
              checked={autoManageDeskflow}
              onCheckedChange={setAutoManageDeskflow}
              tone="lock"
            />
            <SettingToggleRow
              title={t("settingsDlg.swapCmdCtrlTitle")}
              description={t("settingsDlg.swapCmdCtrlDesc")}
              checked={swapCmdCtrl}
              onCheckedChange={setSwapCmdCtrl}
              tone="signal"
            />
          </div>

          <div className="pt-2">
            <CollapsibleRow
              title={t("settingsDlg.pbpVcpTitle")}
              subtitle={t("settingsDlg.pbpVcpSub")}
            >
              <div className="grid grid-cols-2 gap-2.5">
                <FieldInput
                  mono
                  value={pbpOnVcp}
                  onChange={(e) => setPbpOnVcp(e.target.value)}
                  placeholder="PBP On VCP (0xA5)"
                />
                <FieldInput
                  mono
                  value={pbpOnValue}
                  onChange={(e) => setPbpOnValue(e.target.value)}
                  placeholder="Value (512)"
                />
                <FieldInput
                  mono
                  value={pbpOffVcp}
                  onChange={(e) => setPbpOffVcp(e.target.value)}
                  placeholder="PBP Off VCP"
                />
                <FieldInput
                  mono
                  value={pbpOffValue}
                  onChange={(e) => setPbpOffValue(e.target.value)}
                  placeholder="Value (0)"
                />
                <FieldInput
                  mono
                  value={pbpSwapVcp}
                  onChange={(e) => setPbpSwapVcp(e.target.value)}
                  placeholder="PBP Swap VCP"
                />
                <FieldInput
                  mono
                  value={pbpSwapValue}
                  onChange={(e) => setPbpSwapValue(e.target.value)}
                  placeholder="Value (1)"
                />
              </div>
            </CollapsibleRow>
          </div>
        </SettingSection>

        <SettingSection title={t("settingsDlg.audioSection")} accent="lock">
          <div className="divide-y divide-line/60">
            <SettingToggleRow
              title={t("settingsDlg.audioSyncTitle")}
              description={t("settingsDlg.audioSyncDesc")}
              checked={autoManageAudio}
              onCheckedChange={setAutoManageAudio}
              tone="lock"
            />
            <SettingToggleRow
              title={t("settingsDlg.audioOnPeerTitle")}
              description={t("settingsDlg.audioOnPeerDesc")}
              checked={audioOnWindowsMode}
              onCheckedChange={setAudioOnWindowsMode}
              tone="lock"
            />
            <SettingToggleRow
              title={t("settingsDlg.audioRestoreTitle")}
              description={t("settingsDlg.audioRestoreDesc")}
              checked={restoreMonitorAudioOnOff}
              onCheckedChange={setRestoreMonitorAudioOnOff}
              tone="signal"
            />
          </div>
        </SettingSection>

        <SettingSection title={t("usbLearn.title")} accent="neutral">
          <div className="flex flex-col gap-2.5 py-1">
            <p className="text-[12px] leading-[1.45] text-ink-3">{t("usbLearn.desc")}</p>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={usbDevicesLoading}
                onClick={() => void onDetectUsb()}
                className="tactile inline-flex h-9 items-center gap-1.5 rounded-[8px] bg-well px-3 text-[12.5px] font-medium text-ink hover:bg-keycap-hover disabled:opacity-50"
              >
                {usbDevicesLoading && <Loader2 className="h-3.5 w-3.5 animate-spin text-signal" />}
                <span>{t("usbLearn.detect")}</span>
              </button>
              {config.usbHubBinding?.vidPid && (
                <span className="rounded-full bg-well px-2.5 py-1 font-mono text-[11px] text-lock">
                  {t("usbLearn.bound")} {config.usbHubBinding.vidPid}
                </span>
              )}
              {config.usbHubBinding?.vidPid && (
                <button
                  type="button"
                  disabled={usbLearning}
                  onClick={() => void onBindUsbHub(true)}
                  className="tactile inline-flex h-9 items-center rounded-[8px] px-2.5 text-[12px] text-ink-3 hover:bg-well hover:text-fault disabled:opacity-50"
                >
                  {t("usbLearn.clear")}
                </button>
              )}
            </div>
            {usbDevices.length > 0 && (
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-0 flex-1">
                  <SelectField
                    value={selectedVidPid}
                    onValueChange={setSelectedVidPid}
                    options={usbDevices.map((d) => ({
                      value: d.vidPid,
                      label: `${d.vidPid} · ${d.name}${d.isHub ? " (Hub)" : ""}`,
                    }))}
                    ariaLabel={t("usbLearn.title")}
                  />
                </div>
                <button
                  type="button"
                  disabled={!selectedVidPid || usbLearning}
                  onClick={() => void onBindUsbHub(false)}
                  className="tactile inline-flex h-10 shrink-0 items-center gap-1.5 rounded-[10px] bg-signal px-3.5 text-[12.5px] font-semibold text-signal-fg hover:opacity-92 disabled:opacity-50"
                >
                  {usbLearning && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>{t("usbLearn.bind")}</span>
                </button>
              </div>
            )}
          </div>
        </SettingSection>

        {onRouteUsb && (
          <SettingSection title={t("settings.usbManualTitle")} accent="neutral">
            <div className="flex flex-col gap-3 py-1 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[13px] font-medium text-ink">
                  <Usb className="h-4 w-4 shrink-0 text-signal" />
                  <span>
                    {usbHub?.hubAttachedToMac !== false
                      ? t("bridges.usbOnPrimary")
                      : t("bridges.usbOnPeer")}
                    {usbHub?.peripherals && usbHub.peripherals.length > 0
                      ? ` · ${t("settingsDlg.devicesCount", { count: usbHub.peripherals.length })}`
                      : ""}
                  </span>
                </div>
                <p className="mt-1 text-[12px] leading-[1.45] text-ink-3">
                  {t("settings.usbManualDesc")}
                </p>
              </div>
              <div className="inline-flex h-10 shrink-0 items-center gap-1 rounded-[10px] bg-well p-1">
                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  aria-busy={busyAction === "usb:mac" || undefined}
                  onClick={() => onRouteUsb("mac")}
                  className={`tactile inline-flex h-8 items-center justify-center gap-1.5 rounded-[7px] px-3 text-[12.5px] ${
                    busyAction === "usb:mac"
                      ? "border border-signal bg-signal-dim font-medium text-ink opacity-100"
                      : usbHub?.hubAttachedToMac !== false
                        ? "border border-signal bg-bay font-medium text-ink"
                        : "text-ink-3 hover:text-ink"
                  } ${busyAction && busyAction !== "usb:mac" ? "opacity-50" : ""}`}
                >
                  {busyAction === "usb:mac" && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-signal" />
                  )}
                  <span>{t("bridges.usbMac")}</span>
                </button>
                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  aria-busy={busyAction === "usb:windows" || undefined}
                  onClick={() => onRouteUsb("windows")}
                  className={`tactile inline-flex h-8 items-center justify-center gap-1.5 rounded-[7px] px-3 text-[12.5px] ${
                    busyAction === "usb:windows"
                      ? "border border-signal bg-signal-dim font-medium text-ink opacity-100"
                      : usbHub?.hubAttachedToMac === false
                        ? "border border-signal bg-bay font-medium text-ink"
                        : "text-ink-3 hover:text-ink"
                  } ${busyAction && busyAction !== "usb:windows" ? "opacity-50" : ""}`}
                >
                  {busyAction === "usb:windows" && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-signal" />
                  )}
                  <span>{t("bridges.usbWin")}</span>
                </button>
              </div>
            </div>
          </SettingSection>
        )}
      </div>
    </Tabs.Content>
  );
}
