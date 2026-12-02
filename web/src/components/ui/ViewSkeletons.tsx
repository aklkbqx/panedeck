import { useI18n } from "../../i18n";
import { Skeleton } from "./Skeleton";

function ViewHeaderSkeleton({
  hasBadge = false,
  hasAction = false,
}: {
  hasBadge?: boolean;
  hasAction?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 pb-2">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <Skeleton className="h-7 w-44 rounded-[7px]" />
          {hasBadge && <Skeleton className="h-6 w-20 rounded-[6px]" />}
        </div>
        <Skeleton className="mt-1.5 h-4 w-72 max-w-full rounded-[5px]" />
      </div>
      {hasAction && (
        <div className="flex shrink-0 items-center gap-2">
          <Skeleton className="h-9 w-28 rounded-[8px]" />
        </div>
      )}
    </div>
  );
}

function SecurityPasskeyPinBlock() {
  return (
    <>
      <div className="flex items-center justify-between gap-3 rounded-[12px] bg-chassis/55 px-3.5 py-3">
        <div className="flex items-center gap-3">
          <Skeleton className="h-5 w-5 rounded-[6px]" />
          <div className="flex flex-col gap-1.5">
            <Skeleton className="h-4 w-36 rounded-[5px]" />
            <Skeleton className="h-3 w-52 rounded-[4px]" />
          </div>
        </div>
        <Skeleton className="h-4 w-12 rounded-[5px]" />
      </div>
      <div className="flex flex-col gap-2.5">
        <Skeleton className="h-10 w-full rounded-[10px]" />
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Skeleton className="h-11 rounded-[10px]" />
          <Skeleton className="h-11 rounded-[10px]" />
        </div>
      </div>
      <div className="flex items-center justify-between gap-3 pt-1">
        <div className="flex items-center gap-3">
          <Skeleton className="h-5 w-5 rounded-[6px]" />
          <div className="flex flex-col gap-1.5">
            <Skeleton className="h-4 w-40 rounded-[5px]" />
            <Skeleton className="h-3 w-56 rounded-[4px]" />
          </div>
        </div>
        <Skeleton className="h-9 w-24 rounded-[8px]" />
      </div>
    </>
  );
}

function SecuritySessionsAuditBlock() {
  return (
    <>
      <div className="flex flex-col gap-2">
        <Skeleton className="h-4 w-44 rounded-[4px]" />
        {[0, 1].map((row) => (
          <div key={row} className="flex items-center justify-between gap-4 py-2">
            <div className="flex flex-col gap-1.5">
              <Skeleton className="h-3.5 w-48 rounded-[4px]" />
              <Skeleton className="h-3 w-64 rounded-[4px]" />
            </div>
            <Skeleton className="h-6 w-[42px] shrink-0 rounded-full" />
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-1.5">
        <Skeleton className="h-4 w-32 rounded-[4px]" />
        <div className="flex items-center justify-between rounded-[10px] bg-chassis/55 px-3 py-2.5">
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
      <Skeleton className="h-10 w-full rounded-[10px]" />
    </>
  );
}

/**
 * Borderless skeleton matching `SecurityPanel` (`layout="grid"` or `"stack"`).
 */
export function SecuritySkeleton({ layout = "grid" }: { layout?: "stack" | "grid" }) {
  const { t } = useI18n();

  if (layout === "grid") {
    return (
      <div
        className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2"
        role="status"
        aria-label={t("loading.security")}
      >
        <div className="flex flex-col gap-5 rounded-[14px] bg-well/85 p-4">
          <SecurityPasskeyPinBlock />
        </div>
        <div className="flex flex-col gap-5 rounded-[14px] bg-well/85 p-4">
          <SecuritySessionsAuditBlock />
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4" role="status" aria-label={t("loading.security")}>
      <SecurityPasskeyPinBlock />
      <SecuritySessionsAuditBlock />
    </div>
  );
}

/**
 * 1:1 2-column borderless tonal skeleton for SettingsView when config is still hydrating.
 */
export function SettingsModalSkeleton() {
  const { t } = useI18n();

  return (
    <div
      className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2"
      role="status"
      aria-label={t("loading.settings")}
    >
      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-2">
          <Skeleton className="h-4 w-40 rounded-[4px]" />
          <div className="flex flex-col gap-2 rounded-[14px] bg-well/80 px-3.5 py-2.5">
            {[0, 1, 2].map((row) => (
              <div key={row} className="flex items-center justify-between gap-4 py-2">
                <div className="flex flex-col gap-1.5">
                  <Skeleton className="h-3.5 w-44 rounded-[4px]" />
                  <Skeleton className="h-3 w-60 rounded-[4px]" />
                </div>
                <Skeleton className="h-6 w-[42px] shrink-0 rounded-full" />
              </div>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-2">
          <Skeleton className="h-4 w-36 rounded-[4px]" />
          <div className="flex flex-col gap-3 rounded-[14px] bg-well/80 p-3.5">
            <Skeleton className="h-10 w-full rounded-[10px]" />
            {[0, 1].map((row) => (
              <div key={row} className="flex items-center justify-between gap-4 py-1.5">
                <div className="flex flex-col gap-1.5">
                  <Skeleton className="h-3.5 w-44 rounded-[4px]" />
                  <Skeleton className="h-3 w-56 rounded-[4px]" />
                </div>
                <Skeleton className="h-6 w-[42px] shrink-0 rounded-full" />
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-5">
        {[0, 1].map((sec) => (
          <div key={sec} className="flex flex-col gap-2">
            <Skeleton className="h-4 w-40 rounded-[4px]" />
            <div className="flex flex-col gap-3 rounded-[14px] bg-well/80 p-3.5">
              <Skeleton className="h-10 w-full rounded-[10px]" />
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Skeleton className="h-10 rounded-[10px]" />
                <Skeleton className="h-10 rounded-[10px]" />
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <Skeleton className="h-10 rounded-[10px]" />
                <Skeleton className="h-10 rounded-[10px]" />
                <Skeleton className="h-10 rounded-[10px]" />
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * 1:1 skeleton mirroring `BridgesView`.
 */
export function BridgesViewSkeleton() {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-5" role="status" aria-label={t("loading.bridges")}>
      <ViewHeaderSkeleton hasBadge hasAction />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {[0, 1, 2, 3].map((idx) => (
          <div key={idx} className="flex flex-col gap-3 rounded-[14px] bg-well/85 p-4">
            <div className="flex items-center justify-between gap-2">
              <Skeleton className="h-5 w-44 rounded-[5px]" />
              <Skeleton className="h-4 w-16 rounded-[5px]" />
            </div>
            <div className="grid grid-cols-2 gap-3 rounded-[10px] bg-chassis/65 p-3">
              {[0, 1, 2, 3].map((cell) => (
                <div key={cell} className="flex flex-col gap-1.5">
                  <Skeleton className="h-3 w-20 rounded-[4px]" />
                  <Skeleton className="h-4 w-24 rounded-[4px]" />
                </div>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <Skeleton className="h-10 rounded-[10px]" />
              <Skeleton className="h-10 rounded-[10px]" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * 1:1 skeleton mirroring `InspectorView`.
 */
export function InspectorViewSkeleton() {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-5" role="status" aria-label={t("loading.vcpScan")}>
      <ViewHeaderSkeleton hasBadge hasAction />
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1.25fr)_minmax(340px,1fr)]">
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-2.5 rounded-[14px] bg-well/85 p-4 sm:grid-cols-3">
            <Skeleton className="h-24 rounded-[9px]" />
            <Skeleton className="h-24 rounded-[9px]" />
            <Skeleton className="h-24 rounded-[9px]" />
          </div>
          <div className="flex flex-col gap-2 rounded-[14px] bg-well/85 p-4">
            {[0, 1, 2, 3].map((idx) => (
              <Skeleton key={idx} className="h-12 rounded-[10px]" />
            ))}
          </div>
          <Skeleton className="h-14 rounded-[14px]" />
        </div>
        <div className="flex flex-col gap-4 rounded-[14px] bg-well/85 p-4">
          <div className="flex flex-col gap-1.5">
            <Skeleton className="h-5 w-44 rounded-[5px]" />
            <Skeleton className="h-4 w-64 rounded-[4px]" />
          </div>
          {[0, 1, 2].map((idx) => (
            <Skeleton key={idx} className="h-14 rounded-[10px]" />
          ))}
          <Skeleton className="h-24 rounded-[10px]" />
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <Skeleton className="h-11 rounded-[10px]" />
            <Skeleton className="h-11 rounded-[10px]" />
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * 1:1 skeleton mirroring `ActivityLogsView`.
 */
export function LogsViewSkeleton() {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-5" role="status" aria-label={t("loading.logs")}>
      <ViewHeaderSkeleton />
      <div className="grid grid-cols-2 gap-3 rounded-[14px] bg-well/85 p-3.5 sm:grid-cols-4">
        {[0, 1, 2, 3].map((idx) => (
          <div key={idx} className="flex flex-col gap-1.5">
            <Skeleton className="h-3 w-24 rounded-[4px]" />
            <Skeleton className="h-4 w-20 rounded-[4px]" />
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
        <Skeleton className="h-9 flex-1 rounded-[10px]" />
        <div className="flex gap-1.5">
          <Skeleton className="h-9 w-20 rounded-[8px]" />
          <Skeleton className="h-9 w-24 rounded-[8px]" />
        </div>
      </div>
      <div className="flex flex-col gap-1.5 rounded-[14px] bg-well/85 p-4">
        {[0, 1, 2, 3, 4].map((idx) => (
          <Skeleton key={idx} className="h-14 rounded-[10px]" />
        ))}
      </div>
    </div>
  );
}

/**
 * 1:1 skeleton mirroring `SecurityView`.
 */
export function SecurityViewSkeleton() {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-5" role="status" aria-label={t("loading.security")}>
      <ViewHeaderSkeleton hasBadge />
      <SecuritySkeleton layout="grid" />
    </div>
  );
}

/**
 * 1:1 skeleton mirroring `SettingsView`.
 */
export function SettingsViewSkeleton() {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-5" role="status" aria-label={t("loading.settings")}>
      <ViewHeaderSkeleton hasBadge hasAction />
      <SettingsModalSkeleton />
    </div>
  );
}
