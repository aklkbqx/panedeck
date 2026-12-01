import { PowerOff, RefreshCw } from "lucide-react";
import { useConsoleActions } from "../../hooks/useConsoleActions";
import { useI18n } from "../../i18n";
import { useConsoleTelemetry } from "../../state";
import { ActionButton } from "../ui/Button";
import { StatusChip } from "../ui/StatusChip";
import {
  AudioBridgeCard,
  KvmBridgeCard,
  NetworkEndpointsCard,
  UsbHubCard,
} from "./BridgeCards";
import { ViewHeader } from "./ViewHeader";

export function BridgesView() {
  const { t } = useI18n();
  const { state, busyAction, syncState, refreshing, load } = useConsoleTelemetry();
  const actions = useConsoleActions();
  const anyBridgeActive = Boolean(state?.kvm?.serverRunning || state?.audio?.active);
  const stopAllBusy = busyAction === "workflow:stop-all";

  const headerAction = (
    <>
      <ActionButton
        variant="well"
        size="sm"
        disabled={refreshing}
        aria-busy={refreshing || undefined}
        onClick={() => void load(false)}
      >
        <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin text-signal" : "text-ink-2"}`} />
        <span>{t("logs.refresh")}</span>
      </ActionButton>
      {anyBridgeActive && (
        <ActionButton
          variant="fault-soft"
          size="sm"
          disabled={busyAction !== null}
          loading={stopAllBusy}
          onClick={() => void actions.handleStopAllWorkflow()}
        >
          {!stopAllBusy && <PowerOff className="h-3.5 w-3.5" />}
          <span>{t("bridges.stopAll")}</span>
        </ActionButton>
      )}
    </>
  );

  return (
    <div className="view-enter-up flex min-h-0 flex-1 flex-col gap-5">
      <ViewHeader
        title={t("bridges.title")}
        description={t("system.title")}
        badge={
          <StatusChip tone={anyBridgeActive ? "lock" : "neutral"} size="sm">
            {anyBridgeActive ? t("kvmLab.active") : t("bridges.stopped")}
          </StatusChip>
        }
        action={headerAction}
      />

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <KvmBridgeCard
          state={state}
          busyAction={busyAction}
          syncState={syncState}
          onToggleDeskflow={() => void actions.handleToggleDeskflow()}
          onWakeWindows={() => void actions.handleWakeWindows()}
          onSwapLayout={() => void actions.handleSwapLayout()}
        />
        <AudioBridgeCard
          state={state}
          busyAction={busyAction}
          syncState={syncState}
          onToggleAudio={() => void actions.handleToggleAudio()}
          onSelectAudioOutput={(dev) => void actions.handleSelectAudioOutput(dev)}
          onStopAllWorkflow={() => void actions.handleStopAllWorkflow()}
        />
        <UsbHubCard
          state={state}
          busyAction={busyAction}
          syncState={syncState}
          onRouteUsb={(target) => void actions.handleRouteUsb(target)}
        />
        <NetworkEndpointsCard state={state} />
      </div>
    </div>
  );
}
