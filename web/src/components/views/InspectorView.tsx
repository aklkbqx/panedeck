import { RefreshCw } from "lucide-react";
import { useI18n } from "../../i18n";
import { useConsoleTelemetry } from "../../state";
import { MonitorInspectorPanel } from "../MonitorInspectorPanel";
import { ActionButton } from "../ui/Button";
import { StatusChip } from "../ui/StatusChip";
import { ViewHeader } from "./ViewHeader";

export function InspectorView() {
  const { t } = useI18n();
  const { state, refreshing, load } = useConsoleTelemetry();
  const edidPnp = state?.display?.edidPnp ?? state?.matchedProfile?.profile.edidPnp ?? null;

  return (
    <div className="view-enter-up flex min-h-0 flex-1 flex-col gap-5">
      <ViewHeader
        title={t("inspector.title")}
        description={t("inspector.subtitle")}
        badge={edidPnp ? <StatusChip tone="signal" size="sm">EDID {edidPnp}</StatusChip> : undefined}
        action={
          <ActionButton
            variant="well"
            size="sm"
            disabled={refreshing}
            aria-busy={refreshing || undefined}
            onClick={() => void load(false, { full: true })}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${refreshing ? "animate-spin text-signal" : "text-ink-2"}`}
            />
            <span>{t("logs.refresh")}</span>
          </ActionButton>
        }
      />

      <MonitorInspectorPanel
        state={state}
        onRefresh={() => void load(true, { full: true })}
        hideHeader
      />
    </div>
  );
}
