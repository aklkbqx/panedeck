import {
  Cable,
  LayoutGrid,
  Monitor,
  SlidersHorizontal,
} from "lucide-react";
import { motion } from "motion/react";
import type { ReactNode } from "react";
import { useI18n } from "../i18n";
import { SPRING_TACTILE } from "../lib/motion";
import { useConsoleNav } from "../state";

/**
 * Refined 4-tab mobile bottom bar (visible strictly `<768px`, hidden on tablet & desktop):
 * `Console`, `Picture`, `Bridges`, `More` (opens `MobileDrawer`).
 */
export function MobileNavBar() {
  const { t } = useI18n();
  const { activeView, setActiveView, tab, setTab, mobileDrawerOpen, setMobileDrawerOpen } =
    useConsoleNav();

  const isConsoleActive = !mobileDrawerOpen && activeView === "console" && tab !== "picture";
  const isPictureActive = !mobileDrawerOpen && activeView === "console" && tab === "picture";
  const isBridgesActive = !mobileDrawerOpen && activeView === "bridges";
  const isMoreActive =
    mobileDrawerOpen ||
    activeView === "inspector" ||
    activeView === "logs" ||
    activeView === "security" ||
    activeView === "settings";

  return (
    <nav
      aria-label={t("nav.mobileNav")}
      className="safe-bottom-nav fixed inset-x-0 bottom-0 z-30 border-t border-line bg-chassis/95 pt-1.5 backdrop-blur-md md:hidden"
    >
      <div className="mx-auto grid max-w-md grid-cols-4 gap-1">
        <MobileNavBtn
          active={isConsoleActive}
          onClick={() => setActiveView("console")}
          icon={<Monitor className="h-[19px] w-[19px]" />}
          label={t("nav.tabConsole")}
        />
        <MobileNavBtn
          active={isPictureActive}
          onClick={() => {
            setActiveView("console");
            setTab("picture");
          }}
          icon={<SlidersHorizontal className="h-[19px] w-[19px]" />}
          label={t("nav.tabPicture")}
        />
        <MobileNavBtn
          active={isBridgesActive}
          onClick={() => setActiveView("bridges")}
          icon={<Cable className="h-[19px] w-[19px]" />}
          label={t("nav.tabBridges")}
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
  ariaExpanded?: boolean;
}

function MobileNavBtn({ active, onClick, icon, label, ariaExpanded }: MobileNavBtnProps) {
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
      <span className={active ? "text-signal" : "text-ink-3"}>{icon}</span>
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
