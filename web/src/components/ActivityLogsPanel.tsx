import { useState } from "react";
import { Download, RefreshCw, Trash2 } from "lucide-react";
import { useI18n } from "../i18n";
import { fetchLogs, getLogsExportUrl, type LogCategory, type LogEntry, type LogLevel } from "../lib/api";
import { isBrowserDemoMode } from "../lib/demo-transport";
import { ActionButton } from "./ui/Button";
import { SearchInput } from "./ui/SearchInput";
import { Skeleton } from "./ui/Skeleton";
import { HintTooltip } from "./ui/Tooltip";
import { LogEntryRow } from "./views/LogEntryRow";
import { LogsTelemetryStrip } from "./views/LogsTelemetryStrip";
import { useActivityLogs } from "./views/useActivityLogs";

interface ActivityLogsPanelProps {
  active: boolean;
  latestEntry?: LogEntry | null;
  compact?: boolean;
  fullHeight?: boolean;
  hideHeader?: boolean;
}

const CATEGORIES: Array<{
  id: "" | LogCategory;
  label?: string;
  labelKey?: "logsPanel.catAll" | "logsPanel.catMode" | "logsPanel.catAudio";
}> = [
  { id: "", labelKey: "logsPanel.catAll" },
  { id: "mode", labelKey: "logsPanel.catMode" },
  { id: "usb", label: "USB" },
  { id: "kvm", label: "KVM" },
  { id: "audio", labelKey: "logsPanel.catAudio" },
  { id: "relay", label: "Relay" },
  { id: "ddc", label: "DDC" },
  { id: "pbp-watcher", label: "Watcher" },
];

const LEVELS: Array<{ id: "" | LogLevel; label: string }> = [
  { id: "", label: "ALL" },
  { id: "warn", label: "WARN" },
  { id: "error", label: "ERROR" },
];

export function ActivityLogsPanel({
  active,
  latestEntry,
  compact = false,
  fullHeight = false,
  hideHeader = false,
}: ActivityLogsPanelProps) {
  const { t, locale } = useI18n();
  const logs = useActivityLogs({ active, latestEntry, compact, fullHeight });
  const [confirmClear, setConfirmClear] = useState(false);

  const actionControls = (
    <div className="flex shrink-0 items-center gap-1.5">
      <ActionButton
        variant="well"
        size="sm"
        disabled={logs.refreshing}
        aria-busy={logs.refreshing || undefined}
        aria-label={t("logs.refresh")}
        onClick={() => void logs.loadLogs(false)}
        className="min-h-[40px] px-3 text-[12px] lg:min-h-[36px] lg:px-2.5"
      >
        <RefreshCw className={`h-3.5 w-3.5 ${logs.refreshing ? "animate-spin text-signal" : ""}`} />
        <span>{t("logs.refresh")}</span>
      </ActionButton>
      <HintTooltip content={t("logs.export")}>
        <ActionButton
          variant="well"
          size="sm"
          aria-label={t("logs.export")}
          onClick={() => {
            if (!isBrowserDemoMode()) {
              const a = document.createElement("a");
              a.href = getLogsExportUrl();
              a.download = "panedeck-logs.jsonl";
              a.click();
              return;
            }
            void (async () => {
              const res = await fetchLogs({ limit: 500 }).catch(() => null);
              const items = res?.ok && Array.isArray(res.entries) ? res.entries : logs.entries;
              const ndjson =
                items.map((item) => JSON.stringify(item)).join("\n") +
                (items.length > 0 ? "\n" : "");
              const blob = new Blob([ndjson], { type: "application/x-ndjson;charset=utf-8" });
              const url = URL.createObjectURL(blob);
              const a = document.createElement("a");
              a.href = url;
              a.download = "panedeck-logs.jsonl";
              a.click();
              URL.revokeObjectURL(url);
            })();
          }}
          className="min-h-[40px] min-w-[40px] px-2.5 text-[12px] lg:min-h-[36px] lg:min-w-0"
        >
          <Download className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">{t("logs.export")}</span>
        </ActionButton>
      </HintTooltip>
      {confirmClear && logs.hasStoredLogs ? (
        <div className="flex items-center gap-1.5">
          <ActionButton
            variant="fault"
            size="sm"
            loading={logs.clearing}
            onClick={() => {
              setConfirmClear(false);
              void logs.handleClear();
            }}
            className="min-h-[40px] px-2.5 text-[12px] lg:min-h-[36px]"
          >
            {logs.clearing ? t("logs.clearing") : t("logs.clearConfirm")}
          </ActionButton>
          <ActionButton
            variant="well"
            size="sm"
            disabled={logs.clearing}
            onClick={() => setConfirmClear(false)}
            className="min-h-[40px] px-2.5 text-[12px] lg:min-h-[36px]"
          >
            {t("security.cancel")}
          </ActionButton>
        </div>
      ) : (
        <HintTooltip content={t("logs.clear")}>
          <ActionButton
            variant="fault-soft"
            size="sm"
            disabled={!logs.hasStoredLogs}
            loading={logs.clearing}
            aria-label={t("logs.clear")}
            onClick={() => setConfirmClear(true)}
            className="min-h-[40px] min-w-[40px] px-2.5 text-[12px] lg:min-h-[36px] lg:min-w-0"
          >
            {!logs.clearing && <Trash2 className="h-3.5 w-3.5" />}
            <span className="hidden sm:inline">
              {logs.clearing ? t("logs.clearing") : t("logs.clear")}
            </span>
          </ActionButton>
        </HintTooltip>
      )}
    </div>
  );

  return (
    <div className="flex flex-col gap-3.5">
      {!hideHeader && (
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-[16px] font-medium leading-[1.4] text-ink">{t("logs.title")}</h3>
            <p className="mt-0.5 text-[12px] leading-[1.5] text-ink-3">{t("logs.subtitle")}</p>
          </div>
          {actionControls}
        </div>
      )}

      {logs.stats && <LogsTelemetryStrip stats={logs.stats} />}

      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
        <div className="min-w-0 flex-1">
          <SearchInput
            value={logs.searchInput}
            onChange={(next) => {
              logs.setSearchInput(next);
              if (!next) logs.setDebouncedQuery("");
            }}
            placeholder={t("logs.searchPlaceholder")}
            ariaLabel={t("logs.searchPlaceholder")}
          />
        </div>
        {hideHeader && actionControls}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {CATEGORIES.map((c) => {
            const selected = logs.category === c.id;
            return (
              <ActionButton
                key={c.id || "all"}
                variant={selected ? "bay" : "well"}
                size="xs"
                aria-pressed={selected}
                onClick={() => logs.setCategory(c.id)}
                className={`min-h-[40px] rounded-[8px] px-2.5 text-[12px] lg:min-h-[32px] ${
                  selected ? "text-ink shadow-(--specular)" : "text-ink-3 hover:text-ink"
                }`}
              >
                {c.labelKey ? t(c.labelKey) : c.label}
              </ActionButton>
            );
          })}
        </div>
        <div className="flex items-center gap-1.5">
          {LEVELS.map((lv) => {
            const selected = logs.level === lv.id;
            return (
              <ActionButton
                key={lv.id || "all-lvl"}
                variant={selected ? "bay" : "well"}
                size="xs"
                aria-pressed={selected}
                onClick={() => logs.setLevel(lv.id)}
                className={`min-h-[40px] rounded-[8px] px-2.5 font-mono text-[11px] lg:min-h-[32px] lg:px-2 ${
                  selected ? "text-signal shadow-(--specular)" : "text-ink-3 hover:text-ink"
                }`}
              >
                {lv.id === "" ? t("logsPanel.catAll") : lv.label}
              </ActionButton>
            );
          })}
        </div>
      </div>

      <div
        className={`panedeck-scroll overflow-y-auto rounded-[14px] bg-well/85 px-4 py-1.5 ${
          compact
            ? "max-h-[280px]"
            : fullHeight
              ? "min-h-[320px] max-h-[calc(100dvh-340px)]"
              : "max-h-[360px]"
        }`}
      >
        {logs.loading ? (
          <div className="flex flex-col gap-1.5 py-2" role="status" aria-label={t("logs.loading")}>
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-12 w-full rounded-[10px]" />
            ))}
          </div>
        ) : logs.loadError ? (
          <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
            <p className="text-[13px] text-fault">{t("logs.error")}</p>
            <ActionButton variant="bay" size="xs" onClick={() => void logs.loadLogs(false)}>
              {t("logs.retry")}
            </ActionButton>
          </div>
        ) : logs.entries.length === 0 ? (
          <div className="py-8 text-center text-[13px] text-ink-3">{t("logs.empty")}</div>
        ) : (
          <div className="flex flex-col gap-1.5 py-1.5">
            {logs.entries.map((entry) => (
              <LogEntryRow
                key={entry.id}
                entry={entry}
                locale={locale}
                isOpen={logs.expandedId === entry.id}
                onToggle={() =>
                  logs.setExpandedId((prev) => (prev === entry.id ? null : entry.id))
                }
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
