import { Popover } from "@heroui/react/popover";
import { Expand } from "lucide-react";
import type { RemoteRegionPreset } from "../../hooks/useRemoteViewport";
import { useI18n } from "../../i18n";
import type { RemoteDisplayInfo } from "../../lib/remote/remote-webrtc-client";
import { ActionButton } from "../ui/Button";
import { SettingToggleRow } from "../ui/ToggleSwitch";

interface RemoteViewPopoverProps {
  isUltrawide: boolean;
  regionPreset: RemoteRegionPreset;
  onSelectRegion: (preset: RemoteRegionPreset) => void;
  displayInfo: RemoteDisplayInfo;
  activeMonitorId: number;
  onSelectMonitor: (id: number) => void;
  virtualDisplayEnabled: boolean;
  onToggleVirtualDisplay: (next: boolean) => void;
  autoFollowCursor: boolean;
  onToggleAutoFollow: (next: boolean) => void;
  avoidNotch: boolean;
  onToggleAvoidNotch: (next: boolean) => void;
  loupeEnabled: boolean;
  onToggleLoupe: (next: boolean) => void;
  naturalScroll: boolean;
  onToggleNaturalScroll: (next: boolean) => void;
  showTwoFingerPan?: boolean;
  twoFingerPan?: boolean;
  onToggleTwoFingerPan?: (next: boolean) => void;
}

/**
 * Viewport & 32:9 Ultrawide Region Jump popover:
 * Quick region pills, multi-monitor picker, Virtual Fit, Auto-Follow, Safe Area, and Precision Loupe.
 */
export function RemoteViewPopover({
  isUltrawide,
  regionPreset,
  onSelectRegion,
  displayInfo,
  activeMonitorId,
  onSelectMonitor,
  virtualDisplayEnabled,
  onToggleVirtualDisplay,
  autoFollowCursor,
  onToggleAutoFollow,
  avoidNotch,
  onToggleAvoidNotch,
  loupeEnabled,
  onToggleLoupe,
  naturalScroll,
  onToggleNaturalScroll,
  showTwoFingerPan = false,
  twoFingerPan = false,
  onToggleTwoFingerPan,
}: RemoteViewPopoverProps) {
  const { t } = useI18n();

  const regionButtons: Array<{ id: RemoteRegionPreset; label: string }> = [
    ...(isUltrawide
      ? [
          { id: "left-50" as const, label: t("remote.regionLeft") },
          { id: "right-50" as const, label: t("remote.regionRight") },
          { id: "center" as const, label: t("remote.regionCenter") },
        ]
      : []),
    { id: "full", label: t("remote.regionFull") },
    { id: "one-to-one", label: t("remote.regionOneToOne") },
  ];

  return (
    <Popover>
      <Popover.Trigger>
        <ActionButton
          variant="bay"
          size="sm"
          className="min-h-[44px] shrink-0 px-3 text-[12px] md:min-h-[36px] md:px-2.5"
        >
          <Expand className="h-3.5 w-3.5" />
          <span>{t("remote.view")}</span>
        </ActionButton>
      </Popover.Trigger>
      <Popover.Content
        placement="top"
        offset={10}
        className="w-[min(320px,calc(100vw-24px))] rounded-[16px] bg-bay p-3.5 text-ink shadow-(--popover-shadow)"
      >
        <Popover.Dialog className="flex flex-col gap-3 outline-none">
          <div className="flex flex-wrap gap-1.5">
            {regionButtons.map((r) => (
              <ActionButton
                key={r.id}
                variant={regionPreset === r.id ? "signal-soft" : "well"}
                size="xs"
                onClick={() => onSelectRegion(r.id)}
                className="min-h-[36px] md:min-h-[30px]"
              >
                {r.label}
              </ActionButton>
            ))}
          </div>

          {displayInfo.monitors.length > 1 && (
            <div className="flex flex-wrap gap-1.5">
              {displayInfo.monitors.map((m, i) => {
                const monitorIdx =
                  Number.isInteger(m.index) && m.index >= 0 && m.index < displayInfo.monitors.length
                    ? m.index
                    : i;
                return (
                  <ActionButton
                    key={`${m.id}-${i}`}
                    variant={activeMonitorId === monitorIdx ? "signal-soft" : "well"}
                    size="xs"
                    onClick={() => onSelectMonitor(monitorIdx)}
                    className="min-h-[36px] md:min-h-[30px]"
                  >
                    {m.label || t("remote.displayLabel", { num: i + 1 })}
                  </ActionButton>
                );
              })}
            </div>
          )}

          <div className="flex flex-col rounded-[10px] bg-chassis/70 px-3 py-1">
            <SettingToggleRow
              title={t("remote.virtualFit")}
              checked={virtualDisplayEnabled}
              onCheckedChange={onToggleVirtualDisplay}
              tone="signal"
            />
            <SettingToggleRow
              title={t("remote.autoFollow")}
              checked={autoFollowCursor}
              onCheckedChange={onToggleAutoFollow}
              tone="lock"
            />
            <SettingToggleRow
              title={t("remote.avoidNotch")}
              checked={avoidNotch}
              onCheckedChange={onToggleAvoidNotch}
              tone="lock"
            />
            <SettingToggleRow
              title={t("remote.loupeToggle")}
              checked={loupeEnabled}
              onCheckedChange={onToggleLoupe}
              tone="signal"
            />
            <SettingToggleRow
              title={t("remote.naturalScroll")}
              checked={naturalScroll}
              onCheckedChange={onToggleNaturalScroll}
              tone="signal"
            />
            {showTwoFingerPan && onToggleTwoFingerPan && (
              <SettingToggleRow
                title={t("remote.twoFingerPan")}
                checked={twoFingerPan}
                onCheckedChange={onToggleTwoFingerPan}
                tone="lock"
              />
            )}
          </div>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
