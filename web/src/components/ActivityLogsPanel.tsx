import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Download,
  Loader2,
  RefreshCw,
  Search,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useI18n } from "../i18n";
import {
  deleteLogs,
  fetchLogs,
  getLogsExportUrl,
  type LogCategory,
  type LogEntry,
  type LogLevel,
  type LogStats,
} from "../lib/api";
import { Skeleton } from "./ui/Skeleton";

interface ActivityLogsPanelProps {
  active: boolean;
  latestEntry?: LogEntry | null;
  compact?: boolean;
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

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(iso: string, locale: "th" | "en"): string {
  try {
    return new Date(iso).toLocaleTimeString(locale === "th" ? "th-TH" : "en-US", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  } catch {
    return iso;
  }
}

export function ActivityLogsPanel({
  active,
  latestEntry,
  compact = false,
}: ActivityLogsPanelProps) {
  const { t, locale } = useI18n();

  const [category, setCategory] = useState<"" | LogCategory>("");
  const [level, setLevel] = useState<"" | LogLevel>("");
  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [stats, setStats] = useState<LogStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const lastProcessedEntryIdRef = useRef<string | null>(latestEntry?.id ?? null);
  const seenIdsRef = useRef<Set<string>>(new Set(latestEntry?.id ? [latestEntry.id] : []));
  const loadSeqRef = useRef(0);
  const filterRef = useRef({ category, level, query: debouncedQuery, compact });
  filterRef.current = { category, level, query: debouncedQuery, compact };

  useEffect(() => {
    const id = setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
    }, 200);
    return () => clearTimeout(id);
  }, [searchInput]);

  const markSeenId = (id: string | null | undefined) => {
    if (!id) return;
    seenIdsRef.current.add(id);
    if (seenIdsRef.current.size > 400) {
      const first = seenIdsRef.current.values().next().value;
      if (first) seenIdsRef.current.delete(first);
    }
  };

  const loadLogs = useCallback(
    async (quiet = false) => {
      const seq = ++loadSeqRef.current;
      if (!quiet) setRefreshing(true);
      setLoadError(false);
      const res = await fetchLogs({
        category: category || undefined,
        level: level || undefined,
        q: debouncedQuery || undefined,
        limit: compact ? 40 : 120,
      });
      if (seq !== loadSeqRef.current) return;
      setLoading(false);
      setRefreshing(false);
      if (res.ok && res.entries) {
        for (const e of res.entries) markSeenId(e.id);
        if (res.stats?.latestEntryId) {
          markSeenId(res.stats.latestEntryId);
          lastProcessedEntryIdRef.current = res.stats.latestEntryId;
        }
        setEntries(res.entries);
        if (res.stats) setStats(res.stats);
      } else {
        setLoadError(true);
      }
    },
    [category, level, debouncedQuery, compact]
  );

  useEffect(() => {
    if (active) void loadLogs(false);
  }, [active, loadLogs]);

  useEffect(() => {
    if (!latestEntry) return;
    if (!active) {
      /* Track latest ID while hidden so reopening relies on loadLogs() without double-counting */
      lastProcessedEntryIdRef.current = latestEntry.id;
      markSeenId(latestEntry.id);
      return;
    }
    if (
      lastProcessedEntryIdRef.current === latestEntry.id ||
      seenIdsRef.current.has(latestEntry.id)
    ) {
      return;
    }
    lastProcessedEntryIdRef.current = latestEntry.id;
    markSeenId(latestEntry.id);

    setStats((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        totalBuffered: Math.min(300, prev.totalBuffered + 1),
        warnCount: prev.warnCount + (latestEntry.level === "warn" ? 1 : 0),
        errorCount: prev.errorCount + (latestEntry.level === "error" ? 1 : 0),
        latestEntryId: latestEntry.id,
      };
    });
    const {
      category: curCat,
      level: curLvl,
      query: curQuery,
      compact: curCompact,
    } = filterRef.current;
    if (curCat && latestEntry.category !== curCat) return;
    if (curLvl && latestEntry.level !== curLvl) return;
    if (curQuery) {
      const needle = curQuery.toLowerCase();
      const hay = `${latestEntry.category} ${latestEntry.action} ${latestEntry.message} ${
        latestEntry.meta ? JSON.stringify(latestEntry.meta) : ""
      }`.toLowerCase();
      if (!hay.includes(needle)) return;
    }
    setEntries((prev) => {
      if (prev.some((e) => e.id === latestEntry.id)) return prev;
      return [latestEntry, ...prev].slice(0, curCompact ? 40 : 120);
    });
  }, [active, latestEntry]);

  const hasStoredLogs = stats
    ? stats.totalBuffered > 0 || stats.fileBytes > 0
    : entries.length > 0;

  const handleClear = async () => {
    if (clearing) return;
    setClearing(true);
    const res = await deleteLogs();
    setClearing(false);
    if (res.ok) {
      seenIdsRef.current.clear();
      if (latestEntry?.id) {
        lastProcessedEntryIdRef.current = latestEntry.id;
        markSeenId(latestEntry.id);
      }
      setEntries([]);
      if (res.stats) setStats(res.stats);
      toast.success(t("logsPanel.cleared"));
    } else if (res.error === "step_up_required") {
      toast.info(t("logsPanel.clearStepUp"));
    } else {
      toast.error(t("logsPanel.clearFailed"));
    }
  };

  return (
    <div className="flex flex-col gap-3.5">
      {/* Header + Actions */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-[16px] font-medium leading-[1.4] text-ink">{t("logs.title")}</h3>
          <p className="mt-0.5 text-[12px] leading-[1.5] text-ink-3">{t("logs.subtitle")}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={refreshing}
            aria-busy={refreshing || undefined}
            aria-label={t("logs.refresh")}
            onClick={() => void loadLogs(false)}
            className="tactile inline-flex min-h-[40px] items-center gap-1.5 rounded-[8px] bg-well px-3 text-[12px] font-medium text-ink-2 hover:bg-keycap-hover hover:text-ink disabled:opacity-55 lg:min-h-[36px] lg:px-2.5"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin text-signal" : ""}`} />
            <span>{t("logs.refresh")}</span>
          </button>
          <a
            href={getLogsExportUrl()}
            download="panedeck-logs.jsonl"
            aria-label={t("logs.export")}
            title={t("logs.export")}
            className="tactile inline-flex min-h-[40px] min-w-[40px] items-center justify-center gap-1.5 rounded-[8px] bg-well px-2.5 text-[12px] font-medium text-ink-2 hover:bg-keycap-hover hover:text-ink lg:min-h-[36px] lg:min-w-0"
          >
            <Download className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">{t("logs.export")}</span>
          </a>
          <button
            type="button"
            disabled={clearing || !hasStoredLogs}
            aria-busy={clearing || undefined}
            aria-label={t("logs.clear")}
            title={t("logs.clear")}
            onClick={() => void handleClear()}
            className="tactile inline-flex min-h-[40px] min-w-[40px] items-center justify-center gap-1.5 rounded-[8px] bg-fault-dim px-2.5 text-[12px] font-medium text-fault hover:opacity-90 disabled:opacity-40 lg:min-h-[36px] lg:min-w-0"
          >
            {clearing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
            <span className="hidden sm:inline">
              {clearing ? t("logs.clearing") : t("logs.clear")}
            </span>
          </button>
        </div>
      </div>

      {/* Real Telemetry Summary Strip (Zero Fabricated Numbers · p50 / p95) */}
      {stats && (
        <div className="grid grid-cols-2 gap-3 rounded-[12px] bg-well p-3 font-mono text-[11px] tabular-nums sm:grid-cols-4">
          <div className="min-w-0">
            <div className="truncate font-sans text-[11px] text-ink-3">
              {t("logs.p50p95Mode")}
            </div>
            <div className="mt-0.5 truncate text-[13px] font-medium text-ink">
              {typeof stats.p50ModeSwitchMs === "number"
                ? `${stats.p50ModeSwitchMs} / ${stats.p95ModeSwitchMs ?? stats.p50ModeSwitchMs} ms`
                : typeof stats.avgModeSwitchMs === "number"
                  ? `${stats.avgModeSwitchMs} ms`
                  : "--"}
            </div>
          </div>
          <div className="min-w-0">
            <div className="truncate font-sans text-[11px] text-ink-3">
              {t("logs.p50p95Sync")}
            </div>
            <div className="mt-0.5 truncate text-[13px] font-medium text-ink">
              {typeof stats.p50Phase2SyncMs === "number"
                ? `${stats.p50Phase2SyncMs} / ${stats.p95Phase2SyncMs ?? stats.p50Phase2SyncMs} ms`
                : "--"}
            </div>
          </div>
          <div className="min-w-0">
            <div className="truncate font-sans text-[11px] text-ink-3">
              {t("logs.p50p95State")}
            </div>
            <div className="mt-0.5 truncate text-[13px] font-medium text-ink">
              {typeof stats.p50StateFetchMs === "number"
                ? `${stats.p50StateFetchMs} / ${stats.p95StateFetchMs ?? stats.p50StateFetchMs} ms`
                : typeof stats.avgStateFetchMs === "number"
                  ? `${stats.avgStateFetchMs} ms`
                  : "--"}
            </div>
          </div>
          <div className="min-w-0">
            <div className="truncate font-sans text-[11px] text-ink-3">
              {t("logs.diskAndHealth")}
            </div>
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
      )}

      {/* Search Bar */}
      <div className="relative flex items-center">
        <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-ink-3" />
        <input
          type="search"
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          placeholder={t("logs.searchPlaceholder")}
          aria-label={t("logs.searchPlaceholder")}
          className="min-h-[40px] w-full rounded-[8px] border border-line bg-well pr-9 pl-8.5 text-[12.5px] text-ink placeholder:text-ink-3 focus:border-signal focus:outline-none lg:min-h-[36px]"
        />
        {searchInput && (
          <button
            type="button"
            onClick={() => {
              setSearchInput("");
              setDebouncedQuery("");
            }}
            aria-label={t("logs.clearSearch")}
            className="tactile absolute right-1.5 inline-flex h-7 w-7 items-center justify-center rounded-[6px] text-ink-3 hover:bg-bay hover:text-ink"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {CATEGORIES.map((c) => {
            const selected = category === c.id;
            return (
              <button
                key={c.id || "all"}
                type="button"
                aria-pressed={selected}
                onClick={() => setCategory(c.id)}
                className={`tactile min-h-[40px] rounded-[7px] px-2.5 text-[12px] font-medium lg:min-h-[32px] ${
                  selected
                    ? "border border-signal bg-bay text-ink"
                    : "bg-well text-ink-3 hover:text-ink"
                }`}
              >
                {c.labelKey ? t(c.labelKey) : c.label}
              </button>
            );
          })}
        </div>
        <div className="flex items-center gap-1.5">
          {LEVELS.map((lv) => {
            const selected = level === lv.id;
            return (
              <button
                key={lv.id || "all-lvl"}
                type="button"
                aria-pressed={selected}
                onClick={() => setLevel(lv.id)}
                className={`tactile min-h-[40px] rounded-[7px] px-2.5 font-mono text-[11px] font-medium lg:min-h-[32px] lg:px-2 ${
                  selected
                    ? "border border-signal bg-bay text-signal"
                    : "bg-well text-ink-3 hover:text-ink"
                }`}
              >
                {lv.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Log Stream Body: Loading / Error / Empty / Entries */}
      <div
        className={`panedeck-scroll overflow-y-auto rounded-[12px] bg-well px-3 py-1 ${
          compact ? "max-h-[280px]" : "max-h-[360px]"
        }`}
      >
        {loading ? (
          <div className="flex flex-col gap-2.5 py-3" role="status" aria-label={t("logs.loading")}>
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="flex items-center justify-between gap-3">
                <Skeleton className="h-4 w-3/4 rounded-[5px]" />
                <Skeleton className="h-3.5 w-14 rounded-[4px]" />
              </div>
            ))}
          </div>
        ) : loadError ? (
          <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
            <p className="text-[13px] text-fault">{t("logs.error")}</p>
            <button
              type="button"
              onClick={() => void loadLogs(false)}
              className="tactile rounded-[8px] bg-bay px-3 py-1.5 text-[12px] font-medium text-ink hover:bg-keycap-hover"
            >
              {t("logs.retry")}
            </button>
          </div>
        ) : entries.length === 0 ? (
          <div className="py-8 text-center text-[13px] text-ink-3">{t("logs.empty")}</div>
        ) : (
          <div className="divide-y divide-line/70">
            {entries.map((entry) => {
              const isOpen = expandedId === entry.id;
              const hasMeta = Boolean(entry.meta && Object.keys(entry.meta).length > 0);
              return (
                <div key={entry.id} className="py-2.5">
                  <button
                    type="button"
                    disabled={!hasMeta}
                    onClick={() => hasMeta && setExpandedId(isOpen ? null : entry.id)}
                    className={`flex w-full items-start justify-between gap-2.5 text-left ${
                      hasMeta ? "cursor-pointer" : "cursor-default"
                    }`}
                  >
                    <div className="flex min-w-0 items-start gap-2">
                      <span className="mt-0.5 shrink-0">
                        {entry.level === "error" ? (
                          <XCircle className="h-3.5 w-3.5 text-fault" />
                        ) : entry.level === "warn" ? (
                          <AlertTriangle className="h-3.5 w-3.5 text-signal" />
                        ) : (
                          <CheckCircle2 className="h-3.5 w-3.5 text-lock" />
                        )}
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="font-mono text-[11px] font-medium text-signal">
                            {entry.action}
                          </span>
                          {entry.durationMs !== undefined && (
                            <span className="font-mono text-[11px] text-ink-3 tabular-nums">
                              {entry.durationMs} ms
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 break-words text-[12.5px] leading-[1.45] text-ink">
                          {entry.message}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] text-ink-3 tabular-nums">
                      <span>{formatTime(entry.ts, locale)}</span>
                      {hasMeta && (
                        <ChevronDown
                          className={`h-3.5 w-3.5 transition-transform duration-150 ${
                            isOpen ? "rotate-180 text-signal" : ""
                          }`}
                        />
                      )}
                    </div>
                  </button>
                  {isOpen && entry.meta && (
                    <pre className="panedeck-scroll mt-2 max-h-40 overflow-auto rounded-[8px] bg-chassis p-2.5 font-mono text-[11px] leading-[1.55] text-ink-2 whitespace-pre-wrap break-all">
                      {JSON.stringify(entry.meta, null, 2)}
                    </pre>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
