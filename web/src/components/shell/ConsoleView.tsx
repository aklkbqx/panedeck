import { useConsoleNav } from "../../state";
import { ModeDeck } from "../ModeDeck";
import { PicturePanel } from "../PicturePanel";

/**
 * Primary Console view layout across all 7 responsive widths (CSS-first, zero unmount flash):
 * - Mobile (<768px): Tab-switched `<ModeDeck compactStage />` vs `<PicturePanel variant="panel" />` via `max-md:hidden`
 * - Tablet (768px–1023px) & Compact Desktop (1024px–1279px): Full-width `<ModeDeck />` stacked above `<PicturePanel variant="panel" />`
 * - Standard Desktop (1280px–1535px): 2-col (`1fr` + `316px` sticky right Picture rail)
 * - Ultrawide / FHD (>=1536px / 1920px): 2-col (`1fr` + `348px` sticky right Picture rail)
 */
export function ConsoleView() {
  const { isTabletOrUp, isWideDesktop, tab } = useConsoleNav();

  return (
    <div className="grid min-w-0 grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_316px] xl:gap-6 2xl:grid-cols-[minmax(0,1fr)_348px] 2xl:gap-8">
      <div className={`view-enter-up min-w-0 ${tab === "picture" ? "max-md:hidden" : ""}`}>
        <ModeDeck compactStage={!isTabletOrUp} />
      </div>
      <aside
        className={`view-enter-up-delay min-w-0 md:border-t md:border-line md:pt-5 xl:sticky xl:top-[68px] xl:border-t-0 xl:border-l xl:border-line xl:pt-0 xl:pl-5 2xl:pl-6 ${
          tab !== "picture" ? "max-md:hidden" : ""
        }`}
      >
        <PicturePanel variant={isWideDesktop ? "rail" : "panel"} />
      </aside>
    </div>
  );
}
