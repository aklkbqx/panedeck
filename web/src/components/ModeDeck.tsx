import { AnimatePresence, motion } from "motion/react";
import { useConsoleActions } from "../hooks/useConsoleActions";
import { useI18n } from "../i18n";
import { EASE_OUT } from "../lib/motion";
import { useConfirm, useConsoleNav, useConsoleTelemetry } from "../state";
import { BridgeQuickStrip } from "./deck/BridgeQuickStrip";
import { ModeSwitcherBar } from "./deck/ModeSwitcherBar";
import { LiveDisplayStage } from "./LiveDisplayStage";
import { ModeDeckDiagnostics } from "./ModeDeckDiagnostics";
import { resolveDisplayLabel } from "./stage/stage-helpers";

export interface ModeDeckProps {
  compactStage?: boolean;
}

/**
 * Slim unified Console Mode Deck coordinator (<200L, zero desktop/mobile JSX duplication):
 * - Reads telemetry, nav, and actions directly from scoped Wave 1 contexts
 * - Does NOT subscribe to high-frequency VCP slider values (0 re-renders on slider drag)
 * - Composes sculptural LiveDisplayStage v2, ModeDeckDiagnostics, ModeSwitcherBar, BridgeQuickStrip
 */
export function ModeDeck({ compactStage = false }: ModeDeckProps = {}) {
  const { t } = useI18n();
  const requestConfirm = useConfirm();
  const { setActiveView } = useConsoleNav();
  const { state, busyAction, syncState, winDiagnostic, setWinDiagnostic } =
    useConsoleTelemetry();
  const actions = useConsoleActions();

  const isBusy = busyAction !== null;
  const activeMode = state?.activeMode ?? null;
  const modes = state?.config.modes;
  const modules = state?.config.modules;
  const pbpEnabled = modules?.pbp !== false;
  const splitAutoKvm = Boolean(state?.config.split?.autoStartDeskflowOnSplit);
  const layout = state?.config.split?.layout ?? "mac-left";
  const hubOnMac = state?.usbHub?.hubAttachedToMac ?? true;
  const kvmRunning = Boolean(state?.kvm?.serverRunning);

  const peerConfigured = Boolean(
    state?.config.split?.windowsHost || state?.config.audio?.windowsHost
  );
  const windowsOnline = Boolean(
    state?.kvm?.windowsReachable || state?.audio?.windowsReachable
  );

  const inferredMode =
    activeMode ??
    (state?.usbHub && !state.usbHub.hubAttachedToMac ? "windows" : null);

  const heroTitle =
    inferredMode === "split"
      ? t("hero.modeSplit")
      : inferredMode === "windows"
        ? (modes?.windows.label ?? t("hero.modeWin"))
        : inferredMode === "mac"
          ? (modes?.mac.label ?? t("hero.modeMac"))
          : state?.display?.asleep
            ? t("deck.standby")
            : (modes?.mac.label ?? t("hero.modeMac"));

  const hzText = state?.display?.refreshHz
    ? `${Math.round(state.display.refreshHz)} Hz`
    : null;
  const resText = state?.display?.resolution ?? t("deck.standby");
  const usbSummary = hubOnMac ? t("hero.usbOnPrimary") : t("hero.usbOnPeer");

  const handleRetrainWithConfirm = async () => {
    const ok = await requestConfirm({
      tone: "warning",
      title: t("confirm.retrainDisplayTitle"),
      description: t("confirm.retrainDisplayDesc"),
      targetLabel:
        resolveDisplayLabel(state?.display?.name, state?.config.monitorName) || undefined,
      confirmLabel: t("confirm.retrainDisplayBtn"),
    });
    if (ok) void actions.handleRetrainDisplay();
  };

  const handleStopAllWithConfirm = async () => {
    const ok = await requestConfirm({
      tone: "warning",
      title: t("confirm.stopAllBridgesTitle"),
      description: t("confirm.stopAllBridgesDesc"),
      confirmLabel: t("confirm.stopAllBridgesBtn"),
    });
    if (ok) void actions.handleStopAllWorkflow();
  };

  return (
    <div className="flex flex-col gap-3.5">
      {/* Unified Responsive Mode Readout + Tabular Resolution Telemetry */}
      <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between sm:gap-4">
        <div className="min-w-0">
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.h1
              key={heroTitle}
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.18, ease: EASE_OUT }}
              className="truncate text-[24px] font-medium leading-[1.2] tracking-tight text-ink tabular-nums sm:text-[28px] xl:text-[32px]"
            >
              {heroTitle}
            </motion.h1>
          </AnimatePresence>
        </div>

        <div className="flex shrink-0 flex-wrap items-baseline gap-x-2 font-mono tabular-nums sm:flex-col sm:items-end sm:text-right">
          <span className="text-[13.5px] font-medium text-ink sm:text-[16px]">
            {resText}
          </span>
          <span className="text-[11.5px] text-ink-3">
            {[hzText, usbSummary].filter(Boolean).join(" · ")}
          </span>
        </div>
      </div>

      {/* Sculptural Hardware Monitor Simulator v2 */}
      <LiveDisplayStage
        compact={compactStage}
        onActivateMode={(modeId) => void actions.handleActivateMode(modeId)}
        onSwapLayout={() => void actions.handleSwapLayout()}
        onSwitchInput={(inp) => void actions.handleSwitchInput(inp)}
        onFixMirror={() => void actions.handleFixMirror()}
        onRetrainDisplay={() => void handleRetrainWithConfirm()}
      />

      {/* Actionable Split PBP & Windows USB/Input Diagnostic Banners */}
      <ModeDeckDiagnostics
        activeMode={activeMode}
        hubOnMac={hubOnMac}
        swapBusy={busyAction === "kvm:swap"}
        isBusy={isBusy}
        layout={layout}
        kvmRunning={kvmRunning}
        winDiagnostic={winDiagnostic}
        onSwapLayout={() => void actions.handleSwapLayout()}
        onActivateMode={(modeId) => void actions.handleActivateMode(modeId)}
        onToggleDeskflow={() => void actions.handleToggleDeskflow()}
        onDismissDiagnostic={() => setWinDiagnostic(null)}
        onOpenSettingsTab={(tab) =>
          setActiveView(tab === "logs" ? "logs" : tab === "workflow" ? "bridges" : "settings")
        }
        onOpenInspector={() => setActiveView("inspector")}
      />

      {/* Tactile 3-Key Hardware Mode Switcher + Swap / Wake Utility Strip */}
      <ModeSwitcherBar
        activeMode={activeMode}
        busyAction={busyAction}
        pbpEnabled={pbpEnabled}
        splitAutoKvm={splitAutoKvm}
        layout={layout}
        macLabel={modes?.mac.label}
        winLabel={modes?.windows.label}
        peerConfigured={peerConfigured}
        windowsOnline={windowsOnline}
        onActivateMode={(modeId) => void actions.handleActivateMode(modeId)}
        onSwapLayout={() => void actions.handleSwapLayout()}
        onSyncLayoutOnly={() => void actions.handleSyncLayoutOnly()}
        onRepairSplitSources={() => void actions.handleRepairSplitSources()}
        onWakeWindows={() => void actions.handleWakeWindows()}
      />

      {/* Unified Responsive KVM & 48 kHz Audio Quick Control Strip */}
      <BridgeQuickStrip
        state={state}
        busyAction={busyAction}
        syncState={syncState}
        onToggleDeskflow={() => void actions.handleToggleDeskflow()}
        onSetCursorLock={(mode, target) => void actions.handleSetCursorLock(mode, target)}
        onToggleAudio={() => void actions.handleToggleAudio()}
        onSelectAudioOutput={(dev) => void actions.handleSelectAudioOutput(dev)}
        onStopAllWorkflow={() => void handleStopAllWithConfirm()}
      />
    </div>
  );
}
