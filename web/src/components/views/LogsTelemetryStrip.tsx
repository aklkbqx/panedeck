import { useI18n } from "../../i18n";
import type { LogStats } from "../../lib/api";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function LogsTelemetryStrip({ stats }: { stats: LogStats }) {
  const { t } = useI18n();

  return (
    <div className="grid grid-cols-2 gap-3 rounded-[12px] border border-line bg-well p-3.5 font-mono text-[11px] tabular-nums sm:grid-cols-4">
      <div className="min-w-0">
        <div className="truncate font-sans text-[11px] text-ink-3">{t("logs.p50p95Mode")}</div>
        <div className="mt-0.5 truncate text-[13px] font-medium text-ink">
          {typeof stats.p50ModeSwitchMs === "number"
            ? `${stats.p50ModeSwitchMs} / ${stats.p95ModeSwitchMs ?? stats.p50ModeSwitchMs} ms`
            : typeof stats.avgModeSwitchMs === "number"
              ? `${stats.avgModeSwitchMs} ms`
              : "--"}
        </div>
      </div>

      <div className="min-w-0">
        <div className="truncate font-sans text-[11px] text-ink-3">{t("logs.p50p95Sync")}</div>
        <div className="mt-0.5 truncate text-[13px] font-medium text-ink">
          {typeof stats.p50Phase2SyncMs === "number"
            ? `${stats.p50Phase2SyncMs} / ${stats.p95Phase2SyncMs ?? stats.p50Phase2SyncMs} ms`
            : "--"}
        </div>
      </div>

      <div className="min-w-0">
        <div className="truncate font-sans text-[11px] text-ink-3">{t("logs.p50p95State")}</div>
        <div className="mt-0.5 truncate text-[13px] font-medium text-ink">
          {typeof stats.p50StateFetchMs === "number"
            ? `${stats.p50StateFetchMs} / ${stats.p95StateFetchMs ?? stats.p50StateFetchMs} ms`
            : typeof stats.avgStateFetchMs === "number"
              ? `${stats.avgStateFetchMs} ms`
              : "--"}
        </div>
      </div>

      <div className="min-w-0">
        <div className="truncate font-sans text-[11px] text-ink-3">{t("logs.diskAndHealth")}</div>
        <div className="mt-0.5 flex items-center gap-1.5 text-[13px] font-medium">
          <span className="truncate text-ink">{formatBytes(stats.fileBytes)}</span>
          <span className="text-ink-4">·</span>
          <span
            className={
              stats.errorCount > 0
                ? "text-fault"
                : stats.warnCount > 0
                  ? "text-signal"
                  : "text-lock"
            }
          >
            {stats.warnCount + stats.errorCount}
          </span>
        </div>
      </div>
    </div>
  );
}
