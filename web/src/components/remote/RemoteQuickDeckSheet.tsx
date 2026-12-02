import {
  ArrowLeftRight,
  Camera,
  Headphones,
  LayoutGrid,
  LogOut,
  Monitor,
  Moon,
  MousePointer2,
  PowerOff,
  Search,
  Sun,
  Volume2,
} from "lucide-react";
import { useRef } from "react";
import { useConsoleActions } from "../../hooks/useConsoleActions";
import { useI18n } from "../../i18n";
import type { PresetEntry } from "../../lib/api";
import { HID_KEY } from "../../lib/remote/remote-input-encoder";
import { useConfirm, useConsoleTelemetry, useVcpValue } from "../../state";
import { useConsoleRemote } from "../../state/ConsoleRemoteContext";
import { PrecisionFader } from "../PrecisionFader";
import { ActionButton } from "../ui/Button";
import { ModalBody, ModalHeader, ModalShell } from "../ui/ModalShell";
import { StatusChip } from "../ui/StatusChip";
import { ToggleSwitch } from "../ui/ToggleSwitch";

interface RemoteQuickDeckSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function isStandbyPreset(preset: PresetEntry): boolean {
  return preset.actions.some(
    (action) => action.vcp.trim().toLowerCase() === "0xd6" && Number(action.value) >= 2
  );
}

function QuickDeckMacrosSection({
  hostOs,
  liveBrightness,
  standbyPreset,
  isBusy,
  onSendCombo,
  onSetBrightness,
  onRunStandbyPreset,
  onLeaveDesk,
}: {
  hostOs: string;
  liveBrightness: number;
  standbyPreset?: PresetEntry;
  isBusy: boolean;
  onSendCombo: (codes: number[]) => void;
  onSetBrightness: (val: number) => void;
  onRunStandbyPreset: (preset: PresetEntry) => void;
  onLeaveDesk: () => void;
}) {
  const { t } = useI18n();
  const savedBrightnessRef = useRef(70);
  const isMac = hostOs === "macos";
  const isDimmed = liveBrightness <= 5;

  const handleToggleDim = () => {
    if (isDimmed) {
      onSetBrightness(Math.max(20, savedBrightnessRef.current));
    } else {
      savedBrightnessRef.current = liveBrightness > 5 ? liveBrightness : 70;
      onSetBrightness(0);
    }
  };

  return (
    <section className="flex flex-col gap-2">
      <span className="text-[12px] font-semibold text-ink-2">{t("remote.macrosTitle")}</span>
      <div className="grid grid-cols-2 gap-2">
        <ActionButton
          variant="bay"
          size="sm"
          className="min-h-[40px] justify-start"
          onClick={() =>
            onSendCombo(
              isMac ? [HID_KEY.META_LEFT, HID_KEY.SPACE] : [HID_KEY.META_LEFT, HID_KEY.D]
            )
          }
        >
          {isMac ? <Search className="h-3.5 w-3.5 text-signal" /> : <LayoutGrid className="h-3.5 w-3.5 text-signal" />}
          <span className="truncate">{isMac ? t("remote.macroSpotlight") : t("remote.macroDesktop")}</span>
        </ActionButton>

        <ActionButton
          variant="bay"
          size="sm"
          className="min-h-[40px] justify-start"
          onClick={() =>
            onSendCombo(
              isMac
                ? [HID_KEY.META_LEFT, HID_KEY.SHIFT_LEFT, HID_KEY.DIGIT4]
                : [HID_KEY.META_LEFT, HID_KEY.SHIFT_LEFT, HID_KEY.S]
            )
          }
        >
          <Camera className="h-3.5 w-3.5 text-ink-2" />
          <span className="truncate">{t("remote.macroScreenshot")}</span>
        </ActionButton>

        <ActionButton
          variant={isDimmed ? "signal-soft" : "bay"}
          size="sm"
          className="min-h-[40px] justify-start"
          onClick={handleToggleDim}
        >
          {isDimmed ? <Sun className="h-3.5 w-3.5 text-signal" /> : <Moon className="h-3.5 w-3.5 text-ink-2" />}
          <span className="truncate">
            {isDimmed ? t("remote.macroRestoreDisplay") : t("remote.macroDimDisplay")}
          </span>
        </ActionButton>

        <ActionButton
          variant="fault-soft"
          size="sm"
          className="min-h-[40px] justify-start"
          onClick={onLeaveDesk}
        >
          <LogOut className="h-3.5 w-3.5" />
          <span className="truncate">{t("remote.macroLeaveDesk")}</span>
        </ActionButton>

        {standbyPreset && (
          <ActionButton
            variant="bay"
            size="sm"
            disabled={isBusy}
            className="col-span-2 min-h-[40px] justify-start"
            onClick={() => onRunStandbyPreset(standbyPreset)}
          >
            <PowerOff className="h-3.5 w-3.5 text-signal" />
            <span className="truncate">{standbyPreset.name}</span>
          </ActionButton>
        )}
      </div>
    </section>
  );
}

/**
 * In-session PaneDeck Hardware Switcher sheet:
 * Display modes, KVM/Audio bridges, one-tap macros, DDC faders, and host switching.
 */
export function RemoteQuickDeckSheet({ open, onOpenChange }: RemoteQuickDeckSheetProps) {
  const { t } = useI18n();
  const requestConfirm = useConfirm();
  const { state, busyAction } = useConsoleTelemetry();
  const liveBrightness = useVcpValue("0x10", 70);
  const liveVolume = useVcpValue("0x62", 50);
  const actions = useConsoleActions();
  const remote = useConsoleRemote();

  const activeMode = state?.activeMode ?? null;
  const pbpEnabled = state?.config.modules?.pbp !== false;
  const kvmRunning = Boolean(state?.kvm?.serverRunning);
  const audioActive = Boolean(state?.audio?.active);
  const hosts = state?.config.hosts ?? [];
  const standbyPreset = (state?.config.presets ?? []).find(isStandbyPreset);
  const isBusy = busyAction !== null;

  const handleLeaveDesk = async () => {
    const ok = await requestConfirm({
      tone: "warning",
      title: t("confirm.remoteLeaveDeskTitle"),
      description: t("confirm.remoteLeaveDeskDesc"),
      targetLabel: remote.activeHost?.label ?? remote.activeHostId ?? undefined,
      confirmLabel: t("confirm.remoteLeaveDeskBtn"),
    });
    if (!ok) return;
    onOpenChange(false);
    void actions.handleStopAllWorkflow();
    void remote.disconnect({ lockHost: true });
  };

  const handleRunStandbyPreset = async (preset: PresetEntry) => {
    const ok = await requestConfirm({
      tone: "warning",
      title: t("confirm.standbyPresetTitle"),
      description: t("confirm.standbyPresetDesc"),
      targetLabel: preset.name,
      detail: "VCP 0xD6 · DPMS Standby",
      confirmLabel: t("confirm.standbyPresetBtn"),
    });
    if (ok) void actions.handleRunPreset(preset);
  };

  return (
    <ModalShell
      open={open}
      onOpenChange={onOpenChange}
      maxWidthClass="w-[min(480px,calc(100vw-20px))]"
      zIndexClass="z-[100020]"
    >
      <ModalHeader
        leading={
          <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-signal-dim text-signal">
            <Monitor className="h-4 w-4" />
          </span>
        }
        title={t("remote.quickDeckTitle")}
        description={t("remote.quickDeckSubtitle")}
        onClose={() => onOpenChange(false)}
      />

      <ModalBody className="flex flex-col gap-4">
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-semibold text-ink-2">{t("remote.displayModes")}</span>
            {pbpEnabled && (
              <ActionButton
                variant="ghost"
                size="xs"
                disabled={isBusy}
                loading={busyAction === "kvm:swap"}
                onClick={() => void actions.handleSwapLayout()}
              >
                {busyAction !== "kvm:swap" && <ArrowLeftRight className="h-3.5 w-3.5" />}
                <span>{t("mode.swapSides")}</span>
              </ActionButton>
            )}
          </div>
          <div className={`grid gap-1.5 rounded-[12px] bg-well p-1.5 ${pbpEnabled ? "grid-cols-3" : "grid-cols-2"}`}>
            <ActionButton
              variant={activeMode === "mac" ? "signal-soft" : "bay"}
              size="sm"
              disabled={isBusy}
              loading={busyAction === "mode:mac"}
              onClick={() => void actions.handleActivateMode("mac")}
            >
              <span className="truncate">{state?.config.modes.mac.label || "Primary"}</span>
            </ActionButton>
            {pbpEnabled && (
              <ActionButton
                variant={activeMode === "split" ? "signal-soft" : "bay"}
                size="sm"
                disabled={isBusy}
                loading={busyAction === "mode:split"}
                onClick={() => void actions.handleActivateMode("split")}
              >
                <span className="truncate">Split 50:50</span>
              </ActionButton>
            )}
            <ActionButton
              variant={activeMode === "windows" ? "signal-soft" : "bay"}
              size="sm"
              disabled={isBusy}
              loading={busyAction === "mode:windows"}
              onClick={() => void actions.handleActivateMode("windows")}
            >
              <span className="truncate">{state?.config.modes.windows.label || "Peer"}</span>
            </ActionButton>
          </div>
        </section>

        <QuickDeckMacrosSection
          hostOs={remote.activeHost?.os ?? "windows"}
          liveBrightness={liveBrightness}
          standbyPreset={standbyPreset}
          isBusy={isBusy}
          onSendCombo={(codes) => {
            remote.sendCombo(codes);
            onOpenChange(false);
          }}
          onSetBrightness={(val) => actions.handleSliderChange("0x10", val)}
          onRunStandbyPreset={(preset) => void handleRunStandbyPreset(preset)}
          onLeaveDesk={() => void handleLeaveDesk()}
        />

        <section className="flex flex-col gap-2">
          <span className="text-[12px] font-semibold text-ink-2">{t("remote.bridgesLabel")}</span>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="flex items-center justify-between gap-2 rounded-[12px] bg-well px-3 py-2.5">
              <span className="inline-flex min-w-0 items-center gap-2 text-[12.5px] font-medium text-ink">
                <MousePointer2 className="h-3.5 w-3.5 shrink-0 text-signal" />
                <span className="truncate">{t("bridges.kvmTitle")}</span>
              </span>
              <ToggleSwitch
                variant="braun"
                checked={kvmRunning}
                disabled={isBusy}
                loading={busyAction === "kvm:toggle"}
                onCheckedChange={() => void actions.handleToggleDeskflow()}
                ariaLabel={t("bridges.kvmTitle")}
              />
            </div>

            <div className="flex items-center justify-between gap-2 rounded-[12px] bg-well px-3 py-2.5">
              <span className="inline-flex min-w-0 items-center gap-2 text-[12.5px] font-medium text-ink">
                <Headphones className="h-3.5 w-3.5 shrink-0 text-lock" />
                <span className="truncate">{t("bridges.audioTitle")}</span>
              </span>
              <ToggleSwitch
                variant="braun"
                checked={audioActive}
                disabled={isBusy}
                loading={busyAction === "audio:toggle"}
                onCheckedChange={() => void actions.handleToggleAudio()}
                ariaLabel={t("bridges.audioTitle")}
              />
            </div>
          </div>
        </section>

        <section className="flex flex-col gap-3 rounded-[12px] bg-well p-3.5">
          <span className="text-[12px] font-semibold text-ink-2">{t("remote.pictureLabel")}</span>
          <PrecisionFader
            label={t("picture.brightness")}
            icon={<Sun className="h-3.5 w-3.5" />}
            value={liveBrightness}
            accent="signal"
            ariaLabel={t("picture.brightness")}
            onChange={(val) => actions.handleSliderChange("0x10", val)}
          />
          <PrecisionFader
            label={t("picture.speaker")}
            icon={<Volume2 className="h-3.5 w-3.5" />}
            value={liveVolume}
            accent="primary"
            ariaLabel={t("picture.speaker")}
            onChange={(val) => actions.handleSliderChange("0x62", val)}
          />
        </section>

        {hosts.length > 1 && (
          <section className="flex flex-col gap-2">
            <span className="text-[12px] font-semibold text-ink-2">{t("remote.switchRemoteHost")}</span>
            <div className="flex flex-wrap gap-2">
              {hosts.map((host) => {
                const isCurrent = host.id === remote.activeHostId;
                const online = state?.hostsStatus?.[host.id]?.powerState === "online";
                return (
                  <ActionButton
                    key={host.id}
                    variant={isCurrent ? "signal-soft" : "bay"}
                    size="sm"
                    disabled={isCurrent}
                    onClick={() => {
                      onOpenChange(false);
                      void remote.startRemoteSession(host.id, { wakeFirst: !online });
                    }}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${online ? "bg-lock" : "bg-ink-4"}`} />
                    <span>{host.label}</span>
                    {isCurrent && <StatusChip tone="lock" size="xs">{t("kvmLab.active")}</StatusChip>}
                  </ActionButton>
                );
              })}
            </div>
          </section>
        )}
      </ModalBody>
    </ModalShell>
  );
}
