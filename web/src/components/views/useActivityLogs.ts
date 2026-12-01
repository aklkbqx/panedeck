import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useI18n } from "../../i18n";
import {
  deleteLogs,
  fetchLogs,
  type LogCategory,
  type LogEntry,
  type LogLevel,
  type LogStats,
} from "../../lib/api";

interface UseActivityLogsOptions {
  active: boolean;
  latestEntry?: LogEntry | null;
  compact: boolean;
  fullHeight: boolean;
}

export function useActivityLogs({
  active,
  latestEntry,
  compact,
  fullHeight,
}: UseActivityLogsOptions) {
  const { t } = useI18n();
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

  useEffect(() => {
    filterRef.current = { category, level, query: debouncedQuery, compact };
  }, [category, level, debouncedQuery, compact]);

  useEffect(() => {
    const id = setTimeout(() => setDebouncedQuery(searchInput.trim()), 200);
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
        limit: compact ? 40 : fullHeight ? 200 : 120,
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
      } else setLoadError(true);
    },
    [category, level, debouncedQuery, compact, fullHeight]
  );

  useEffect(() => {
    if (active) void loadLogs(false);
  }, [active, loadLogs]);

  useEffect(() => {
    if (!latestEntry) return;
    if (!active) {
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
    setStats((prev) =>
      prev
        ? {
            ...prev,
            totalBuffered: Math.min(300, prev.totalBuffered + 1),
            warnCount: prev.warnCount + (latestEntry.level === "warn" ? 1 : 0),
            errorCount: prev.errorCount + (latestEntry.level === "error" ? 1 : 0),
            latestEntryId: latestEntry.id,
          }
        : prev
    );
    const {
      category: curCat,
      level: curLvl,
      query: curQuery,
      compact: curCompact,
    } = filterRef.current;
    if (curCat && latestEntry.category !== curCat) return;
    if (curLvl && latestEntry.level !== curLvl) return;
    if (curQuery) {
      const hay = `${latestEntry.category} ${latestEntry.action} ${latestEntry.message} ${
        latestEntry.meta ? JSON.stringify(latestEntry.meta) : ""
      }`.toLowerCase();
      if (!hay.includes(curQuery.toLowerCase())) return;
    }
    setEntries((prev) =>
      prev.some((e) => e.id === latestEntry.id)
        ? prev
        : [latestEntry, ...prev].slice(0, curCompact ? 40 : fullHeight ? 200 : 120)
    );
  }, [active, latestEntry, fullHeight]);

  const hasStoredLogs = stats ? stats.totalBuffered > 0 || stats.fileBytes > 0 : entries.length > 0;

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
    } else toast.error(t("logsPanel.clearFailed"));
  };

  return {
    category,
    setCategory,
    level,
    setLevel,
    searchInput,
    setSearchInput,
    setDebouncedQuery,
    entries,
    stats,
    loading,
    refreshing,
    clearing,
    loadError,
    expandedId,
    setExpandedId,
    hasStoredLogs,
    loadLogs,
    handleClear,
  };
}
