import { PowerOff, RefreshCw } from "lucide-react";
import { useConsoleActions } from "../../hooks/useConsoleActions";
import { useI18n } from "../../i18n";
import { useConfirm, useConsoleRemote, useConsoleTelemetry } from "../../state";
import { ActionButton } from "../ui/Button";
import { StatusChip } from "../ui/StatusChip";
import {
  AudioBridgeCard,
  KvmBridgeCard,
  NetworkEndpointsCard,
  UsbHubCard,
} from "./BridgeCards";
import { HostsPowerCard } from "./HostsPowerCard";
import { ViewHeader } from "./ViewHeader";

function BridgesHeaderActions({
  refreshing,
  anyBridgeActive,
  stopAllBusy,
  busyAction,
  onRefresh,
  onStopAll,
}: {
  refreshing: boolean;
  anyBridgeActive: boolean;
  stopAllBusy: boolean;
  busyAction: string | null;
  onRefresh: () => void;
  onStopAll: () => void;
}) {
  const { t } = useI18n();
  return (
    <>
      <ActionButton
        variant="well"
        size="sm"
        disabled={refreshing}
        aria-busy={refreshing || undefined}
        onClick={onRefresh}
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
          onClick={onStopAll}
        >
          {!stopAllBusy && <PowerOff className="h-3.5 w-3.5" />}
          <span>{t("bridges.stopAll")}</span>
        </ActionButton>
      )}
    </>
  );
}

export function BridgesView() {
  const { t } = useI18n();
  const requestConfirm = useConfirm();
  const { state, busyAction, syncState, refreshing, load } = useConsoleTelemetry();
  const remote = useConsoleRemote();
  const actions = useConsoleActions();
  const anyBridgeActive = Boolean(state?.kvm?.serverRunning || state?.audio?.active);
  const stopAllBusy = busyAction === "workflow:stop-all";
  const peerHost = state?.config.hosts?.find((h) => h.role === "peer") ?? state?.config.hosts?.[1];

  const handleStopAllWithConfirm = async () => {
    const ok = await requestConfirm({
      tone: "warning",
      title: t("confirm.stopAllBridgesTitle"),
      description: t("confirm.stopAllBridgesDesc"),
      confirmLabel: t("confirm.stopAllBridgesBtn"),
    });
    if (ok) void actions.handleStopAllWorkflow();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5">
      <ViewHeader
        title={t("bridges.title")}
        description={t("bridges.subtitle")}
        badge={
          <StatusChip tone={anyBridgeActive ? "lock" : "neutral"} size="sm">
            {anyBridgeActive ? t("kvmLab.active") : t("bridges.stopped")}
          </StatusChip>
        }
        action={
          <BridgesHeaderActions
            refreshing={refreshing}
            anyBridgeActive={anyBridgeActive}
            stopAllBusy={stopAllBusy}
            busyAction={busyAction}
            onRefresh={() => void load(false)}
            onStopAll={() => void handleStopAllWithConfirm()}
          />
        }
      />

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <div className="xl:col-span-2">
          <HostsPowerCard
            state={state}
            busyAction={busyAction}
            onWakeHost={(hostId) => void actions.handleWakeHost(hostId)}
            onHostPower={(hostId, hostLabel, action) =>
              void actions.handleHostPower(hostId, hostLabel, action)
            }
            onConnectRemote={(hostId, opts) => {
              remote.unlockAudio();
              void remote.connectHost(hostId, opts);
            }}
            onWakeAndRemote={(hostId) => {
              remote.unlockAudio();
              void remote.wakeHost(hostId, { autoConnectRemote: true });
            }}
          />
        </div>
        <KvmBridgeCard
          state={state}
          busyAction={busyAction}
          syncState={syncState}
          onToggleDeskflow={() => void actions.handleToggleDeskflow()}
          onWakeWindows={() =>
            peerHost ? void actions.handleWakeHost(peerHost.id) : void actions.handleWakeWindows()
          }
          onSwapLayout={() => void actions.handleSwapLayout()}
          onSetCursorLock={(mode, target) => void actions.handleSetCursorLock(mode, target)}
        />
        <AudioBridgeCard
          state={state}
          busyAction={busyAction}
          syncState={syncState}
          onToggleAudio={() => void actions.handleToggleAudio()}
          onSelectAudioOutput={(dev) => void actions.handleSelectAudioOutput(dev)}
          onStopAllWorkflow={() => void handleStopAllWithConfirm()}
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
