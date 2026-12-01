import { useMemo } from "react";
import type { InputEntry } from "../../lib/api";
import { useConsoleTelemetry } from "../../state";
import { MonitorChassisFrame } from "./MonitorChassisFrame";
import { MonitorPortRail } from "./MonitorPortRail";
import { MonitorScreenGlass } from "./MonitorScreenGlass";
import {
  deriveStageTelemetry,
  isStageHardwareTransitioning,
  resolvePortRailInputs,
  resolveStageAspect,
} from "./stage-helpers";
import { StageTransitionStrip } from "./StageTransitionStrip";

export interface LiveDisplayStageProps {
  compact?: boolean;
  onActivateMode?: (modeId: "mac" | "windows") => void;
  onSwapLayout?: () => void;
  onSwitchInput?: (inp: InputEntry) => void;
  onFixMirror?: () => void;
  onRetrainDisplay?: () => void;
}

/**
 * Sculptural Hardware Monitor Simulator v2:
 * - Aspect-ratio-aware machined bezel + always-dark optical glass + anodized plinth
 * - Live luminance & Kelvin color-temp tint driven by isolated VCP 0x10 selector
 * - Integrated physical I/O port rail (0x60 inputs, USB Hub tether, KVM & 48kHz Audio pills)
 * - Isolated StageTransitionStrip owning useElapsedSeconds() locally
 */
export function LiveDisplayStage({
  compact = false,
  onActivateMode,
  onSwapLayout,
  onSwitchInput,
  onFixMirror,
  onRetrainDisplay,
}: LiveDisplayStageProps = {}) {
  const { state, busyAction, busyStartedAt, progressLabel, syncState } =
    useConsoleTelemetry();

  const telemetry = useMemo(() => deriveStageTelemetry(state), [state]);
  const inputs = useMemo(() => resolvePortRailInputs(state), [state]);
  const aspect = useMemo(
    () =>
      resolveStageAspect(
        telemetry.aspectRatio,
        state?.display?.pixelWidth,
        state?.display?.pixelHeight,
        compact
      ),
    [telemetry.aspectRatio, state?.display?.pixelWidth, state?.display?.pixelHeight, compact]
  );

  const isTransitioning = isStageHardwareTransitioning(busyAction);

  return (
    <div className="flex flex-col">
      <MonitorChassisFrame
        aspect={aspect}
        modelStamp={telemetry.modelStamp}
        isTransitioning={isTransitioning}
        asleep={telemetry.asleep}
        ddcViaRelay={telemetry.ddcViaRelay}
        compact={compact}
      >
        <MonitorScreenGlass
          telemetry={telemetry}
          busyAction={busyAction}
          compact={compact}
          onActivateMode={onActivateMode}
          onSwapLayout={onSwapLayout}
        />
      </MonitorChassisFrame>

      <MonitorPortRail
        inputs={inputs}
        telemetry={telemetry}
        busyAction={busyAction}
        onSwitchInput={onSwitchInput}
      />

      <StageTransitionStrip
        busyAction={busyAction}
        busyStartedAt={busyStartedAt}
        progressLabel={progressLabel}
        syncState={syncState}
        ghostRisk={telemetry.ghostRisk}
        edidMissing={telemetry.edidMissing}
        onFixMirror={onFixMirror}
        onRetrainDisplay={onRetrainDisplay}
      />
    </div>
  );
}
