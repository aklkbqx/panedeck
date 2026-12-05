import { Save } from "lucide-react";
import { useEffect } from "react";
import { useConsoleActions } from "../../hooks/useConsoleActions";
import { useI18n } from "../../i18n";
import { useConfirm, useConsoleNav, useConsoleTelemetry } from "../../state";
import { ActionButton } from "../ui/Button";
import { SettingsModalSkeleton } from "../ui/Skeleton";
import { StatusChip } from "../ui/StatusChip";
import { ViewHeader } from "./ViewHeader";
import { HostsRemoteSettingsCard } from "./settings/HostsRemoteSettingsCard";
import { ModesSettingsCard } from "./settings/ModesSettingsCard";
import { PeerAndProfileCard } from "./settings/PeerAndProfileCard";
import { useSettingsForm } from "./settings/useSettingsForm";
import { WorkflowSettingsCard } from "./settings/WorkflowSettingsCard";

export function SettingsView() {
  const { t } = useI18n();
  const requestConfirm = useConfirm();
  const { registerLeaveGuard } = useConsoleNav();
  const { state, busyAction, handleConfigSaved } = useConsoleTelemetry();
  const { handleRouteUsb } = useConsoleActions();
  const config = state?.config ?? null;

  const form = useSettingsForm({
    config,
    active: true,
    onSaved: handleConfigSaved,
  });

  useEffect(() => {
    if (!form.isDirty) {
      registerLeaveGuard(null);
      return;
    }
    registerLeaveGuard(async () =>
      requestConfirm({
        tone: "warning",
        title: t("confirm.discardSettingsTitle"),
        description: t("confirm.discardSettingsDesc"),
        confirmLabel: t("confirm.discardSettingsBtn"),
      })
    );
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      registerLeaveGuard(null);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [form.isDirty, registerLeaveGuard, requestConfirm, t]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5">
      <ViewHeader
        title={t("settingsDlg.title")}
        description={t("settingsDlg.subtitle")}
        badge={
          config?.profileId ? (
            <StatusChip tone="neutral" size="sm">
              {config.profileId}
            </StatusChip>
          ) : undefined
        }
        action={
          <ActionButton
            type="submit"
            form="panedeck-settings-view-form"
            variant="signal"
            size="md"
            loading={form.saving}
            disabled={!config}
            className="px-5"
          >
            {!form.saving && <Save className="h-3.5 w-3.5" />}
            <span>{form.saving ? t("settingsDlg.saving") : t("settingsDlg.saveChanges")}</span>
          </ActionButton>
        }
      />

      {!config ? (
        <SettingsModalSkeleton />
      ) : (
        <form
          id="panedeck-settings-view-form"
          onSubmit={(e) => void form.handleSubmit(e)}
          className="flex flex-col gap-5"
        >
          <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2">
            <div className="min-w-0">
              <WorkflowSettingsCard
                form={form}
                config={config}
                usbHub={state?.usbHub ?? null}
                busyAction={busyAction}
                onRouteUsb={(target) => void handleRouteUsb(target)}
              />
            </div>

            <div className="flex min-w-0 flex-col gap-5">
              <HostsRemoteSettingsCard form={form} />
              <ModesSettingsCard form={form} />
              <PeerAndProfileCard form={form} config={config} />
            </div>
          </div>

          <div className="flex items-center justify-end pt-2">
            <ActionButton
              type="submit"
              variant="signal"
              size="md"
              loading={form.saving}
              disabled={!config}
              className="w-full px-6 sm:w-auto"
            >
              {!form.saving && <Save className="h-3.5 w-3.5" />}
              <span>{form.saving ? t("settingsDlg.saving") : t("settingsDlg.saveChanges")}</span>
            </ActionButton>
          </div>
        </form>
      )}
    </div>
  );
}
