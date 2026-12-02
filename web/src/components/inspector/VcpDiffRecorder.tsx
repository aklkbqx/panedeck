import { Check, Copy, Download, ExternalLink, Loader2 } from "lucide-react";
import { useI18n } from "../../i18n";
import type { VcpDiffEntry } from "../../lib/api";
import { ActionButton } from "../ui/Button";

interface VcpDiffRecorderProps {
  scanning: boolean;
  scanningStep: "snapA" | "snapB" | null;
  snapA: Record<string, { current: number; max?: number }> | null;
  snapAMs: number | null;
  diffs: VcpDiffEntry[];
  yamlText: string;
  copiedYaml: boolean;
  profileId: string;
  edidPnp: string;
  pbpVcpCode: string;
  pbpOnVal: number | null;
  pbpOffVal: number | null;
  pbpSwapCode: string;
  pbpSwapVal: number | null;
  configuredInputsSummary: string;
  githubIssueUrl: string;
  onSnapA: () => void;
  onSnapB: () => void;
  onExportYaml: () => void;
  onDownloadYaml: () => void;
}

export function VcpDiffRecorder({
  scanning,
  scanningStep,
  snapA,
  snapAMs,
  diffs,
  yamlText,
  copiedYaml,
  profileId,
  edidPnp,
  pbpVcpCode,
  pbpOnVal,
  pbpOffVal,
  pbpSwapCode,
  pbpSwapVal,
  configuredInputsSummary,
  githubIssueUrl,
  onSnapA,
  onSnapB,
  onExportYaml,
  onDownloadYaml,
}: VcpDiffRecorderProps) {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-4 rounded-[14px] bg-well/85 p-4">
      <div className="flex flex-col gap-1">
        <h3 className="text-[17px] font-medium leading-[1.4] text-ink">
          {t("inspectorUi.guidedTitle")}
        </h3>
        <p className="text-[12.5px] leading-[1.55] text-ink-3">{t("inspector.blocklistTitle")}</p>
      </div>

      <div className="flex flex-col gap-1.5">
        <button
          type="button"
          disabled={scanning}
          aria-busy={scanningStep === "snapA" || undefined}
          onClick={onSnapA}
          className="tactile flex cursor-pointer items-center justify-between gap-3 rounded-[10px] bg-bay px-3.5 py-3 text-left transition-colors hover:bg-keycap-hover disabled:cursor-not-allowed disabled:opacity-60"
        >
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-ink">{t("inspector.step1")}</div>
            <div className="text-[12px] text-ink-3">
              {snapA
                ? t("inspectorUi.readSummary", {
                    count: Object.keys(snapA).length,
                    msText: snapAMs !== null ? t("inspectorUi.readMsSuffix", { ms: snapAMs }) : "",
                  })
                : t("inspectorUi.snapABefore")}
            </div>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[12px] font-medium text-lock">
            {scanningStep === "snapA" && <Loader2 className="h-3.5 w-3.5 animate-spin text-signal" />}
            <span>
              {scanningStep === "snapA"
                ? t("inspectorUi.reading")
                : snapA
                  ? t("inspectorUi.captured")
                  : t("inspectorUi.capture")}
            </span>
          </span>
        </button>

        <div className="flex items-center justify-between gap-3 rounded-[10px] bg-chassis/45 px-3.5 py-3">
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-ink">{t("inspector.step2")}</div>
            <div className="text-[12px] text-ink-3">{t("inspectorUi.step2Hint")}</div>
          </div>
          <span className="shrink-0 font-mono text-[12px] font-medium text-lock">
            {snapA ? t("inspectorUi.ready") : "--"}
          </span>
        </div>

        <button
          type="button"
          disabled={scanning || !snapA}
          aria-busy={scanningStep === "snapB" || undefined}
          onClick={onSnapB}
          className="tactile flex cursor-pointer items-center justify-between gap-3 rounded-[10px] bg-bay px-3.5 py-3 text-left transition-colors hover:bg-keycap-hover disabled:cursor-not-allowed disabled:opacity-60"
        >
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-ink">{t("inspector.step3")}</div>
            <div className="text-[12px] text-ink-3">
              {diffs.length > 0
                ? `${t("inspector.diffFound")}: ${diffs.map((d) => d.code).join(", ")}`
                : t("inspectorUi.diffBefore")}
            </div>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[12px] font-medium text-signal">
            {scanningStep === "snapB" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>
              {scanningStep === "snapB"
                ? t("inspectorUi.diffing")
                : diffs.length > 0
                  ? t("inspectorUi.matched")
                  : t("inspectorUi.diffB")}
            </span>
          </span>
        </button>
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[13px] font-medium text-ink-2">{t("inspector.yamlTitle")}</span>
          <div className="flex items-center gap-1.5">
            <a
              href={githubIssueUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="tactile inline-flex min-h-[28px] items-center gap-1 rounded-[7px] px-2 py-1 font-mono text-[11.5px] text-signal hover:bg-bay"
            >
              <ExternalLink className="h-3 w-3" />
              <span>{t("inspector.contributeBtn")}</span>
            </a>
            <ActionButton
              variant="ghost"
              size="xs"
              onClick={onDownloadYaml}
              className="min-h-[28px] gap-1 rounded-[7px] px-2 py-1 font-mono text-[11.5px] text-ink-3 hover:text-ink"
            >
              <Download className="h-3 w-3" />
              <span>.yaml</span>
            </ActionButton>
          </div>
        </div>
        <div className="rounded-[10px] bg-chassis/75 p-3.5 font-mono text-[12px] leading-[1.75]">
          {yamlText ? (
            <pre className="panedeck-scroll max-h-40 overflow-auto pr-3 whitespace-pre-wrap text-ink-2">
              {yamlText}
            </pre>
          ) : (
            <>
              <div className="font-medium text-signal">
                id: {profileId} · edid: {edidPnp}
              </div>
              <div className="text-ink">
                {`pbp: { vcp: ${pbpVcpCode || "none"}, on: ${pbpOnVal ?? "--"}, off: ${pbpOffVal ?? "--"}, swap: ${pbpSwapCode || "none"}${pbpSwapVal !== null ? `=${pbpSwapVal}` : ""} }`}
              </div>
              <div className="text-ink-2">{`inputs: ${configuredInputsSummary}`}</div>
              <div className="text-lock">license: CC0-1.0 · {t("inspectorUi.profilesReady")}</div>
            </>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2.5 pt-1 sm:grid-cols-2">
        <ActionButton
          variant="ink"
          size="lg"
          onClick={onExportYaml}
          className="h-11 w-full text-[14px]"
        >
          {copiedYaml ? <Check className="h-4 w-4 text-lock" /> : <Copy className="h-4 w-4" />}
          <span>{t("inspector.copyYaml")}</span>
        </ActionButton>
        <ActionButton
          variant="bay"
          size="lg"
          loading={scanning}
          onClick={onSnapA}
          className="h-11 w-full text-[14px] text-ink"
        >
          <span>{t("inspector.snapABtn")}</span>
        </ActionButton>
      </div>
    </div>
  );
}
