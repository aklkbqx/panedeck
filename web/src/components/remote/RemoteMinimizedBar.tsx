import { Maximize2, MonitorPlay, PowerOff } from "lucide-react";
import { useI18n } from "../../i18n";
import { useConsoleRemote } from "../../state/ConsoleRemoteContext";
import { ActionButton } from "../ui/Button";

/**
 * Slim floating resume pill rendered by `AppShell` when a Remote session is minimized.
 */
export function RemoteMinimizedBar() {
  const { t } = useI18n();
  const remote = useConsoleRemote();

  if (!remote.hasActiveSession || !remote.minimized) return null;

  const hostLabel = remote.activeHost?.label ?? remote.activeHostId ?? "";

  return (
    <div className="fixed right-3 bottom-[calc(72px+env(safe-area-inset-bottom,0px))] left-3 z-30 mx-auto max-w-md md:right-6 md:bottom-6 md:left-auto">
      <div className="flex items-center justify-between gap-2.5 rounded-[14px] bg-bay/95 px-3.5 py-2.5 shadow-(--popover-shadow) backdrop-blur-md">
        <div className="flex min-w-0 items-center gap-2">
          <span className="status-pulse h-2 w-2 shrink-0 rounded-full bg-lock" />
          <MonitorPlay className="h-4 w-4 shrink-0 text-signal" />
          <span className="truncate text-[12.5px] font-medium text-ink">
            {t("remote.activeSessionBanner", { host: hostLabel })}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <ActionButton
            variant="signal-soft"
            size="xs"
            onClick={() => remote.setMinimized(false)}
            className="min-h-[36px] md:min-h-[28px]"
          >
            <Maximize2 className="h-3 w-3" />
            <span>{t("remote.returnToSession")}</span>
          </ActionButton>
          <ActionButton
            variant="fault-soft"
            size="xs"
            iconOnly
            onClick={() => void remote.disconnect()}
            aria-label={t("remote.disconnect")}
            className="min-h-[36px] min-w-[36px] md:min-h-[28px] md:min-w-[28px]"
          >
            <PowerOff className="h-3.5 w-3.5" />
          </ActionButton>
        </div>
      </div>
    </div>
  );
}
