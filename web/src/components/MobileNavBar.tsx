import {
  Cable,
  LayoutGrid,
  Monitor,
  MonitorPlay,
  SlidersHorizontal,
} from "lucide-react";
import { motion } from "motion/react";
import type { ReactNode } from "react";
import { useI18n } from "../i18n";
import { SPRING_TACTILE } from "../lib/motion";
import { useConsoleNav, useConsoleRemote, useConsoleTelemetry } from "../state";

/**
 * Refined 4-tab mobile bottom bar (visible strictly `<768px`, hidden on tablet & desktop):
 * `Console`, `Remote`, `Picture`, `More` (opens `MobileDrawer`; falls back to `Bridges` if remote disabled).
 */
export function MobileNavBar() {
  const { t } = useI18n();
  const { activeView, setActiveView, tab, setTab, mobileDrawerOpen, setMobileDrawerOpen } =
    useConsoleNav();
  const { state } = useConsoleTelemetry();
  const remote = useConsoleRemote();

  const remoteEnabled = state?.config.modules?.remote !== false;
  const remoteBadgeTone = remote.anyHostWaking
    ? "bg-signal status-pulse"
    : remote.hasActiveSession
      ? "bg-lock"
      : undefined;

  const isConsoleActive = !mobileDrawerOpen && activeView === "console" && tab !== "picture";
  const isRemoteActive = !mobileDrawerOpen && activeView === "remote";
  const isPictureActive = !mobileDrawerOpen && activeView === "console" && tab === "picture";
  const isBridgesActive = !mobileDrawerOpen && activeView === "bridges";
  const isMoreActive =
    mobileDrawerOpen ||
    activeView === "inspector" ||
    activeView === "logs" ||
    activeView === "security" ||
    activeView === "settings" ||
    (remoteEnabled && activeView === "bridges");

  return (
    <nav
      aria-label={t("nav.mobileNav")}
      className="safe-bottom-nav fixed inset-x-0 bottom-0 z-30 bg-chassis/92 pt-1.5 backdrop-blur-md md:hidden"
    >
      <div className="mx-auto grid max-w-md grid-cols-4 gap-1">
        <MobileNavBtn
          active={isConsoleActive}
          onClick={() => {
            void setActiveView("console").then((moved) => {
              if (moved) setTab("deck");
            });
          }}
          icon={<Monitor className="h-[19px] w-[19px]" />}
          label={t("nav.tabConsole")}
        />
        {remoteEnabled ? (
          <MobileNavBtn
            active={isRemoteActive}
            onClick={() => setActiveView("remote")}
            icon={<MonitorPlay className="h-[19px] w-[19px]" />}
            label={t("nav.tabRemote")}
            badgeTone={remoteBadgeTone}
          />
        ) : (
          <MobileNavBtn
            active={isBridgesActive}
            onClick={() => setActiveView("bridges")}
            icon={<Cable className="h-[19px] w-[19px]" />}
            label={t("nav.tabBridges")}
          />
        )}
        <MobileNavBtn
          active={isPictureActive}
          onClick={() => {
            void setActiveView("console").then((moved) => {
              if (moved) setTab("picture");
            });
          }}
          icon={<SlidersHorizontal className="h-[19px] w-[19px]" />}
          label={t("nav.tabPicture")}
        />
        <MobileNavBtn
          active={isMoreActive}
          onClick={() => setMobileDrawerOpen((prev) => !prev)}
          icon={<LayoutGrid className="h-[19px] w-[19px]" />}
          label={t("nav.tabMore")}
          ariaExpanded={mobileDrawerOpen}
        />
      </div>
    </nav>
  );
}

interface MobileNavBtnProps {
  active: boolean;
  onClick: () => void;
  icon: ReactNode;
  label: string;
  badgeTone?: string;
  ariaExpanded?: boolean;
}

function MobileNavBtn({ active, onClick, icon, label, badgeTone, ariaExpanded }: MobileNavBtnProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active && ariaExpanded === undefined ? "page" : undefined}
      aria-expanded={ariaExpanded}
      className="tactile relative flex h-12 min-w-0 flex-col items-center justify-center gap-1 px-1 text-center"
    >
      {active && (
        <motion.span
          layoutId="mobile-nav-indicator"
          transition={SPRING_TACTILE}
          className="absolute -top-1.5 h-[2px] w-7 rounded-full bg-signal"
        />
      )}
      <span className={`relative inline-flex ${active ? "text-signal" : "text-ink-3"}`}>
        {icon}
        {badgeTone && (
          <span
            aria-hidden="true"
            className={`absolute -top-0.5 -right-1 h-2 w-2 rounded-full ${badgeTone}`}
          />
        )}
      </span>
      <span
        className={`max-w-full truncate text-[11px] leading-[1.3] ${
          active ? "font-medium text-ink" : "font-normal text-ink-3"
        }`}
      >
        {label}
      </span>
    </button>
  );
}
