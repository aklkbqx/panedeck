import { Popover } from "@heroui/react/popover";
import { Activity, Volume2 } from "lucide-react";
import { useI18n } from "../../i18n";
import type { RemoteQualityProfile } from "../../state/ConsoleRemoteContext";
import { useRemoteTelemetry } from "../../state/remote-telemetry-store";
import { ActionButton } from "../ui/Button";
import { StatusChip } from "../ui/StatusChip";

interface RemoteTelemetryPopoverProps {
  qualityProfile: RemoteQualityProfile;
  onSelectQuality: (profile: RemoteQualityProfile) => void;
  audioUnlocked: boolean;
  audioMuted: boolean;
  onUnlockAudio: () => void;
}

/**
 * Isolated 1 Hz telemetry leaf subscribing to `useRemoteTelemetry()`.
 * Zero parent re-renders in RemoteStage or RemoteFloatingBar.
 */
export function RemoteTelemetryPopover({
  qualityProfile,
  onSelectQuality,
  audioUnlocked,
  audioMuted,
  onUnlockAudio,
}: RemoteTelemetryPopoverProps) {
  const { t } = useI18n();
  const stats = useRemoteTelemetry();

  const tone =
    stats.transport === "wss-webcodecs" || stats.packetLossPct > 2 || stats.rttMs > 90
      ? "signal"
      : stats.iceState === "failed"
        ? "fault"
        : "lock";

  const dotClass =
    tone === "lock" ? "bg-lock" : tone === "fault" ? "bg-fault" : "bg-signal";

  const mbps =
    stats.bitrateKbps >= 1000
      ? `${(stats.bitrateKbps / 1000).toFixed(1)}M`
      : `${stats.bitrateKbps}k`;

  const qualityItems: Array<{ id: RemoteQualityProfile; label: string }> = [
    { id: "auto", label: t("remote.qualityAuto") },
    { id: "crisp-text", label: t("remote.qualityCrisp") },
    { id: "low-data-5g", label: t("remote.quality5g") },
    { id: "lan-120fps", label: t("remote.qualityLan120") },
  ];

  const rendererLabel = stats.rendererBackend.toUpperCase();

  return (
    <div className="flex items-center gap-1.5">
      {!audioUnlocked && audioMuted && stats.transport !== "touchpad" && (
        <ActionButton
          variant="signal-soft"
          size="xs"
          onClick={onUnlockAudio}
          className="min-h-[36px] rounded-full px-2.5 text-[11px] md:min-h-[30px]"
        >
          <Volume2 className="h-3 w-3" />
          <span>{t("remote.tapEnableAudio")}</span>
        </ActionButton>
      )}

      <Popover>
        <Popover.Trigger>
          <button
            type="button"
            aria-label={t("remote.statsTitle")}
            className="tactile inline-flex min-h-[40px] items-center gap-1.5 rounded-full bg-well/90 px-3 font-mono text-[11px] font-medium text-ink-2 tabular-nums hover:bg-keycap-hover hover:text-ink md:min-h-[32px] md:px-2.5"
          >
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
            <span>{stats.rttMs}ms</span>
            <span className="text-ink-4">·</span>
            <span>{stats.fps}fps</span>
            <span className="hidden text-ink-4 sm:inline">·</span>
            <span className="hidden sm:inline">{stats.codec}</span>
            {stats.transport === "wss-webcodecs" && (
              <StatusChip tone="signal" size="xs" className="ml-0.5">
                {t("remote.wssFallbackBadge")}
              </StatusChip>
            )}
          </button>
        </Popover.Trigger>

        <Popover.Content
          placement="top start"
          offset={10}
          className="w-[min(320px,calc(100vw-24px))] rounded-[16px] bg-bay p-3.5 text-ink shadow-(--popover-shadow)"
        >
          <Popover.Dialog className="flex flex-col gap-3 outline-none">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-ink">
                <Activity className="h-3.5 w-3.5 text-signal" />
                <span>{t("remote.statsTitle")}</span>
              </span>
              <div className="flex items-center gap-1.5">
                {stats.wakeLockStatus === "active" && (
                  <StatusChip tone="lock" size="xs">
                    {t("remote.wakeLockActive")}
                  </StatusChip>
                )}
                {stats.wakeLockStatus === "battery_blocked" && (
                  <StatusChip tone="signal" size="xs">
                    {t("remote.wakeLockBlocked")}
                  </StatusChip>
                )}
                <StatusChip tone={tone} size="xs">
                  {stats.transport}
                </StatusChip>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 rounded-[10px] bg-chassis/75 p-2.5 font-mono text-[11px] tabular-nums">
              <div>
                <div className="text-[10px] text-ink-4">{t("remote.statRtt")}</div>
                <div className="font-medium text-ink">{stats.rttMs} ms</div>
              </div>
              <div>
                <div className="text-[10px] text-ink-4">{t("remote.statFps")}</div>
                <div className="font-medium text-ink">{stats.fps} fps</div>
              </div>
              <div>
                <div className="text-[10px] text-ink-4">{t("remote.statDecode")}</div>
                <div className="font-medium text-ink">{stats.decodeMs} ms</div>
              </div>
              <div>
                <div className="text-[10px] text-ink-4">{t("remote.statBitrate")}</div>
                <div className="font-medium text-ink">{mbps}</div>
              </div>
              <div>
                <div className="text-[10px] text-ink-4">{t("remote.statLoss")}</div>
                <div className="font-medium text-ink">{stats.packetLossPct}%</div>
              </div>
              <div>
                <div className="text-[10px] text-ink-4">{t("remote.statCodec")}</div>
                <div className="truncate font-medium text-ink">{stats.codec}</div>
              </div>
              <div>
                <div className="text-[10px] text-ink-4">{t("remote.rendererLabel")}</div>
                <div className="truncate font-medium text-ink">{rendererLabel}</div>
              </div>
              <div>
                <div className="text-[10px] text-ink-4">{t("remote.statRes")}</div>
                <div className="truncate font-medium text-ink">
                  {stats.resolution}
                  {stats.virtualDisplayActive ? " · Virtual" : ""}
                </div>
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <span className="text-[11px] font-medium text-ink-3">{t("remote.qualityTitle")}</span>
              <div className="grid grid-cols-2 gap-1.5">
                {qualityItems.map((item) => (
                  <ActionButton
                    key={item.id}
                    variant={qualityProfile === item.id ? "signal-soft" : "well"}
                    size="xs"
                    onClick={() => onSelectQuality(item.id)}
                    className="min-h-[36px] justify-start px-2.5 text-[11.5px] md:min-h-[30px]"
                  >
                    <span className="truncate">{item.label}</span>
                  </ActionButton>
                ))}
              </div>
            </div>
          </Popover.Dialog>
        </Popover.Content>
      </Popover>
    </div>
  );
}
