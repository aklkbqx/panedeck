import { Terminal } from "lucide-react";
import { useI18n } from "../../i18n";
import { VENDOR_CODES, type MonitorStatePayload } from "../../lib/api";
import { ActionButton } from "../ui/Button";
import { CollapsibleRow, FieldInput } from "../ui/FieldPrimitives";
import { InspectorScanSkeleton } from "../ui/Skeleton";

interface RawVcpWorkbenchProps {
  state: MonitorStatePayload | null;
  rawCode: string;
  onRawCodeChange: (v: string) => void;
  rawVal: string;
  onRawValChange: (v: string) => void;
  rawBusy: "get" | "set" | "caps" | null;
  rawLog: string;
  capsText: string;
  defaultOpen?: boolean;
  onRawGet: () => void;
  onRawSet: () => void;
  onLoadCaps: () => void;
}

export function RawVcpWorkbench({
  state,
  rawCode,
  onRawCodeChange,
  rawVal,
  onRawValChange,
  rawBusy,
  rawLog,
  capsText,
  defaultOpen = false,
  onRawGet,
  onRawSet,
  onLoadCaps,
}: RawVcpWorkbenchProps) {
  const { t } = useI18n();

  return (
    <div className="rounded-[12px] border border-line bg-well p-3.5">
      <CollapsibleRow
        title={t("inspector.rawTitle")}
        leading={<Terminal className="h-4 w-4 shrink-0 text-signal" />}
        trailing={<span className="font-mono text-[11px] text-ink-3">MCCS v2.2a</span>}
        defaultOpen={defaultOpen}
        surfaceClass="bg-transparent px-1 py-1 hover:bg-bay/50"
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-1.5">
            {VENDOR_CODES.map((code) => {
              const v = state?.ddc?.values?.[code];
              return (
                <ActionButton
                  key={code}
                  variant="bay"
                  size="xs"
                  onClick={() => {
                    onRawCodeChange(code);
                    onRawValChange(v ? String(v.current) : "0");
                  }}
                  className="h-auto min-h-0 rounded-[6px] px-2 py-1 font-mono text-[11px] font-normal text-ink-2 tabular-nums hover:text-ink"
                >
                  {code}={v ? v.current : "--"}
                </ActionButton>
              );
            })}
          </div>

          <div className="grid grid-cols-2 gap-2">
            <FieldInput
              mono
              value={rawCode}
              onChange={(e) => onRawCodeChange(e.target.value)}
              placeholder="0x60"
              aria-label="VCP Code"
            />
            <FieldInput
              mono
              value={rawVal}
              onChange={(e) => onRawValChange(e.target.value)}
              placeholder="15"
              aria-label="VCP Value"
            />
          </div>

          <div className="grid grid-cols-2 gap-2">
            <ActionButton
              variant="bay"
              size="md"
              disabled={rawBusy !== null}
              loading={rawBusy === "get"}
              onClick={onRawGet}
              className="w-full"
            >
              <span>{t("inspector.getBtn")}</span>
            </ActionButton>
            <ActionButton
              variant="signal"
              size="md"
              disabled={rawBusy !== null}
              loading={rawBusy === "set"}
              onClick={onRawSet}
              className="w-full"
            >
              <span>{t("inspector.setBtn")}</span>
            </ActionButton>
          </div>

          <pre className="panedeck-scroll max-h-36 overflow-auto rounded-[10px] border border-line bg-chassis p-3 pr-4 font-mono text-[11px] text-ink-2 whitespace-pre-wrap">
            {rawBusy === "get" || rawBusy === "set" ? <InspectorScanSkeleton rows={3} /> : rawLog}
          </pre>

          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-[11px] text-ink-3">MCCS Capabilities (0xF3)</span>
            <ActionButton
              variant="bay"
              size="xs"
              disabled={rawBusy !== null}
              loading={rawBusy === "caps"}
              onClick={onLoadCaps}
              className="px-3 text-ink-2 hover:text-ink"
            >
              <span>{t("inspector.loadCaps")}</span>
            </ActionButton>
          </div>

          {rawBusy === "caps" ? (
            <div className="rounded-[10px] border border-line bg-chassis p-3">
              <InspectorScanSkeleton rows={2} />
            </div>
          ) : (
            capsText && (
              <pre className="panedeck-scroll max-h-32 overflow-auto rounded-[10px] border border-line bg-chassis p-3 pr-4 font-mono text-[11px] text-ink-2 break-all whitespace-pre-wrap">
                {capsText}
              </pre>
            )
          )}
        </div>
      </CollapsibleRow>
    </div>
  );
}
