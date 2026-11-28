import * as Switch from "@radix-ui/react-switch";
import {
  AlertTriangle,
  Headphones,
  Loader2,
  Monitor,
  MousePointer2,
  RefreshCw,
  ScrollText,
  Settings,
  Square,
  Sun,
  Terminal,
  Usb,
  X,
  Zap,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { Fragment } from "react";
import { useI18n } from "../i18n";
import type {
  InputEntry,
  ModeInputDiagnostics,
  ModeSyncState,
  MonitorStatePayload,
} from "../lib/api";
import { COLLAPSE_TRANSITION, EASE_OUT, SPRING_TACTILE } from "../lib/motion";
import { LiveDisplayStage } from "./LiveDisplayStage";
import { PrecisionFader } from "./PrecisionFader";
import { SelectField } from "./ui/SelectField";

interface ModeDeckProps {
  state: MonitorStatePayload | null;
  busyAction: string | null;
  syncState?: ModeSyncState | null;
  progressLabel?: string | null;
  elapsedSec?: number;
  winDiagnostic?: ModeInputDiagnostics | null;
  liveBrightness: number;
  confirmedBrightness?: number | null;
  pendingBrightness?: boolean;
  compactStage?: boolean;
  onActivateMode: (modeId: "mac" | "split" | "windows") => void;
  onToggleDeskflow: () => void;
  onToggleAudio: () => void;
  onSelectAudioOutput?: (deviceName: string) => void;
  onStopAllWorkflow: () => void;
  onSwapLayout: () => void;
  onWakeWindows: () => void;
  onSwitchInput: (inp: InputEntry) => void;
  onBrightnessChange: (val: number) => void;
  onFixMirror: () => void;
  onDismissDiagnostic?: () => void;
  onOpenSettingsTab?: (tab: "workflow" | "modes" | "logs") => void;
  onOpenInspector?: () => void;
}

/**
 * Desktop Left Column & Mobile/Tablet Remote Tab:
 * - Focal mode readout + tabular resolution telemetry (no eyebrow above heading)
 * - Sculptural 32:9 Hardware Stage with live in-bezel transition progress
 * - 52px 3-way segmented mode bar with clear target-button loading highlight
 * - Actionable Windows USB/Input diagnostic banner when video moves without USB hub
 * - High-contrast BraunSwitch toggles on both desktop and mobile/tablet
 */
export function ModeDeck({
  state,
  busyAction,
  syncState = null,
  progressLabel,
  elapsedSec = 0,
  winDiagnostic,
  liveBrightness,
  confirmedBrightness,
  pendingBrightness = false,
  compactStage = false,
  onActivateMode,
  onToggleDeskflow,
  onToggleAudio,
  onSelectAudioOutput,
  onStopAllWorkflow,
  onSwapLayout,
  onWakeWindows,
  onSwitchInput,
  onBrightnessChange,
  onFixMirror,
  onDismissDiagnostic,
  onOpenSettingsTab,
  onOpenInspector,
}: ModeDeckProps) {
  const { t } = useI18n();
  const isBusy = busyAction !== null;
  const activeMode = state?.activeMode ?? null;
  const modes = state?.config.modes;
  const inputs = state?.config.inputs ?? [];
  const activeInputCodes = new Set(
    [
      modes?.mac.inputVcp,
      modes?.windows.inputVcp,
      modes?.mac.usbBounceInputVcp,
    ].filter((v): v is number => typeof v === "number")
  );
  const seenInputVals = new Set<number>();
  const filteredInputs = inputs.filter((inp) => {
    if (seenInputVals.has(inp.vcpValue)) return false;
    if (activeInputCodes.size > 0 && !activeInputCodes.has(inp.vcpValue)) return false;
    seenInputVals.add(inp.vcpValue);
    return true;
  });
  const visibleInputs = filteredInputs.length > 0 ? filteredInputs : inputs;
  const activeInputVal = state?.ddc?.values?.["0x60"]?.current ?? null;
  const hubOnMac = state?.usbHub?.hubAttachedToMac ?? true;
  const kvm = state?.kvm;
  const audio = state?.audio;
  const layout = state?.config.split?.layout ?? "mac-left";
  const splitAutoKvm = Boolean(state?.config.split?.autoStartDeskflowOnSplit);

  const kvmRunning = Boolean(kvm?.serverRunning);
  const kvmConnected = Boolean(kvm?.windowsClientConnected);
  const audioActive = Boolean(audio?.active);
  const audioStreaming = audio?.state === "streaming";
  const audioDirShort =
    audio?.direction === "mac-to-win"
      ? "Mac → Win"
      : audio?.direction === "win-to-mac"
        ? "Win → Mac"
        : null;
  const anyBridgeRunning = kvmRunning || audioActive;
  const modules = state?.config.modules;
  const pbpEnabled = modules?.pbp !== false;
  const kvmModuleEnabled =
    modules?.kvm !== false &&
    modules?.kvmProvider !== "hardware-usb" &&
    modules?.kvmProvider !== "none";
  const audioModuleEnabled = modules?.audio !== false && modules?.audioProvider !== "none";
  const isInputLeap = modules?.kvmProvider === "input-leap";
  const isNativeAudioOnly = modules?.audioProvider === "native-os";
  const showBridgesSection = kvmModuleEnabled || audioModuleEnabled || anyBridgeRunning;
  const nativeAudioOutputs = Array.from(
    new Set(
      [
        ...(audio?.availableOutputs ?? []),
        audio?.macDefaultOutput,
        audio?.outputDevice && audio.outputDevice !== "System Default"
          ? audio.outputDevice
          : undefined,
      ].filter((x): x is string => Boolean(x && x.trim()))
    )
  ).map((name) => ({ value: name, label: name }));
  const peerConfigured = Boolean(
    state?.config.split?.windowsHost || state?.config.audio?.windowsHost
  );
  const windowsOnline = Boolean(kvm?.windowsReachable || audio?.windowsReachable);

  const kvmBusy = busyAction === "kvm:toggle" || busyAction === "workflow:stop-all";
  const audioBusy = busyAction === "audio:toggle" || busyAction === "workflow:stop-all";
  const kvmSyncing = Boolean(syncState?.active && syncState.targets.kvm);
  const audioSyncing = Boolean(syncState?.active && syncState.targets.audio);
  const kvmLoading = kvmBusy || kvmSyncing;
  const audioLoading = audioBusy || audioSyncing;
  const stopAllBusy = busyAction === "workflow:stop-all";
  const swapBusy = busyAction === "kvm:swap";
  const wakeBusy = busyAction === "win:wake";

  const inferredMode =
    activeMode ??
    (state?.usbHub && !state.usbHub.hubAttachedToMac ? "windows" : null);

  const heroTitle =
    inferredMode === "split"
      ? t("hero.modeSplit")
      : inferredMode === "windows"
        ? modes?.windows.label ?? t("hero.modeWin")
        : inferredMode === "mac"
          ? modes?.mac.label ?? t("hero.modeMac")
          : state?.display?.asleep
            ? t("deck.standby")
            : modes?.mac.label ?? t("hero.modeMac");

  const hzText = state?.display?.refreshHz ? `${Math.round(state.display.refreshHz)} Hz` : null;
  const resText = state?.display?.resolution ?? "Standby";

  const modeItems: Array<{
    id: "mac" | "split" | "windows";
    label: string;
    short: string;
    keyNum: string;
  }> = [
    {
      id: "mac",
      label: modes?.mac.label
        ? t("deck.modeFullLabel", { label: modes.mac.label })
        : t("mode.macFull"),
      short: "Mac",
      keyNum: "1",
    },
    { id: "split", label: t("mode.split"), short: "Split 50:50", keyNum: "2" },
    {
      id: "windows",
      label: modes?.windows.label ? `${modes.windows.label}` : t("mode.winFull"),
      short: "Win",
      keyNum: "3",
    },
  ];

  const shortInputLabel = (label: string) =>
    label.replace(/^DisplayPort$/i, "DP").replace(/^USB-C$/i, "Type-C");

  const kvmStatusLabel = kvmBusy
    ? kvmRunning
      ? t("deck.stopping")
      : t("deck.starting")
    : kvmSyncing
      ? t("bridges.syncing")
      : kvmRunning && kvmConnected
        ? t("bridges.connected")
        : kvmRunning
          ? t("bridges.waiting")
          : t("bridges.stopped");

  const audioStatusLabel = audioBusy
    ? audioActive
      ? t("deck.stopping")
      : t("deck.starting")
    : audioSyncing
      ? t("bridges.syncing")
      : audioStreaming
        ? t("bridges.streaming")
        : audioActive
          ? t("bridges.waiting")
          : t("bridges.stopped");

  return (
    <div className="flex flex-col gap-3 lg:gap-3.5">
      {/* Focal Mode Readout + Tabular Resolution Telemetry */}
      <div className="flex flex-col gap-1 lg:flex-row lg:items-end lg:justify-between lg:gap-4">
        <div className="min-w-0">
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.h2
              key={heroTitle}
              initial={{ opacity: 0, y: 5 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.2, ease: EASE_OUT }}
              className="text-[28px] font-medium leading-[1.2] tracking-tight text-ink tabular-nums sm:text-[34px] lg:text-[36px] xl:text-[42px]"
            >
              {heroTitle}
            </motion.h2>
          </AnimatePresence>
          <p className="mt-0.5 hidden text-[13px] leading-[1.5] text-ink-3 lg:block">
            {anyBridgeRunning ? t("hero.splitActive") : t("hero.fullCanvas")}
          </p>
          <div className="mt-0.5 font-mono text-[12px] leading-[1.6] text-ink-2 tabular-nums lg:hidden">
            {[resText, hzText, hubOnMac ? t("hero.usbOnPrimary") : t("hero.usbOnPeer")]
              .filter(Boolean)
              .join(" · ")}
          </div>
        </div>
        <div className="hidden shrink-0 text-right font-mono tabular-nums lg:block">
          <div className="text-[20px] font-medium leading-[1.4] text-ink">{resText}</div>
          <div className="mt-0.5 text-[12px] leading-[1.6] text-ink-3">
            {[hzText, hubOnMac ? t("hero.usbOnPrimary") : t("hero.usbOnPeer")]
              .filter(Boolean)
              .join(" · ")}
          </div>
        </div>
      </div>

      {/* Hardware Display Stage */}
      <LiveDisplayStage
        state={state}
        busyAction={busyAction}
        syncState={syncState}
        progressLabel={progressLabel}
        elapsedSec={elapsedSec}
        liveBrightness={liveBrightness}
        compact={compactStage}
        onSwapLayout={onSwapLayout}
        onFixMirror={onFixMirror}
      />

      {/* Actionable Split PBP USB-on-Peer Diagnostic Banner (persists while activeMode === split & USB hub on Peer Host) */}
      <AnimatePresence initial={false}>
        {activeMode === "split" && !hubOnMac && !swapBusy && (
          <motion.div
            key="split-usb-diagnostic"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={COLLAPSE_TRANSITION}
            className="overflow-hidden"
          >
            <div
              role="status"
              className="rounded-[12px] border border-signal/65 bg-well p-3.5 text-[12.5px] leading-[1.55]"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-signal" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-ink">{t("diag.splitUsbOnPeerTitle")}</div>
                  <p className="mt-0.5 text-[12px] text-ink-2">{t("diag.splitUsbOnPeerBody")}</p>
                  <ul className="mt-2 space-y-1 text-[11.5px] text-ink-3">
                    <li>• {t("diag.splitUsbHintOsd")}</li>
                  </ul>
                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={onSwapLayout}
                      className="tactile inline-flex min-h-[40px] items-center gap-1.5 rounded-[7px] bg-signal px-3 text-[12px] font-semibold text-signal-fg hover:opacity-92 disabled:opacity-50 lg:min-h-[32px] lg:px-2.5"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>{t("diag.swapBackToPrimary")}</span>
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => onActivateMode("mac")}
                      className="tactile inline-flex min-h-[40px] items-center gap-1.5 rounded-[7px] bg-bay px-3 text-[12px] font-medium text-ink hover:bg-keycap-hover disabled:opacity-50 lg:min-h-[32px] lg:px-2.5"
                    >
                      <Monitor className="h-3.5 w-3.5 text-signal" />
                      <span>{t("diag.switchPrimaryFull")}</span>
                    </button>
                    {onOpenSettingsTab && (
                      <button
                        type="button"
                        onClick={() => onOpenSettingsTab("modes")}
                        className="tactile inline-flex min-h-[40px] items-center gap-1.5 rounded-[7px] bg-bay px-3 text-[12px] font-medium text-ink-2 hover:bg-keycap-hover hover:text-ink lg:min-h-[32px] lg:px-2.5"
                      >
                        <Settings className="h-3.5 w-3.5" />
                        <span>{t("diag.openSettings")}</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Actionable Windows USB/Input Diagnostic Banner */}
      <AnimatePresence initial={false}>
        {winDiagnostic && !winDiagnostic.usbMoved && (
          <motion.div
            key="win-usb-diagnostic"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={COLLAPSE_TRANSITION}
            className="overflow-hidden"
          >
            <div
              role="status"
              className="rounded-[12px] border border-signal/65 bg-well p-3.5 text-[12.5px] leading-[1.55]"
            >
              <div className="flex items-start justify-between gap-2.5">
                <div className="flex min-w-0 items-start gap-2.5">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-signal" />
                  <div className="min-w-0">
                    <div className="font-medium text-ink">{t("diag.winUsbStuckTitle")}</div>
                    <p className="mt-0.5 text-[12px] text-ink-2">{t("diag.winUsbStuckBody")}</p>
                    {winDiagnostic.deskflowFallbackActive && (
                      <p
                        className={`mt-1.5 text-[12px] font-medium ${
                          winDiagnostic.deskflowClientConnected ? "text-lock" : "text-signal"
                        }`}
                      >
                        {winDiagnostic.deskflowClientConnected
                          ? layout === "mac-right"
                            ? t("diag.deskflowReadyLeft")
                            : t("diag.deskflowReady")
                          : t("diag.deskflowOffline")}
                      </p>
                    )}
                    <ul className="mt-2 space-y-1 text-[11.5px] text-ink-3">
                      <li>• {t("diag.hintOsd")}</li>
                      <li>• {t("diag.hintCable")}</li>
                      {!winDiagnostic.usbVcpConfigured && <li>• {t("diag.hintVcp")}</li>}
                    </ul>
                    <div className="mt-2.5 flex flex-wrap items-center gap-2">
                      {!kvmRunning && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={onToggleDeskflow}
                          className="tactile inline-flex min-h-[40px] items-center gap-1.5 rounded-[7px] bg-signal px-3 text-[12px] font-semibold text-signal-fg hover:opacity-92 disabled:opacity-50 lg:min-h-[32px] lg:px-2.5"
                        >
                          <MousePointer2 className="h-3.5 w-3.5" />
                          <span>{t("diag.toggleDeskflow")}</span>
                        </button>
                      )}
                      {onOpenSettingsTab && (
                        <>
                          <button
                            type="button"
                            onClick={() => onOpenSettingsTab("workflow")}
                            className="tactile inline-flex min-h-[40px] items-center gap-1.5 rounded-[7px] bg-bay px-3 text-[12px] font-medium text-ink hover:bg-keycap-hover lg:min-h-[32px] lg:px-2.5"
                          >
                            <Usb className="h-3.5 w-3.5 text-signal" />
                            <span>{t("diag.retryUsb")}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => onOpenSettingsTab("modes")}
                            className="tactile inline-flex min-h-[40px] items-center gap-1.5 rounded-[7px] bg-bay px-3 text-[12px] font-medium text-ink-2 hover:bg-keycap-hover hover:text-ink lg:min-h-[32px] lg:px-2.5"
                          >
                            <Settings className="h-3.5 w-3.5" />
                            <span>{t("diag.openSettings")}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => onOpenSettingsTab("logs")}
                            className="tactile inline-flex min-h-[40px] items-center gap-1.5 rounded-[7px] bg-bay px-3 text-[12px] font-medium text-ink-2 hover:bg-keycap-hover hover:text-ink lg:min-h-[32px] lg:px-2.5"
                          >
                            <ScrollText className="h-3.5 w-3.5" />
                            <span>{t("diag.openLogs")}</span>
                          </button>
                        </>
                      )}
                      {onOpenInspector && (
                        <button
                          type="button"
                          onClick={onOpenInspector}
                          className="tactile inline-flex min-h-[40px] items-center gap-1.5 rounded-[7px] bg-bay px-3 text-[12px] font-medium text-ink-2 hover:bg-keycap-hover hover:text-ink lg:min-h-[32px] lg:px-2.5"
                        >
                          <Terminal className="h-3.5 w-3.5" />
                          <span>{t("diag.openInspector")}</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
                {onDismissDiagnostic && (
                  <button
                    type="button"
                    onClick={onDismissDiagnostic}
                    aria-label={t("diag.dismiss")}
                    className="tactile inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[6px] text-ink-3 hover:bg-bay hover:text-ink lg:h-7 lg:w-7"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Mobile/Tablet Brightness Band */}
      <div className="lg:hidden">
        <PrecisionFader
          label={t("picture.brightness")}
          icon={<Sun className="h-4 w-4" />}
          value={liveBrightness}
          confirmedValue={confirmedBrightness}
          committing={pendingBrightness}
          accent="signal"
          showTicks
          ariaLabel={t("picture.brightness")}
          onChange={onBrightnessChange}
        />
      </div>

      {/* Segmented Mode Switcher */}
      <div
        role="group"
        aria-label={t("hero.activeMode")}
        className={`grid h-[48px] gap-1 rounded-[12px] bg-well p-1 lg:h-[50px] ${
          pbpEnabled ? "grid-cols-3" : "grid-cols-2"
        }`}
      >
        {(pbpEnabled ? modeItems : modeItems.filter((m) => m.id !== "split")).map((m) => {
          const active = activeMode === m.id;
          const spinning = busyAction === `mode:${m.id}`;
          const dimmedByOther = isBusy && !spinning;
          return (
            <button
              key={m.id}
              type="button"
              disabled={isBusy}
              aria-busy={spinning || undefined}
              aria-pressed={active}
              title={
                m.id === "split"
                  ? splitAutoKvm
                    ? t("mode.splitWithKvm")
                    : t("mode.splitAudioOnly")
                  : undefined
              }
              onClick={() => onActivateMode(m.id)}
              className={`tactile relative flex h-full min-w-0 items-center justify-center gap-2 rounded-[8px] px-2.5 text-[13px] lg:px-3 lg:text-[14px] xl:text-[15px] ${
                spinning
                  ? "border border-signal bg-signal-dim font-medium text-ink opacity-100"
                  : active
                    ? "font-medium text-ink"
                    : "font-normal text-ink-2 hover:text-ink"
              } ${dimmedByOther ? "opacity-45" : ""}`}
            >
              {active && !spinning && (
                <motion.span
                  layoutId="mode-active-pill"
                  transition={SPRING_TACTILE}
                  className="absolute inset-0 rounded-[8px] border border-signal bg-bay"
                />
              )}
              <span className="relative z-10 inline-flex items-center gap-1.5 truncate lg:gap-2">
                {spinning ? (
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin text-signal" />
                ) : active ? (
                  <span className="h-2 w-2 shrink-0 rounded-full bg-signal" />
                ) : (
                  <Monitor className="hidden h-4 w-4 shrink-0 text-ink-2 lg:inline" />
                )}
                <span className="truncate sm:hidden">{m.short}</span>
                <span className="hidden truncate sm:inline">{m.label}</span>
                <span
                  className={`hidden font-mono text-[12px] lg:inline ${
                    active || spinning ? "font-medium text-signal" : "text-ink-3"
                  }`}
                >
                  {m.keyNum}
                </span>
              </span>
            </button>
          );
        })}
      </div>

      {/* Desktop Quick Actions Row */}
      <div className="hidden min-h-10 flex-wrap items-center justify-between gap-2 lg:flex">
        {pbpEnabled ? (
          <button
            type="button"
            disabled={isBusy}
            aria-busy={swapBusy || undefined}
            onClick={onSwapLayout}
            className="tactile inline-flex h-10 items-center gap-2 rounded-[8px] px-1.5 text-[13px] font-medium text-ink-2 hover:text-ink disabled:opacity-50"
          >
            {swapBusy ? (
              <Loader2 className="h-4 w-4 animate-spin text-signal" />
            ) : (
              <RefreshCw className="h-4 w-4 text-ink-2" />
            )}
            <span>
              {t("mode.swapSides")} ({layout === "mac-left" ? "Mac | Win" : "Win | Mac"})
            </span>
          </button>
        ) : (
          <span />
        )}

        {visibleInputs.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 text-[13px]">
            <span className="text-ink-3">{t("mode.directInput")}</span>
            {visibleInputs.map((inp, idx) => {
              const active = activeInputVal === inp.vcpValue;
              const switching = busyAction === `input:${inp.id}`;
              return (
                <Fragment key={inp.id}>
                  {idx > 0 && <span className="text-ink-3">·</span>}
                  <button
                    type="button"
                    disabled={isBusy}
                    aria-busy={switching || undefined}
                    onClick={() => onSwitchInput(inp)}
                    className={`tactile inline-flex items-center gap-1 rounded-[6px] px-2 py-1 font-mono text-[13px] ${
                      switching
                        ? "bg-signal-dim font-medium text-signal opacity-100"
                        : active
                          ? "font-medium text-signal"
                          : "font-normal text-ink-2 hover:bg-well/70 hover:text-ink"
                    } ${isBusy && !switching ? "opacity-50" : ""}`}
                  >
                    {switching && <Loader2 className="h-3 w-3 animate-spin text-signal" />}
                    <span>{shortInputLabel(inp.portLabel)}</span>
                  </button>
                </Fragment>
              );
            })}
          </div>
        )}
      </div>

      {/* Mobile/Tablet Active Direct Inputs */}
      {visibleInputs.length > 0 && (
        <div
          className={`grid gap-2 lg:hidden ${
            visibleInputs.length <= 2 ? "grid-cols-2" : "grid-cols-2 sm:grid-cols-4"
          }`}
        >
          {visibleInputs.map((inp) => {
            const active = activeInputVal === inp.vcpValue;
            const switching = busyAction === `input:${inp.id}`;
            return (
              <button
                key={inp.id}
                type="button"
                disabled={isBusy}
                aria-busy={switching || undefined}
                onClick={() => onSwitchInput(inp)}
                className={`tactile inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[8px] px-2 font-mono text-[12.5px] ${
                  switching
                    ? "border border-signal bg-signal-dim font-medium text-signal opacity-100"
                    : active
                      ? "border border-signal bg-bay font-medium text-signal"
                      : "bg-well text-ink-2"
                } ${isBusy && !switching ? "opacity-50" : ""}`}
              >
                {switching && <Loader2 className="h-3.5 w-3.5 animate-spin text-signal" />}
                <span className="truncate">{shortInputLabel(inp.portLabel)}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Hairline Section Separator (Desktop) */}
      <div className="hidden h-px w-full bg-line lg:block" />

      {/* Desktop Hairline Bridges Ledger */}
      {showBridgesSection && (
      <section className="hidden flex-col gap-1 lg:flex" aria-labelledby="bridges-heading">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <h3 id="bridges-heading" className="text-[19px] font-medium leading-[1.4] text-ink">
              {t("bridges.title")}
            </h3>
            {pbpEnabled && (
              <span className="rounded-md bg-well px-2 py-0.5 font-mono text-[11px] text-ink-3">
                {splitAutoKvm ? t("mode.splitWithKvm") : t("mode.splitAudioOnly")}
              </span>
            )}
          </div>
          <AnimatePresence>
            {anyBridgeRunning && (
              <motion.button
                key="stop-all-btn"
                type="button"
                disabled={isBusy}
                aria-busy={stopAllBusy || undefined}
                onClick={onStopAllWorkflow}
                initial={{ opacity: 0, scale: 0.96 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.96 }}
                transition={{ duration: 0.16, ease: EASE_OUT }}
                className="tactile inline-flex items-center gap-1.5 text-[13px] font-medium text-fault hover:underline disabled:opacity-50"
              >
                {stopAllBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{t("bridges.stopAll")}</span>
              </motion.button>
            )}
          </AnimatePresence>
        </div>

        {/* Row 1: Cross-Screen KVM (Deskflow or Input Leap) */}
        {(kvmModuleEnabled || kvmRunning) && (
        <div className="flex items-center justify-between gap-3 border-b border-line py-2.5">
          <div className="flex min-w-0 items-center gap-3">
            <MousePointer2 className="h-[18px] w-[18px] shrink-0 text-ink" />
            <div className="min-w-0">
              <div className="truncate text-[15px] font-medium leading-[1.55] text-ink">
                {isInputLeap ? t("bridges.inputLeapTitle") : t("bridges.kvmTitle")}
              </div>
              <div className="truncate text-[13px] leading-[1.5] text-ink-3">
                {layout === "mac-left" ? t("bridges.kvmDescLeft") : t("bridges.kvmDescRight")}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <span
              className={`inline-flex items-center gap-2 text-[13px] font-medium ${
                kvmLoading
                  ? "text-signal"
                  : kvmRunning && kvmConnected
                    ? "text-lock"
                    : kvmRunning
                      ? "text-signal"
                      : "text-ink-3"
              }`}
            >
              {kvmLoading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-signal" />
              ) : (
                <span
                  className={`h-2 w-2 rounded-full ${
                    kvmRunning && kvmConnected
                      ? "status-pulse bg-lock"
                      : kvmRunning
                        ? "bg-signal"
                        : "bg-ink-4"
                  }`}
                />
              )}
              <span>{kvmStatusLabel}</span>
            </span>
            <BraunSwitch
              checked={kvmRunning}
              disabled={isBusy || kvmSyncing}
              loading={kvmLoading}
              onCheckedChange={onToggleDeskflow}
              ariaLabel={isInputLeap ? t("bridges.inputLeapTitle") : t("bridges.kvmTitle")}
            />
          </div>
        </div>
        )}

        {/* Row 2: Native OS Audio Output Picker OR 48 kHz PCM LAN Audio Bridge */}
        {(audioModuleEnabled || audioActive) && (
        isNativeAudioOnly && !audioActive ? (
          <div className="flex items-center justify-between gap-3 pt-2.5 pb-1">
            <div className="flex min-w-0 items-center gap-3">
              <Headphones className="h-[18px] w-[18px] shrink-0 text-ink" />
              <div className="min-w-0">
                <div className="truncate text-[15px] font-medium leading-[1.55] text-ink">
                  {t("bridges.nativeAudioTitle")}
                </div>
                <div className="truncate text-[13px] leading-[1.5] text-ink-3">
                  {t("bridges.nativeAudioDesc")}
                </div>
              </div>
            </div>
            <SelectField
              variant="inline"
              value={audio?.macDefaultOutput || audio?.outputDevice || "System Default"}
              onValueChange={(nextDev) => onSelectAudioOutput?.(nextDev)}
              options={
                nativeAudioOutputs.length > 0
                  ? nativeAudioOutputs
                  : [{ value: audio?.outputDevice || "System Default", label: audio?.outputDevice || "System Default" }]
              }
              ariaLabel={t("bridges.nativeAudioTitle")}
            />
          </div>
        ) : (
        <div className="flex items-center justify-between gap-3 pt-2.5 pb-1">
          <div className="flex min-w-0 items-center gap-3">
            <Headphones className="h-[18px] w-[18px] shrink-0 text-ink" />
            <div className="min-w-0">
              <div className="truncate text-[15px] font-medium leading-[1.55] text-ink">
                {t("bridges.audioTitle")}
              </div>
              <div className="truncate text-[13px] leading-[1.5] text-ink-3">
                {audio?.direction === "mac-to-win"
                  ? t("deck.audioBridgeOutput", { device: audio?.outputDevice ?? "Peer" })
                  : `${t("bridges.audioDesc")} ${audio?.outputDevice ?? "System Default"}`}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <span
              className={`inline-flex items-center gap-2 text-[13px] font-medium ${
                audioLoading
                  ? "text-signal"
                  : audioStreaming
                    ? "text-lock"
                    : audioActive
                      ? "text-signal"
                      : "text-ink-3"
              }`}
            >
              {audioLoading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-signal" />
              ) : (
                <span
                  className={`h-2 w-2 rounded-full ${
                    audioStreaming
                      ? "status-pulse bg-lock"
                      : audioActive
                        ? "bg-signal"
                        : "bg-ink-4"
                  }`}
                />
              )}
              <span>{audioStatusLabel}</span>
            </span>
            <BraunSwitch
              checked={audioActive}
              disabled={isBusy || audioSyncing}
              loading={audioLoading}
              onCheckedChange={onToggleAudio}
              ariaLabel={t("bridges.audioTitle")}
            />
          </div>
        </div>
        )
        )}

        {/* Explicit Manual Wake-on-LAN Row */}
        <AnimatePresence initial={false}>
          {peerConfigured && !windowsOnline && (
            <motion.div
              key="wol-row"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={COLLAPSE_TRANSITION}
              className="overflow-hidden"
            >
              <div className="mt-1 flex items-center justify-between gap-3 border-t border-line pt-3">
                <div className="flex min-w-0 items-center gap-3">
                  <Zap className="h-4 w-4 shrink-0 text-signal" />
                  <div className="min-w-0">
                    <div className="truncate text-[13px] font-medium text-ink">
                      {modes?.windows.label ?? "Peer Host"} · {t("system.peerSleeping")}
                    </div>
                    <div className="truncate text-[12px] text-ink-3">{t("bridges.wolPrompt")}</div>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={isBusy}
                  aria-busy={wakeBusy || undefined}
                  onClick={onWakeWindows}
                  className="tactile inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-[8px] border border-line bg-bay px-3 text-[13px] font-medium text-signal hover:border-signal disabled:opacity-50"
                >
                  {wakeBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>
                    {wakeBusy ? t("deck.sendingWol") : t("bridges.wolButton")}
                  </span>
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </section>
      )}

      {/* Mobile/Tablet Bridges Controls */}
      {(showBridgesSection || pbpEnabled) && (
      <div className="flex flex-col gap-3 lg:hidden">
        {showBridgesSection && (
        <div className="flex flex-col divide-y divide-line border-t border-b border-line">
          {(kvmModuleEnabled || kvmRunning) && (
          <div className="flex min-h-[54px] items-center justify-between gap-3 py-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <MousePointer2 className="h-4 w-4 shrink-0 text-ink" />
              <div className="min-w-0">
                <div className="truncate text-[13.5px] font-medium text-ink">
                  {isInputLeap ? t("bridges.inputLeapTitle") : t("bridges.kvmTitle")}
                </div>
                <div
                  className={`inline-flex items-center gap-1.5 text-[12px] font-medium ${
                    kvmLoading
                      ? "text-signal"
                      : kvmRunning && kvmConnected
                        ? "text-lock"
                        : kvmRunning
                          ? "text-signal"
                          : "text-ink-3"
                  }`}
                >
                  {kvmLoading && <Loader2 className="h-3 w-3 animate-spin text-signal" />}
                  <span>{kvmStatusLabel}</span>
                </div>
              </div>
            </div>
            <BraunSwitch
              checked={kvmRunning}
              disabled={isBusy || kvmSyncing}
              loading={kvmLoading}
              onCheckedChange={onToggleDeskflow}
              ariaLabel={isInputLeap ? t("bridges.inputLeapTitle") : t("bridges.kvmTitle")}
            />
          </div>
          )}

          {(audioModuleEnabled || audioActive) && (
          isNativeAudioOnly && !audioActive ? (
            <div className="flex min-h-[54px] items-center justify-between gap-3 py-2">
              <div className="flex min-w-0 items-center gap-2.5">
                <Headphones className="h-4 w-4 shrink-0 text-ink" />
                <div className="min-w-0">
                  <div className="truncate text-[13.5px] font-medium text-ink">
                    {t("bridges.nativeAudioTitle")}
                  </div>
                </div>
              </div>
              <SelectField
                variant="inline"
                value={audio?.macDefaultOutput || audio?.outputDevice || "System Default"}
                onValueChange={(nextDev) => onSelectAudioOutput?.(nextDev)}
                options={
                  nativeAudioOutputs.length > 0
                    ? nativeAudioOutputs
                    : [{ value: audio?.outputDevice || "System Default", label: audio?.outputDevice || "System Default" }]
                }
                ariaLabel={t("bridges.nativeAudioTitle")}
              />
            </div>
          ) : (
          <div className="flex min-h-[54px] items-center justify-between gap-3 py-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <Headphones className="h-4 w-4 shrink-0 text-ink" />
              <div className="min-w-0">
                <div className="truncate text-[13.5px] font-medium text-ink">
                  {t("bridges.audioTitle")}
                </div>
                <div
                  className={`inline-flex items-center gap-1.5 text-[12px] font-medium ${
                    audioLoading
                      ? "text-signal"
                      : audioStreaming
                        ? "text-lock"
                        : audioActive
                          ? "text-signal"
                          : "text-ink-3"
                  }`}
                >
                  {audioLoading && <Loader2 className="h-3 w-3 animate-spin text-signal" />}
                  <span>
                    {audioStreaming && audioDirShort
                      ? `${audioStatusLabel} · ${audioDirShort}`
                      : audioStatusLabel}
                  </span>
                </div>
              </div>
            </div>
            <BraunSwitch
              checked={audioActive}
              disabled={isBusy || audioSyncing}
              loading={audioLoading}
              onCheckedChange={onToggleAudio}
              ariaLabel={t("bridges.audioTitle")}
            />
          </div>
          )
          )}
        </div>
        )}

        {(pbpEnabled || anyBridgeRunning) && (
        <div className={`grid gap-2 ${pbpEnabled ? "grid-cols-2" : "grid-cols-1"}`}>
          {pbpEnabled && (
          <button
            type="button"
            disabled={isBusy}
            aria-busy={swapBusy || undefined}
            onClick={onSwapLayout}
            className="tactile inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[8px] bg-well px-3 text-[13px] font-medium text-ink-2 hover:text-ink disabled:opacity-50"
          >
            {swapBusy ? (
              <Loader2 className="h-4 w-4 animate-spin text-signal" />
            ) : (
              <RefreshCw className="h-4 w-4" />
            )}
            <span className="truncate">{t("mode.swapSides")}</span>
          </button>
          )}
          {showBridgesSection && (
          <button
            type="button"
            disabled={isBusy || !anyBridgeRunning}
            aria-busy={stopAllBusy || undefined}
            onClick={onStopAllWorkflow}
            className="tactile inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[8px] bg-well px-3 text-[13px] font-medium text-fault disabled:opacity-50"
          >
            {stopAllBusy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Square className="h-3.5 w-3.5" />
            )}
            <span className="truncate">{t("bridges.stopAll")}</span>
          </button>
          )}
        </div>
        )}
      </div>
      )}
    </div>
  );
}

/** Braun rectangular toggle switch (44x24 visual geometry inside a 44x44 touch hit target, radius 8px, 16x16 radius 4px knob) */
export function BraunSwitch({
  checked,
  disabled,
  loading = false,
  onCheckedChange,
  ariaLabel,
}: {
  checked: boolean;
  disabled?: boolean;
  loading?: boolean;
  onCheckedChange: () => void;
  ariaLabel: string;
}) {
  return (
    <Switch.Root
      checked={checked}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      onCheckedChange={() => onCheckedChange()}
      aria-label={ariaLabel}
      className="group relative -my-2.5 inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center focus:outline-none disabled:cursor-not-allowed"
    >
      <span
        className={`relative inline-flex h-6 w-11 items-center rounded-[8px] bg-well transition-colors duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] group-focus-visible:ring-2 group-focus-visible:ring-signal/60 group-data-[state=checked]:bg-(--switch-on) ${
          loading ? "ring-2 ring-signal/65" : "group-disabled:opacity-55"
        }`}
      >
        <Switch.Thumb
          className={`flex h-4 w-4 translate-x-1 items-center justify-center rounded-[4px] transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] data-[state=checked]:translate-x-6 ${
            loading
              ? "bg-bay ring-1 ring-signal/60"
              : "bg-ink-3 data-[state=checked]:bg-ink-inverse"
          }`}
        >
          {loading && <Loader2 className="h-3 w-3 animate-spin text-signal" />}
        </Switch.Thumb>
      </span>
    </Switch.Root>
  );
}
