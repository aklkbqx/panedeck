import { Button as HeroButton } from "@heroui/react/button";
import {
  Lock,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Sun,
  Wrench,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useI18n } from "../../i18n";
import { EASE_OUT, SPRING_TACTILE } from "../../lib/motion";
import {
  useConsoleAuth,
  useConsoleNav,
  useConsoleRemote,
  useConsoleTelemetry,
  type ConsoleView,
} from "../../state";
import { PaneDeckLogo } from "../PaneDeckLogo";
import { ActionButton } from "../ui/Button";
import { SelectField } from "../ui/SelectField";
import { StatusChip } from "../ui/StatusChip";
import { HintTooltip } from "../ui/Tooltip";
import {
  CONTROL_NAV_ITEMS,
  SYSTEM_NAV_ITEMS,
  type ShellDisplayMeta,
  type ShellNavItem,
} from "./nav-items";

interface AppSidebarProps {
  collapsed: boolean;
  onToggleCollapse: () => void;
  meta: ShellDisplayMeta;
  isSplitActive: boolean;
  realtimeConnected: boolean;
  isLoggingOut: boolean;
  onSelectDisplay: (nextVal: string) => void;
  onLogout: () => void;
}

export function AppSidebar({
  collapsed,
  onToggleCollapse,
  meta,
  isSplitActive,
  realtimeConnected,
  isLoggingOut,
  onSelectDisplay,
  onLogout,
}: AppSidebarProps) {
  const { t, locale, toggleLocale } = useI18n();
  const { activeView, setActiveView, setSetupOpen, theme, toggleTheme } = useConsoleNav();
  const { passkeysEnrolled } = useConsoleAuth();
  const { state } = useConsoleTelemetry();
  const remote = useConsoleRemote();
  const isHubMode = state?.runtimeMode === "hub";
  const primaryOnline = Boolean(state?.primaryHealth?.reachable);
  const peerOnline = Boolean(state?.peerHealth?.reachable);
  const remoteEnabled = state?.config.modules?.remote !== false;
  const controlItems = remoteEnabled
    ? CONTROL_NAV_ITEMS
    : CONTROL_NAV_ITEMS.filter((item) => item.id !== "remote");
  const remoteDot: "waking" | "active" | null = remote.anyHostWaking
    ? "waking"
    : remote.hasActiveSession
      ? "active"
      : null;

  const selectedDisplayValue = String(
    meta.activeServiceIndex ?? meta.displays[0]?.serviceIndex ?? meta.displays[0]?.index ?? 0
  );

  return (
    <aside
      aria-label={t("nav.workspaceNav")}
      className={`sidebar-hairline sticky top-0 hidden h-[100dvh] shrink-0 flex-col select-none lg:flex ${
        collapsed ? "w-[64px]" : "w-[232px] 2xl:w-[248px]"
      }`}
    >
      {/* Top Brand & Active Hardware Slot */}
      <div
        className={`flex shrink-0 flex-col ${
          collapsed ? "items-center px-2 py-3.5" : "gap-3 px-3.5 py-3.5"
        }`}
      >
        {collapsed ? (
          <HintTooltip
            content={`${t("app.name")} · ${meta.compactModel} · ${meta.aspectBadge}`}
            placement="right"
          >
            <ActionButton
              variant="ghost"
              size="sm"
              iconOnly
              onClick={() => setActiveView("console")}
              aria-label={t("nav.console")}
              className="h-10 w-10 rounded-[10px] [--button-bg-hover:color-mix(in_oklab,var(--well)_70%,transparent)] [--button-bg-pressed:var(--well)]"
            >
              <PaneDeckLogo size={26} split={isSplitActive} theme={theme} />
            </ActionButton>
          </HintTooltip>
        ) : (
          <>
            <button
              type="button"
              onClick={() => setActiveView("console")}
              className="tactile group flex items-center gap-2.5 rounded-[8px] px-1 py-0.5 text-left hover:opacity-90"
            >
              <PaneDeckLogo size={28} split={isSplitActive} theme={theme} />
              <span className="min-w-0 flex-1 truncate text-[14px] font-semibold leading-tight tracking-[-0.015em] text-ink">
                {t("app.name")}
              </span>
            </button>

            {meta.displays.length > 1 ? (
              <div className="min-w-0">
                <SelectField
                  variant="field"
                  value={selectedDisplayValue}
                  onValueChange={onSelectDisplay}
                  options={meta.displayOptions}
                  ariaLabel={t("display.switchMonitor")}
                />
              </div>
            ) : (
              <div className="flex items-center gap-2 rounded-[9px] bg-bay/75 px-2.5 py-1.5">
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    meta.ddcOnline ? "status-pulse bg-lock" : "bg-signal"
                  }`}
                />
                <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink-2">
                  {meta.shortMonitor}
                </span>
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-4">
                  {meta.aspectBadge}
                </span>
              </div>
            )}
          </>
        )}
      </div>

      {/* Navigation Groups */}
      <nav
        aria-label={t("nav.primaryNav")}
        className={`panedeck-scroll flex min-h-0 flex-1 flex-col overflow-y-auto py-3 ${
          collapsed ? "items-center gap-4 px-2" : "gap-4 px-2.5"
        }`}
      >
        <SidebarNavGroup
          title={t("nav.groupControl")}
          items={controlItems}
          activeView={activeView}
          collapsed={collapsed}
          showSecurityDot={false}
          remoteDot={remoteDot}
          onSelect={setActiveView}
        />

        <SidebarNavGroup
          title={t("nav.groupSystem")}
          items={SYSTEM_NAV_ITEMS}
          activeView={activeView}
          collapsed={collapsed}
          showSecurityDot={!passkeysEnrolled}
          remoteDot={null}
          onSelect={setActiveView}
        />
      </nav>

      {/* Bottom Utility Footer */}
      <div
        className={`flex shrink-0 flex-col ${
          collapsed ? "items-center gap-1.5 px-2 py-3" : "gap-2 px-3 py-3"
        }`}
      >
        {/* Live WS / DDC Health Row */}
        {collapsed ? (
          <HintTooltip
            content={`${meta.ddcLabel} · ${meta.realtimeTitle}`}
            placement="right"
            wrapTrigger
            ariaLabel={`${meta.ddcLabel} · ${meta.realtimeTitle}`}
          >
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-[8px] bg-well/60">
              <span
                className={`h-2 w-2 rounded-full ${
                  meta.ddcOnline && realtimeConnected
                    ? "status-pulse bg-lock"
                    : "status-pulse bg-signal"
                }`}
              />
            </span>
          </HintTooltip>
        ) : (
          <div className="flex items-center justify-between gap-2 rounded-[8px] px-1.5 py-1">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  meta.ddcOnline ? "status-pulse bg-lock" : "bg-signal"
                }`}
              />
              <span className="truncate font-mono text-[11px] font-medium text-ink-2">
                {meta.ddcLabel}
              </span>
            </div>
            <HintTooltip
              content={meta.realtimeTitle}
              placement="top"
              wrapTrigger
              ariaLabel={meta.realtimeTitle}
            >
              <StatusChip
                tone={realtimeConnected ? "neutral" : "signal"}
                size="xs"
                className={`shrink-0 rounded-[5px] tracking-wider ${
                  realtimeConnected ? "bg-well/80" : ""
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    realtimeConnected ? "bg-lock" : "status-pulse bg-signal"
                  }`}
                />
                <span>{meta.realtimeBadge}</span>
              </StatusChip>
            </HintTooltip>
          </div>
        )}

        {isHubMode && !collapsed && (
          <div className="flex items-center justify-between gap-1.5 rounded-[8px] bg-bay/70 px-2.5 py-1.5 font-mono text-[11px]">
            <span className="inline-flex min-w-0 items-center gap-1.5 text-ink-3">
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${primaryOnline ? "bg-lock" : "bg-signal"}`}
              />
              <span className="truncate">
                {state?.config.modes.mac.label || t("settingsDlg.primaryFallback")}
              </span>
            </span>
            <span className="inline-flex min-w-0 items-center gap-1.5 text-ink-3">
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${peerOnline ? "bg-lock" : "bg-ink-4/50"}`}
              />
              <span className="truncate">
                {state?.config.modes.windows.label || t("settingsDlg.peerFallback")}
              </span>
            </span>
          </div>
        )}

        {/* Setup Wizard Trigger */}
        {collapsed ? (
          <HintTooltip content={t("nav.setup")} placement="right">
            <ActionButton
              variant="ghost"
              size="sm"
              iconOnly
              onClick={() => setSetupOpen(true)}
              aria-label={t("nav.setup")}
              className="h-9 w-9 text-ink-3 hover:text-ink"
            >
              <Wrench className="h-4 w-4" />
            </ActionButton>
          </HintTooltip>
        ) : (
          <button
            type="button"
            onClick={() => setSetupOpen(true)}
            className="tactile flex h-8 w-full items-center gap-2 rounded-[8px] px-2 text-left text-[12.5px] font-medium text-ink-2 hover:bg-well/70 hover:text-ink"
          >
            <Wrench className="h-3.5 w-3.5 shrink-0 text-ink-3" />
            <span className="truncate">{t("nav.setup")}</span>
          </button>
        )}

        {/* Utility Controls: Theme, TH/EN, Lock, Collapse/Expand */}
        <div
          className={
            collapsed
              ? "flex flex-col items-center gap-1"
              : "flex items-center justify-between gap-1 pt-0.5"
          }
        >
          <div className={collapsed ? "flex flex-col items-center gap-1" : "flex items-center gap-0.5"}>
            <HintTooltip
              content={theme === "dark" ? t("nav.lightMode") : t("nav.darkMode")}
              placement={collapsed ? "right" : "top"}
            >
              <ActionButton
                variant="ghost"
                size="sm"
                iconOnly
                onClick={toggleTheme}
                aria-label={t("nav.theme")}
                className="h-8 w-8 text-ink-3 hover:text-ink"
              >
                <AnimatePresence mode="wait" initial={false}>
                  <motion.span
                    key={theme}
                    initial={{ opacity: 0, rotate: -35, scale: 0.85 }}
                    animate={{ opacity: 1, rotate: 0, scale: 1 }}
                    exit={{ opacity: 0, rotate: 35, scale: 0.85 }}
                    transition={{ duration: 0.16, ease: EASE_OUT }}
                    className="inline-flex"
                  >
                    {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
                  </motion.span>
                </AnimatePresence>
              </ActionButton>
            </HintTooltip>

            <HintTooltip content={t("nav.switchLang")} placement={collapsed ? "right" : "top"}>
              <ActionButton
                variant="ghost"
                size="sm"
                iconOnly
                onClick={toggleLocale}
                aria-label={t("nav.switchLang")}
                className="h-8 w-8 font-mono text-[11px] font-semibold tracking-tight text-ink-3 hover:text-ink"
              >
                {locale.toUpperCase()}
              </ActionButton>
            </HintTooltip>

            <HintTooltip content={t("nav.lock")} placement={collapsed ? "right" : "top"}>
              <ActionButton
                variant="ghost"
                size="sm"
                iconOnly
                loading={isLoggingOut}
                onClick={onLogout}
                aria-label={t("nav.lock")}
                className="h-8 w-8 text-ink-3 hover:text-ink"
              >
                <Lock className="h-4 w-4" />
              </ActionButton>
            </HintTooltip>
          </div>

          <HintTooltip
            content={collapsed ? t("nav.expandSidebar") : t("nav.collapseSidebar")}
            placement={collapsed ? "right" : "top"}
          >
            <ActionButton
              variant="ghost"
              size="sm"
              iconOnly
              onClick={onToggleCollapse}
              aria-label={collapsed ? t("nav.expandSidebar") : t("nav.collapseSidebar")}
              aria-expanded={!collapsed}
              className="h-8 w-8 text-ink-3 hover:text-ink"
            >
              {collapsed ? (
                <PanelLeftOpen className="h-4 w-4" />
              ) : (
                <PanelLeftClose className="h-4 w-4" />
              )}
            </ActionButton>
          </HintTooltip>
        </div>
      </div>
    </aside>
  );
}

interface SidebarNavGroupProps {
  title: string;
  items: readonly ShellNavItem[];
  activeView: ConsoleView;
  collapsed: boolean;
  showSecurityDot: boolean;
  remoteDot: "waking" | "active" | null;
  onSelect: (view: ConsoleView) => void;
}

function SidebarNavGroup({
  title,
  items,
  activeView,
  collapsed,
  showSecurityDot,
  remoteDot,
  onSelect,
}: SidebarNavGroupProps) {
  const { t } = useI18n();

  return (
    <div
      role="group"
      aria-label={title}
      className={collapsed ? "flex flex-col items-center gap-1" : "flex flex-col gap-1"}
    >
      {items.map((item) => {
        const Icon = item.icon;
        const active = activeView === item.id;
        const label = t(item.labelKey);
        const isRemoteBadge = item.id === "remote" && remoteDot !== null;
        const hasBadge = (item.id === "security" && showSecurityDot) || isRemoteBadge;
        const dotClass =
          isRemoteBadge && remoteDot === "active"
            ? "bg-lock"
            : isRemoteBadge && remoteDot === "waking"
              ? "bg-signal status-pulse"
              : "bg-signal";

        const button = (
          <HeroButton
            key={item.id}
            variant="ghost"
            isIconOnly={collapsed}
            onPress={() => onSelect(item.id)}
            aria-current={active ? "page" : undefined}
            aria-label={collapsed ? label : undefined}
            className={`relative flex items-center rounded-[8px] text-[13px] [&_svg]:m-0 ${
              collapsed
                ? "h-10 w-10 justify-center px-0"
                : "h-9 w-full justify-start gap-2.5 px-2.5 text-left"
            } ${
              active
                ? "font-medium text-ink [--button-bg:color-mix(in_oklab,var(--well)_75%,transparent)] [--button-bg-hover:color-mix(in_oklab,var(--well)_85%,transparent)] [--button-bg-pressed:var(--well)]"
                : "font-normal text-ink-2 hover:text-ink [--button-bg:transparent] [--button-bg-hover:color-mix(in_oklab,var(--well)_45%,transparent)] [--button-bg-pressed:var(--well)]"
            }`}
          >
            {active && (
              <motion.span
                layoutId="sidebar-active-rail"
                transition={SPRING_TACTILE}
                aria-hidden="true"
                className="absolute top-1.5 bottom-1.5 left-0 w-[2px] rounded-full bg-signal"
              />
            )}
            <Icon
              className={`h-[16px] w-[16px] shrink-0 ${
                active ? "text-signal" : "text-ink-3"
              }`}
            />
            {!collapsed && <span className="min-w-0 flex-1 truncate">{label}</span>}
            {hasBadge && (
              <span
                aria-hidden="true"
                className={
                  collapsed
                    ? `absolute top-2 right-2 h-1.5 w-1.5 rounded-full ${dotClass}`
                    : `h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`
                }
              />
            )}
          </HeroButton>
        );

        if (collapsed) {
          return (
            <HintTooltip key={item.id} content={label} placement="right">
              {button}
            </HintTooltip>
          );
        }
        return button;
      })}
    </div>
  );
}
