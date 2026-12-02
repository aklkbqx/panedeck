import { Lock, Menu, RefreshCw } from "lucide-react";
import { useI18n } from "../../i18n";
import { useConsoleNav } from "../../state";
import { ActionButton } from "../ui/Button";
import { SelectField } from "../ui/SelectField";
import { StatusChip } from "../ui/StatusChip";
import { HintTooltip } from "../ui/Tooltip";
import { resolveViewTitleKey, type ShellDisplayMeta } from "./nav-items";

interface TopContextBarProps {
  meta: ShellDisplayMeta;
  realtimeConnected: boolean;
  refreshing: boolean;
  isLoggingOut: boolean;
  onSelectDisplay: (nextVal: string) => void;
  onRefresh: () => void;
  onLogout: () => void;
}

export function TopContextBar({
  meta,
  realtimeConnected,
  refreshing,
  isLoggingOut,
  onSelectDisplay,
  onRefresh,
  onLogout,
}: TopContextBarProps) {
  const { t } = useI18n();
  const { activeView, tab, isTabletOrUp, mobileDrawerOpen, setMobileDrawerOpen } = useConsoleNav();

  const viewTitle = t(resolveViewTitleKey(activeView, !isTabletOrUp, tab));
  const selectedDisplayValue = String(
    meta.activeServiceIndex ?? meta.displays[0]?.serviceIndex ?? meta.displays[0]?.index ?? 0
  );

  return (
    <div className="safe-top sticky top-0 z-20">
      <header className="topbar-hairline flex h-12 items-center justify-between gap-2 px-3 sm:px-5 lg:px-7 2xl:px-8">
        {/* Left: Drawer Trigger (<1024px) + View Title + Monitor Context */}
        <div className="flex min-w-0 items-center gap-2 sm:gap-2.5">
          <ActionButton
            variant="ghost"
            size="sm"
            iconOnly
            onClick={() => setMobileDrawerOpen(true)}
            aria-label={t("nav.openMenu")}
            aria-expanded={mobileDrawerOpen}
            className="h-9 w-9 shrink-0 text-ink-2 hover:text-ink lg:hidden"
          >
            <Menu className="h-[18px] w-[18px]" />
          </ActionButton>

          <span className="min-w-0 truncate text-[14px] font-semibold tracking-[-0.015em] text-ink sm:text-[15px]">
            {viewTitle}
          </span>

          {/* Tablet / Medium (<1024px, >=640px): Monitor badge or multi-monitor switcher */}
          <div className="hidden min-w-0 items-center gap-2 sm:flex lg:hidden">
            <span className="text-ink-4" aria-hidden="true">
              ·
            </span>
            {meta.displays.length > 1 ? (
              <SelectField
                variant="inline"
                value={selectedDisplayValue}
                onValueChange={onSelectDisplay}
                options={meta.displayOptions}
                ariaLabel={t("display.switchMonitor")}
              />
            ) : (
              <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-[11.5px] text-ink-3">
                <span className="truncate">{meta.compactModel}</span>
                <span className="shrink-0 tabular-nums text-ink-4">· {meta.aspectBadge}</span>
              </span>
            )}
          </div>

          {/* Desktop (>=1024px): Quiet hardware model context tag */}
          <div className="hidden min-w-0 items-center gap-2 lg:flex">
            <span className="text-ink-4" aria-hidden="true">
              ·
            </span>
            <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-[11.5px] text-ink-3">
              <span className="truncate">{meta.shortMonitor}</span>
              <span className="shrink-0 tabular-nums text-ink-4">· {meta.aspectBadge}</span>
            </span>
          </div>
        </div>

        {/* Right: Live Transport Status + Sync Refresh + Mobile Quick Lock */}
        <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
          {/* Mobile/Tablet compact WS + DDC health indicator */}
          <HintTooltip
            content={`${meta.ddcLabel} · ${meta.realtimeTitle}`}
            placement="bottom"
            wrapTrigger
            triggerClassName="lg:hidden"
            ariaLabel={`${meta.ddcLabel} · ${meta.realtimeTitle}`}
          >
            <StatusChip
              tone={meta.ddcOnline && realtimeConnected ? "neutral" : "signal"}
              size="xs"
              className={`rounded-[6px] ${meta.ddcOnline && realtimeConnected ? "bg-well/75" : ""}`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  meta.ddcOnline && realtimeConnected
                    ? "status-pulse bg-lock"
                    : "status-pulse bg-signal"
                }`}
              />
              <span className="tracking-wider">{meta.realtimeBadge}</span>
            </StatusChip>
          </HintTooltip>

          <HintTooltip content={t("nav.refresh")} placement="bottom">
            <ActionButton
              variant="ghost"
              size="sm"
              iconOnly
              disabled={refreshing}
              aria-busy={refreshing || undefined}
              onClick={onRefresh}
              aria-label={t("nav.refresh")}
              className="h-9 w-9 text-ink-2 hover:text-ink lg:h-8 lg:w-8"
            >
              <RefreshCw
                className={`h-4 w-4 ${refreshing ? "animate-spin text-signal" : ""}`}
              />
            </ActionButton>
          </HintTooltip>

          <HintTooltip content={t("nav.lock")} placement="bottom">
            <ActionButton
              variant="ghost"
              size="sm"
              iconOnly
              loading={isLoggingOut}
              onClick={onLogout}
              aria-label={t("nav.lock")}
              className="h-9 w-9 text-ink-2 hover:text-ink lg:hidden"
            >
              <Lock className="h-4 w-4" />
            </ActionButton>
          </HintTooltip>
        </div>
      </header>

      {/* Compact Mobile (<640px) Multi-Monitor Switcher Strip — prevents clipping in 48px bar */}
      {meta.displays.length > 1 && (
        <div className="flex items-center justify-between gap-2 bg-chassis px-3.5 py-1 sm:hidden">
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-ink-4">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                meta.ddcOnline ? "status-pulse bg-lock" : "bg-signal"
              }`}
            />
            <span>{meta.aspectBadge}</span>
          </span>
          <SelectField
            variant="inline"
            value={selectedDisplayValue}
            onValueChange={onSelectDisplay}
            options={meta.displayOptions}
            ariaLabel={t("display.switchMonitor")}
          />
        </div>
      )}
    </div>
  );
}
