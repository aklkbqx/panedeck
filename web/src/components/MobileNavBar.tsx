import {
  Monitor,
  Sliders,
  SlidersHorizontal,
  Terminal,
} from "lucide-react";
import { motion } from "motion/react";
import type { ReactNode } from "react";
import type { MobileTab } from "../hooks/useConsoleState";
import { useI18n } from "../i18n";
import { SPRING_TACTILE } from "../lib/motion";

interface MobileNavBarProps {
  tab: MobileTab;
  onSelectTab: (tab: MobileTab) => void;
}

export function MobileNavBar({ tab, onSelectTab }: MobileNavBarProps) {
  const { t } = useI18n();

  return (
    <nav
      aria-label="Primary navigation"
      className="safe-bottom-nav fixed inset-x-0 bottom-0 z-30 border-t border-line bg-bay pt-1.5 lg:hidden"
    >
      <div className="mx-auto grid max-w-md grid-cols-4 gap-2">
        <MobileNavBtn
          active={tab === "remote"}
          onClick={() => onSelectTab("remote")}
          icon={<Monitor className="h-5 w-5" />}
          label={t("nav.tabRemote")}
        />
        <MobileNavBtn
          active={tab === "picture"}
          onClick={() => onSelectTab("picture")}
          icon={<SlidersHorizontal className="h-5 w-5" />}
          label={t("nav.tabPicture")}
        />
        <MobileNavBtn
          active={tab === "inspector"}
          onClick={() => onSelectTab("inspector")}
          icon={<Terminal className="h-5 w-5" />}
          label={t("nav.tabInspector")}
        />
        <MobileNavBtn
          active={tab === "system"}
          onClick={() => onSelectTab("system")}
          icon={<Sliders className="h-5 w-5" />}
          label={t("nav.tabSystem")}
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
}

function MobileNavBtn({ active, onClick, icon, label }: MobileNavBtnProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className="tactile relative flex h-12 flex-col items-center justify-center gap-1 text-center"
    >
      {active && (
        <motion.span
          layoutId="mobile-nav-indicator"
          transition={SPRING_TACTILE}
          className="absolute -top-1.5 h-[2.5px] w-8 rounded-full bg-signal"
        />
      )}
      <span className={active ? "text-signal" : "text-ink-3"}>{icon}</span>
      <span
        className={`text-[12px] leading-[1.4] ${
          active ? "font-medium text-ink" : "font-normal text-ink-3"
        }`}
      >
        {label}
      </span>
    </button>
  );
}
