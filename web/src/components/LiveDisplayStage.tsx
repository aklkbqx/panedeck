import { AlertTriangle, ArrowLeftRight, Headphones, Loader2, MousePointer2, Usb } from "lucide-react";
import { AnimatePresence, LayoutGroup, motion } from "motion/react";
import { useI18n } from "../i18n";
import { COLOR_TEMP_MODES, type ModeSyncState, type MonitorStatePayload } from "../lib/api";
import { COLLAPSE_TRANSITION, EASE_OUT, SPRING_STAGE } from "../lib/motion";

interface LiveDisplayStageProps {
  state: MonitorStatePayload | null;
  busyAction: string | null;
  syncState?: ModeSyncState | null;
  progressLabel?: string | null;
  elapsedSec?: number;
  liveBrightness: number;
  compact?: boolean;
  onSwapLayout?: () => void;
  onFixMirror?: () => void;
}

/**
 * Hardware Monitor Stage for Desktop, Tablet, and Mobile:
 * - Sculpted bezel + top brightness luminance rail with scan beam on transitions
 * - Real hardware telemetry inside each pane (port, resolution, refresh rate, color temp, USB devices, bridges)
 * - Live in-bezel transition status strip showing active stage & elapsed seconds
 */
export function LiveDisplayStage({
  state,
  busyAction,
  syncState = null,
  progressLabel,
  elapsedSec = 0,
  liveBrightness,
  compact = false,
  onSwapLayout,
  onFixMirror,
}: LiveDisplayStageProps) {
  const { t } = useI18n();
  const activeMode =
    state?.activeMode ??
    (state?.usbHub && !state.usbHub.hubAttachedToMac ? "windows" : "mac");
  const isSplit = activeMode === "split";
  const isWin = activeMode === "windows";
  const layout = state?.config.split?.layout ?? "mac-left";
  const macLabel = state?.config.modes.mac.label ?? "Primary Host";
  const winLabel = state?.config.modes.windows.label ?? "Peer Host";
  const hubOnMac = state?.usbHub?.hubAttachedToMac ?? true;
  const peripheralCount = state?.usbHub?.peripherals?.length ?? 0;
  const kvmRunning = Boolean(state?.kvm?.serverRunning);
  const kvmLive = Boolean(state?.kvm?.serverRunning && state?.kvm?.windowsClientConnected);
  const audioLive = state?.audio?.state === "streaming";
  const outputDevice = state?.audio?.outputDevice ?? "System Default";
  const hz = state?.display?.refreshHz ? `${Math.round(state.display.refreshHz)} Hz` : null;
  const resDisplay = state?.display?.resolution ?? "Standby";
  const pbpW =
    state?.matchedProfile?.profile?.pbpHalfWidth ??
    (state?.display?.pixelWidth ? Math.round(state.display.pixelWidth / 2) : 2560);
  const pbpH = state?.display?.pixelHeight ?? 1440;
  const splitResWide = `${pbpW} × ${pbpH}`;
  const splitResCompact = `${pbpW}×${pbpH}`;
  const ddcViaRelay = state?.ddc?.via === "windows-relay";
  const audioDirShort =
    state?.audio?.direction === "mac-to-win"
      ? "Mac → Win"
      : state?.audio?.direction === "win-to-mac"
        ? "Win → Mac"
        : null;
  const ghostRisk = Boolean(state?.display?.ghostExtendedRisk && !isWin);
  const clampedBright = Math.max(4, Math.min(100, liveBrightness));

  const macInputEntry = state?.config.inputs.find(
    (i) => i.vcpValue === state?.config.modes.mac.inputVcp
  );
  const winInputEntry = state?.config.inputs.find(
    (i) => i.vcpValue === state?.config.modes.windows.inputVcp
  );
  const macPortLabel = macInputEntry?.portLabel ?? "DisplayPort";
  const winPortLabel = winInputEntry?.portLabel ?? "HDMI 1";
  const shortPortLabel = (label: string) =>
    label.replace(/^DisplayPort\b/i, "DP").replace(/^USB-C\b/i, "Type-C");

  const activeColorCode = state?.ddc?.values?.["0x14"]?.current;
  const colorTempLabel =
    COLOR_TEMP_MODES.find((c) => c.value === activeColorCode)?.label ?? null;

  const isHardwareTransitioning = Boolean(
    busyAction &&
      (busyAction.startsWith("mode:") ||
        busyAction.startsWith("usb:") ||
        busyAction.startsWith("input:") ||
        busyAction.startsWith("preset:") ||
        busyAction.startsWith("kvm:") ||
        busyAction.startsWith("audio:") ||
        busyAction === "workflow:stop-all" ||
        busyAction === "display:mirror" ||
        busyAction === "win:wake")
  );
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
  const swapping = busyAction === "kvm:swap";
  const fixingMirror = busyAction === "display:mirror";

  const backlightOpacity = Number((0.015 + (clampedBright / 100) * 0.085).toFixed(3));
  const seamPadRight = compact ? "pr-5" : "pr-7";
  const seamPadLeft = compact ? "pl-5" : "pl-7";
  const primarySeamPad = isSplit ? (layout === "mac-left" ? seamPadRight : seamPadLeft) : "";
  const peerSeamPad = isSplit ? (layout === "mac-left" ? seamPadLeft : seamPadRight) : "";

  const primaryPane = (
    <motion.div
      key="pane-primary"
      layout
      layoutId={compact ? "m-stage-primary" : "d-stage-primary"}
      transition={SPRING_STAGE}
      className={`relative flex min-w-0 flex-1 flex-col justify-between overflow-hidden rounded-[10px] border border-line bg-chassis ${
        compact ? "min-h-[76px] px-3 py-2" : "min-h-[126px] px-4 py-3"
      } ${primarySeamPad}`}
    >
      <div
        aria-hidden="true"
        style={{
          opacity: backlightOpacity,
          background:
            "radial-gradient(ellipse 85% 65% at 50% 0%, var(--signal) 0%, transparent 72%)",
        }}
        className="pointer-events-none absolute inset-0 transition-opacity duration-200 ease-out"
      />

      {/* Top Telemetry Row */}
      <motion.div layout="position" className="relative z-10 flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 shrink-0 items-center gap-2">
          <span
            className={`h-[3.5px] shrink-0 rounded-full bg-signal ${
              compact && isSplit ? "w-5" : "w-7"
            }`}
          />
          {!compact && (
            <span className="truncate font-mono text-[10.5px] tracking-[0.04em] text-ink-3">
              {macPortLabel}
            </span>
          )}
        </div>
        <span className="min-w-0 truncate font-mono text-[10.5px] text-ink-3 tabular-nums">
          {compact
            ? `${shortPortLabel(macPortLabel)} · ${isSplit ? "50%" : "100%"}${ddcViaRelay ? " · Relay" : ""}`
            : [isSplit ? "50%" : "100%", hz, colorTempLabel, ddcViaRelay ? "Relay" : null]
                .filter(Boolean)
                .join(" · ")}
        </span>
      </motion.div>

      {/* Real Hardware Readout Strip (Desktop/Tablet) */}
      {!compact && (
        <motion.div
          layout="position"
          className="relative z-10 my-1.5 grid grid-cols-2 gap-2 font-mono text-[11px] tabular-nums"
        >
          <div className="min-w-0 rounded-[8px] bg-well/85 px-2.5 py-1.5">
            <div className="font-sans text-[10px] text-ink-3">
              {t("stage.resolution")}
            </div>
            <div className="mt-0.5 truncate font-medium text-ink">
              {isSplit ? splitResWide : resDisplay}
            </div>
          </div>
          <div className="min-w-0 rounded-[8px] bg-well/85 px-2.5 py-1.5">
            <div className="flex items-center gap-1 font-sans text-[10px] text-ink-3">
              <Usb className="h-3 w-3 shrink-0" />
              <span className="truncate">USB Hub</span>
            </div>
            <div className={`mt-0.5 truncate font-medium ${hubOnMac ? "text-lock" : "text-ink-3"}`}>
              {hubOnMac
                ? peripheralCount > 0
                  ? t("stage.attachedCount", { count: peripheralCount })
                  : t("stage.attached")
                : t("stage.onPeer")}
            </div>
          </div>
        </motion.div>
      )}

      {/* Bottom Host Identity */}
      <motion.div layout="position" className="relative z-10 flex items-end justify-between gap-2">
        <div className="min-w-0">
          <div
            className={`truncate font-medium text-ink ${
              compact ? "text-[13px]" : "text-[15px]"
            }`}
          >
            {macLabel}
          </div>
          <div className="truncate font-mono text-[10px] text-ink-3 tabular-nums">
            {compact
              ? `${isSplit ? splitResCompact : resDisplay}${hubOnMac ? " · USB" : ""}`
              : `${state?.display?.aspectRatio ?? "32:9"} · ${outputDevice}`}
          </div>
        </div>
        <AnimatePresence>
          {!compact && hubOnMac && (
            <motion.span
              key="usb-pill"
              initial={{ opacity: 0, scale: 0.94 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.94 }}
              transition={{ duration: 0.16, ease: EASE_OUT }}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-lock-border bg-lock-dim px-2 py-0.5 font-mono text-[10px] text-lock"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-lock" />
              <span>USB-C Host</span>
            </motion.span>
          )}
        </AnimatePresence>
      </motion.div>
    </motion.div>
  );

  const peerPane = (
    <motion.div
      key="pane-peer"
      layout
      layoutId={compact ? "m-stage-peer" : "d-stage-peer"}
      initial={{ opacity: 0, scale: 0.97 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.97 }}
      transition={SPRING_STAGE}
      className={`relative flex min-w-0 flex-1 flex-col justify-between overflow-hidden rounded-[10px] border border-line bg-chassis ${
        compact ? "min-h-[76px] px-3 py-2" : "min-h-[126px] px-4 py-3"
      } ${peerSeamPad}`}
    >
      <div
        aria-hidden="true"
        style={{
          opacity: backlightOpacity,
          background:
            "radial-gradient(ellipse 85% 65% at 50% 0%, var(--lock) 0%, transparent 72%)",
        }}
        className="pointer-events-none absolute inset-0 transition-opacity duration-200 ease-out"
      />

      <motion.div layout="position" className="relative z-10 flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 shrink-0 items-center gap-2">
          <span
            className={`h-[3.5px] shrink-0 rounded-full bg-lock ${
              compact && isSplit ? "w-5" : "w-7"
            }`}
          />
          {!compact && (
            <span className="truncate font-mono text-[10.5px] tracking-[0.04em] text-ink-3">
              {winPortLabel}
            </span>
          )}
        </div>
        <span className="min-w-0 truncate font-mono text-[10.5px] text-ink-3 tabular-nums">
          {compact
            ? `${shortPortLabel(winPortLabel)} · ${isSplit ? "50%" : "100%"}`
            : [isSplit ? "50%" : "100%", hz].filter(Boolean).join(" · ")}
        </span>
      </motion.div>

      {/* Real Peer Bridge Telemetry (Desktop/Tablet) */}
      {!compact && (
        <motion.div
          layout="position"
          className="relative z-10 my-1.5 grid grid-cols-2 gap-2 font-mono text-[11px] tabular-nums"
        >
          <div className="min-w-0 rounded-[8px] bg-well/85 px-2.5 py-1.5">
            <div className="flex items-center gap-1 font-sans text-[10px] text-ink-3">
              <MousePointer2 className="h-3 w-3 shrink-0" />
              <span className="truncate">Deskflow KVM</span>
            </div>
            <div
              className={`mt-0.5 truncate font-medium ${
                kvmLive ? "text-lock" : kvmRunning ? "text-signal" : "text-ink-3"
              }`}
            >
              {kvmLive
                ? t("stage.connected")
                : kvmRunning
                  ? t("stage.waiting")
                  : t("stage.stopped")}
            </div>
          </div>
          <div className="min-w-0 rounded-[8px] bg-well/85 px-2.5 py-1.5">
            <div className="flex items-center justify-between gap-1 font-sans text-[10px] text-ink-3">
              <span className="inline-flex items-center gap-1 truncate">
                <Headphones className="h-3 w-3 shrink-0" />
                <span className="truncate">48 kHz PCM</span>
              </span>
              {audioLive && (
                <span className="flex h-2.5 items-end gap-[2px]" aria-hidden="true">
                  <span className="eq-bar h-1.5 w-[2px] rounded-full bg-lock" />
                  <span className="eq-bar eq-bar-2 h-2.5 w-[2px] rounded-full bg-signal" />
                  <span className="eq-bar eq-bar-3 h-2 w-[2px] rounded-full bg-lock" />
                </span>
              )}
            </div>
            <div
              className={`mt-0.5 truncate font-medium ${
                audioLive ? "text-lock" : state?.audio?.active ? "text-signal" : "text-ink-3"
              }`}
            >
              {audioLive
                ? audioDirShort
                  ? audioDirShort
                  : t("stage.streaming")
                : state?.audio?.active
                  ? t("stage.audioWaiting")
                  : t("stage.stopped")}
            </div>
          </div>
        </motion.div>
      )}

      <motion.div layout="position" className="relative z-10 flex items-end justify-between gap-2">
        <div className="min-w-0">
          <div
            className={`truncate font-medium text-ink ${
              compact ? "text-[13px]" : "text-[15px]"
            }`}
          >
            {winLabel}
          </div>
          <div className="truncate font-mono text-[10px] text-ink-3 tabular-nums">
            {compact
              ? audioLive && audioDirShort
                ? `48 kHz · ${audioDirShort}`
                : kvmLive
                  ? "KVM Live"
                  : winPortLabel
              : !hubOnMac
                ? t("stage.usbNative")
                : isSplit
                  ? "2560 × 1440 · PBP Pane"
                  : `${winPortLabel} · Fullscreen`}
          </div>
        </div>
        <AnimatePresence>
          {!compact && (kvmLive || audioLive || !hubOnMac) && (
            <motion.span
              key="peer-live-pill"
              initial={{ opacity: 0, scale: 0.94 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.94 }}
              transition={{ duration: 0.16, ease: EASE_OUT }}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-lock-border bg-lock-dim px-2 py-0.5 font-mono text-[10px] text-lock"
            >
              <span className="status-pulse h-1.5 w-1.5 rounded-full bg-lock" />
              <span>
                {!hubOnMac
                  ? "USB Native"
                  : audioLive && audioDirShort
                    ? audioDirShort
                    : audioLive
                      ? "48 kHz PCM"
                      : "Deskflow TLS"}
              </span>
            </motion.span>
          )}
        </AnimatePresence>
      </motion.div>
    </motion.div>
  );

  return (
    <div className="flex flex-col">
      {/* Hardware Monitor Chassis */}
      <div
        className={`relative rounded-[16px] border bg-well p-2.5 pb-3 shadow-(--specular) transition-colors duration-200 ${
          isHardwareTransitioning ? "border-signal" : "border-line"
        }`}
      >
        {/* Top Bezel Luminance Progress Rail + Hardware Scan Beam */}
        <div className="relative mb-2 flex h-1.5 items-center overflow-hidden px-1">
          <div className="relative h-[3px] w-full overflow-hidden rounded-full bg-line/80">
            <motion.div
              animate={{ width: `${clampedBright}%` }}
              transition={{ duration: 0.22, ease: EASE_OUT }}
              className="h-full rounded-full bg-signal"
            />
            {isHardwareTransitioning && (
              <span
                aria-hidden="true"
                className="stage-scan-beam absolute inset-y-0 left-0 w-1/3 rounded-full bg-gradient-to-r from-transparent via-ink to-transparent opacity-90"
              />
            )}
          </div>
          {!compact && (
            <motion.span
              aria-hidden="true"
              animate={{ left: `calc(${clampedBright}% - 3px)` }}
              transition={{ duration: 0.18, ease: EASE_OUT }}
              className="pointer-events-none absolute h-2 w-2 rounded-full border border-chassis bg-ink shadow-xs"
            />
          )}
        </div>

        {/* Display Panel Well */}
        <LayoutGroup id={compact ? "stage-mobile" : "stage-desktop"}>
          <div className={`relative flex items-stretch ${compact ? "gap-2" : "gap-3"}`}>
            <AnimatePresence mode="popLayout" initial={false}>
              {isSplit ? (
                layout === "mac-left" ? (
                  [primaryPane, peerPane]
                ) : (
                  [peerPane, primaryPane]
                )
              ) : isWin ? (
                peerPane
              ) : (
                primaryPane
              )}
            </AnimatePresence>

            {isSplit && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-1 left-1/2 w-px -translate-x-1/2 border-l border-dashed border-line-2/80"
              />
            )}

            <AnimatePresence>
              {isSplit && (
                <motion.button
                  key="bridge-pill"
                  type="button"
                  onClick={onSwapLayout}
                  disabled={Boolean(busyAction)}
                  aria-busy={swapping || undefined}
                  initial={{ opacity: 0, scale: 0.88 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.88 }}
                  transition={SPRING_STAGE}
                  title={t("mode.swapSides")}
                  aria-label={t("mode.swapSides")}
                  className={`tactile absolute top-1/2 left-1/2 z-10 flex -translate-x-1/2 -translate-y-1/2 flex-col items-center justify-center rounded-[10px] border-[1.5px] border-signal bg-bay text-signal shadow-md hover:bg-keycap-hover disabled:opacity-60 ${
                    compact ? "h-10 w-10" : "h-[52px] w-[42px] gap-1"
                  }`}
                >
                  {swapping ? (
                    <Loader2 className="h-4 w-4 animate-spin text-signal" />
                  ) : (
                    <motion.span
                      animate={{ rotate: layout === "mac-left" ? 0 : 180 }}
                      transition={SPRING_STAGE}
                      className="inline-flex"
                    >
                      <ArrowLeftRight className="h-4 w-4" />
                    </motion.span>
                  )}
                </motion.button>
              )}
            </AnimatePresence>
          </div>
        </LayoutGroup>

        {/* Live In-Bezel Transition Progress Strip (Phase 1 Blocking or Phase 2 Calm Background Sync) */}
        <AnimatePresence initial={false}>
          {isHardwareTransitioning && progressLabel ? (
            <motion.div
              key="stage-progress-strip"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={COLLAPSE_TRANSITION}
              className="overflow-hidden"
            >
              <div
                role="status"
                aria-live="polite"
                className="mt-2 flex items-center justify-between gap-2 rounded-[8px] border border-signal/45 bg-chassis/90 px-3 py-1.5 text-[12px]"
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
                className="mt-2 flex items-center justify-between gap-2 rounded-[8px] border border-line-2 bg-chassis/80 px-3 py-1.5 text-[12px]"
              >
                <span className="inline-flex min-w-0 items-center gap-2 text-ink-2">
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-signal" />
                  <span className="truncate">{phase2Label}</span>
                </span>
                {phase2TargetsText && (
                  <span className="shrink-0 font-mono text-[10.5px] text-ink-3">
                    {phase2TargetsText}
                  </span>
                )}
              </div>
            </motion.div>
          ) : null}
        </AnimatePresence>

        {/* Bottom-right power indicator LED */}
        <span
          aria-hidden="true"
          className={`absolute right-3 bottom-1.5 h-1.5 w-1.5 rounded-full transition-colors duration-200 ${
            isHardwareTransitioning
              ? "status-pulse bg-signal"
              : state?.display?.asleep && !isWin
                ? "bg-ink-4"
                : "bg-lock"
          }`}
        />
      </div>

      {/* Monitor Stand Neck + Flat Plinth Base */}
      <div className="flex flex-col items-center" aria-hidden="true">
        <div
          className={`bg-line/70 ${compact ? "h-2 w-12" : "h-3 w-16"}`}
          style={{ clipPath: "polygon(12% 0, 88% 0, 100% 100%, 0 100%)" }}
        />
        <div className={`rounded-full bg-line-2/85 ${compact ? "h-1 w-24" : "h-1.5 w-32"}`} />
      </div>

      {/* Dual-Cable Mirror Warning (only when detected) */}
      <AnimatePresence initial={false}>
        {ghostRisk && onFixMirror && (
          <motion.div
            key="fix-mirror-banner"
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
              className="tactile mt-2 flex w-full items-center justify-between gap-2 rounded-[8px] border border-signal bg-signal-dim px-3 py-2 text-xs font-medium text-signal disabled:opacity-60"
            >
              <span className="inline-flex items-center gap-2">
                {fixingMirror ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                ) : (
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>{t("hero.fixMirror")}</span>
              </span>
              <span className="font-mono text-[11px]">
                {fixingMirror ? t("stage.fixingMirror") : "Mirror"}
              </span>
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
