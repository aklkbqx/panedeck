import { useI18n } from "../../../i18n";
import type {
  AudioProvider,
  KvmProvider,
  PublicMonitorConfig,
  RemoteProvider,
  SplitLayout,
  UsbHubStatus,
} from "../../../lib/api";
import { CollapsibleRow, FieldInput, SettingSection } from "../../ui/FieldPrimitives";
import { SelectField } from "../../ui/SelectField";
import { SettingToggleRow } from "../../ui/ToggleSwitch";
import { UsbBindingSection } from "./UsbBindingSection";
import type { SettingsFormHandle } from "./useSettingsForm";

interface WorkflowSettingsCardProps {
  form: SettingsFormHandle;
  config: PublicMonitorConfig;
  usbHub: UsbHubStatus | null;
  busyAction: string | null;
  onRouteUsb?: (target: "mac" | "windows") => void;
}

export function WorkflowSettingsCard({
  form,
  config,
  usbHub,
  busyAction,
  onRouteUsb,
}: WorkflowSettingsCardProps) {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-5">
      <SettingSection title={t("modules.sectionTitle")} accent="signal">
        <div className="flex flex-col gap-1">
          <SettingToggleRow
            title={t("modules.pbp")}
            description={t("modules.pbpDesc")}
            checked={form.modPbp}
            onCheckedChange={form.setModPbp}
            tone="signal"
          />
          <SettingToggleRow
            title={t("modules.kvm")}
            description={t("modules.kvmDesc")}
            checked={form.modKvm}
            onCheckedChange={form.setModKvm}
            tone="lock"
          />
          {form.modKvm && (
            <div className="py-2.5">
              <SelectField
                label={t("modules.kvmProvider")}
                value={form.kvmProvider}
                onValueChange={(v) => form.setKvmProvider(v as KvmProvider)}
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
            checked={form.modAudio}
            onCheckedChange={form.setModAudio}
            tone="lock"
          />
          {form.modAudio && (
            <div className="py-2.5">
              <SelectField
                label={t("modules.audioProvider")}
                value={form.audioProvider}
                onValueChange={(v) => form.setAudioProvider(v as AudioProvider)}
                options={[
                  { value: "sonobus-aoo", label: t("settingsDlg.audioSonoBus") },
                  { value: "native-os", label: t("settingsDlg.audioNativeOs") },
                ]}
              />
            </div>
          )}
          <SettingToggleRow
            title={t("modules.wol")}
            description={t("modules.wolDesc")}
            checked={form.modWol}
            onCheckedChange={form.setModWol}
            tone="lock"
          />
          <SettingToggleRow
            title={t("modules.remote")}
            description={t("modules.remoteDesc")}
            checked={form.modRemote}
            onCheckedChange={form.setModRemote}
            tone="signal"
          />
          {form.modRemote && (
            <div className="py-2.5">
              <SelectField
                label={t("modules.remoteProvider")}
                value={form.remoteProvider}
                onValueChange={(v) => form.setRemoteProvider(v as RemoteProvider)}
                options={[
                  { value: "apollo-webrtc", label: t("remote.providerApollo") },
                  { value: "sunshine-webrtc", label: t("remote.providerSunshine") },
                  { value: "guacd-rdp-vnc", label: t("remote.providerGuacd") },
                  { value: "ironrdp-sidecar", label: t("remote.providerIronrdp") },
                  { value: "touchpad-only", label: t("remote.providerTouchpad") },
                  { value: "ipkvm", label: t("remote.providerIpkvm") },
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
            value={form.splitLayout}
            onValueChange={(v) => form.setSplitLayout(v as SplitLayout)}
            options={form.layoutOptions}
          />
        </div>
        <div className="flex flex-col gap-1">
          <SettingToggleRow
            title={t("settingsDlg.autoStartKvmTitle")}
            description={t("settingsDlg.autoStartKvmDesc")}
            checked={form.autoStartDeskflowOnSplit}
            onCheckedChange={form.setAutoStartDeskflowOnSplit}
            tone="signal"
          />
          <SettingToggleRow
            title={t("settingsDlg.autoGameLockTitle")}
            description={t("settingsDlg.autoGameLockDesc")}
            checked={form.autoGameLock}
            onCheckedChange={form.setAutoGameLock}
            tone="signal"
          />
          <SettingToggleRow
            title={t("settingsDlg.autoWatchPbpTitle")}
            description={t("settingsDlg.autoWatchPbpDesc")}
            checked={form.autoWatchPbp}
            onCheckedChange={form.setAutoWatchPbp}
            tone="lock"
          />
          <SettingToggleRow
            title={t("settingsDlg.autoManageKvmTitle")}
            description={t("settingsDlg.autoManageKvmDesc")}
            checked={form.autoManageDeskflow}
            onCheckedChange={form.setAutoManageDeskflow}
            tone="lock"
          />
          <SettingToggleRow
            title={t("settingsDlg.swapCmdCtrlTitle")}
            description={t("settingsDlg.swapCmdCtrlDesc")}
            checked={form.swapCmdCtrl}
            onCheckedChange={form.setSwapCmdCtrl}
            tone="signal"
          />
        </div>
        <div className="pt-2">
          <CollapsibleRow
            title={t("settingsDlg.pbpVcpTitle")}
            subtitle={t("settingsDlg.pbpVcpSub")}
          >
            <div className="grid grid-cols-2 gap-2.5">
              <FieldInput label={t("settingsDlg.pbpOnVcp")} mono value={form.pbpOnVcp} onChange={(e) => form.setPbpOnVcp(e.target.value)} placeholder="0xA5" />
              <FieldInput label={t("settingsDlg.pbpOnVal")} mono value={form.pbpOnValue} onChange={(e) => form.setPbpOnValue(e.target.value)} placeholder="512" />
              <FieldInput label={t("settingsDlg.pbpOffVcp")} mono value={form.pbpOffVcp} onChange={(e) => form.setPbpOffVcp(e.target.value)} placeholder="0xA5" />
              <FieldInput label={t("settingsDlg.pbpOffVal")} mono value={form.pbpOffValue} onChange={(e) => form.setPbpOffValue(e.target.value)} placeholder="0" />
              <FieldInput label={t("settingsDlg.pbpSwapVcp")} mono value={form.pbpSwapVcp} onChange={(e) => form.setPbpSwapVcp(e.target.value)} placeholder="0xF6" />
              <FieldInput label={t("settingsDlg.pbpSwapVal")} mono value={form.pbpSwapValue} onChange={(e) => form.setPbpSwapValue(e.target.value)} placeholder="1" />
            </div>
          </CollapsibleRow>
        </div>
      </SettingSection>

      <SettingSection title={t("settingsDlg.audioSection")} accent="lock">
        <div className="flex flex-col gap-1">
          <SettingToggleRow
            title={t("settingsDlg.audioSyncTitle")}
            description={t("settingsDlg.audioSyncDesc")}
            checked={form.autoManageAudio}
            onCheckedChange={form.setAutoManageAudio}
            tone="lock"
          />
          <SettingToggleRow
            title={t("settingsDlg.audioOnPeerTitle")}
            description={t("settingsDlg.audioOnPeerDesc")}
            checked={form.audioOnWindowsMode}
            onCheckedChange={form.setAudioOnWindowsMode}
            tone="lock"
          />
          <SettingToggleRow
            title={t("settingsDlg.audioRestoreTitle")}
            description={t("settingsDlg.audioRestoreDesc")}
            checked={form.restoreMonitorAudioOnOff}
            onCheckedChange={form.setRestoreMonitorAudioOnOff}
            tone="signal"
          />
        </div>
      </SettingSection>

      <UsbBindingSection
        form={form}
        config={config}
        usbHub={usbHub}
        busyAction={busyAction}
        onRouteUsb={onRouteUsb}
      />
    </div>
  );
}
