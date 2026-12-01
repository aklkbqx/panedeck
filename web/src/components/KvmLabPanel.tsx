import { Lock, RefreshCw, Sliders } from "lucide-react";
import { useI18n } from "../i18n";
import type { LogEntry, ModeSyncState, MonitorStatePayload } from "../lib/api";
import { ActivityLogsPanel } from "./ActivityLogsPanel";
import { ActionButton } from "./ui/Button";
import {
  AudioBridgeCard,
  KvmBridgeCard,
  NetworkEndpointsCard,
  UsbHubCard,
} from "./views/BridgeCards";

interface KvmLabPanelProps {
  state: MonitorStatePayload | null;
  busyAction: string | null;
  syncState?: ModeSyncState | null;
  refreshing?: boolean;
  latestLogEntry?: LogEntry | null;
  onToggleDeskflow: () => void;
  onToggleAudio: () => void;
  onSelectAudioOutput?: (deviceName: string) => void;
  onStopAllWorkflow: () => void;
  onWakeWindows: () => void;
  onRouteUsb?: (target: "mac" | "windows") => void;
  onSwapLayout?: () => void;
  onRefresh?: () => void;
  onOpenSetup?: () => void;
  onLockConsole?: () => void;
  hideLogs?: boolean;
}

/**
 * Clean responsive System, Bridges & Telemetry panel.
 * Delegates hardware telemetry cards to `views/BridgeCards` so desktop, tablet, and mobile share one source of truth.
 */
export function KvmLabPanel({
  state,
  busyAction,
  syncState = null,
  refreshing = false,
  latestLogEntry,
  onToggleDeskflow,
  onToggleAudio,
  onSelectAudioOutput,
  onStopAllWorkflow,
  onWakeWindows,
  onRouteUsb,
  onSwapLayout,
  onRefresh,
  onOpenSetup,
  onLockConsole,
  hideLogs = false,
}: KvmLabPanelProps) {
  const { t } = useI18n();
  const lockBusy = busyAction === "auth:logout";

  return (
    <div className="flex flex-col gap-4">
      {(onRefresh || onOpenSetup || onLockConsole) && (
        <section className="flex flex-col gap-2.5">
          <h3 className="text-base font-medium text-ink">{t("system.quickActions")}</h3>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {onRefresh && (
              <ActionButton
                variant="well"
                size="lg"
                disabled={refreshing}
                aria-busy={refreshing || undefined}
                onClick={onRefresh}
                className="w-full text-[13px] text-ink"
              >
                <RefreshCw
                  className={`h-4 w-4 ${refreshing ? "animate-spin text-signal" : "text-ink-2"}`}
                />
                <span>{t("system.refreshState")}</span>
              </ActionButton>
            )}
            {onOpenSetup && (
              <ActionButton
                variant="well"
                size="lg"
                onClick={onOpenSetup}
                className="w-full text-[13px] text-ink"
              >
                <Sliders className="h-4 w-4 text-ink-2" />
                <span>{t("system.openSetup")}</span>
              </ActionButton>
            )}
            {onLockConsole && (
              <ActionButton
                variant="well"
                size="lg"
                loading={lockBusy}
                onClick={onLockConsole}
                className="w-full text-[13px]"
              >
                {!lockBusy && <Lock className="h-4 w-4" />}
                <span>{t("system.lockConsole")}</span>
              </ActionButton>
            )}
          </div>
        </section>
      )}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <KvmBridgeCard
          state={state}
          busyAction={busyAction}
          syncState={syncState}
          onToggleDeskflow={onToggleDeskflow}
          onWakeWindows={onWakeWindows}
          onSwapLayout={onSwapLayout}
        />
        <AudioBridgeCard
          state={state}
          busyAction={busyAction}
          syncState={syncState}
          onToggleAudio={onToggleAudio}
          onSelectAudioOutput={onSelectAudioOutput}
          onStopAllWorkflow={onStopAllWorkflow}
        />
        <UsbHubCard
          state={state}
          busyAction={busyAction}
          syncState={syncState}
          onRouteUsb={onRouteUsb}
        />
        <NetworkEndpointsCard state={state} />
      </div>

      {!hideLogs && <ActivityLogsPanel active latestEntry={latestLogEntry} compact />}
    </div>
  );
}
