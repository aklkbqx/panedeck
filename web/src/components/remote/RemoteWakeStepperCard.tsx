import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  MonitorPlay,
  Radio,
  RotateCcw,
  Settings,
  Touchpad,
  Wifi,
  X,
  Zap,
} from "lucide-react";
import { useElapsedSeconds } from "../../hooks/useElapsedSeconds";
import { useI18n, type MessageKey } from "../../i18n";
import type { HostNode, WakeStage } from "../../lib/api";
import type { RemoteLifecycleStatus, WakeProgressInfo } from "../../state/ConsoleRemoteContext";
import { AlertBanner } from "../ui/AlertBanner";
import { ActionButton } from "../ui/Button";
import { StatusChip } from "../ui/StatusChip";

interface RemoteWakeStepperCardProps {
  host: HostNode;
  progress: WakeProgressInfo;
  remoteStatus: RemoteLifecycleStatus;
  onCancel: () => void;
  onResendWol: () => void;
  onConnectAnyway: () => void;
  onSwitchTouchpad: () => void;
  onOpenSettings: () => void;
  onOpenLogs: () => void;
}

const STEP_INDEX: Record<WakeStage, number> = {
  idle: 0,
  sending_magic: 1,
  probing_network: 2,
  agent_ready: 3,
  remote_ready: 3,
  failed: 2,
};

function resolveErrorMessageKey(error?: string, hint?: string, os?: string): MessageKey {
  if (
    hint === "macos_shutdown_not_wakeable" ||
    (os === "macos" && (error === "wol_no_response" || error === "network_timeout"))
  ) {
    return "remote.errMacosShutdown";
  }
  if (error === "wol_mac_not_configured" || hint === "configure_wol_mac") {
    return "remote.errWolMacMissing";
  }
  if (error === "wol_send_failed") {
    return "remote.errWakeSendFailed";
  }
  if (error === "cancelled") {
    return "remote.errWakeCancelled";
  }
  if (error === "agent_timeout") {
    return "remote.errAgentTimeout";
  }
  if (error === "agent_ready_remote_offline" || error === "remote_service_timeout") {
    return "remote.errRemoteOffline";
  }
  if (error === "relay_unreachable" || error === "no_wol_relay") {
    return "remote.errRelayUnreachable";
  }
  if (error === "step_up_required" || error === "step_up_cancelled") {
    return "remote.errStepUpCancelled";
  }
  if (error === "network_timeout") {
    return "remote.errNetworkTimeout";
  }
  if (error === "wol_no_response" || error === "timeout") {
    return "remote.errWolTimeout";
  }
  return "remote.errGeneric";
}

const RECOVERY_CTA_CLASS = "min-h-[40px] sm:min-h-[32px]";

/**
 * 5-step One-Tap "Wake & Remote" progress stepper driven by WS `host_wake_progress` events.
 * Uses leaf `useElapsedSeconds` and custom token-styled `role="progressbar"` (zero `<progress>`).
 */
export function RemoteWakeStepperCard({
  host,
  progress,
  remoteStatus,
  onCancel,
  onResendWol,
  onConnectAnyway,
  onSwitchTouchpad,
  onOpenSettings,
  onOpenLogs,
}: RemoteWakeStepperCardProps) {
  const { t } = useI18n();
  const isFailed = progress.stage === "failed";
  const isConnectingStream = remoteStatus === "connecting";
  const elapsedSec = useElapsedSeconds(isFailed ? null : progress.startedAt, 250);

  const activeIdx = isConnectingStream ? 4 : STEP_INDEX[progress.stage];

  const steps: Array<{ key: string; label: string }> = [
    { key: "offline", label: t("remote.stepOffline") },
    { key: "wol", label: t("remote.stepSendingWol") },
    { key: "probe", label: t("remote.stepProbing") },
    { key: "ready", label: t("remote.stepHostReady") },
    { key: "stream", label: t("remote.stepConnecting") },
  ];

  const pct = isFailed
    ? 100
    : isConnectingStream
      ? 92
      : progress.stage === "remote_ready"
        ? 82
        : progress.stage === "agent_ready"
          ? 70
          : progress.stage === "probing_network"
            ? Math.min(64, 28 + Math.round((progress.attempt / Math.max(1, progress.maxAttempts)) * 36))
            : 18;

  const errorKey = resolveErrorMessageKey(progress.error, progress.recoveryHint, host.os);

  return (
    <section className="flex flex-col gap-3.5 rounded-[16px] bg-well/90 p-4 shadow-(--specular)">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-signal-dim text-signal">
            {isFailed ? (
              <AlertTriangle className="h-4 w-4 text-fault" />
            ) : isConnectingStream ? (
              <MonitorPlay className="h-4 w-4 animate-pulse" />
            ) : (
              <Zap className="h-4 w-4" />
            )}
          </span>
          <div className="min-w-0">
            <h3 className="truncate text-[14px] font-semibold text-ink">{host.label}</h3>
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-ink-3 tabular-nums">
              {progress.via && <span>{t("remote.wakeVia", { via: progress.via })}</span>}
              {!isFailed && progress.stage === "probing_network" && (
                <span>
                  {t("remote.probeAttempt", {
                    attempt: progress.attempt,
                    max: progress.maxAttempts,
                  })}
                </span>
              )}
              {!isFailed && (
                <span>{t("remote.elapsedSec", { sec: Math.floor(elapsedSec) })}</span>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <StatusChip tone={isFailed ? "fault" : activeIdx >= 3 ? "lock" : "signal"} size="sm">
            {!isFailed && <Loader2 className="h-3 w-3 animate-spin" />}
            <span>{steps[Math.min(activeIdx, steps.length - 1)]?.label}</span>
          </StatusChip>
          {!isFailed && (
            <ActionButton
              variant="bay"
              size="xs"
              iconOnly
              onClick={onCancel}
              aria-label={t("remote.cancelWake")}
              className="min-h-[40px] min-w-[40px] sm:min-h-[32px] sm:min-w-[32px]"
            >
              <X className="h-3.5 w-3.5" />
            </ActionButton>
          )}
        </div>
      </div>

      {/* Custom token-styled progress track (no native <progress>) */}
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-label={host.label}
        className="h-1.5 w-full overflow-hidden rounded-full bg-chassis/85"
      >
        <div
          style={{ width: `${pct}%` }}
          className={`h-full rounded-full transition-[width] duration-300 ease-out ${
            isFailed ? "bg-fault" : activeIdx >= 3 ? "bg-lock" : "bg-signal"
          }`}
        />
      </div>

      {/* 5-step horizontal strip */}
      <div className="grid grid-cols-5 gap-1.5">
        {steps.map((step, idx) => {
          const done = !isFailed && idx < activeIdx;
          const current = idx === activeIdx;
          return (
            <div
              key={step.key}
              className={`flex flex-col items-center gap-1 rounded-[8px] px-1 py-1.5 text-center ${
                current
                  ? isFailed
                    ? "bg-fault-dim text-fault"
                    : "bg-signal-dim text-signal"
                  : done
                    ? "bg-lock-dim/70 text-lock"
                    : "bg-chassis/55 text-ink-4"
              }`}
            >
              {done ? (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              ) : current && !isFailed ? (
                idx === 2 ? (
                  <Wifi className="h-3.5 w-3.5 shrink-0 animate-pulse" />
                ) : (
                  <Radio className="h-3.5 w-3.5 shrink-0 animate-pulse" />
                )
              ) : (
                <span className="h-1.5 w-1.5 rounded-full bg-current opacity-60" />
              )}
              <span className="w-full truncate text-[10px] font-medium leading-tight">
                {step.label}
              </span>
            </div>
          );
        })}
      </div>

      {isFailed && (
        <AlertBanner
          tone="fault"
          icon={<AlertTriangle className="h-4 w-4" />}
          title={t(errorKey)}
          action={
            <div className="flex flex-wrap items-center gap-1.5">
              <ActionButton variant="signal-soft" size="xs" onClick={onResendWol} className={RECOVERY_CTA_CLASS}>
                <RotateCcw className="h-3 w-3" />
                <span>{t("remote.actionResendWol")}</span>
              </ActionButton>
              <ActionButton variant="bay" size="xs" onClick={onConnectAnyway} className={RECOVERY_CTA_CLASS}>
                <MonitorPlay className="h-3 w-3" />
                <span>{t("remote.actionConnectAnyway")}</span>
              </ActionButton>
              <ActionButton variant="bay" size="xs" onClick={onSwitchTouchpad} className={RECOVERY_CTA_CLASS}>
                <Touchpad className="h-3 w-3" />
                <span>{t("remote.actionSwitchTouchpad")}</span>
              </ActionButton>
              <ActionButton variant="ghost" size="xs" onClick={onOpenSettings} className={RECOVERY_CTA_CLASS}>
                <Settings className="h-3 w-3" />
                <span>{t("remote.actionOpenSettings")}</span>
              </ActionButton>
              <ActionButton variant="ghost" size="xs" onClick={onOpenLogs} className={RECOVERY_CTA_CLASS}>
                <span>{t("remote.actionOpenLogs")}</span>
              </ActionButton>
            </div>
          }
        />
      )}
    </section>
  );
}
