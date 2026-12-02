import { AlertTriangle, Loader2 } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useElapsedSeconds } from "../../hooks/useElapsedSeconds";
import { useI18n } from "../../i18n";
import type { ModeSyncState } from "../../lib/api";
import { COLLAPSE_TRANSITION } from "../../lib/motion";
import { isStageHardwareTransitioning } from "./stage-helpers";

interface StageTransitionStripProps {
  busyAction: string | null;
  busyStartedAt: number | null;
  progressLabel: string | null;
  syncState: ModeSyncState | null;
  ghostRisk: boolean;
  edidMissing?: boolean;
  onFixMirror?: () => void;
  onRetrainDisplay?: () => void;
}

/**
 * Isolated transition status strip:
 * - Owns useElapsedSeconds(busyStartedAt) locally (0 root re-renders during Phase 1 switching!)
 * - Renders Phase 1 hardware transition progress + Phase 2 calm background sync bar
 * - Renders dual-cable Mirror Fix & Zero-EDID Link Re-train action banners
 */
export function StageTransitionStrip({
  busyAction,
  busyStartedAt,
  progressLabel,
  syncState,
  ghostRisk,
  edidMissing = false,
  onFixMirror,
  onRetrainDisplay,
}: StageTransitionStripProps) {
  const { t } = useI18n();
  const isHardwareTransitioning = isStageHardwareTransitioning(busyAction);
  const elapsedSec = useElapsedSeconds(isHardwareTransitioning ? busyStartedAt : null);

  const isPhase2Syncing = Boolean(!isHardwareTransitioning && syncState?.active);
  const phase2Label =
    syncState?.phase === "verifying_usb"
      ? t("progress.verifying_usb")
      : syncState?.phase === "syncing_bridges"
        ? t("progress.syncing_bridges")
        : t("progress.phase2_syncing");

  const phase2TargetsText = syncState?.active
    ? [
        syncState.targets.usb ? "USB" : null,
        syncState.targets.kvm ? "KVM" : null,
        syncState.targets.audio ? "Audio" : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  const fixingMirror = busyAction === "display:mirror";
  const retrainingDisplay = busyAction === "display:retrain";

  return (
    <>
      <AnimatePresence initial={false}>
        {isHardwareTransitioning && progressLabel ? (
          <motion.div
            key="stage-phase1-strip"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={COLLAPSE_TRANSITION}
            className="overflow-hidden"
          >
            <div
              role="status"
              aria-live="polite"
              className="mt-2 flex items-center justify-between gap-2 rounded-[10px] bg-bay px-3.5 py-2 text-[12px]"
            >
              <span className="inline-flex min-w-0 items-center gap-2 font-medium text-ink">
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-signal" />
                <span className="truncate">{progressLabel}</span>
              </span>
              <span className="shrink-0 font-mono text-[11px] font-medium text-signal tabular-nums">
                {elapsedSec.toFixed(1)}s
              </span>
            </div>
          </motion.div>
        ) : isPhase2Syncing ? (
          <motion.div
            key="stage-phase2-strip"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={COLLAPSE_TRANSITION}
            className="overflow-hidden"
          >
            <div
              role="status"
              aria-live="polite"
              className="mt-2 flex items-center justify-between gap-2 rounded-[10px] bg-well/85 px-3.5 py-2 text-[12px]"
            >
              <span className="inline-flex min-w-0 items-center gap-2 text-ink-2">
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-signal" />
                <span className="truncate">{phase2Label}</span>
              </span>
              {phase2TargetsText && (
                <span className="shrink-0 font-mono text-[11px] text-ink-3">
                  {phase2TargetsText}
                </span>
              )}
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>

      <AnimatePresence initial={false}>
        {edidMissing && onRetrainDisplay && (
          <motion.div
            key="stage-edid-retrain"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={COLLAPSE_TRANSITION}
            className="overflow-hidden"
          >
            <button
              type="button"
              disabled={Boolean(busyAction)}
              aria-busy={retrainingDisplay || undefined}
              onClick={onRetrainDisplay}
              className="tactile mt-2 flex w-full items-center justify-between gap-2 rounded-[10px] bg-signal-dim px-3.5 py-2 text-xs font-medium text-signal disabled:opacity-60"
            >
              <span className="inline-flex min-w-0 items-center gap-2">
                {retrainingDisplay ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                ) : (
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                )}
                <span className="truncate">{t("hero.retrainDisplay")}</span>
              </span>
              <span className="shrink-0 font-mono text-[11px]">
                {retrainingDisplay ? t("stage.retrainingDisplay") : t("stage.retrainAction")}
              </span>
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence initial={false}>
        {ghostRisk && onFixMirror && (
          <motion.div
            key="stage-mirror-fix"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={COLLAPSE_TRANSITION}
            className="overflow-hidden"
          >
            <button
              type="button"
              disabled={Boolean(busyAction)}
              aria-busy={fixingMirror || undefined}
              onClick={onFixMirror}
              className="tactile mt-2 flex w-full items-center justify-between gap-2 rounded-[10px] bg-signal-dim px-3.5 py-2 text-xs font-medium text-signal disabled:opacity-60"
            >
              <span className="inline-flex min-w-0 items-center gap-2">
                {fixingMirror ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                ) : (
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                )}
                <span className="truncate">{t("hero.fixMirror")}</span>
              </span>
              <span className="shrink-0 font-mono text-[11px]">
                {fixingMirror ? t("stage.fixingMirror") : t("stage.mirrorAction")}
              </span>
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
