import { Skeleton as HeroSkeleton } from "@heroui/react/skeleton";
import type { HTMLAttributes } from "react";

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

/**
 * Exact zero-CLS skeleton mirroring the PaneDeck Desktop 2-column & Mobile console layout.
 * Displayed during initial auth check and initial `/api/state` hydration.
 */
export function ConsoleSkeleton({ showHeader = true }: { showHeader?: boolean }) {
  return (
    <div
      className="min-h-[100dvh] bg-chassis text-ink"
      role="status"
      aria-live="polite"
      aria-label="Loading PaneDeck console"
    >
      {showHeader && (
        <header className="safe-top sticky top-0 z-20 border-b border-line bg-chassis/95 backdrop-blur-md">
          <div className="mx-auto flex h-14 max-w-[1280px] items-center justify-between gap-3 px-5 lg:h-16 lg:px-8 xl:px-10">
            <div className="flex items-center gap-3">
              <Skeleton className="h-7 w-7 rounded-[8px] lg:h-9 lg:w-9" />
              <div className="flex flex-col gap-1.5">
                <Skeleton className="h-3.5 w-20 rounded-[5px]" />
                <Skeleton className="hidden h-2.5 w-40 rounded-[4px] lg:block" />
              </div>
              <div className="hidden h-5 w-px bg-line lg:block" />
              <Skeleton className="hidden h-9 w-40 rounded-[8px] lg:block" />
              <Skeleton className="hidden h-9 w-24 rounded-[8px] lg:block" />
            </div>
            <div className="flex items-center gap-2">
              <Skeleton className="hidden h-4 w-44 rounded-[5px] lg:block" />
              <Skeleton className="h-9 w-9 rounded-[8px]" />
              <Skeleton className="h-9 w-9 rounded-[8px]" />
              <Skeleton className="hidden h-9 w-9 rounded-[8px] lg:block" />
            </div>
          </div>
        </header>
      )}

      <div className="safe-main-pad mx-auto max-w-[720px] pt-3 lg:max-w-[1280px] lg:pt-5">
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1.62fr)_1px_minmax(320px,1fr)] lg:items-start lg:gap-0">
          {/* Left Column Skeleton: Hero + 32:9 Stage + Mode Bar + Bridges Ledger */}
          <div className="flex min-w-0 flex-col gap-4 lg:pr-6 xl:pr-8">
            <div className="flex flex-col gap-2">
              <Skeleton className="hidden h-3.5 w-64 rounded-[5px] lg:block" />
              <div className="flex items-end justify-between gap-4">
                <Skeleton className="h-10 w-56 rounded-[10px] lg:h-12 lg:w-72" />
                <div className="hidden flex-col items-end gap-1.5 lg:flex">
                  <Skeleton className="h-5 w-32 rounded-[5px]" />
                  <Skeleton className="h-3 w-44 rounded-[4px]" />
                </div>
              </div>
            </div>

            {/* 32:9 Sculptural Monitor Bezel + Stand Skeleton */}
            <div className="flex flex-col">
              <div className="rounded-[16px] border border-line/70 bg-well p-2.5 pb-3">
                <Skeleton className="mb-2 h-1.5 w-full rounded-full" />
                <div className="grid grid-cols-2 gap-3">
                  <div className="flex min-h-[82px] flex-col justify-between rounded-[10px] border border-line/60 bg-chassis p-3.5 lg:min-h-[164px]">
                    <div className="flex items-center justify-between">
                      <Skeleton className="h-2.5 w-24 rounded-full" />
                      <Skeleton className="h-2.5 w-14 rounded-full" />
                    </div>
                    <div className="hidden grid-cols-[1fr_1.5fr] gap-2 lg:grid">
                      <Skeleton className="h-14 rounded-[7px]" />
                      <Skeleton className="h-14 rounded-[7px]" />
                    </div>
                    <div className="flex items-end justify-between gap-2">
                      <div className="flex flex-col gap-1.5">
                        <Skeleton className="h-4 w-24 rounded-[5px]" />
                        <Skeleton className="h-2.5 w-36 rounded-[4px]" />
                      </div>
                      <Skeleton className="hidden h-5 w-24 rounded-md lg:block" />
                    </div>
                  </div>
                  <div className="flex min-h-[82px] flex-col justify-between rounded-[10px] border border-line/60 bg-chassis p-3.5 lg:min-h-[164px]">
                    <div className="flex items-center justify-between">
                      <Skeleton className="h-2.5 w-24 rounded-full" />
                      <Skeleton className="h-2.5 w-14 rounded-full" />
                    </div>
                    <div className="hidden grid-cols-[1.3fr_1fr] gap-2 lg:grid">
                      <Skeleton className="h-14 rounded-[7px]" />
                      <Skeleton className="h-14 rounded-[7px]" />
                    </div>
                    <div className="flex items-end justify-between gap-2">
                      <div className="flex flex-col gap-1.5">
                        <Skeleton className="h-4 w-28 rounded-[5px]" />
                        <Skeleton className="h-2.5 w-36 rounded-[4px]" />
                      </div>
                      <Skeleton className="hidden h-5 w-20 rounded-md lg:block" />
                    </div>
                  </div>
                </div>
              </div>
              <div className="flex flex-col items-center" aria-hidden="true">
                <div
                  className="h-3 w-16 bg-line/45"
                  style={{ clipPath: "polygon(12% 0, 88% 0, 100% 100%, 0 100%)" }}
                />
                <div className="h-1.5 w-32 rounded-full bg-line/60" />
              </div>
            </div>

            {/* 52px 3-Way Segmented Mode Switcher Skeleton */}
            <div className="grid h-[52px] grid-cols-3 gap-1.5 rounded-[12px] bg-well p-1">
              <Skeleton className="h-full rounded-[8px]" />
              <Skeleton className="h-full rounded-[8px]" />
              <Skeleton className="h-full rounded-[8px]" />
            </div>

            {/* Quick Actions Strip Skeleton */}
            <div className="hidden h-10 items-center justify-between lg:flex">
              <Skeleton className="h-4 w-44 rounded-[5px]" />
              <Skeleton className="h-4 w-56 rounded-[5px]" />
            </div>

            <div className="hidden h-px w-full bg-line lg:block" />

            {/* Bridges & USB Hub Ledger Skeleton */}
            <div className="hidden flex-col gap-2 lg:flex">
              <div className="flex items-center justify-between py-1">
                <Skeleton className="h-6 w-40 rounded-[6px]" />
                <Skeleton className="h-4 w-28 rounded-[5px]" />
              </div>
              {[0, 1, 2].map((idx) => (
                <div
                  key={idx}
                  className={`flex items-center justify-between gap-4 py-3.5 ${
                    idx < 2 ? "border-b border-line" : ""
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <Skeleton className="h-5 w-5 rounded-[6px]" />
                    <div className="flex flex-col gap-1.5">
                      <Skeleton className="h-4 w-48 rounded-[5px]" />
                      <Skeleton className="h-3 w-64 rounded-[4px]" />
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <Skeleton className="h-4 w-20 rounded-[5px]" />
                    <Skeleton className="h-6 w-11 rounded-[8px]" />
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div
            className="hidden min-h-[420px] w-px self-stretch bg-line lg:block"
            aria-hidden="true"
          />

          {/* Right Column Skeleton: Picture & Sound + Presets */}
          <div className="hidden min-w-0 flex-col gap-4 lg:flex lg:pl-6 xl:pl-8">
            <Skeleton className="h-6 w-36 rounded-[6px]" />
            {[0, 1, 2].map((idx) => (
              <div key={idx} className="flex flex-col gap-2.5 py-1">
                <div className="flex items-center justify-between">
                  <Skeleton className="h-4 w-28 rounded-[5px]" />
                  <Skeleton className="h-6 w-12 rounded-[5px]" />
                </div>
                <Skeleton className="h-2.5 w-full rounded-full" />
              </div>
            ))}
            <div className="h-px w-full bg-line" />
            <Skeleton className="h-6 w-44 rounded-[6px]" />
            <div className="grid grid-cols-2 gap-2">
              {[0, 1, 2, 3].map((idx) => (
                <Skeleton key={idx} className="h-11 rounded-[8px]" />
              ))}
            </div>
            <div className="flex items-center justify-between pt-1">
              <Skeleton className="h-3.5 w-32 rounded-[4px]" />
              <Skeleton className="h-3.5 w-28 rounded-[4px]" />
            </div>
            <div className="h-px w-full bg-line" />
            <Skeleton className="h-10 w-full rounded-[8px]" />
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Hairline monitor profile rows skeleton for SetupWizardDialog while probing EDID/profiles.
 */
export function SetupProfilesSkeleton() {
  return (
    <div className="flex flex-col gap-1 pr-2.5" role="status" aria-label="Loading monitor profiles">
      {[0, 1, 2].map((idx) => (
        <div
          key={idx}
          className={`flex items-center justify-between gap-3 py-3 ${
            idx < 2 ? "border-b border-line/70" : ""
          }`}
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
 * Passkey & Active Sessions ledger skeleton for SecurityPanel initial fetch.
 */
export function SecuritySkeleton() {
  return (
    <div className="flex flex-col gap-3" role="status" aria-label="Loading security settings">
      <div className="flex items-center justify-between gap-3 border-b border-line py-3">
        <div className="flex items-center gap-3">
          <Skeleton className="h-5 w-5 rounded-[6px]" />
          <div className="flex flex-col gap-1.5">
            <Skeleton className="h-4 w-36 rounded-[5px]" />
            <Skeleton className="h-3 w-52 rounded-[4px]" />
          </div>
        </div>
        <Skeleton className="h-4 w-12 rounded-[5px]" />
      </div>
      <div className="flex flex-col gap-2.5 pt-1">
        <Skeleton className="h-10 w-full rounded-[10px]" />
        <div className="grid grid-cols-2 gap-2">
          <Skeleton className="h-11 rounded-[10px]" />
          <Skeleton className="h-11 rounded-[10px]" />
        </div>
      </div>
      <div className="h-px w-full bg-line" />
      <div className="flex flex-col gap-2">
        <Skeleton className="h-3.5 w-32 rounded-[4px]" />
        <div className="flex items-center justify-between py-2.5">
          <div className="flex items-center gap-3">
            <Skeleton className="h-4 w-4 rounded-[4px]" />
            <div className="flex flex-col gap-1.5">
              <Skeleton className="h-3.5 w-40 rounded-[5px]" />
              <Skeleton className="h-3 w-28 rounded-[4px]" />
            </div>
          </div>
          <Skeleton className="h-3.5 w-14 rounded-[4px]" />
        </div>
      </div>
    </div>
  );
}

/**
 * Borderless tonal section skeleton for SettingsView when opened during hydration.
 */
export function SettingsModalSkeleton() {
  return (
    <div className="flex flex-col gap-5" role="status" aria-label="Loading settings">
      {[0, 1].map((sec) => (
        <div key={sec} className="flex flex-col gap-2">
          <Skeleton className="h-3.5 w-40 rounded-[4px]" />
          <div className="flex flex-col gap-3 rounded-[14px] bg-well/80 p-3.5">
            <Skeleton className="h-10 w-full rounded-[10px]" />
            {[0, 1].map((row) => (
              <div key={row} className="flex items-center justify-between gap-4 py-1">
                <div className="flex flex-col gap-1.5">
                  <Skeleton className="h-3.5 w-44 rounded-[4px]" />
                  <Skeleton className="h-3 w-60 rounded-[4px]" />
                </div>
                <Skeleton className="h-6 w-11 shrink-0 rounded-full" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Compact VCP register shimmer rows for MonitorInspectorPanel during safe probe / capabilities scan.
 */
export function InspectorScanSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="flex flex-col gap-1.5 py-0.5" role="status" aria-label="Scanning VCP registers">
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
