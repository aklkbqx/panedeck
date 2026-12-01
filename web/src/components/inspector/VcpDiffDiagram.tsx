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
  profileId,
  edidPnp,
  capsText,
}: VcpDiffDiagramProps) {
  const { t } = useI18n();

  return (
    <div className="rounded-[12px] border border-line bg-well p-4 text-ink">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 font-mono text-[10px]">
        <span className="font-medium tracking-[0.04em] text-signal">
          SAFE 2-TIER VCP DIFF RECORDER · READ-ONLY
        </span>
        <span className="inline-flex items-center gap-1.5 text-lock tabular-nums">
          {scanning && <Loader2 className="h-3 w-3 animate-spin text-signal" />}
          <span>
            {scanning
              ? t("inspectorUi.probing")
              : snapAMs !== null
                ? `Read-Only Scan · ${snapAMs} ms`
                : t("inspectorUi.readyReadOnly")}
          </span>
        </span>
      </div>

      <div className="grid grid-cols-1 items-stretch gap-2.5 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1.15fr)] xl:grid-cols-[minmax(0,1fr)_auto_minmax(0,1.2fr)_minmax(0,0.95fr)]">
        <div className="min-w-0 rounded-[8px] border border-line/70 bg-bay p-2.5 font-mono text-[10px] leading-[1.7] tabular-nums">
          <div className="mb-1 text-[9px] tracking-[0.04em] text-ink-3">SNAPSHOT A · BEFORE OSD</div>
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
              <div className="truncate text-ink-3">{Object.keys(snapA).length} registers captured</div>
            </>
          ) : (
            <div className="py-2 font-sans text-[11px] text-ink-3">{t("inspectorUi.noSnapA")}</div>
          )}
        </div>

        <div className="hidden flex-col items-center justify-center font-mono text-[9px] text-signal sm:flex">
          <span>DIFF</span>
          <span className="text-[14px] leading-none">→</span>
        </div>

        <div className="min-w-0 rounded-[8px] border border-signal/70 bg-bay p-2.5 font-mono text-[10px] leading-[1.7] tabular-nums">
          <div className="mb-1 text-[9px] tracking-[0.04em] text-signal">
            {diffs.length > 0 ? `SNAPSHOT B · DELTA FOUND (${diffs.length})` : "SNAPSHOT B · DELTA"}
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
            <div className="py-2 font-sans text-[11px] text-ink-3">
              {snapA ? t("inspectorUi.diffHint") : t("inspectorUi.waitingBaseline")}
            </div>
          )}
        </div>

        <div className="min-w-0 rounded-[8px] border border-fault/25 bg-fault-dim p-2.5 font-mono text-[10px] leading-[1.7] sm:col-span-3 xl:col-span-1">
          <div className="mb-1 flex items-center justify-between gap-2 text-[9px] font-medium tracking-[0.06em]">
            <span className="text-fault">HARD BLOCKLIST</span>
            <span className="text-ink-3 xl:hidden">Blocked at Rust IPC</span>
          </div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 sm:grid-cols-4 xl:grid-cols-1">
            <div className="truncate text-fault">0x04 Factory Rst</div>
            <div className="truncate text-fault">0x05 Lum Reset</div>
            <div className="truncate text-fault">0x08 Color Reset</div>
            <div className="truncate text-fault">0xB0 Settings</div>
          </div>
          <div className="mt-0.5 hidden truncate text-[9px] text-ink-3 xl:block">
            Blocked at Rust IPC
          </div>
        </div>
      </div>

      <div className="mt-2.5 truncate rounded-[7px] border border-line/60 bg-chassis px-3 py-1.5 font-mono text-[10px] text-ink-3">
        {capsText ? `0xF3: ${capsText}` : `Profile: profiles/${profileId}.yaml · EDID ${edidPnp}`}
      </div>
    </div>
  );
}
