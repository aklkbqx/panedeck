import {
  ArrowLeftRight,
  Headphones,
  Loader2,
  MousePointer2,
  Power,
  PowerOff,
} from "lucide-react";
import { useI18n } from "../../i18n";
import type { CursorLockMode, CursorTargetScreen, ModeSyncState, MonitorStatePayload } from "../../lib/api";
import { KvmFocusControlBar } from "../deck/KvmFocusControlBar";
import { buildSelectableAudioOutputs } from "../stage/stage-helpers";
import { ActionButton } from "../ui/Button";
import { SelectField } from "../ui/SelectField";

export { buildSelectableAudioOutputs };

export function KvmBridgeCard({
  state,
  busyAction,
  syncState,
  onToggleDeskflow,
  onWakeWindows,
  onSwapLayout,
  onSetCursorLock,
}: {
  state: MonitorStatePayload | null;
  busyAction: string | null;
  syncState?: ModeSyncState | null;
  onToggleDeskflow: () => void;
  onWakeWindows: () => void;
  onSwapLayout?: () => void;
  onSetCursorLock?: (mode: CursorLockMode, target?: CursorTargetScreen) => void;
}) {
  const { t } = useI18n();
  const isBusy = busyAction !== null;
  const kvm = state?.kvm;
  const kvmBusy = busyAction === "kvm:toggle" || busyAction === "workflow:stop-all";
  const kvmSyncing = Boolean(syncState?.active && syncState.targets.kvm);
  const wakeBusy = busyAction === "win:wake" || Boolean(busyAction?.startsWith("wake:"));
  const swapBusy = busyAction === "kvm:swap";
  const isInputLeap = state?.config.modules?.kvmProvider === "input-leap";

  return (
    <section className="flex flex-col gap-3 rounded-[14px] bg-well/85 p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="inline-flex min-w-0 items-center gap-2">
          <MousePointer2 className="h-4 w-4 shrink-0 text-signal" />
          <h2 className="truncate text-[15px] font-medium text-ink">
            {isInputLeap ? t("bridges.inputLeapTitle") : t("bridges.kvmTitle")}
          </h2>
        </div>
        <span
          className={`inline-flex shrink-0 items-center gap-1.5 font-mono text-xs font-medium ${
            kvmSyncing
              ? "text-signal"
              : kvm?.serverRunning && kvm?.windowsClientConnected
                ? "text-lock"
                : kvm?.serverRunning
                  ? "text-signal"
                  : "text-ink-3"
          }`}
        >
          {kvmSyncing && <Loader2 className="h-3 w-3 animate-spin text-signal" />}
          <span>
            {kvmSyncing
              ? t("bridges.syncing")
              : kvm?.serverRunning && kvm?.windowsClientConnected
                ? t("bridges.connected")
                : kvm?.serverRunning
                  ? t("bridges.waiting")
                  : t("bridges.stopped")}
          </span>
        </span>
      </div>

      <div className="grid grid-cols-2 gap-3 rounded-[10px] bg-chassis/65 p-3 text-xs">
        <div className="min-w-0">
          <div className="text-[11px] text-ink-3">{t("kvmLab.peerHost")}</div>
          <div className="mt-0.5 truncate font-mono font-medium text-ink tabular-nums">
            {kvm?.windowsHost || t("kvmLab.notConfigured")}
          </div>
        </div>
        <div className="min-w-0">
          <div className="text-[11px] text-ink-3">{t("kvmLab.tlsPort")}</div>
          <div className="mt-0.5 font-mono font-medium text-ink-2 tabular-nums">
            :{kvm?.deskflowPort ?? 24800}
          </div>
        </div>
        <div className="min-w-0">
          <div className="text-[11px] text-ink-3">{t("kvmLab.layout")}</div>
          <div className="mt-0.5 font-mono font-medium text-ink-2">
            {kvm?.layout ?? "mac-left"}
          </div>
        </div>
        <div className="min-w-0">
          <div className="text-[11px] text-ink-3">{t("kvmLab.peerStatus")}</div>
          <div
            className={`mt-0.5 font-mono font-medium ${
              kvm?.windowsReachable ? "text-lock" : "text-ink-3"
            }`}
          >
            {kvm?.windowsReachable ? t("kvmLab.online") : t("kvmLab.offline")}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <ActionButton
          variant="bay"
          size="md"
          disabled={isBusy}
          loading={kvmBusy}
          onClick={onToggleDeskflow}
          className="min-w-[120px] flex-1 px-3 text-[13px]"
        >
          <span>
            {kvmBusy
              ? kvm?.serverRunning
                ? t("kvmLab.stopping")
                : t("kvmLab.starting")
              : kvm?.serverRunning
                ? t("kvmLab.stopKvm")
                : t("kvmLab.startKvm")}
          </span>
        </ActionButton>
        {onSwapLayout && state?.config.modules?.pbp !== false && state?.activeMode === "split" && (
          <ActionButton
            variant="bay"
            size="md"
            disabled={isBusy}
            loading={swapBusy}
            onClick={onSwapLayout}
            className="px-3 text-[13px] text-ink-2 hover:text-ink"
          >
            {!swapBusy && <ArrowLeftRight className="h-3.5 w-3.5" />}
            <span>{t("mode.swapSides")}</span>
          </ActionButton>
        )}
        <ActionButton
          variant="bay"
          size="md"
          disabled={isBusy}
          loading={wakeBusy}
          onClick={onWakeWindows}
          className="px-3 text-[13px]"
        >
          {!wakeBusy && <Power className="h-3.5 w-3.5 text-signal" />}
          <span>{wakeBusy ? t("kvmLab.sending") : t("bridges.wolButton")}</span>
        </ActionButton>
      </div>

      {kvm?.serverRunning && onSetCursorLock && (
        <KvmFocusControlBar
          macLabel={state?.config.modes.mac.label ?? "Mac"}
          winLabel={state?.config.modes.windows.label ?? "Windows"}
          macScreenName={state?.config.split?.macScreenName ?? "mac"}
          windowsScreenName={state?.config.split?.windowsScreenName ?? "windows"}
          layout={kvm.layout ?? "mac-left"}
          connected={Boolean(kvm.windowsClientConnected)}
          disabled={isBusy || kvmSyncing}
          lockBusy={busyAction === "kvm:lock"}
          gameLock={kvm.gameLock}
          onSetCursorLock={onSetCursorLock}
        />
      )}
    </section>
  );
}

export function AudioBridgeCard({
  state,
  busyAction,
  syncState,
  onToggleAudio,
  onSelectAudioOutput,
  onStopAllWorkflow,
}: {
  state: MonitorStatePayload | null;
  busyAction: string | null;
  syncState?: ModeSyncState | null;
  onToggleAudio: () => void;
  onSelectAudioOutput?: (deviceName: string) => void;
  onStopAllWorkflow: () => void;
}) {
  const { t } = useI18n();
  const isBusy = busyAction !== null;
  const kvm = state?.kvm;
  const audio = state?.audio;
  const audioBusy = busyAction === "audio:toggle" || busyAction === "workflow:stop-all";
  const audioSyncing = Boolean(syncState?.active && syncState.targets.audio);
  const stopAllBusy = busyAction === "workflow:stop-all";
  const { selectedOutput, options: outputOptions } = buildSelectableAudioOutputs(state);

  return (
    <section className="flex flex-col gap-3 rounded-[14px] bg-well/85 p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="inline-flex min-w-0 items-center gap-2">
          <Headphones className="h-4 w-4 shrink-0 text-lock" />
          <h2 className="truncate text-[15px] font-medium text-ink">{t("bridges.audioTitle")}</h2>
        </div>
        <span
          className={`inline-flex shrink-0 items-center gap-1.5 font-mono text-xs font-medium ${
            audioSyncing
              ? "text-signal"
              : audio?.state === "streaming"
                ? "text-lock"
                : audio?.active
                  ? "text-signal"
                  : "text-ink-3"
          }`}
        >
          {audioSyncing && <Loader2 className="h-3 w-3 animate-spin text-signal" />}
          <span>
            {audioSyncing
              ? t("bridges.syncing")
              : audio?.state === "streaming"
                ? t("bridges.streaming")
                : audio?.active
                  ? t("bridges.waiting")
                  : t("bridges.stopped")}
          </span>
        </span>
      </div>

      <div className="grid grid-cols-2 gap-3 rounded-[10px] bg-chassis/65 p-3 text-xs">
        <div className="min-w-0">
          <div className="text-[11px] text-ink-3">{t("kvmLab.outputDevice")}</div>
          <div className="mt-0.5 truncate font-mono font-medium text-ink">
            {audio?.outputDevice ?? "System Default"}
            {audio?.direction === "mac-to-win"
              ? " (Mac → Win)"
              : audio?.direction === "win-to-mac"
                ? " (Win → Mac)"
                : ""}
          </div>
        </div>
        <div className="min-w-0">
          <div className="text-[11px] text-ink-3">
            {t("kvmLab.formatPort")} :{audio?.serverPort ?? 10999}
          </div>
          <div className="mt-0.5 font-mono font-medium text-ink-2 tabular-nums">
            48 kHz · {audio?.codecLabel ?? "PCM 32-bit"}
          </div>
        </div>
        <div className="min-w-0">
          <div className="text-[11px] text-ink-3">{t("kvmLab.hostReceiver")}</div>
          <div
            className={`mt-0.5 font-mono font-medium ${
              audio?.macReceiverRunning && audio?.aooServerRunning ? "text-lock" : "text-ink-3"
            }`}
          >
            {audio?.macReceiverRunning && audio?.aooServerRunning
              ? t("kvmLab.active")
              : t("kvmLab.released")}
          </div>
        </div>
        <div className="min-w-0">
          <div className="text-[11px] text-ink-3">{t("kvmLab.peerSender")}</div>
          <div
            className={`mt-0.5 font-mono font-medium ${
              audio?.windowsPeerConnected ? "text-lock" : "text-ink-3"
            }`}
          >
            {audio?.windowsPeerConnected ? t("bridges.streaming") : t("bridges.stopped")}
          </div>
        </div>
      </div>

      {onSelectAudioOutput && outputOptions.length > 0 && (
        <SelectField
          label={t("bridges.nativeAudioTitle")}
          value={selectedOutput}
          onValueChange={onSelectAudioOutput}
          options={outputOptions}
          disabled={isBusy}
          loading={busyAction === "audio:output"}
        />
      )}

      <div className="grid grid-cols-2 gap-2">
        <ActionButton
          variant="bay"
          size="md"
          disabled={isBusy}
          loading={audioBusy}
          onClick={onToggleAudio}
          className="w-full px-3 text-[13px]"
        >
          <span>
            {audioBusy
              ? audio?.active
                ? t("kvmLab.stopping")
                : t("kvmLab.starting")
              : audio?.active
                ? t("kvmLab.stopAudio")
                : t("kvmLab.startAudio")}
          </span>
        </ActionButton>
        <ActionButton
          variant="fault-soft"
          size="md"
          disabled={isBusy || (!kvm?.serverRunning && !audio?.active)}
          loading={stopAllBusy}
          onClick={onStopAllWorkflow}
          className="w-full px-3 text-[13px]"
        >
          {!stopAllBusy && <PowerOff className="h-3.5 w-3.5" />}
          <span>{stopAllBusy ? t("kvmLab.stopping") : t("bridges.stopAll")}</span>
        </ActionButton>
      </div>
    </section>
  );
}
