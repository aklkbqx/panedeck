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
import { useMemo, useState } from "react";
import { useI18n } from "../i18n";
import {
  COLOR_TEMP_MODES,
  SMART_IMAGE_MODES,
  type MonitorStatePayload,
  type PresetEntry,
} from "../lib/api";
import { EASE_OUT } from "../lib/motion";
import { PrecisionFader } from "./PrecisionFader";
import { SelectField, type SelectOption } from "./ui/SelectField";

interface PicturePanelProps {
  state: MonitorStatePayload | null;
  busyAction: string | null;
  pendingVcps: Record<string, boolean>;
  justCompletedPreset: string | null;
  liveBrightness: number;
  liveContrast: number;
  liveVolume: number;
  multiMonitorCount?: number;
  syncAllBrightness?: boolean;
  onToggleSyncBrightness?: () => void;
  ddcSupported?: boolean;
  activeTransport?: string;
  onSliderChange: (vcp: "0x10" | "0x12" | "0x62", value: number) => void;
  onToggleMute: () => void;
  onSendVcp: (code: string, value: number, label: string) => void;
  onRunPreset: (preset: PresetEntry) => void;
  onResetPicture?: () => void;
  onOpenInspector: () => void;
}

/**
 * Desktop Right Column / Mobile Picture Tab:
 * - Picture & sound faders with in-flight DDC commit indicators + mute loading state
 * - Presets & calibration 2x2 grid with per-preset loading spinners + completion checkmark pulse
 * - Inline borderless Radix Selects for SmartImage & Color Temp with loading indicators
 * - Quiet 44px link to Monitor Inspector with subtle hover chevron nudge
 */
export function PicturePanel({
  state,
  busyAction,
  pendingVcps,
  justCompletedPreset,
  liveBrightness,
  liveContrast,
  liveVolume,
  multiMonitorCount = 1,
  syncAllBrightness = false,
  onToggleSyncBrightness,
  ddcSupported = true,
  activeTransport,
  onSliderChange,
  onToggleMute,
  onSendVcp,
  onRunPreset,
  onResetPicture,
  onOpenInspector,
}: PicturePanelProps) {
  const { t } = useI18n();
  const [confirmReset, setConfirmReset] = useState(false);
  const isBusy = busyAction !== null;
  const values = state?.ddc?.values;
  const confirmedBrightness = values?.["0x10"]?.current ?? null;
  const confirmedContrast = values?.["0x12"]?.current ?? null;
  const confirmedVolume = values?.["0x62"]?.current ?? null;
  const muted = values?.["0x8D"]?.current === 1;
  const activeSmart = values?.["0xDC"]?.current;
  const activeColorTemp = values?.["0x14"]?.current;
  const presets = state?.config.presets ?? [];

  const muteBusy = busyAction === "vcp:mute";
  const smartBusy = busyAction === "vcp:0xDC";
  const colorBusy = busyAction === "vcp:0x14";

  const smartOptions: SelectOption[] = useMemo(
    () => SMART_IMAGE_MODES.map((m) => ({ value: String(m.value), label: m.label })),
    []
  );

  const colorTempOptions: SelectOption[] = useMemo(
    () => COLOR_TEMP_MODES.map((m) => ({ value: String(m.value), label: m.label })),
    []
  );

  const isPresetActive = (p: PresetEntry) => {
    const bAct = p.actions.find((a) => a.vcp.toLowerCase() === "0x10");
    return Boolean(bAct && Math.abs(liveBrightness - bAct.value) <= 2);
  };

  const activePreset = presets.find(isPresetActive);

  return (
    <div className="flex flex-col gap-4">
      {/* Picture & Sound Faders */}
      <section className="flex flex-col gap-4" aria-labelledby="picture-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="picture-heading" className="text-[20px] font-medium leading-[1.4] text-ink">
            {t("picture.title")}
          </h3>
          {onResetPicture &&
            (confirmReset ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={isBusy}
                  aria-busy={busyAction === "display:reset-picture" || undefined}
                  onClick={() => {
                    setConfirmReset(false);
                    onResetPicture();
                  }}
                  className="tactile inline-flex min-h-[40px] items-center gap-1.5 rounded-[8px] bg-signal px-2.5 text-[12px] font-semibold text-signal-fg hover:opacity-92 focus:outline-none focus-visible:ring-2 focus-visible:ring-signal/60 disabled:opacity-50 lg:min-h-[36px]"
                >
                  {busyAction === "display:reset-picture" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RotateCcw className="h-3.5 w-3.5" />
                  )}
                  <span>{t("picture.resetConfirm")}</span>
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => setConfirmReset(false)}
                  className="tactile inline-flex min-h-[40px] items-center rounded-[8px] bg-well px-2.5 text-[12px] text-ink-2 hover:bg-keycap-hover hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-signal/60 disabled:opacity-50 lg:min-h-[36px]"
                >
                  {t("picture.resetCancel")}
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={isBusy}
                aria-busy={busyAction === "display:reset-picture" || undefined}
                onClick={() => setConfirmReset(true)}
                className="tactile inline-flex min-h-[40px] items-center gap-1.5 rounded-[8px] bg-well px-2.5 text-[12px] font-medium text-ink-2 hover:bg-keycap-hover hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-signal/60 disabled:opacity-50 lg:min-h-[36px]"
              >
                {busyAction === "display:reset-picture" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-signal" />
                ) : (
                  <RotateCcw className="h-3.5 w-3.5" />
                )}
                <span>{t("picture.resetBtn")}</span>
              </button>
            ))}
        </div>

        <PrecisionFader
          label={t("picture.brightness")}
          icon={<Sun className="h-4 w-4" />}
          value={liveBrightness}
          confirmedValue={confirmedBrightness}
          committing={Boolean(pendingVcps["0x10"])}
          accent="signal"
          showTicks
          rightAccessory={
            !ddcSupported || (multiMonitorCount >= 2 && onToggleSyncBrightness) ? (
              <div className="flex items-center gap-1.5">
                {!ddcSupported && (
                  <span className="rounded-full bg-well px-2 py-0.5 font-mono text-[10px] font-medium text-ink-3">
                    {activeTransport === "linux-sysfs-backlight"
                      ? t("display.backlight")
                      : t("display.softwareDim")}
                  </span>
                )}
                {multiMonitorCount >= 2 && onToggleSyncBrightness && (
                  <button
                    type="button"
                    aria-pressed={syncAllBrightness}
                    onClick={onToggleSyncBrightness}
                    className={`tactile inline-flex items-center gap-1 rounded-[6px] px-2 py-0.5 font-mono text-[10.5px] font-medium transition-colors ${
                      syncAllBrightness
                        ? "bg-signal/15 text-signal ring-1 ring-signal/40"
                        : "bg-well text-ink-3 hover:text-ink"
                    }`}
                  >
                    <span>
                      {syncAllBrightness ? t("display.syncAllActive") : t("display.syncAll")}
                    </span>
                    <span className="tabular-nums">({multiMonitorCount})</span>
                  </button>
                )}
              </div>
            ) : undefined
          }
          ariaLabel={t("picture.brightness")}
          onChange={(v) => onSliderChange("0x10", v)}
        />

        <PrecisionFader
          label={t("picture.contrast")}
          icon={<SlidersHorizontal className="h-4 w-4" />}
          value={liveContrast}
          confirmedValue={confirmedContrast}
          committing={Boolean(pendingVcps["0x12"])}
          accent="primary"
          ariaLabel={t("picture.contrast")}
          onChange={(v) => onSliderChange("0x12", v)}
        />

        <PrecisionFader
          label={t("picture.speaker")}
          icon={muted ? <VolumeX className="h-4 w-4 text-fault" /> : <Volume2 className="h-4 w-4" />}
          value={liveVolume}
          confirmedValue={confirmedVolume}
          committing={Boolean(pendingVcps["0x62"])}
          accent="primary"
          ariaLabel={t("picture.speaker")}
          onChange={(v) => onSliderChange("0x62", v)}
          rightAccessory={
            <button
              type="button"
              disabled={isBusy}
              aria-busy={muteBusy || undefined}
              onClick={onToggleMute}
              aria-label={muted ? "Unmute speaker" : "Mute speaker"}
              title={muted ? "Unmute speaker" : "Mute speaker"}
              className={`tactile inline-flex h-10 w-10 items-center justify-center rounded-md disabled:opacity-50 lg:h-7 lg:w-7 ${
                muted
                  ? "bg-fault-dim text-fault"
                  : "text-ink-2 hover:bg-well hover:text-ink"
              }`}
            >
              {muteBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-signal" />
              ) : (
                <VolumeX className="h-4 w-4" />
              )}
            </button>
          }
        />
      </section>

      <div className="h-px w-full bg-line" />

      {/* Presets & Calibration */}
      <section className="flex flex-col gap-3" aria-labelledby="presets-heading">
        <div className="flex items-center justify-between gap-2">
          <h3 id="presets-heading" className="text-[20px] font-medium leading-[1.4] text-ink">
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
                className="truncate font-mono text-[12px] font-medium text-signal"
              >
                {t("picturePanel.presetActive", { name: activePreset.name })}
              </motion.span>
            )}
          </AnimatePresence>
        </div>

        {presets.length > 0 && (
          <div className="grid grid-cols-2 gap-2">
            {presets.map((p) => {
              const active = isPresetActive(p);
              const applying = busyAction === `preset:${p.id}`;
              const justDone = justCompletedPreset === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  disabled={isBusy}
                  aria-busy={applying || undefined}
                  onClick={() => onRunPreset(p)}
                  className={`tactile flex h-11 items-center justify-center gap-2 rounded-[8px] px-3 text-center text-[13px] disabled:opacity-60 ${
                    active || applying
                      ? "border border-signal bg-bay font-medium text-ink"
                      : "bg-well font-normal text-ink-2 hover:bg-keycap-hover hover:text-ink"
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
                    <span className="h-2 w-2 shrink-0 rounded-full bg-signal" />
                  ) : null}
                  <span className="truncate">{p.name}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Single Inline Calibration Metadata Row (Radix Select popovers) */}
        <div className="flex items-center justify-between gap-2 pt-1 text-[13px]">
          <span className="text-ink-3">{t("picture.smartImage")}</span>
          <div className="flex items-center gap-1 font-mono text-[13px] font-medium text-ink-2">
            <SelectField
              variant="inline"
              ariaLabel="SmartImage"
              placeholder="--"
              value={activeSmart !== undefined ? String(activeSmart) : ""}
              disabled={isBusy}
              loading={smartBusy}
              options={smartOptions}
              onValueChange={(val) => {
                const v = Number(val);
                const found = SMART_IMAGE_MODES.find((m) => m.value === v);
                if (found) onSendVcp("0xDC", v, `${t("picture.smartImage")}: ${found.label}`);
              }}
            />
            <span className="text-ink-3">·</span>
            <SelectField
              variant="inline"
              ariaLabel={t("picture.colorTemp")}
              placeholder="--"
              value={activeColorTemp !== undefined ? String(activeColorTemp) : ""}
              disabled={isBusy}
              loading={colorBusy}
              options={colorTempOptions}
              onValueChange={(val) => {
                const v = Number(val);
                const found = COLOR_TEMP_MODES.find((m) => m.value === v);
                if (found) onSendVcp("0x14", v, `${t("picture.colorTemp")}: ${found.label}`);
              }}
            />
          </div>
        </div>
      </section>

      <div className="h-px w-full bg-line" />

      {/* Monitor Inspector & VCP Diff Recorder */}
      <button
        type="button"
        onClick={onOpenInspector}
        className="group tactile flex h-11 w-full items-center justify-between gap-2 rounded-[8px] px-1 text-left text-[13px] font-medium text-ink-2 hover:bg-well/60 hover:text-ink"
      >
        <span className="inline-flex items-center gap-2">
          <Terminal className="h-4 w-4 text-ink-2 transition-colors group-hover:text-signal" />
          <span>{t("picture.inspectorLink")}</span>
        </span>
        <ChevronRight className="h-4 w-4 text-ink-3 transition-transform duration-150 ease-out group-hover:translate-x-0.5 group-hover:text-ink" />
      </button>
    </div>
  );
}
