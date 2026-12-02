import { AlertTriangle, CheckCircle2, ChevronDown, XCircle } from "lucide-react";
import type { LogEntry } from "../../lib/api";

interface LogEntryRowProps {
  entry: LogEntry;
  locale: "th" | "en";
  isOpen: boolean;
  onToggle: () => void;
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

export function LogEntryRow({ entry, locale, isOpen, onToggle }: LogEntryRowProps) {
  const hasMeta = Boolean(entry.meta && Object.keys(entry.meta).length > 0);

  const rowContent = (
    <>
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <span className="mt-0.5 shrink-0">
          {entry.level === "error" ? (
            <XCircle className="h-3.5 w-3.5 text-fault" />
          ) : entry.level === "warn" ? (
            <AlertTriangle className="h-3.5 w-3.5 text-signal" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 text-lock" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="font-mono text-[11px] font-medium text-signal">{entry.action}</span>
            <span className="rounded bg-bay px-1.5 py-0.5 font-mono text-[11px] text-ink-3">
              {entry.category}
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
    </>
  );

  return (
    <div className={`rounded-[10px] bg-chassis/50 px-3 py-2.5 transition-colors ${hasMeta ? "hover:bg-chassis/75" : ""}`}>
      {hasMeta ? (
        <button
          type="button"
          aria-expanded={isOpen}
          onClick={onToggle}
          className="flex w-full cursor-pointer items-start justify-between gap-2.5 text-left"
        >
          {rowContent}
        </button>
      ) : (
        <div className="flex w-full items-start justify-between gap-2.5 text-left">
          {rowContent}
        </div>
      )}
      {isOpen && entry.meta && (
        <pre className="panedeck-scroll mt-2 max-h-48 overflow-auto rounded-[10px] bg-chassis/85 p-3 font-mono text-[11px] leading-[1.55] text-ink-2 whitespace-pre-wrap break-all">
          {JSON.stringify(entry.meta, null, 2)}
        </pre>
      )}
    </div>
  );
}
