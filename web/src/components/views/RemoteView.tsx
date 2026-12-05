import {
  AlertTriangle,
  Maximize2,
  MonitorPlay,
  PowerOff,
  RefreshCw,
  RotateCcw,
  Settings,
  Touchpad,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type { HostNode, HostRuntimeStatus, RemoteProvider } from "../../lib/api";
import { fetchRemoteSessions } from "../../lib/api-remote";
import { useConsoleNav, useConsoleTelemetry } from "../../state";
import { useConsoleRemote } from "../../state/ConsoleRemoteContext";
import { readLastRemoteHostId } from "../../state/remote-context-types";
import { resolveRemoteErrorKey } from "../../state/remote-live-client";
import { RemoteHostCard } from "../remote/RemoteHostCard";
import { RemoteWakeStepperCard } from "../remote/RemoteWakeStepperCard";
import { AlertBanner } from "../ui/AlertBanner";
import { ActionButton } from "../ui/Button";
import { StatusChip } from "../ui/StatusChip";
import { ViewHeader } from "./ViewHeader";

function RemoteActiveBanners({ hosts }: { hosts: HostNode[] }) {
  const { t } = useI18n();
  const { setActiveView } = useConsoleNav();
  const remote = useConsoleRemote();
  const wakingEntries = Object.values(remote.wakeProgressByHost);
  const hostLabel = remote.activeHost?.label ?? remote.activeHostId ?? "";
  const showErrorBanner =
    remote.status === "error" &&
    Boolean(remote.errorMessage) &&
    !(remote.activeHostId && remote.wakeProgressByHost[remote.activeHostId]?.stage === "failed");
  const isGatewayUnconfigured =
    remote.errorMessage === "remote_gateway_not_configured" ||
    remote.errorMessage === "rdp_sidecar_not_configured";

  return (
    <>
      {showErrorBanner && (
        <AlertBanner
          tone="fault"
          icon={<AlertTriangle className="h-4 w-4" />}
          title={
            hostLabel
              ? `${t("remote.errConnectionTitle")} · ${hostLabel}`
              : t("remote.errConnectionTitle")
          }
          description={t(resolveRemoteErrorKey(remote.errorMessage))}
          action={
            <div className="flex flex-wrap items-center gap-1.5">
              {remote.activeHostId && remote.errorMessage === "host_session_active" && (
                <ActionButton
                  variant="signal"
                  size="xs"
                  onClick={() =>
                    void remote.connectHost(remote.activeHostId!, {
                      takeover: true,
                      touchpadOnly: remote.activeProvider === "touchpad-only",
                    })
                  }
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>{t("remote.actionTakeover")}</span>
                </ActionButton>
              )}
              {remote.activeHostId && remote.errorMessage !== "host_session_active" && !isGatewayUnconfigured && (
                <ActionButton
                  variant="signal-soft"
                  size="xs"
                  onClick={() => void remote.retryReconnect()}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>{t("remote.actionRetryStream")}</span>
                </ActionButton>
              )}
              {remote.activeHostId && remote.activeProvider !== "touchpad-only" && (
                <ActionButton
                  variant="bay"
                  size="xs"
                  onClick={() =>
                    void remote.connectHost(remote.activeHostId!, {
                      touchpadOnly: true,
                      takeover: true,
                    })
                  }
                >
                  <Touchpad className="h-3.5 w-3.5" />
                  <span>{t("remote.actionSwitchTouchpad")}</span>
                </ActionButton>
              )}
              <ActionButton
                variant="ghost"
                size="xs"
                iconOnly
                onClick={remote.dismissError}
                aria-label={t("remote.dismiss")}
              >
                <X className="h-3.5 w-3.5" />
              </ActionButton>
            </div>
          }
        />
      )}

      {remote.hasActiveSession && (
        <AlertBanner
          tone="lock"
          icon={<MonitorPlay className="h-4 w-4" />}
          title={t("remote.activeSessionBanner", { host: hostLabel })}
          action={
            <>
              <ActionButton variant="signal" size="xs" onClick={() => remote.setMinimized(false)}>
                <Maximize2 className="h-3.5 w-3.5" />
                <span>{t("remote.returnToSession")}</span>
              </ActionButton>
              <ActionButton variant="fault-soft" size="xs" onClick={() => void remote.disconnect()}>
                <PowerOff className="h-3.5 w-3.5" />
                <span>{t("remote.disconnect")}</span>
              </ActionButton>
            </>
          }
        />
      )}

      {wakingEntries.map((prog) => {
        const host = hosts.find((h) => h.id === prog.hostId);
        if (!host) return null;
        return (
          <RemoteWakeStepperCard
            key={prog.hostId}
            host={host}
            progress={prog}
            remoteStatus={remote.activeHostId === host.id ? remote.status : "idle"}
            onCancel={() => void remote.cancelWake(host.id)}
            onResendWol={() =>
              void remote.wakeHost(host.id, {
                autoConnectRemote: prog.autoConnectRemote,
                touchpadOnly: prog.touchpadOnly,
              })
            }
            onConnectAnyway={() => void remote.connectHost(host.id)}
            onSwitchTouchpad={() =>
              void remote.connectHost(host.id, { touchpadOnly: true, takeover: true })
            }
            onOpenSettings={() => setActiveView("settings")}
            onOpenLogs={() => setActiveView("logs")}
          />
        );
      })}
    </>
  );
}

function RemoteHostsSection({
  hosts,
  hostsStatus,
  defaultProvider,
  gatewayConfigured,
}: {
  hosts: HostNode[];
  hostsStatus: Record<string, HostRuntimeStatus>;
  defaultProvider: RemoteProvider;
  gatewayConfigured?: boolean;
}) {
  const { t } = useI18n();
  const { setActiveView } = useConsoleNav();
  const remote = useConsoleRemote();

  if (hosts.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 rounded-[16px] bg-well/80 px-6 py-14 text-center">
        <MonitorPlay className="h-7 w-7 text-signal" />
        <h2 className="text-[16px] font-medium text-ink">{t("remote.noHostsTitle")}</h2>
        <p className="max-w-md text-[12.5px] text-ink-3">{t("remote.noHostsDesc")}</p>
        <ActionButton variant="signal" size="md" onClick={() => setActiveView("settings")}>
          <Settings className="h-4 w-4" />
          <span>{t("remote.configureHostsBtn")}</span>
        </ActionButton>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {hosts.map((host) => (
        <RemoteHostCard
          key={host.id}
          host={host}
          runtime={hostsStatus[host.id]}
          defaultProvider={defaultProvider}
          gatewayConfigured={gatewayConfigured}
          isWaking={Boolean(
            remote.wakeProgressByHost[host.id] &&
              remote.wakeProgressByHost[host.id]?.stage !== "failed"
          )}
          isConnecting={remote.activeHostId === host.id && remote.status === "connecting"}
          onWakeAndRemote={() => void remote.startRemoteSession(host.id, { wakeFirst: true })}
          onConnect={() => void remote.connectHost(host.id)}
          onConnectTouchpad={() => void remote.connectHost(host.id, { touchpadOnly: true })}
          onWakeOnly={() => void remote.startWakeOnly(host.id)}
        />
      ))}
    </div>
  );
}

/**
 * Remote Lobby view (`activeView === "remote"`):
 * Prioritizes the last-used remote host for 1-tap mobile reach, handles `?action=touchpad`
 * PWA shortcut launches, and renders active Wake-and-Wait progress steppers.
 */
export function RemoteView() {
  const { t } = useI18n();
  const { setActiveView, pendingRemoteAction, consumePendingRemoteAction } = useConsoleNav();
  const { state, refreshing, load } = useConsoleTelemetry();
  const remote = useConsoleRemote();
  const consumedShortcutRef = useRef(false);
  const [gatewayConfigured, setGatewayConfigured] = useState<boolean | undefined>(undefined);

  useEffect(() => {
    let active = true;
    void fetchRemoteSessions().then((res) => {
      if (!active || !res.ok) return;
      if (typeof res.gatewayConfigured === "boolean") {
        setGatewayConfigured(res.gatewayConfigured);
      }
    });
    return () => {
      active = false;
    };
  }, [state?.timestamp]);

  const rawHosts = state?.config.hosts ?? [];
  const orderedHosts = useMemo(() => {
    if (rawHosts.length <= 1) return rawHosts;
    const lastId = readLastRemoteHostId();
    if (!lastId) return rawHosts;
    const idx = rawHosts.findIndex((h) => h.id === lastId);
    if (idx <= 0) return rawHosts;
    return [rawHosts[idx]!, ...rawHosts.slice(0, idx), ...rawHosts.slice(idx + 1)];
  }, [rawHosts]);

  useEffect(() => {
    if (pendingRemoteAction !== "touchpad" || consumedShortcutRef.current) return;
    if (orderedHosts.length === 0) return;
    consumedShortcutRef.current = true;
    consumePendingRemoteAction();
    if (!remote.hasActiveSession) {
      void remote.connectHost(orderedHosts[0]!.id, { touchpadOnly: true });
    }
  }, [consumePendingRemoteAction, orderedHosts, pendingRemoteAction, remote]);

  const badgeTone = remote.hasActiveSession ? "lock" : remote.anyHostWaking ? "signal" : "neutral";
  const badgeLabel = remote.hasActiveSession
    ? t("kvmLab.active")
    : remote.anyHostWaking
      ? t("hosts.waking")
      : t("bridges.stopped");

  return (
    <div className="view-enter-up flex min-h-0 flex-1 flex-col gap-5">
      <ViewHeader
        title={t("remote.title")}
        description={t("remote.subtitle")}
        badge={<StatusChip tone={badgeTone} size="sm">{badgeLabel}</StatusChip>}
        action={
          <>
            <ActionButton variant="well" size="sm" disabled={refreshing} onClick={() => void load(false)}>
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin text-signal" : "text-ink-2"}`} />
              <span>{t("logs.refresh")}</span>
            </ActionButton>
            <ActionButton variant="well" size="sm" onClick={() => setActiveView("settings")}>
              <Settings className="h-3.5 w-3.5 text-ink-2" />
              <span>{t("nav.settingsView")}</span>
            </ActionButton>
          </>
        }
      />
      <RemoteActiveBanners hosts={orderedHosts} />
      <RemoteHostsSection
        hosts={orderedHosts}
        hostsStatus={state?.hostsStatus ?? {}}
        defaultProvider={state?.config.modules?.remoteProvider ?? "apollo-webrtc"}
        gatewayConfigured={gatewayConfigured}
      />
    </div>
  );
}
