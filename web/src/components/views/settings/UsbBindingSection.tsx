import { Usb } from "lucide-react";
import { useI18n } from "../../../i18n";
import type { PublicMonitorConfig, UsbHubStatus } from "../../../lib/api";
import { ActionButton } from "../../ui/Button";
import { SettingSection } from "../../ui/FieldPrimitives";
import { SelectField } from "../../ui/SelectField";
import { StatusChip } from "../../ui/StatusChip";
import type { SettingsFormHandle } from "./useSettingsForm";

interface UsbBindingSectionProps {
  form: SettingsFormHandle;
  config: PublicMonitorConfig;
  usbHub: UsbHubStatus | null;
  busyAction: string | null;
  onRouteUsb?: (target: "mac" | "windows") => void;
}

export function UsbBindingSection({
  form,
  config,
  usbHub,
  busyAction,
  onRouteUsb,
}: UsbBindingSectionProps) {
  const { t } = useI18n();

  return (
    <>
      <SettingSection title={t("usbLearn.title")} accent="neutral">
        <div className="flex flex-col gap-2.5 py-1">
          <p className="text-[12px] leading-[1.45] text-ink-3">{t("usbLearn.desc")}</p>
          <div className="flex flex-wrap items-center gap-2">
            <ActionButton
              variant="bay"
              size="sm"
              loading={form.usbDevicesLoading}
              onClick={() => void form.handleDetectUsb()}
              className="text-ink"
            >
              <span>{t("usbLearn.detect")}</span>
            </ActionButton>
            {config.usbHubBinding?.vidPid && (
              <StatusChip tone="lock" size="sm" className="rounded-full">
                {t("usbLearn.bound")} {config.usbHubBinding.vidPid}
              </StatusChip>
            )}
            {config.usbHubBinding?.vidPid && (
              <ActionButton
                variant="ghost"
                size="sm"
                disabled={form.usbLearning}
                onClick={() => void form.handleBindUsbHub(true)}
                className="px-2.5 text-[12px] text-ink-3 hover:text-fault"
              >
                {t("usbLearn.clear")}
              </ActionButton>
            )}
          </div>
          {form.usbDevices.length > 0 && (
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-0 flex-1">
                <SelectField
                  value={form.selectedVidPid}
                  onValueChange={form.setSelectedVidPid}
                  options={form.usbDevices.map((d) => ({
                    value: d.vidPid,
                    label: `${d.vidPid} · ${d.name}${d.isHub ? " (Hub)" : ""}`,
                  }))}
                  ariaLabel={t("usbLearn.title")}
                />
              </div>
              <ActionButton
                variant="signal"
                size="md"
                disabled={!form.selectedVidPid}
                loading={form.usbLearning}
                onClick={() => void form.handleBindUsbHub(false)}
                className="shrink-0 px-3.5 text-[12.5px]"
              >
                <span>{t("usbLearn.bind")}</span>
              </ActionButton>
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
            <div role="group" aria-label={t("settings.usbManualTitle")} className="inline-flex h-10 shrink-0 items-center gap-1 rounded-[10px] bg-chassis/80 p-1">
              <ActionButton
                aria-pressed={usbHub?.hubAttachedToMac !== false}
                variant={
                  busyAction === "usb:mac"
                    ? "signal-soft"
                    : usbHub?.hubAttachedToMac !== false
                      ? "bay"
                      : "ghost"
                }
                size="xs"
                disabled={Boolean(busyAction)}
                loading={busyAction === "usb:mac"}
                onClick={() => onRouteUsb("mac")}
                className={`rounded-[7px] px-3 text-[12.5px] ${
                  busyAction === "usb:mac" || usbHub?.hubAttachedToMac !== false
                    ? "text-ink shadow-(--specular)"
                    : "text-ink-3 hover:text-ink"
                }`}
              >
                <span>{t("bridges.usbMac")}</span>
              </ActionButton>
              <ActionButton
                aria-pressed={usbHub?.hubAttachedToMac === false}
                variant={
                  busyAction === "usb:windows"
                    ? "signal-soft"
                    : usbHub?.hubAttachedToMac === false
                      ? "bay"
                      : "ghost"
                }
                size="xs"
                disabled={Boolean(busyAction)}
                loading={busyAction === "usb:windows"}
                onClick={() => onRouteUsb("windows")}
                className={`rounded-[7px] px-3 text-[12.5px] ${
                  busyAction === "usb:windows" || usbHub?.hubAttachedToMac === false
                    ? "text-ink shadow-(--specular)"
                    : "text-ink-3 hover:text-ink"
                }`}
              >
                <span>{t("bridges.usbWin")}</span>
              </ActionButton>
            </div>
          </div>
        </SettingSection>
      )}
    </>
  );
}
