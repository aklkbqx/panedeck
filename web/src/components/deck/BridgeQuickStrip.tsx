import { ChevronRight, Headphones, Loader2, Lock, MousePointer2, Square, Unlock } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useI18n } from "../../i18n";
import type {
  CursorLockMode,
  KvmGameLockStatus,
  ModeSyncState,
  MonitorStatePayload,
} from "../../lib/api";
import { EASE_OUT } from "../../lib/motion";
import { useConsoleNav } from "../../state";
import { ActionButton } from "../ui/Button";
import { SelectField } from "../ui/SelectField";
import { ToggleSwitch } from "../ui/ToggleSwitch";
import { HintTooltip } from "../ui/Tooltip";
import { buildSelectableAudioOutputs } from "../views/KvmAudioBridgeCards";

interface BridgeQuickStripProps {
  state: MonitorStatePayload | null;
  busyAction: string | null;
  syncState: ModeSyncState | null;
  onToggleDeskflow: () => void;
  onSetCursorLock?: (mode: CursorLockMode) => void;
  onToggleAudio: () => void;
  onSelectAudioOutput: (deviceName: string) => void;
  onStopAllWorkflow: () => void;
}

function KvmQuickRow({
  title,
  statusLabel,
  layoutLabel,
  running,
  connected,
  loading,
  disabled,
  lockBusy,
  gameLock,
  onToggle,
  onSetCursorLock,
}: {
  title: string;
  statusLabel: string;
  layoutLabel: string;
  running: boolean;
  connected: boolean;
  loading: boolean;
  disabled: boolean;
  lockBusy: boolean;
  gameLock?: KvmGameLockStatus;
  onToggle: () => void;
  onSetCursorLock?: (mode: CursorLockMode) => void;
}) {
  const { t } = useI18n();
  const statusTone = loading
    ? "text-signal"
    : running && connected
      ? "text-lock"
      : running
        ? "text-signal"
        : "text-ink-3";

  const dotClass =
    running && connected
      ? "status-pulse bg-lock"
      : running
        ? "bg-signal"
        : "bg-ink-4";

  const isLocked = Boolean(gameLock?.locked);
  const manualMode = gameLock?.manualOverride ?? null;
  const lockLabel = isLocked
    ? gameLock?.processName
      ? t("bridges.gameLockLockedProc", { proc: gameLock.processName })
      : t("bridges.gameLockLocked")
    : manualMode === "off"
      ? t("bridges.gameLockUnlocked")
      : gameLock?.enabled === false
        ? t("bridges.gameLockOff")
        : t("bridges.gameLockAuto");

  return (
    <div className="flex min-h-[56px] items-center justify-between gap-2.5 rounded-[12px] bg-well/80 px-3.5 py-2.5">
      <div className="flex min-w-0 items-center gap-2.5">
        <MousePointer2 className="h-4 w-4 shrink-0 text-ink-2" />
        <div className="min-w-0">
          <div className="truncate text-[13px] font-medium text-ink">{title}</div>
          <div className="flex items-center gap-1.5 truncate text-[11.5px]">
            {loading ? (
              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-signal" />
            ) : (
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
            )}
            <span className={`truncate font-medium ${statusTone}`}>{statusLabel}</span>
            <span className="hidden truncate text-ink-4 xl:inline">· {layoutLabel}</span>
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {running && onSetCursorLock && (
          <div className="flex items-center gap-1">
            <HintTooltip content={t("bridges.gameLockTooltip")}>
              <ActionButton
                variant={isLocked ? "signal-soft" : "bay"}
                size="xs"
                disabled={disabled || lockBusy}
                loading={lockBusy}
                onClick={() => onSetCursorLock(isLocked ? "off" : "on")}
                aria-pressed={isLocked}
                className="h-7 min-h-[28px] max-w-[140px] gap-1 rounded-[7px] px-2 text-[11px]"
              >
                {!lockBusy &&
                  (isLocked ? (
                    <Lock className="h-3 w-3 shrink-0 text-signal" />
                  ) : (
                    <Unlock className="h-3 w-3 shrink-0 text-ink-3" />
                  ))}
                <span className="truncate">{lockLabel}</span>
              </ActionButton>
            </HintTooltip>
            {manualMode !== null && (
              <HintTooltip content={t("bridges.gameLockReturnAutoHint")}>
                <ActionButton
                  variant="ghost"
                  size="xs"
                  disabled={disabled || lockBusy}
                  onClick={() => onSetCursorLock("auto")}
                  className="h-7 min-h-[28px] rounded-[7px] px-1.5 text-[11px] text-ink-3 hover:text-ink"
                >
                  <span>Auto</span>
                </ActionButton>
              </HintTooltip>
            )}
          </div>
        )}

        <ToggleSwitch
          variant="braun"
          tone={running && connected ? "lock" : "signal"}
          checked={running}
          disabled={disabled}
          loading={loading}
          onCheckedChange={onToggle}
          ariaLabel={title}
        />
      </div>
    </div>
  );
}

function AudioQuickRow({
  state,
  statusLabel,
  audioDirShort,
  isNativeAudioOnly,
  audioActive,
  audioStreaming,
  loading,
  disabled,
  onToggleAudio,
  onSelectAudioOutput,
}: {
  state: MonitorStatePayload | null;
  statusLabel: string;
  audioDirShort: string | null;
  isNativeAudioOnly: boolean;
  audioActive: boolean;
  audioStreaming: boolean;
  loading: boolean;
  disabled: boolean;
  onToggleAudio: () => void;
  onSelectAudioOutput: (deviceName: string) => void;
}) {
  const { t } = useI18n();
  const audio = state?.audio;

  if (isNativeAudioOnly && !audioActive) {
    const { selectedOutput, options: outputs } = buildSelectableAudioOutputs(state);
    return (
      <div className="flex min-h-[56px] items-center justify-between gap-3 rounded-[12px] bg-well/80 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <Headphones className="h-4 w-4 shrink-0 text-ink-2" />
          <div className="min-w-0">
            <div className="truncate text-[13px] font-medium text-ink">
              {t("bridges.nativeAudioTitle")}
            </div>
            <div className="truncate text-[11.5px] text-ink-3">
              {t("bridges.nativeAudioDesc")}
            </div>
          </div>
        </div>
        <SelectField
          variant="inline"
          value={selectedOutput}
          onValueChange={onSelectAudioOutput}
          options={outputs.length > 0 ? outputs : [{ value: selectedOutput, label: selectedOutput }]}
          ariaLabel={t("bridges.nativeAudioTitle")}
        />
      </div>
    );
  }

  const statusTone = loading
    ? "text-signal"
    : audioStreaming
      ? "text-lock"
      : audioActive
        ? "text-signal"
        : "text-ink-3";

  const dotClass = audioStreaming
    ? "status-pulse bg-lock"
    : audioActive
      ? "bg-signal"
      : "bg-ink-4";

  return (
    <div className="flex min-h-[56px] items-center justify-between gap-3 rounded-[12px] bg-well/80 px-3.5 py-2.5">
      <div className="flex min-w-0 items-center gap-2.5">
        <Headphones className="h-4 w-4 shrink-0 text-ink-2" />
        <div className="min-w-0">
          <div className="truncate text-[13px] font-medium text-ink">
            {t("bridges.audioTitle")}
          </div>
          <div className="flex items-center gap-1.5 truncate text-[11.5px]">
            {loading ? (
              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-signal" />
            ) : (
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
            )}
            <span className={`truncate font-medium ${statusTone}`}>
              {audioStreaming && audioDirShort
                ? `${statusLabel} · ${audioDirShort}`
                : statusLabel}
            </span>
          </div>
        </div>
      </div>

      <ToggleSwitch
        variant="braun"
        tone={audioStreaming ? "lock" : "signal"}
        checked={audioActive}
        disabled={disabled}
        loading={loading}
        onCheckedChange={onToggleAudio}
        ariaLabel={t("bridges.audioTitle")}
      />
    </div>
  );
}

/**
 * Single responsive bridge control strip shared across ALL viewports (zero desktop/mobile JSX duplication):
 * - Cross-screen KVM (Deskflow / Input Leap) toggle + live status
 * - 48 kHz PCM Audio bridge toggle OR Native OS output picker
 * - Stop All action when any bridge is running + direct link to full Bridges & USB view
 */
export function BridgeQuickStrip({
  state,
  busyAction,
  syncState,
  onToggleDeskflow,
  onSetCursorLock,
  onToggleAudio,
  onSelectAudioOutput,
  onStopAllWorkflow,
}: BridgeQuickStripProps) {
  const { t } = useI18n();
  const { setActiveView } = useConsoleNav();

  const isBusy = busyAction !== null;
  const modules = state?.config.modules;
  const layout = state?.config.split?.layout ?? "mac-left";

  const kvmRunning = Boolean(state?.kvm?.serverRunning);
  const kvmConnected = Boolean(state?.kvm?.windowsClientConnected);
  const audioActive = Boolean(state?.audio?.active);
  const audioStreaming = state?.audio?.state === "streaming";
  const anyBridgeRunning = kvmRunning || audioActive;

  const showKvm =
    (modules?.kvm !== false &&
      modules?.kvmProvider !== "hardware-usb" &&
      modules?.kvmProvider !== "none") ||
    kvmRunning;
  const showAudio =
    (modules?.audio !== false && modules?.audioProvider !== "none") || audioActive;
  if (!showKvm && !showAudio) return null;

  const kvmBusy = busyAction === "kvm:toggle" || busyAction === "workflow:stop-all";
  const kvmLockBusy = busyAction === "kvm:lock";
  const audioBusy = busyAction === "audio:toggle" || busyAction === "workflow:stop-all";
  const kvmSyncing = Boolean(syncState?.active && syncState.targets.kvm);
  const audioSyncing = Boolean(syncState?.active && syncState.targets.audio);
  const stopAllBusy = busyAction === "workflow:stop-all";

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

  const audioDirShort =
    state?.audio?.direction === "mac-to-win"
      ? "Mac → Win"
      : state?.audio?.direction === "win-to-mac"
        ? "Win → Mac"
        : null;

  return (
    <section
      aria-labelledby="bridges-quick-heading"
      className="flex flex-col gap-2.5 pt-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3
          id="bridges-quick-heading"
          className="min-w-0 truncate text-[14px] font-medium tracking-tight text-ink sm:text-[15px]"
        >
          {t("bridges.title")}
        </h3>

        <div className="flex items-center gap-1.5">
          <AnimatePresence>
            {anyBridgeRunning && (
              <motion.div
                key="bridge-stop-all"
                initial={{ opacity: 0, scale: 0.96 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.96 }}
                transition={{ duration: 0.16, ease: EASE_OUT }}
              >
                <ActionButton
                  variant="fault-soft"
                  size="xs"
                  disabled={isBusy}
                  loading={stopAllBusy}
                  onClick={onStopAllWorkflow}
                  className="h-8 min-h-[32px] rounded-[7px] px-2.5 text-[12px]"
                >
                  {!stopAllBusy && <Square className="h-3 w-3" />}
                  <span>{t("bridges.stopAll")}</span>
                </ActionButton>
              </motion.div>
            )}
          </AnimatePresence>

          <ActionButton
            variant="ghost"
            size="xs"
            onClick={() => setActiveView("bridges")}
            aria-label={`USB · LAN — ${t("bridges.title")}`}
            className="group h-8 min-h-[32px] gap-1 rounded-[7px] px-2 text-[12px] text-ink-3 hover:text-ink"
          >
            <span className="font-mono text-[11px]">USB · LAN</span>
            <ChevronRight className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5" />
          </ActionButton>
        </div>
      </div>

      <div className={`grid grid-cols-1 gap-2 ${showKvm && showAudio ? "md:grid-cols-2" : ""}`}>
        {showKvm && (
          <KvmQuickRow
            title={
              modules?.kvmProvider === "input-leap"
                ? t("bridges.inputLeapTitle")
                : t("bridges.kvmTitle")
            }
            statusLabel={kvmStatusLabel}
            layoutLabel={layout === "mac-left" ? "Mac → Win" : "Win → Mac"}
            running={kvmRunning}
            connected={kvmConnected}
            loading={kvmBusy || kvmSyncing}
            disabled={isBusy || kvmSyncing}
            lockBusy={kvmLockBusy}
            gameLock={state?.kvm?.gameLock}
            onToggle={onToggleDeskflow}
            onSetCursorLock={onSetCursorLock}
          />
        )}

        {showAudio && (
          <AudioQuickRow
            state={state}
            statusLabel={audioStatusLabel}
            audioDirShort={audioDirShort}
            isNativeAudioOnly={modules?.audioProvider === "native-os"}
            audioActive={audioActive}
            audioStreaming={audioStreaming}
            loading={audioBusy || audioSyncing}
            disabled={isBusy || audioSyncing}
            onToggleAudio={onToggleAudio}
            onSelectAudioOutput={onSelectAudioOutput}
          />
        )}
      </div>
    </section>
  );
}
