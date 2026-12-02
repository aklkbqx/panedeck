import { Loader2 } from "lucide-react";
import { useI18n } from "../../i18n";
import type { VcpDiffEntry } from "../../lib/api";
import { InspectorScanSkeleton } from "../ui/Skeleton";

export interface VcpDiffDiagramProps {
  scanning: boolean;
  scanningStep: "snapA" | "snapB" | null;
  snapA: Record<string, { current: number; max?: number }> | null;
  snapAMs: number | null;
  diffs: VcpDiffEntry[];
  pbpVcpCode: string;
  profileId: string;
  edidPnp: string;
  capsText: string;
}

const hex4 = (n: number) => `0x${n.toString(16).toUpperCase().padStart(4, "0")}`;
const hex2 = (n: number) => `0x${n.toString(16).toUpperCase().padStart(2, "0")}`;

export function VcpDiffDiagram({
  scanning,
  scanningStep,
  snapA,
  snapAMs,
  diffs,
  pbpVcpCode,
  capsText,
}: VcpDiffDiagramProps) {
  const { t } = useI18n();

  return (
    <div className="rounded-[14px] bg-well/85 p-4 text-ink">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[12px]">
        <span className="inline-flex items-center gap-1.5 font-mono font-medium text-lock tabular-nums">
          {scanning && <Loader2 className="h-3.5 w-3.5 animate-spin text-signal" />}
          <span>
            {scanning
              ? t("inspectorUi.probing")
              : snapAMs !== null
                ? t("inspectorUi.readSummary", {
                    count: snapA ? Object.keys(snapA).length : 0,
                    msText: t("inspectorUi.readMsSuffix", { ms: snapAMs }),
                  })
                : t("inspectorUi.readyReadOnly")}
          </span>
        </span>
      </div>

      <div className="grid grid-cols-1 items-stretch gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
        <div className="min-w-0 rounded-[10px] bg-bay p-3 font-mono text-[11.5px] leading-[1.65] tabular-nums">
          <div className="mb-1.5 font-sans text-[12px] font-medium text-ink-2">
            {t("inspectorUi.snapATitle")}
          </div>
          {scanningStep === "snapA" ? (
            <InspectorScanSkeleton rows={4} />
          ) : snapA ? (
            <>
              <div className="truncate text-ink-2">
                0x10 Bright : {snapA["0x10"] ? hex4(snapA["0x10"].current) : "--"}
              </div>
              <div className="truncate text-ink-2">
                0x60 Input : {snapA["0x60"] ? hex4(snapA["0x60"].current) : "--"}
              </div>
              <div className="truncate text-ink-2">
                {pbpVcpCode} PBP : {snapA[pbpVcpCode] ? hex4(snapA[pbpVcpCode].current) : "--"}
              </div>
              <div className="truncate text-ink-3">{Object.keys(snapA).length} registers</div>
            </>
          ) : (
            <div className="py-2 font-sans text-[12px] text-ink-3">{t("inspectorUi.noSnapA")}</div>
          )}
        </div>

        <div className="min-w-0 rounded-[10px] bg-bay p-3 font-mono text-[11.5px] leading-[1.65] tabular-nums shadow-(--specular)">
          <div className="mb-1.5 font-sans text-[12px] font-medium text-signal">
            {diffs.length > 0
              ? t("inspectorUi.diffBFound", { count: diffs.length })
              : t("inspectorUi.diffBTitle")}
          </div>
          {scanningStep === "snapB" ? (
            <InspectorScanSkeleton rows={4} />
          ) : diffs.length > 0 ? (
            diffs.slice(0, 3).map((d, i) => (
              <div
                key={d.code}
                className={`my-0.5 truncate rounded px-1.5 ${
                  i === 0 ? "bg-signal-dim text-signal" : "bg-lock-dim text-lock"
                }`}
              >
                {d.code} : {d.before !== null ? hex2(d.before) : "--"} →{" "}
                {d.after !== null ? hex2(d.after) : "--"}
              </div>
            ))
          ) : (
            <div className="py-2 font-sans text-[12px] text-ink-3">
              {snapA ? t("inspectorUi.diffHint") : t("inspectorUi.waitingBaseline")}
            </div>
          )}
        </div>

        <div className="min-w-0 rounded-[10px] bg-fault-dim p-3 font-mono text-[11.5px] leading-[1.65] sm:col-span-2 xl:col-span-1">
          <div className="mb-1.5 flex items-center justify-between gap-2 font-sans text-[12px] font-medium">
            <span className="text-fault">{t("inspectorUi.blocklistShort")}</span>
            <span className="text-[11px] font-normal text-ink-3">{t("inspectorUi.blockedAtIpc")}</span>
          </div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 sm:grid-cols-4 xl:grid-cols-1">
            <div className="truncate text-fault">0x04 Factory Rst</div>
            <div className="truncate text-fault">0x05 Lum Reset</div>
            <div className="truncate text-fault">0x08 Color Reset</div>
            <div className="truncate text-fault">0xB0 Settings</div>
          </div>
        </div>
      </div>

      {capsText && (
        <div className="mt-2.5 truncate rounded-[8px] bg-chassis/75 px-3 py-1.5 font-mono text-[11.5px] text-ink-3">
          0xF3: {capsText}
        </div>
      )}
    </div>
  );
}
