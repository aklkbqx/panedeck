import {
  Loader2,
  Lock,
  Moon,
  RefreshCw,
  ScrollText,
  Settings,
  Sun,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type { DesktopView } from "../hooks/useConsoleState";
import { useI18n } from "../i18n";
import type {
  ConnectedDisplay,
  MonitorStatePayload,
  RealtimeStatus,
  RealtimeTransport,
} from "../lib/api";
import { EASE_OUT } from "../lib/motion";
import { PaneDeckLogo } from "./PaneDeckLogo";
import { SelectField, type SelectOption } from "./ui/SelectField";

interface ConsoleHeaderProps {
  state: MonitorStatePayload | null;
  ddcOnline: boolean;
  compactModel: string;
  shortMonitor: string;
  aspectBadge: string;
  displays: ConnectedDisplay[];
  activeServiceIndex: number | null;
  displayOptions: SelectOption[];
  desktopView: DesktopView;
  hostText: string;
  realtimeStatus: RealtimeStatus;
  realtimeTransport: RealtimeTransport;
  refreshing: boolean;
  busyAction: string | null;
  theme: "dark" | "light";
  onSelectConsole: () => void;
  onSelectDisplay: (nextVal: string) => void;
  onOpenSetup: () => void;
  onRefresh: () => void;
  onOpenLogs: () => void;
  onToggleTheme: () => void;
  onOpenSettings: () => void;
  onLogout: () => void;
}

export function ConsoleHeader({
  state,
  ddcOnline,
  compactModel,
  shortMonitor,
  aspectBadge,
  displays,
  activeServiceIndex,
  displayOptions,
  desktopView,
  hostText,
  realtimeStatus,
  realtimeTransport,
  refreshing,
  busyAction,
  theme,
  onSelectConsole,
  onSelectDisplay,
  onOpenSetup,
  onRefresh,
  onOpenLogs,
  onToggleTheme,
  onOpenSettings,
  onLogout,
}: ConsoleHeaderProps) {
  const { t } = useI18n();
  const realtimeTitle =
    realtimeStatus !== "connected"
      ? t("realtime.reconnecting")
      : realtimeTransport === "demo"
        ? t("realtime.demo")
        : realtimeTransport === "sse"
          ? t("realtime.sse")
          : t("realtime.ws");
  const realtimeBadge =
    realtimeTransport === "demo" ? "DEMO" : realtimeTransport === "sse" ? "SSE" : "WS";

  return (
    <header className="safe-top sticky top-0 z-20 border-b border-line bg-chassis/95 backdrop-blur-md">
      <div className="mx-auto flex h-14 max-w-[1280px] items-center justify-between gap-2 px-4 sm:px-5 lg:h-16 lg:px-8 xl:px-10">
        <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
          <button
            type="button"
            onClick={onSelectConsole}
            className="tactile inline-flex shrink-0 items-center gap-2 text-left sm:gap-2.5 lg:gap-3"
          >
            <span className="lg:hidden">
              <PaneDeckLogo size={28} split={state?.activeMode === "split"} theme={theme} />
            </span>
            <span className="hidden lg:inline-flex">
              <PaneDeckLogo size={36} split={state?.activeMode === "split"} theme={theme} />
            </span>
            <div className="min-w-0">
              <div className="whitespace-nowrap text-[15px] font-medium leading-[1.4] text-ink">
                {t("app.name")}
              </div>
              <div className="hidden truncate text-[12px] leading-[1.5] text-ink-3 lg:block">
                {t("app.tagline")}
              </div>
            </div>
          </button>

          {/* Mobile/Tablet compact status dot + model code (or multi-monitor switcher) */}
          <div className="inline-flex min-w-0 items-center gap-1.5 font-mono text-[12px] text-ink-3 lg:hidden">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${ddcOnline ? "status-pulse bg-lock" : "bg-signal"}`}
            />
            {displays.length > 1 ? (
              <SelectField
                variant="inline"
                value={String(
                  activeServiceIndex ?? displays[0]?.serviceIndex ?? displays[0]?.index ?? 0
                )}
                onValueChange={onSelectDisplay}
                options={displayOptions}
                ariaLabel={t("display.switchMonitor")}
              />
            ) : (
              <span className="truncate">{compactModel}</span>
            )}
          </div>

          <div className="hidden h-5 w-px bg-line lg:block" />
          <div className="hidden items-center gap-1 lg:flex">
            {displays.length > 1 ? (
              <div
                className={`inline-flex h-9 items-center gap-1.5 rounded-[8px] px-2 text-[13px] ${
                  desktopView === "console"
                    ? "border border-line bg-bay font-medium text-ink"
                    : "text-ink-3 hover:bg-well/60 hover:text-ink"
                }`}
              >
                <button
                  type="button"
                  onClick={onSelectConsole}
                  className="inline-flex h-full items-center pl-1 pr-0.5"
                  aria-label={t("nav.tabRemote")}
                >
                  <span className="h-2 w-2 shrink-0 rounded-full bg-signal" />
                </button>
                <SelectField
                  variant="inline"
                  value={String(
                    activeServiceIndex ?? displays[0]?.serviceIndex ?? displays[0]?.index ?? 0
                  )}
                  onValueChange={onSelectDisplay}
                  options={displayOptions}
                  ariaLabel={t("display.switchMonitor")}
                />
              </div>
            ) : (
              <button
                type="button"
                onClick={onSelectConsole}
                className={`tactile inline-flex h-9 items-center gap-2 rounded-[8px] px-3 text-[13px] ${
                  desktopView === "console"
                    ? "border border-line bg-bay font-medium text-ink"
                    : "text-ink-3 hover:bg-well/60 hover:text-ink"
                }`}
              >
                <span className="h-2 w-2 shrink-0 rounded-full bg-signal" />
                <span className="max-w-[190px] truncate">
                  {state ? `${shortMonitor} · ${aspectBadge}` : t("app.verifying")}
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={onOpenSetup}
              className="tactile inline-flex h-9 items-center rounded-[8px] px-3 text-[13px] font-normal text-ink-3 hover:bg-well/60 hover:text-ink"
            >
              {t("nav.setup")}
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
          <div className="mr-1 hidden items-center gap-2 font-mono text-[12px] font-medium text-ink-2 lg:flex">
            <span
              className={`h-2 w-2 rounded-full ${ddcOnline ? "status-pulse bg-lock" : "bg-signal"}`}
            />
            <span>
              {ddcOnline
                ? state?.ddc?.via === "windows-relay"
                  ? `${t("nav.ddcRelay")} · ${hostText}`
                  : `${t("nav.ddcOnline")} · ${hostText}`
                : `${t("nav.ddcStandby")} · ${hostText}`}
            </span>
            <span
              title={realtimeTitle}
              aria-label={realtimeTitle}
              className="inline-flex items-center gap-1 rounded-[5px] border border-line bg-well/70 px-1.5 py-0.5 text-[10px] tracking-wider text-ink-3"
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  realtimeStatus === "connected" ? "bg-lock" : "animate-pulse bg-signal"
                }`}
              />
              <span>{realtimeBadge}</span>
            </span>
          </div>
          <div className="mx-1 hidden h-4 w-px bg-line lg:block" />

          <button
            type="button"
            disabled={refreshing}
            aria-busy={refreshing || undefined}
            onClick={onRefresh}
            aria-label={t("nav.refresh")}
            title={t("nav.refresh")}
            className="tactile inline-flex h-11 w-11 items-center justify-center rounded-[8px] text-ink-2 hover:bg-well hover:text-ink disabled:opacity-60"
          >
            <RefreshCw className={`h-[18px] w-[18px] ${refreshing ? "animate-spin text-signal" : ""}`} />
          </button>
          <button
            type="button"
            onClick={onOpenLogs}
            aria-label={t("system.openLogs")}
            title={t("system.openLogs")}
            className="tactile hidden h-11 w-11 items-center justify-center rounded-[8px] text-ink-2 hover:bg-well hover:text-ink lg:inline-flex"
          >
            <ScrollText className="h-[18px] w-[18px]" />
          </button>
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={t("nav.theme")}
            title={t("nav.theme")}
            className="tactile inline-flex h-11 w-11 items-center justify-center rounded-[8px] text-ink-2 hover:bg-well hover:text-ink"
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
                {theme === "dark" ? (
                  <Sun className="h-[18px] w-[18px]" />
                ) : (
                  <Moon className="h-[18px] w-[18px]" />
                )}
              </motion.span>
            </AnimatePresence>
          </button>
          <button
            type="button"
            onClick={onOpenSettings}
            aria-label={t("nav.settings")}
            title={t("nav.settings")}
            className="tactile inline-flex h-11 w-11 items-center justify-center rounded-[8px] text-ink-2 hover:bg-well hover:text-ink"
          >
            <Settings className="h-[18px] w-[18px]" />
          </button>
          <button
            type="button"
            disabled={busyAction === "auth:logout"}
            aria-busy={busyAction === "auth:logout" || undefined}
            onClick={onLogout}
            aria-label={t("nav.lock")}
            title={t("nav.lock")}
            className="tactile hidden h-11 w-11 items-center justify-center rounded-[8px] text-ink-2 hover:bg-well hover:text-ink disabled:opacity-60 lg:inline-flex"
          >
            {busyAction === "auth:logout" ? (
              <Loader2 className="h-[18px] w-[18px] animate-spin text-signal" />
            ) : (
              <Lock className="h-[18px] w-[18px]" />
            )}
          </button>
        </div>
      </div>
    </header>
  );
}
