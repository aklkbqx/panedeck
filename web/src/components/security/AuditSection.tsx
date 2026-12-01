import { useI18n } from "../../i18n";
import type { AuthAuditEntry } from "../../lib/api";
import { CollapsibleRow } from "../ui/FieldPrimitives";

interface AuditSectionProps {
  audit: AuthAuditEntry[];
  defaultOpen?: boolean;
}

export function AuditSection({ audit, defaultOpen = false }: AuditSectionProps) {
  const { t } = useI18n();

  return (
    <CollapsibleRow
      title={t("security.showAudit", { count: audit.length })}
      defaultOpen={defaultOpen}
      surfaceClass="bg-bay/75 hover:bg-keycap-hover"
    >
      <div className="panedeck-scroll flex max-h-48 flex-col gap-1.5 overflow-y-auto rounded-[10px] border border-line bg-chassis py-3 pr-4 pl-3 font-mono text-[11px] tabular-nums">
        {audit.length === 0 ? (
          <div className="text-ink-3">{t("security.emptyAudit")}</div>
        ) : (
          audit.slice(0, 25).map((ev, i) => (
            <div
              key={`${ev.ts}-${i}`}
              className="flex items-center justify-between gap-3 text-ink-2"
            >
              <span className="truncate">
                <span className={ev.ok ? "text-lock" : "text-fault"}>
                  {ev.ok ? "OK" : "FAIL"}
                </span>{" "}
                {ev.kind}
              </span>
              <span className="shrink-0 text-ink-3">{ev.clientIp}</span>
            </div>
          ))
        )}
      </div>
    </CollapsibleRow>
  );
}
