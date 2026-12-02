import { Skeleton as HeroSkeleton } from "@heroui/react/skeleton";
import type { HTMLAttributes } from "react";
import { useI18n } from "../../i18n";
import { PaneDeckLogo } from "../PaneDeckLogo";

interface SkeletonProps extends HTMLAttributes<HTMLDivElement> {
  className?: string;
}

/**
 * GPU-composited directional shimmer block backed by HeroUI v3 Skeleton
 * matching PaneDeck's Obsidian / Warm Braun surfaces.
 */
export function Skeleton({ className = "", ...rest }: SkeletonProps) {
  return (
    <HeroSkeleton
      aria-hidden="true"
      className={`rounded-[8px] bg-(--skeleton-base) ${className}`}
      {...rest}
    />
  );
}

function ConsoleStageSkeleton() {
  return (
    <div className="flex flex-col">
      <div className="rounded-[14px] bg-[#101217] p-[6px] pb-[7px] md:p-[8px]">
        <div className="mb-[6px] h-[2px] w-full rounded-full bg-white/[0.08]" />
        <div className="flex min-h-[144px] w-full flex-col justify-between overflow-hidden rounded-[8px] bg-[#060709] px-3 py-2.5 sm:aspect-[32/10] sm:min-h-[156px] sm:px-5 sm:py-4 md:min-h-[172px] lg:aspect-[32/9.5] lg:min-h-[184px]">
          <div className="flex items-center justify-between gap-2">
            <Skeleton className="h-3 w-20 rounded-[4px] bg-white/[0.06]" />
            <Skeleton className="h-3 w-24 rounded-[4px] bg-white/[0.06]" />
          </div>
          <div className="flex flex-col gap-1.5">
            <Skeleton className="h-5 w-32 rounded-[5px] bg-white/[0.08] sm:h-6" />
            <Skeleton className="h-3.5 w-44 rounded-[4px] bg-white/[0.06]" />
          </div>
        </div>
        <div className="mt-[7px] flex items-center justify-between gap-2 px-1">
          <Skeleton className="h-3 w-40 rounded-[4px] bg-white/[0.06]" />
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-white/15" />
        </div>
      </div>

      <div className="flex flex-col items-center" aria-hidden="true">
        <div className="h-2 w-12 bg-well md:h-2.5 md:w-16" />
        <div className="h-[2px] w-24 rounded-full bg-well/90 md:w-36" />
      </div>

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-[12px] bg-well/75 px-2.5 py-1.5">
        <div className="flex items-center gap-1">
          <Skeleton className="h-9 w-16 rounded-[7px] lg:h-8" />
          <Skeleton className="h-9 w-14 rounded-[7px] lg:h-8" />
          <Skeleton className="h-9 w-16 rounded-[7px] lg:h-8" />
        </div>
        <div className="flex items-center gap-1.5">
          <Skeleton className="h-8 w-24 rounded-[7px]" />
          <Skeleton className="h-8 w-14 rounded-[7px]" />
          <Skeleton className="h-8 w-14 rounded-[7px]" />
        </div>
      </div>
    </div>
  );
}

function ConsolePictureSkeleton() {
  return (
    <div className="hidden min-w-0 flex-col gap-5 rounded-[14px] bg-well/55 p-4 sm:p-5 md:mt-2 md:flex xl:mt-0 xl:rounded-none xl:bg-transparent xl:p-0 xl:pl-2">
      <div className="flex flex-col gap-3.5">
        <div className="flex items-center justify-between gap-2">
          <Skeleton className="h-5 w-28 rounded-[5px]" />
          <Skeleton className="h-7 w-24 rounded-[8px]" />
        </div>
        {[0, 1, 2].map((idx) => (
          <div key={idx} className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <Skeleton className="h-4 w-24 rounded-[5px]" />
              <Skeleton className="h-6 w-12 rounded-[5px]" />
            </div>
            <Skeleton className="h-2 w-full rounded-[4px]" />
            {idx === 0 && (
              <div className="flex items-center justify-between pt-0.5">
                <Skeleton className="h-3 w-6 rounded-[4px]" />
                <Skeleton className="h-3 w-7 rounded-[4px]" />
                <Skeleton className="h-3 w-7 rounded-[4px]" />
                <Skeleton className="h-3 w-7 rounded-[4px]" />
                <Skeleton className="h-3 w-8 rounded-[4px]" />
              </div>
            )}
          </div>
        ))}
      </div>

      <div className="flex flex-col gap-2.5">
        <Skeleton className="h-5 w-36 rounded-[5px]" />
        <div className="grid grid-cols-2 gap-1.5">
          {[0, 1, 2, 3].map((idx) => (
            <Skeleton key={idx} className="h-[38px] rounded-[9px]" />
          ))}
        </div>
        <div className="flex items-center justify-between pt-1">
          <Skeleton className="h-4 w-28 rounded-[4px]" />
          <Skeleton className="h-7 w-32 rounded-[6px]" />
        </div>
      </div>

      <Skeleton className="h-9 w-full rounded-[8px]" />
    </div>
  );
}

/**
 * 1:1 borderless skeleton mirroring ConsoleView (`ModeDeck` + `PicturePanel`).
 */
export function ConsoleViewSkeleton() {
  return (
    <div className="grid min-w-0 grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_316px] xl:gap-6 2xl:grid-cols-[minmax(0,1fr)_348px] 2xl:gap-8">
      <div className="flex min-w-0 flex-col gap-3.5">
        <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between sm:gap-4">
          <Skeleton className="h-[29px] w-44 rounded-[8px] sm:h-[34px] sm:w-52 xl:h-[38px] xl:w-60" />
          <div className="flex shrink-0 flex-wrap items-baseline gap-x-2 gap-y-1 sm:flex-col sm:items-end">
            <Skeleton className="h-5 w-28 rounded-[5px] sm:h-6" />
            <Skeleton className="h-4 w-36 rounded-[4px]" />
          </div>
        </div>

        <ConsoleStageSkeleton />

        <div className="flex flex-col gap-2">
          <div className="grid h-[50px] grid-cols-3 gap-1.5 rounded-[12px] bg-well/85 p-1.5 lg:h-[54px]">
            <Skeleton className="h-full rounded-[8px]" />
            <Skeleton className="h-full rounded-[8px]" />
            <Skeleton className="h-full rounded-[8px]" />
          </div>
          <div className="flex items-center justify-between gap-2">
            <Skeleton className="h-8 w-40 rounded-[8px]" />
            <Skeleton className="h-7 w-24 rounded-[8px]" />
          </div>
        </div>

        <div className="flex flex-col gap-2.5 pt-2">
          <div className="flex items-center justify-between gap-2">
            <Skeleton className="h-5 w-36 rounded-[6px]" />
            <Skeleton className="h-8 w-20 rounded-[7px]" />
          </div>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
            {[0, 1].map((idx) => (
              <div
                key={idx}
                className="flex min-h-[56px] items-center justify-between gap-3 rounded-[12px] bg-well/80 px-3.5 py-2.5"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <Skeleton className="h-4 w-4 shrink-0 rounded-[4px]" />
                  <div className="flex flex-col gap-1.5">
                    <Skeleton className="h-3.5 w-36 rounded-[4px]" />
                    <Skeleton className="h-3 w-24 rounded-[4px]" />
                  </div>
                </div>
                <Skeleton className="h-6 w-11 shrink-0 rounded-[8px]" />
              </div>
            ))}
          </div>
        </div>
      </div>

      <ConsolePictureSkeleton />
    </div>
  );
}

/**
 * 1:1 zero-CLS skeleton mirroring `AppShell` (`AppSidebar` + `TopContextBar` + `ConsoleView`).
 */
export function ConsoleSkeleton({ showHeader = true }: { showHeader?: boolean }) {
  const { t } = useI18n();

  if (!showHeader) {
    return (
      <div role="status" aria-live="polite" aria-label={t("loading.console")}>
        <ConsoleViewSkeleton />
      </div>
    );
  }

  return (
    <div
      className="flex min-h-[100dvh] w-full flex-col bg-chassis text-ink"
      role="status"
      aria-live="polite"
      aria-label={t("loading.console")}
    >
      <div className="flex min-h-0 flex-1 overflow-x-clip">
        <aside className="sidebar-hairline sticky top-0 hidden h-[100dvh] w-[64px] shrink-0 flex-col lg:flex xl:w-[232px] 2xl:w-[248px]">
          <div className="flex shrink-0 flex-col items-center px-2 py-3.5 xl:items-stretch xl:gap-3 xl:px-3.5">
            <div className="flex items-center gap-2.5">
              <Skeleton className="h-7 w-7 shrink-0 rounded-[8px]" />
              <Skeleton className="hidden h-4 w-20 rounded-[5px] xl:block" />
            </div>
            <Skeleton className="hidden h-8 w-full rounded-[9px] xl:block" />
          </div>

          <div className="flex min-h-0 flex-1 flex-col items-center gap-4 px-2 py-3 xl:items-stretch xl:px-2.5">
            {[0, 1, 2].map((i) => (
              <Skeleton key={`c-${i}`} className="h-10 w-10 rounded-[8px] xl:h-9 xl:w-full" />
            ))}
            <div className="flex flex-col items-center gap-1 pt-2 xl:items-stretch">
              {[0, 1, 2].map((i) => (
                <Skeleton key={`s-${i}`} className="h-10 w-10 rounded-[8px] xl:h-9 xl:w-full" />
              ))}
            </div>
          </div>

          <div className="flex shrink-0 flex-col items-center gap-2 px-2 py-3 xl:items-stretch xl:px-3">
            <Skeleton className="h-8 w-8 rounded-[8px] xl:h-7 xl:w-full" />
            <Skeleton className="h-9 w-9 rounded-[8px] xl:h-8 xl:w-full" />
            <div className="flex flex-col items-center gap-1 xl:flex-row xl:justify-between">
              <div className="flex flex-col gap-1 xl:flex-row">
                <Skeleton className="h-8 w-8 rounded-[8px]" />
                <Skeleton className="h-8 w-8 rounded-[8px]" />
                <Skeleton className="h-8 w-8 rounded-[8px]" />
              </div>
              <Skeleton className="h-8 w-8 rounded-[8px]" />
            </div>
          </div>
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          <div className="safe-top sticky top-0 z-20">
            <div className="topbar-hairline flex h-12 items-center justify-between gap-2 px-3 sm:px-5 lg:px-7 2xl:px-8">
              <div className="flex min-w-0 items-center gap-2 sm:gap-2.5">
                <Skeleton className="h-9 w-9 rounded-[8px] lg:hidden" />
                <Skeleton className="h-4 w-20 rounded-[5px]" />
                <Skeleton className="hidden h-3.5 w-36 rounded-[4px] sm:block" />
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Skeleton className="h-5 w-11 rounded-[6px] lg:hidden" />
                <Skeleton className="h-9 w-9 rounded-[8px] lg:h-8 lg:w-8" />
                <Skeleton className="h-9 w-9 rounded-[8px] lg:hidden" />
              </div>
            </div>
          </div>

          <main className="safe-shell-main mx-auto w-full max-w-[1520px] min-w-0 flex-1">
            <ConsoleViewSkeleton />
          </main>
        </div>
      </div>

      <div className="safe-bottom-nav fixed inset-x-0 bottom-0 z-30 bg-chassis/92 pt-1.5 backdrop-blur-md md:hidden">
        <div className="mx-auto grid max-w-md grid-cols-4 gap-1">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="flex h-12 flex-col items-center justify-center gap-1">
              <Skeleton className="h-5 w-5 rounded-[5px]" />
              <Skeleton className="h-2.5 w-10 rounded-[4px]" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * Neutral minimal session boot screen displayed while `/api/auth/status` resolves on `/`.
 * Reveals zero authenticated Console chrome before session verification completes.
 */
export function SessionBootScreen({ theme }: { theme?: "dark" | "light" }) {
  const { t } = useI18n();

  return (
    <div
      className="safe-screen flex min-h-[100dvh] flex-col items-center justify-center bg-chassis text-ink"
      role="status"
      aria-live="polite"
      aria-label={t("app.verifying")}
    >
      <div className="flex flex-col items-center gap-4">
        <PaneDeckLogo size={40} split theme={theme} />
        <div className="h-[2px] w-28 overflow-hidden rounded-full bg-well">
          <div className="stage-scan-beam h-full w-1/3 rounded-full bg-gradient-to-r from-transparent via-signal to-transparent" />
        </div>
      </div>
    </div>
  );
}

/**
 * 1:1 skeleton mirroring `LockScreen` while the lazy chunk hydrates.
 */
export function LockScreenSkeleton() {
  const { t } = useI18n();

  return (
    <div
      className="safe-screen flex min-h-[100dvh] flex-col bg-chassis text-ink"
      role="status"
      aria-live="polite"
      aria-label={t("loading.lockScreen")}
    >
      <div className="mx-auto flex w-full max-w-[1120px] items-center justify-between gap-3 px-4 pt-1 pb-4 sm:px-6 lg:pt-5">
        <div className="flex items-center gap-2.5">
          <Skeleton className="h-[30px] w-[30px] rounded-[8px]" />
          <Skeleton className="h-4 w-24 rounded-[5px]" />
        </div>
        <div className="flex items-center gap-1.5">
          <Skeleton className="h-8 w-14 rounded-[8px]" />
          <Skeleton className="h-8 w-8 rounded-[8px]" />
        </div>
      </div>

      <div className="mx-auto my-auto flex w-full max-w-[428px] flex-col gap-3.5 px-4 pb-6 sm:px-0">
        <div className="flex flex-col gap-4 rounded-[20px] bg-well/85 p-5 shadow-(--specular) sm:p-6">
          <div className="flex flex-col gap-1.5">
            <Skeleton className="h-6 w-36 rounded-[6px]" />
            <Skeleton className="h-4 w-56 rounded-[4px]" />
          </div>
          <div className="flex flex-col gap-2">
            <Skeleton className="h-3.5 w-36 rounded-[4px]" />
            <Skeleton className="h-10 w-full rounded-[10px]" />
          </div>
          <Skeleton className="h-11 w-full rounded-[10px]" />
        </div>

        <div className="flex items-center justify-between px-1">
          <Skeleton className="h-3.5 w-36 rounded-[4px]" />
          <Skeleton className="h-3.5 w-24 rounded-[4px]" />
        </div>
      </div>
    </div>
  );
}

/**
 * Borderless tonal profile rows skeleton for SetupWizardDialog while probing EDID/profiles.
 */
export function SetupProfilesSkeleton() {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-1.5 pr-3" role="status" aria-label={t("loading.profiles")}>
      {[0, 1, 2].map((idx) => (
        <div
          key={idx}
          className="flex items-center justify-between gap-3 rounded-[10px] bg-well/60 px-3 py-3"
        >
          <div className="flex min-w-0 items-center gap-3">
            <Skeleton className="h-5 w-5 shrink-0 rounded-[6px]" />
            <div className="flex flex-col gap-1.5">
              <Skeleton className="h-4 w-52 rounded-[5px]" />
              <Skeleton className="h-3 w-40 rounded-[4px]" />
            </div>
          </div>
          <Skeleton className="h-4 w-14 shrink-0 rounded-[5px]" />
        </div>
      ))}
    </div>
  );
}

/**
 * Compact VCP register shimmer rows for MonitorInspectorPanel during safe probe / capabilities scan.
 */
export function InspectorScanSkeleton({ rows = 3 }: { rows?: number }) {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-1.5 py-0.5" role="status" aria-label={t("loading.vcpScan")}>
      {Array.from({ length: rows }).map((_, i) => (
        <Skeleton
          key={i}
          className="h-3.5 rounded-[4px]"
          style={{ width: `${88 - i * 12}%` }}
        />
      ))}
    </div>
  );
}

export {
  BridgesViewSkeleton,
  InspectorViewSkeleton,
  LogsViewSkeleton,
  SecuritySkeleton,
  SecurityViewSkeleton,
  SettingsModalSkeleton,
  SettingsViewSkeleton,
} from "./ViewSkeletons";
