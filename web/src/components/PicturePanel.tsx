import {
  Check,
  ChevronRight,
  Loader2,
  RotateCcw,
  SlidersHorizontal,
  Sun,
  Terminal,
  Volume2,
  VolumeX,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { memo, useCallback, useMemo, useState } from "react";
import { useConsoleActions } from "../hooks/useConsoleActions";
import { useI18n } from "../i18n";
import {
  COLOR_TEMP_MODES,
  SMART_IMAGE_MODES,
  type PresetEntry,
} from "../lib/api";
import { EASE_OUT } from "../lib/motion";
import {
  useConsoleControls,
  useConsoleNav,
  useConsoleTelemetry,
  useVcpControl,
  useVcpValue,
} from "../state";
import { PrecisionFader } from "./PrecisionFader";
import { ActionButton } from "./ui/Button";
import { SelectField, type SelectOption } from "./ui/SelectField";
import { StatusChip } from "./ui/StatusChip";
import { HintTooltip } from "./ui/Tooltip";

export interface PicturePanelProps {
  variant?: "rail" | "panel";
}

const BrightnessFaderRow = memo(function BrightnessFaderRow({
  multiMonitorCount,
  ddcSupported,
  activeTransport,
  onChange,
}: {
  multiMonitorCount: number;
  ddcSupported: boolean;
  activeTransport?: string;
  onChange: (val: number) => void;
}) {
  const { t } = useI18n();
  const { value, confirmed, pending } = useVcpControl("0x10", 72);
  const { syncAllBrightness, setSyncAllBrightness } = useConsoleControls();

  const rightAccessory =
    !ddcSupported || multiMonitorCount >= 2 ? (
      <div className="flex items-center gap-1.5">
        {!ddcSupported && (
          <StatusChip tone="neutral" size="xs" className="rounded-full border-transparent">
            {activeTransport === "linux-sysfs-backlight"
              ? t("display.backlight")
              : t("display.softwareDim")}
          </StatusChip>
        )}
        {multiMonitorCount >= 2 && (
          <ActionButton
            variant={syncAllBrightness ? "signal-soft" : "well"}
            size="xs"
            aria-pressed={syncAllBrightness}
            onClick={() => setSyncAllBrightness((v) => !v)}
            className="h-7 min-h-[28px] rounded-[7px] px-2 font-mono text-[11px]"
          >
            <span>
              {syncAllBrightness ? t("display.syncAllActive") : t("display.syncAll")}
            </span>
            <span className="tabular-nums">({multiMonitorCount})</span>
          </ActionButton>
        )}
      </div>
    ) : undefined;

  return (
    <PrecisionFader
      label={t("picture.brightness")}
      icon={<Sun className="h-4 w-4" />}
      value={value}
      confirmedValue={confirmed}
      committing={pending}
      accent="signal"
      showTicks
      rightAccessory={rightAccessory}
      ariaLabel={t("picture.brightness")}
      onChange={onChange}
    />
  );
});

const ContrastFaderRow = memo(function ContrastFaderRow({
  disabled = false,
  onChange,
}: {
  disabled?: boolean;
  onChange: (val: number) => void;
}) {
  const { t } = useI18n();
  const { value, confirmed, pending } = useVcpControl("0x12", 50);

  return (
    <PrecisionFader
      label={t("picture.contrast")}
      icon={<SlidersHorizontal className="h-4 w-4" />}
      value={value}
      confirmedValue={confirmed}
      committing={pending}
      disabled={disabled}
      accent="primary"
      ariaLabel={t("picture.contrast")}
      onChange={onChange}
    />
  );
});

const SpeakerFaderRow = memo(function SpeakerFaderRow({
  muted,
  disabled = false,
  isBusy,
  muteBusy,
  onChange,
  onToggleMute,
}: {
  muted: boolean;
  disabled?: boolean;
  isBusy: boolean;
  muteBusy: boolean;
  onChange: (val: number) => void;
  onToggleMute: () => void;
}) {
  const { t } = useI18n();
  const { value, confirmed, pending } = useVcpControl("0x62", 50);

  return (
    <PrecisionFader
      label={t("picture.speaker")}
      icon={muted ? <VolumeX className="h-4 w-4 text-fault" /> : <Volume2 className="h-4 w-4" />}
      value={value}
      confirmedValue={confirmed}
      committing={pending}
      disabled={disabled}
      accent="primary"
      ariaLabel={t("picture.speaker")}
      onChange={onChange}
      rightAccessory={
        <HintTooltip content={muted ? t("picture.unmuteSpeaker") : t("picture.muteSpeaker")}>
          <ActionButton
            variant={muted ? "fault-soft" : "ghost"}
            size="md"
            iconOnly
            disabled={disabled || isBusy}
            loading={muteBusy}
            aria-pressed={muted}
            onClick={onToggleMute}
            aria-label={muted ? t("picture.unmuteSpeaker") : t("picture.muteSpeaker")}
            className="h-9 w-9 min-h-0 min-w-0 rounded-md lg:h-7 lg:w-7"
          >
            <VolumeX className="h-3.5 w-3.5" />
          </ActionButton>
        </HintTooltip>
      }
    />
  );
});

const PresetsSection = memo(function PresetsSection({
  presets,
  disabled = false,
  busyAction,
  isRail,
  onRunPreset,
}: {
  presets: PresetEntry[];
  disabled?: boolean;
  busyAction: string | null;
  isRail: boolean;
  onRunPreset: (preset: PresetEntry) => void;
}) {
  const { t } = useI18n();
  const liveBrightness = useVcpValue("0x10", 72);
  const { justCompletedPreset } = useConsoleControls();
  const isBusy = busyAction !== null;

  const isPresetActive = (p: PresetEntry) => {
    const bAct = p.actions.find((a) => a.vcp.toLowerCase() === "0x10");
    return Boolean(bAct && Math.abs(liveBrightness - bAct.value) <= 2);
  };

  const activePreset = presets.find(isPresetActive);

  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <h3
          id="presets-heading"
          className={
            isRail
              ? "text-[14px] font-medium tracking-tight text-ink"
              : "text-[17px] font-medium leading-[1.35] tracking-tight text-ink"
          }
        >
          {t("picture.presetsTitle")}
        </h3>
        <AnimatePresence mode="wait">
          {activePreset && (
            <motion.span
              key={activePreset.id}
              initial={{ opacity: 0, y: 2 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -2 }}
              transition={{ duration: 0.16, ease: EASE_OUT }}
              className="truncate font-mono text-[11.5px] font-medium text-signal"
            >
              {t("picturePanel.presetActive", { name: activePreset.name })}
            </motion.span>
          )}
        </AnimatePresence>
      </div>

      {presets.length > 0 && (
        <div className="grid grid-cols-2 gap-1.5">
          {presets.map((p) => {
            const active = isPresetActive(p);
            const applying = busyAction === `preset:${p.id}`;
            const justDone = justCompletedPreset === p.id;
            return (
              <ActionButton
                key={p.id}
                variant={active || applying ? "bay" : "well"}
                size={isRail ? "sm" : "lg"}
                disabled={disabled || isBusy}
                aria-pressed={active}
                aria-busy={applying || undefined}
                onClick={() => onRunPreset(p)}
                className={`w-full rounded-[9px] whitespace-normal ${
                  isRail
                    ? "h-auto min-h-[38px] justify-start px-2.5 py-1.5 text-left text-[11.5px] leading-[1.3]"
                    : "h-auto min-h-[44px] px-3 py-2 text-[13px] leading-[1.3]"
                } ${
                  active || applying
                    ? "[--button-bg:var(--signal-dim)] [--button-bg-hover:var(--signal-dim)] [--button-bg-pressed:var(--signal-dim)] font-medium text-ink"
                    : "font-normal text-ink-2 hover:text-ink"
                }`}
              >
                {applying ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-signal" />
                ) : justDone ? (
                  <motion.span
                    initial={{ scale: 0.7, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    transition={{ duration: 0.16, ease: EASE_OUT }}
                    className="inline-flex shrink-0 text-lock"
                  >
                    <Check className="h-3.5 w-3.5" />
                  </motion.span>
                ) : active ? (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-signal" />
                ) : null}
                <span className="min-w-0 break-words">{p.name}</span>
              </ActionButton>
            );
          })}
        </div>
      )}
    </>
  );
});

function ResetPictureControl({
  isBusy,
  resetBusy,
  isRail,
  onReset,
}: {
  isBusy: boolean;
  resetBusy: boolean;
  isRail: boolean;
  onReset: () => void;
}) {
  const { t } = useI18n();
  const [confirmReset, setConfirmReset] = useState(false);

  if (confirmReset) {
    return (
      <div className="flex items-center gap-1.5">
        <ActionButton
          variant="signal"
          size="xs"
          disabled={isBusy}
          loading={resetBusy}
          onClick={() => {
            setConfirmReset(false);
            onReset();
          }}
          className={isRail ? "h-7 min-h-[28px] px-2 text-[11.5px]" : "min-h-[36px] px-2.5 text-[12px]"}
        >
          {!resetBusy && <RotateCcw className="h-3 w-3" />}
          <span>{t("picture.resetConfirm")}</span>
        </ActionButton>
        <ActionButton
          variant="well"
          size="xs"
          disabled={isBusy}
          onClick={() => setConfirmReset(false)}
          className={
            isRail
              ? "h-7 min-h-[28px] px-2 text-[11.5px] font-normal"
              : "min-h-[36px] px-2.5 text-[12px] font-normal"
          }
        >
          {t("picture.resetCancel")}
        </ActionButton>
      </div>
    );
  }

  return (
    <ActionButton
      variant="well"
      size="xs"
      disabled={isBusy}
      loading={resetBusy}
      onClick={() => setConfirmReset(true)}
      className={isRail ? "h-7 min-h-[28px] px-2 text-[11.5px]" : "min-h-[36px] px-2.5 text-[12px]"}
    >
      {!resetBusy && <RotateCcw className="h-3 w-3" />}
      <span>{t("picture.resetBtn")}</span>
    </ActionButton>
  );
}

/**
 * Picture, Sound & Calibration Inspector:
 * - `variant="rail"`: compact vertical stack tuned for 316px–348px sticky right rail (>=1280px)
 * - `variant="panel"`: spacious panel layout for tablet/mobile
 * - Each fader subscribes independently via useVcpControl() so dragging Contrast NEVER re-renders Brightness or Shell!
 */
export function PicturePanel({ variant = "panel" }: PicturePanelProps = {}) {
  const { t } = useI18n();
  const { setActiveView } = useConsoleNav();
  const { state, busyAction, displays, activeDisplayTarget } = useConsoleTelemetry();
  const actions = useConsoleActions();

  const isRail = variant === "rail";
  const isBusy = busyAction !== null;
  const values = state?.ddc?.values;
  const muted = values?.["0x8D"]?.current === 1;
  const activeSmart = values?.["0xDC"]?.current;
  const activeColorTemp = values?.["0x14"]?.current;
  const presets = state?.config.presets ?? [];

  const smartOptions: SelectOption[] = useMemo(
    () => SMART_IMAGE_MODES.map((m) => ({ value: String(m.value), label: m.label })),
    []
  );
  const colorTempOptions: SelectOption[] = useMemo(
    () => COLOR_TEMP_MODES.map((m) => ({ value: String(m.value), label: m.label })),
    []
  );

  const handleBrightnessChange = useCallback(
    (v: number) => actions.handleSliderChange("0x10", v),
    [actions.handleSliderChange]
  );
  const handleContrastChange = useCallback(
    (v: number) => actions.handleSliderChange("0x12", v),
    [actions.handleSliderChange]
  );
  const handleSpeakerChange = useCallback(
    (v: number) => actions.handleSliderChange("0x62", v),
    [actions.handleSliderChange]
  );
  const handleToggleMute = useCallback(
    () => void actions.handleToggleMute(),
    [actions.handleToggleMute]
  );
  const handleRunPreset = useCallback(
    (p: PresetEntry) => void actions.handleRunPreset(p),
    [actions.handleRunPreset]
  );
  const handleResetPicture = useCallback(
    () => void actions.handleResetPicture(),
    [actions.handleResetPicture]
  );

  return (
    <div
      className={`flex flex-col ${
        isRail
          ? "gap-5"
          : "gap-5 rounded-[14px] bg-well/55 p-4 sm:p-5"
      }`}
    >
      {/* Picture & Sound Faders */}
      <section className={`flex flex-col ${isRail ? "gap-3.5" : "gap-4"}`} aria-labelledby="picture-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3
            id="picture-heading"
            className={
              isRail
                ? "text-[14px] font-medium tracking-tight text-ink"
                : "text-[17px] font-medium leading-[1.35] tracking-tight text-ink"
            }
          >
            {t("picture.title")}
          </h3>
          <ResetPictureControl
            isBusy={isBusy}
            resetBusy={busyAction === "display:reset-picture"}
            isRail={isRail}
            onReset={handleResetPicture}
          />
        </div>

        <BrightnessFaderRow
          multiMonitorCount={displays.length}
          ddcSupported={activeDisplayTarget.ddcSupported}
          activeTransport={activeDisplayTarget.transport}
          onChange={handleBrightnessChange}
        />

        <ContrastFaderRow
          disabled={!activeDisplayTarget.ddcSupported}
          onChange={handleContrastChange}
        />

        <SpeakerFaderRow
          muted={muted}
          disabled={!activeDisplayTarget.ddcSupported}
          isBusy={isBusy}
          muteBusy={busyAction === "vcp:mute"}
          onChange={handleSpeakerChange}
          onToggleMute={handleToggleMute}
        />

        {!activeDisplayTarget.ddcSupported && (
          <p className="text-[11.5px] leading-[1.45] text-ink-3">{t("picture.ddcRequiredHint")}</p>
        )}
      </section>

      {/* Presets & Calibration */}
      <section className={`flex flex-col ${isRail ? "gap-2.5" : "gap-3"}`} aria-labelledby="presets-heading">
        <PresetsSection
          presets={presets}
          disabled={!activeDisplayTarget.ddcSupported}
          busyAction={busyAction}
          isRail={isRail}
          onRunPreset={handleRunPreset}
        />

        {/* Inline Calibration Selectors (HeroUI SelectField — zero native selects) */}
        <div
          className={`flex flex-wrap items-center justify-between gap-2 pt-1 ${
            isRail ? "text-[12px]" : "text-[13px]"
          }`}
        >
          <span className="text-ink-3">{t("picture.smartImage")}</span>
          <div className="flex items-center gap-1 font-mono font-medium text-ink-2">
            <SelectField
              variant="inline"
              ariaLabel="SmartImage"
              placeholder="--"
              value={activeSmart !== undefined ? String(activeSmart) : ""}
              disabled={isBusy || !activeDisplayTarget.ddcSupported}
              loading={busyAction === "vcp:0xDC"}
              options={smartOptions}
              onValueChange={(val) => {
                const v = Number(val);
                const found = SMART_IMAGE_MODES.find((m) => m.value === v);
                if (found) {
                  void actions.handleSendVcp("0xDC", v, `${t("picture.smartImage")}: ${found.label}`);
                }
              }}
            />
            <span className="text-ink-3">·</span>
            <SelectField
              variant="inline"
              ariaLabel={t("picture.colorTemp")}
              placeholder="--"
              value={activeColorTemp !== undefined ? String(activeColorTemp) : ""}
              disabled={isBusy || !activeDisplayTarget.ddcSupported}
              loading={busyAction === "vcp:0x14"}
              options={colorTempOptions}
              onValueChange={(val) => {
                const v = Number(val);
                const found = COLOR_TEMP_MODES.find((m) => m.value === v);
                if (found) {
                  void actions.handleSendVcp("0x14", v, `${t("picture.colorTemp")}: ${found.label}`);
                }
              }}
            />
          </div>
        </div>
      </section>

      {/* Monitor Inspector & VCP Diff Recorder Link */}
      <ActionButton
        variant="ghost"
        size={isRail ? "sm" : "lg"}
        onClick={() => setActiveView("inspector")}
        className={`group h-auto w-full justify-between rounded-[8px] whitespace-normal text-left [--button-bg-hover:color-mix(in_oklab,var(--well)_60%,transparent)] [--button-bg-pressed:var(--well)] ${
          isRail
            ? "min-h-[36px] gap-1.5 px-1.5 py-1.5 text-[12px] leading-[1.35]"
            : "min-h-[44px] gap-2 px-1.5 py-2 text-[13px] leading-[1.35]"
        }`}
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <Terminal
            className={`shrink-0 text-ink-2 transition-colors group-hover:text-signal ${
              isRail ? "h-3.5 w-3.5" : "h-4 w-4"
            }`}
          />
          <span className="min-w-0 break-words">{t("picture.inspectorLink")}</span>
        </span>
        <ChevronRight
          className={`shrink-0 text-ink-3 transition-transform duration-150 ease-out group-hover:translate-x-0.5 group-hover:text-ink ${
            isRail ? "h-3.5 w-3.5" : "h-4 w-4"
          }`}
        />
      </ActionButton>
    </div>
  );
}
