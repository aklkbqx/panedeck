import { useI18n } from "../../../i18n";
import { CollapsibleRow, FieldInput, SettingSection } from "../../ui/FieldPrimitives";
import { SelectField } from "../../ui/SelectField";
import { sanitizePercentInput, type SettingsFormHandle } from "./useSettingsForm";

interface ModesSettingsCardProps {
  form: SettingsFormHandle;
}

export function ModesSettingsCard({ form }: ModesSettingsCardProps) {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-5">
      <SettingSection title={`${form.primaryLabel} (Primary Host)`} accent="signal">
        <div className="flex flex-col gap-3 py-1">
          <FieldInput
            label={t("settingsDlg.primaryLabel")}
            value={form.macLabel}
            onChange={(e) => form.setMacLabel(e.target.value)}
            placeholder="Primary Host"
          />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <SelectField
              label={t("settingsDlg.primaryInput")}
              value={form.macInput}
              onValueChange={form.setMacInput}
              options={form.inputOptions}
            />
            <SelectField
              label={t("settingsDlg.usbBounce")}
              value={form.macBounce}
              onValueChange={form.setMacBounce}
              options={form.bounceOptions}
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <FieldInput
              label={t("settingsDlg.brightness")}
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={3}
              mono
              value={form.macBright}
              onChange={(e) => form.setMacBright(sanitizePercentInput(e.target.value))}
              placeholder={t("settingsDlg.keep")}
            />
            <SelectField
              label="SmartImage"
              value={form.macSmart}
              onValueChange={form.setMacSmart}
              options={form.smartImageOptions}
            />
            <SelectField
              label={t("settingsDlg.colorTemp")}
              value={form.macColor}
              onValueChange={form.setMacColor}
              options={form.colorTempOptions}
            />
          </div>
          <CollapsibleRow
            title={t("settingsDlg.primaryUsbVcpTitle")}
            subtitle={t("settingsDlg.primaryUsbVcpSub")}
          >
            <div className="grid grid-cols-2 gap-2.5">
              <FieldInput
                mono
                value={form.macUsbVcp}
                onChange={(e) => form.setMacUsbVcp(e.target.value)}
                placeholder="USB VCP (e.g. 0xE7)"
              />
              <FieldInput
                mono
                value={form.macUsbVal}
                onChange={(e) => form.setMacUsbVal(e.target.value)}
                placeholder="Value (e.g. 1)"
              />
            </div>
          </CollapsibleRow>
        </div>
      </SettingSection>

      <SettingSection title={`${form.peerLabel} (Peer Input)`} accent="signal">
        <div className="flex flex-col gap-3 py-1">
          <FieldInput
            label={t("settingsDlg.peerLabel")}
            value={form.winLabel}
            onChange={(e) => form.setWinLabel(e.target.value)}
            placeholder="Peer Host"
          />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <SelectField
              label="Input Source (0x60)"
              value={form.winInput}
              onValueChange={form.setWinInput}
              options={form.inputOptions}
            />
            <SelectField
              label={t("settingsDlg.peerBounce")}
              value={form.winBounce}
              onValueChange={form.setWinBounce}
              options={form.bounceOptions}
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <FieldInput
              label={t("settingsDlg.brightness")}
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={3}
              mono
              value={form.winBright}
              onChange={(e) => form.setWinBright(sanitizePercentInput(e.target.value))}
              placeholder={t("settingsDlg.keep")}
            />
            <SelectField
              label="SmartImage"
              value={form.winSmart}
              onValueChange={form.setWinSmart}
              options={form.smartImageOptions}
            />
            <SelectField
              label={t("settingsDlg.colorTemp")}
              value={form.winColor}
              onValueChange={form.setWinColor}
              options={form.colorTempOptions}
            />
          </div>
          <CollapsibleRow
            title={t("settingsDlg.peerUsbVcpTitle")}
            subtitle={t("settingsDlg.peerUsbVcpSub")}
          >
            <div className="grid grid-cols-2 gap-2.5">
              <FieldInput
                mono
                value={form.winUsbVcp}
                onChange={(e) => form.setWinUsbVcp(e.target.value)}
                placeholder="USB VCP (e.g. 0xE7)"
              />
              <FieldInput
                mono
                value={form.winUsbVal}
                onChange={(e) => form.setWinUsbVal(e.target.value)}
                placeholder="Value (e.g. 2)"
              />
            </div>
          </CollapsibleRow>
        </div>
      </SettingSection>
    </div>
  );
}
