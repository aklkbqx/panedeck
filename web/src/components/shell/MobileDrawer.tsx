import { Modal } from "@heroui/react/modal";
import { Lock, Moon, Sun, Wrench, X } from "lucide-react";
import { useI18n } from "../../i18n";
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
import {
  CONTROL_NAV_ITEMS,
  SYSTEM_NAV_ITEMS,
  type ShellDisplayMeta,
  type ShellNavItem,
} from "./nav-items";

interface MobileDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  meta: ShellDisplayMeta;
  isSplitActive: boolean;
  realtimeConnected: boolean;
  isLoggingOut: boolean;
  onSelectDisplay: (nextVal: string) => void;
  onLogout: () => void;
}

/**
 * Accessible slide-over navigation drawer for Mobile (<768px) and Tablet (768px–1023px).
 * Backed by HeroUI v3 Modal (React Aria) for focus trap, Escape dismissal, and scroll lock.
 */
export function MobileDrawer({
  open,
  onOpenChange,
  meta,
  isSplitActive,
  realtimeConnected,
  isLoggingOut,
  onSelectDisplay,
  onLogout,
}: MobileDrawerProps) {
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

  const handleSelectView = (view: ConsoleView) => {
    onOpenChange(false);
    void setActiveView(view);
  };

  return (
    <Modal isOpen={open} onOpenChange={onOpenChange}>
      <Modal.Backdrop
        variant="blur"
        className="panedeck-drawer-backdrop bg-(--scrim) backdrop-blur-[4px]"
      >
        <Modal.Container
          placement="top"
          scroll="inside"
          className="panedeck-drawer-container"
        >
          <Modal.Dialog
            aria-label={t("nav.workspaceNav")}
            className="safe-drawer my-0 flex h-full w-[min(296px,86vw)] max-w-none flex-col overflow-hidden rounded-none bg-chassis p-0 text-ink shadow-(--modal-shadow) focus:outline-none"
          >
            {/* Drawer Header */}
            <div className="flex shrink-0 items-center justify-between gap-2 px-4 py-3.5">
              <div className="flex min-w-0 items-center gap-2.5">
                <PaneDeckLogo size={26} split={isSplitActive} theme={theme} />
                <Modal.Heading className="truncate text-[14px] font-semibold leading-tight tracking-[-0.015em] text-ink">
                  {t("app.name")}
                </Modal.Heading>
              </div>
              <Modal.CloseTrigger
                aria-label={t("nav.closeMenu")}
                className="tactile static inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] bg-well/70 text-ink-3 hover:bg-keycap-hover hover:text-ink focus:outline-none [&_svg]:m-0"
              >
                <X className="h-4 w-4" />
              </Modal.CloseTrigger>
            </div>

            {/* Active Monitor Slot */}
            <div className="shrink-0 px-4 pb-3">
              {meta.displays.length > 1 ? (
                <SelectField
                  variant="field"
                  value={selectedDisplayValue}
                  onValueChange={onSelectDisplay}
                  options={meta.displayOptions}
                  ariaLabel={t("display.switchMonitor")}
                />
              ) : (
                <div className="flex items-center gap-2 rounded-[9px] bg-well/80 px-3 py-2">
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${
                      meta.ddcOnline ? "status-pulse bg-lock" : "bg-signal"
                    }`}
                  />
                  <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">
                    {meta.shortMonitor}
                  </span>
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-4">
                    {meta.aspectBadge}
                  </span>
                </div>
              )}
            </div>

            {/* Navigation Groups */}
            <nav
              aria-label={t("nav.drawerNav")}
              className="panedeck-scroll flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-3 py-4"
            >
              <DrawerNavGroup
                title={t("nav.groupControl")}
                items={controlItems}
                activeView={activeView}
                showSecurityDot={false}
                remoteDot={remoteDot}
                onSelect={handleSelectView}
              />
              <DrawerNavGroup
                title={t("nav.groupSystem")}
                items={SYSTEM_NAV_ITEMS}
                activeView={activeView}
                showSecurityDot={!passkeysEnrolled}
                remoteDot={null}
                onSelect={handleSelectView}
              />
            </nav>

            {/* Drawer Utility Footer */}
            <div className="flex shrink-0 flex-col gap-2.5 bg-well/35 px-4 py-3.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${
                      meta.ddcOnline ? "status-pulse bg-lock" : "bg-signal"
                    }`}
                  />
                  <span className="truncate font-mono text-[11.5px] font-medium text-ink-2">
                    {meta.ddcLabel}
                  </span>
                </div>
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
              </div>

              {isHubMode && (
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

              <ActionButton
                variant="well"
                size="md"
                onClick={() => {
                  onOpenChange(false);
                  setSetupOpen(true);
                }}
                className="w-full justify-start"
              >
                <Wrench className="h-4 w-4 text-ink-3" />
                <span>{t("nav.setup")}</span>
              </ActionButton>

              <div className="grid grid-cols-3 gap-2">
                <ActionButton
                  variant="well"
                  size="md"
                  onClick={toggleTheme}
                  aria-label={t("nav.theme")}
                  className="px-2"
                >
                  {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
                </ActionButton>

                <ActionButton
                  variant="well"
                  size="md"
                  onClick={toggleLocale}
                  aria-label={t("nav.switchLang")}
                  className="px-2 font-mono text-[12px] font-semibold"
                >
                  {locale.toUpperCase()}
                </ActionButton>

                <ActionButton
                  variant="well"
                  size="md"
                  loading={isLoggingOut}
                  onClick={() => {
                    onOpenChange(false);
                    onLogout();
                  }}
                  aria-label={t("nav.lock")}
                  className="px-2"
                >
                  <Lock className="h-4 w-4" />
                </ActionButton>
              </div>
            </div>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}

interface DrawerNavGroupProps {
  title: string;
  items: readonly ShellNavItem[];
  activeView: ConsoleView;
  showSecurityDot: boolean;
  remoteDot: "waking" | "active" | null;
  onSelect: (view: ConsoleView) => void;
}

function DrawerNavGroup({
  title,
  items,
  activeView,
  showSecurityDot,
  remoteDot,
  onSelect,
}: DrawerNavGroupProps) {
  const { t } = useI18n();

  return (
    <div role="group" aria-label={title} className="flex flex-col gap-1">
      {items.map((item) => {
        const Icon = item.icon;
        const active = activeView === item.id;
        const isRemoteBadge = item.id === "remote" && remoteDot !== null;
        const hasBadge = (item.id === "security" && showSecurityDot) || isRemoteBadge;
        const dotClass =
          isRemoteBadge && remoteDot === "active"
            ? "bg-lock"
            : isRemoteBadge && remoteDot === "waking"
              ? "bg-signal status-pulse"
              : "bg-signal";
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onSelect(item.id)}
            aria-current={active ? "page" : undefined}
            className={`tactile relative flex min-h-[44px] w-full items-center gap-3 rounded-[10px] px-3 text-left text-[14px] ${
              active
                ? "bg-well/80 font-medium text-ink"
                : "font-normal text-ink-2 hover:bg-well/50 hover:text-ink"
            }`}
          >
            {active && (
              <span
                aria-hidden="true"
                className="absolute top-2 bottom-2 left-0 w-[2px] rounded-full bg-signal"
              />
            )}
            <Icon className={`h-[18px] w-[18px] shrink-0 ${active ? "text-signal" : "text-ink-3"}`} />
            <span className="min-w-0 flex-1 truncate">{t(item.labelKey)}</span>
            {hasBadge && <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />}
          </button>
        );
      })}
    </div>
  );
}
