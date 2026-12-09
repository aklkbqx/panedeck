import { ArrowLeftRight, Lock, MousePointer2 } from "lucide-react";
import { AnimatePresence, LayoutGroup, motion } from "motion/react";
import { useI18n } from "../../i18n";
import { SPRING_STAGE } from "../../lib/motion";
import { useVcpValue } from "../../state";
import { ActionButton } from "../ui/Button";
import { HintTooltip } from "../ui/Tooltip";
import { computeGlassOptics, type StageTelemetry } from "./stage-helpers";

interface MonitorScreenGlassProps {
  telemetry: StageTelemetry;
  busyAction: string | null;
  compact?: boolean;
  onActivateMode?: (modeId: "mac" | "windows") => void;
  onSwapLayout?: () => void;
}

interface GlassPaneProps {
  paneKey: "primary" | "peer";
  layoutId: string;
  hostLabel: string;
  portLabel: string;
  resolutionText: string;
  subMeta: string;
  accentTone: "signal" | "lock";
  isActiveOwner: boolean;
  cursorBadge?: "free" | "locked" | null;
  cursorBadgeLabel?: string;
  seamPaddingClass: string;
  contentOpacity: number;
  clickable: boolean;
  disabled: boolean;
  compact: boolean;
  switchAriaLabel?: string;
  onSelectPane?: () => void;
}

function GlassPane({
  paneKey,
  layoutId,
  hostLabel,
  portLabel,
  resolutionText,
  subMeta,
  accentTone,
  isActiveOwner,
  cursorBadge = null,
  cursorBadgeLabel,
  seamPaddingClass,
  contentOpacity,
  clickable,
  disabled,
  compact,
  switchAriaLabel,
  onSelectPane,
}: GlassPaneProps) {
  const dotColor =
    accentTone === "signal"
      ? isActiveOwner
        ? "bg-[#caa278] shadow-[0_0_6px_rgba(202,162,120,0.6)]"
        : "bg-[#caa278]/45"
      : isActiveOwner
        ? "bg-[#7bb395] shadow-[0_0_6px_rgba(123,179,149,0.6)]"
        : "bg-[#7bb395]/45";

  const body = (
    <>
      {/* Top Optical Signal Bar */}
      <motion.div
        layout="position"
        style={{ opacity: contentOpacity }}
        className="relative z-10 flex w-full items-center justify-between gap-2 transition-opacity duration-150"
      >
        <span className="inline-flex min-w-0 items-center gap-2">
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotColor}`} />
          <span className="truncate font-mono text-[11.5px] text-white/65">
            {portLabel}
          </span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[11.5px] text-white/65 tabular-nums">
          {cursorBadge && (
            <span
              title={cursorBadgeLabel}
              aria-label={cursorBadgeLabel}
              className={`inline-flex items-center rounded-[5px] px-1.5 py-0.5 ${
                cursorBadge === "locked"
                  ? "bg-[#d99b52]/20 text-[#e6b376]"
                  : accentTone === "signal"
                    ? "bg-[#caa278]/15 text-[#caa278]"
                    : "bg-[#7bb395]/15 text-[#7bb395]"
              }`}
            >
              {cursorBadge === "locked" ? (
                <Lock className="h-2.5 w-2.5" />
              ) : (
                <MousePointer2 className="h-2.5 w-2.5" />
              )}
            </span>
          )}
          <span>{subMeta}</span>
        </span>
      </motion.div>

      {/* Clean Hardware Pane Typography (Zero Nested Cards) */}
      <motion.div
        layout="position"
        style={{ opacity: contentOpacity }}
        className="relative z-10 mt-auto flex w-full flex-col items-start gap-0.5 pt-4 text-left transition-opacity duration-150"
      >
        <div
          className={`max-w-full truncate font-medium tracking-tight text-[#f4f5f7] ${
            compact ? "text-[14px] leading-snug" : "text-[16px] leading-snug sm:text-[18px]"
          }`}
        >
          {hostLabel}
        </div>
        <div className="max-w-full truncate font-mono text-[11px] text-white/60 tabular-nums sm:text-[11.5px]">
          {resolutionText}
        </div>
      </motion.div>
    </>
  );

  const sharedClass = `group relative flex min-w-0 flex-1 flex-col justify-between text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-signal ${
    compact ? "px-3 py-2.5" : "px-4 py-3.5 sm:px-5 sm:py-4"
  } ${seamPaddingClass} ${
    clickable && !disabled ? "cursor-pointer hover:bg-white/[0.035] active:bg-white/[0.055]" : ""
  }`;

  if (clickable && onSelectPane) {
    return (
      <motion.button
        key={paneKey}
        type="button"
        layout
        layoutId={layoutId}
        transition={SPRING_STAGE}
        disabled={disabled}
        onClick={onSelectPane}
        aria-label={switchAriaLabel ?? `${hostLabel} (${portLabel})`}
        className={`${sharedClass} disabled:cursor-not-allowed`}
      >
        {body}
      </motion.button>
    );
  }

  return (
    <motion.div
      key={paneKey}
      layout
      layoutId={layoutId}
      transition={SPRING_STAGE}
      className={sharedClass}
    >
      {body}
    </motion.div>
  );
}

/**
 * Real optical monitor glass surface:
 * - Subscribes directly to VCP 0x10 via useVcpValue() for real-time luminance & Kelvin tint
 * - Zero nested dashboard cards, zero radial glow blobs
 * - Tactile 1px vertical split seam with centered rotating machined Swap Handle in PBP mode
 * - Clicking either pane in PBP switches directly to that host fullscreen
 * - Authentic standby dimming when display.asleep
 */
export function MonitorScreenGlass({
  telemetry,
  busyAction,
  compact = false,
  onActivateMode,
  onSwapLayout,
}: MonitorScreenGlassProps) {
  const { t } = useI18n();
  const liveBrightness = useVcpValue("0x10", 72);
  const optics = computeGlassOptics(
    liveBrightness,
    telemetry.colorTempCode,
    telemetry.asleep
  );

  const {
    isSplit,
    isWin,
    layout,
    macLabel,
    winLabel,
    macPortLabel,
    winPortLabel,
    hubOnMac,
    cursorActiveHost,
    cursorLocked,
    hz,
    resDisplay,
    splitResWide,
    splitResCompact,
    asleep,
  } = telemetry;

  const isBusy = busyAction !== null;
  const swapping = busyAction === "kvm:swap";
  const splitRes = compact ? splitResCompact : splitResWide;
  const primaryRes = isSplit
    ? [splitRes, hz].filter(Boolean).join(" · ")
    : [resDisplay, hz].filter(Boolean).join(" · ");
  const peerRes = isSplit
    ? [splitRes, hz].filter(Boolean).join(" · ")
    : [winPortLabel, hz ?? resDisplay].filter(Boolean).join(" · ");

  const opticalRightMeta = [
    `${optics.clampedBrightness}%`,
    optics.kelvinLabel,
  ]
    .filter(Boolean)
    .join(" · ");

  const seamPadRight = compact ? "pr-6" : "pr-8";
  const seamPadLeft = compact ? "pl-6" : "pl-8";
  const primarySeamPad = isSplit ? (layout === "mac-left" ? seamPadRight : seamPadLeft) : "";
  const peerSeamPad = isSplit ? (layout === "mac-left" ? seamPadLeft : seamPadRight) : "";

  const primaryPane = (
    <GlassPane
      key="pane-primary"
      paneKey="primary"
      layoutId={compact ? "m-glass-primary" : "d-glass-primary"}
      hostLabel={macLabel}
      portLabel={macPortLabel}
      resolutionText={primaryRes}
      subMeta={isSplit ? "50%" : opticalRightMeta}
      accentTone="signal"
      isActiveOwner={!isSplit || hubOnMac}
      cursorBadge={
        isSplit && cursorActiveHost === "mac" ? (cursorLocked ? "locked" : "free") : null
      }
      cursorBadgeLabel={cursorLocked ? t("stage.cursorLockedHere") : t("stage.cursorHere")}
      seamPaddingClass={primarySeamPad}
      contentOpacity={optics.contentOpacity}
      clickable={isSplit && Boolean(onActivateMode)}
      disabled={isBusy}
      compact={compact}
      switchAriaLabel={t("stage.switchToHost", { host: macLabel, port: macPortLabel })}
      onSelectPane={onActivateMode ? () => onActivateMode("mac") : undefined}
    />
  );

  const peerPane = (
    <GlassPane
      key="pane-peer"
      paneKey="peer"
      layoutId={compact ? "m-glass-peer" : "d-glass-peer"}
      hostLabel={winLabel}
      portLabel={winPortLabel}
      resolutionText={peerRes}
      subMeta={isSplit ? "50%" : opticalRightMeta}
      accentTone="lock"
      isActiveOwner={!isSplit || !hubOnMac}
      cursorBadge={
        isSplit && cursorActiveHost === "windows" ? (cursorLocked ? "locked" : "free") : null
      }
      cursorBadgeLabel={cursorLocked ? t("stage.cursorLockedHere") : t("stage.cursorHere")}
      seamPaddingClass={peerSeamPad}
      contentOpacity={optics.contentOpacity}
      clickable={isSplit && Boolean(onActivateMode)}
      disabled={isBusy}
      compact={compact}
      switchAriaLabel={t("stage.switchToHost", { host: winLabel, port: winPortLabel })}
      onSelectPane={onActivateMode ? () => onActivateMode("windows") : undefined}
    />
  );

  return (
    <div className="relative flex w-full flex-1 items-stretch overflow-hidden bg-[#060709]">
      {/* Real-time Uniform Optical Luminance + Kelvin Color-Temp Surface Tint */}
      <div
        aria-hidden="true"
        style={{
          backgroundColor: optics.tintColor,
          opacity: optics.backlightOpacity,
        }}
        className="pointer-events-none absolute inset-0 transition-[background-color,opacity] duration-150 ease-out"
      />

      <LayoutGroup id={compact ? "glass-stage-mobile" : "glass-stage-desktop"}>
        <div className="relative z-10 flex w-full flex-1 items-stretch">
          <AnimatePresence mode="popLayout" initial={false}>
            {isSplit
              ? layout === "mac-left"
                ? [primaryPane, peerPane]
                : [peerPane, primaryPane]
              : isWin
                ? peerPane
                : primaryPane}
          </AnimatePresence>

          {/* Tactile 1px Vertical Split Seam */}
          {isSplit && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 left-1/2 z-10 w-px -translate-x-1/2 bg-white/15"
            />
          )}

          {/* Centered Machined Swap Handle (Sibling to pane buttons — zero nested interactive elements) */}
          <AnimatePresence>
            {isSplit && onSwapLayout && (
              <motion.div
                key="glass-swap-handle"
                initial={{ opacity: 0, scale: 0.88 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.88 }}
                transition={SPRING_STAGE}
                className="absolute top-1/2 left-1/2 z-20 -translate-x-1/2 -translate-y-1/2"
              >
                <HintTooltip content={t("mode.swapSides")}>
                  <ActionButton
                    variant="bay"
                    size="sm"
                    iconOnly
                    disabled={isBusy}
                    loading={swapping}
                    onClick={onSwapLayout}
                    aria-label={t("mode.swapSides")}
                    className={`rounded-[8px] bg-[#161a23]/95 text-[#caa278] shadow-[0_6px_18px_rgba(0,0,0,0.65)] hover:bg-[#1f2430] ${
                      compact ? "h-9 w-9 min-h-[36px] min-w-[36px]" : "h-10 w-9"
                    }`}
                  >
                    <motion.span
                      animate={{ rotate: layout === "mac-left" ? 0 : 180 }}
                      transition={SPRING_STAGE}
                      className="inline-flex"
                    >
                      <ArrowLeftRight className="h-3.5 w-3.5" />
                    </motion.span>
                  </ActionButton>
                </HintTooltip>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </LayoutGroup>

      {/* Authentic Standby Overlay when Display is Asleep */}
      {asleep && (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-black/35">
          <span className="inline-flex items-center gap-2 rounded-[8px] bg-[#0c0e12]/90 px-3 py-1 font-mono text-[11.5px] text-[#d99b52]">
            <span className="status-pulse h-1.5 w-1.5 rounded-full bg-[#d99b52]" />
            <span>{t("deck.standby")}</span>
          </span>
        </div>
      )}
    </div>
  );
}
