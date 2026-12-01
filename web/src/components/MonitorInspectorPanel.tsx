import { ArrowLeft } from "lucide-react";
import { useI18n } from "../i18n";
import type { MonitorStatePayload } from "../lib/api";
import { MonitorCapabilitiesCard } from "./inspector/MonitorCapabilitiesCard";
import { RawVcpWorkbench } from "./inspector/RawVcpWorkbench";
import { VcpDiffDiagram } from "./inspector/VcpDiffDiagram";
import { VcpDiffRecorder } from "./inspector/VcpDiffRecorder";
import { useInspectorState } from "./inspector/useInspectorState";
import { ActionButton } from "./ui/Button";

interface MonitorInspectorPanelProps {
  state: MonitorStatePayload | null;
  onRefresh: () => void;
  onBack?: () => void;
  hideHeader?: boolean;
}

export function MonitorInspectorPanel({
  state,
  onRefresh,
  onBack,
  hideHeader = false,
}: MonitorInspectorPanelProps) {
  const { t } = useI18n();
  const ins = useInspectorState(state, onRefresh);

  return (
    <div className="flex flex-col gap-4">
      {onBack && (
        <ActionButton
          variant="ghost"
          size="xs"
          onClick={onBack}
          className="group self-start px-1 py-0.5 text-[13px] hover:[--button-bg:transparent]"
        >
          <ArrowLeft className="h-4 w-4 transition-transform duration-150 ease-out group-hover:-translate-x-0.5" />
          <span>{t("inspectorUi.back")}</span>
        </ActionButton>
      )}

      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1.25fr)_minmax(340px,1fr)]">
        <section className="flex min-w-0 flex-col gap-4" aria-labelledby="inspector-heading">
          {!hideHeader && (
            <div className="flex flex-col gap-1">
              <h2 id="inspector-heading" className="text-[24px] font-medium tracking-tight text-ink">
                {t("inspector.title")}
              </h2>
              <p className="text-[13.5px] leading-[1.6] text-ink-2">{t("inspector.subtitle")}</p>
            </div>
          )}

          <VcpDiffDiagram
            scanning={ins.scanning}
            scanningStep={ins.scanningStep}
            snapA={ins.snapA}
            snapAMs={ins.snapAMs}
            diffs={ins.diffs}
            pbpVcpCode={ins.pbpVcpCode}
            profileId={ins.profileId}
            edidPnp={ins.edidPnp}
            capsText={ins.capsText}
          />

          <MonitorCapabilitiesCard
            brightCur={ins.brightCur}
            brightMax={ins.brightMax}
            inputCur={ins.inputCur}
            configuredInputsSummary={ins.configuredInputsSummary}
            pbpVcpCode={ins.pbpVcpCode}
            pbpCur={ins.pbpCur}
            pbpOnVal={ins.pbpOnVal}
            pbpSwapCode={ins.pbpSwapCode}
            pbpSwapVal={ins.pbpSwapVal}
            diffCount={ins.diffs.length}
          />

          <RawVcpWorkbench
            state={state}
            rawCode={ins.rawCode}
            onRawCodeChange={ins.setRawCode}
            rawVal={ins.rawVal}
            onRawValChange={ins.setRawVal}
            rawBusy={ins.rawBusy}
            rawLog={ins.rawLog}
            capsText={ins.capsText}
            onRawGet={() => void ins.handleRawGet()}
            onRawSet={() => void ins.handleRawSet()}
            onLoadCaps={() => void ins.handleLoadCaps()}
          />
        </section>

        <section className="flex min-w-0 flex-col gap-4">
          <VcpDiffRecorder
            scanning={ins.scanning}
            scanningStep={ins.scanningStep}
            snapA={ins.snapA}
            snapAMs={ins.snapAMs}
            diffs={ins.diffs}
            yamlText={ins.yamlText}
            copiedYaml={ins.copiedYaml}
            profileId={ins.profileId}
            edidPnp={ins.edidPnp}
            pbpVcpCode={ins.pbpVcpCode}
            pbpOnVal={ins.pbpOnVal}
            pbpOffVal={ins.pbpOffVal}
            pbpSwapCode={ins.pbpSwapCode}
            pbpSwapVal={ins.pbpSwapVal}
            configuredInputsSummary={ins.configuredInputsSummary}
            githubIssueUrl={ins.githubIssueUrl}
            onSnapA={() => void ins.handleSnapA()}
            onSnapB={() => void ins.handleSnapB()}
            onExportYaml={() => void ins.handleExportYaml()}
            onDownloadYaml={ins.handleDownloadYaml}
          />
        </section>
      </div>
    </div>
  );
}
