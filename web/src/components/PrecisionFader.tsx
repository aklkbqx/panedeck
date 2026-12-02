import { Slider } from "@heroui/react/slider";
import { Loader2 } from "lucide-react";
import type { ReactNode } from "react";
import { useI18n } from "../i18n";
import { ActionButton } from "./ui/Button";

interface PrecisionFaderProps {
  label: string;
  icon?: ReactNode;
  value: number;
  confirmedValue?: number | null;
  committing?: boolean;
  disabled?: boolean;
  accent?: "signal" | "primary";
  showTicks?: boolean;
  rightAccessory?: ReactNode;
  ariaLabel: string;
  onChange: (next: number) => void;
}

/**
 * Tactile Linear Fader backed by HeroUI v3 Slider (React Aria):
 * - 8px rounded-[4px] track (bg-well), warm champagne/bronze fill for Brightness & crisp ink for Contrast/Volume
 * - 16px circular thumb with grab/grabbing cursors, tactile hover/active scale & signal halo ring
 * - Subtle DDC commit spinner and confirmedValue tick when writing to monitor hardware
 * - Exact 1:2:2:2:1 mathematical tick stops (0% / 25% / 50% / 75% / 100%)
 */
export function PrecisionFader({
  label,
  icon,
  value,
  confirmedValue,
  committing = false,
  disabled = false,
  accent = "primary",
  showTicks = false,
  rightAccessory,
  ariaLabel,
  onChange,
}: PrecisionFaderProps) {
  const { t } = useI18n();
  const clamped = Math.max(0, Math.min(100, value));
  const showConfirmedTick =
    typeof confirmedValue === "number" && Math.abs(confirmedValue - clamped) >= 3;
  const confirmedClamped =
    typeof confirmedValue === "number" ? Math.max(0, Math.min(100, confirmedValue)) : clamped;

  const stops = [
    { val: 0, span: "col-span-1 justify-start text-left" },
    { val: 25, span: "col-span-2 justify-center text-center" },
    { val: 50, span: "col-span-2 justify-center text-center" },
    { val: 75, span: "col-span-2 justify-center text-center" },
    { val: 100, span: "col-span-1 justify-end text-right" },
  ];

  return (
    <div className={`flex flex-col gap-2 ${disabled ? "opacity-50" : ""}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-2 text-[15px] font-medium leading-[1.6] text-ink">
          {icon && <span className={accent === "signal" ? "text-signal" : "text-ink-2"}>{icon}</span>}
          <span>{label}</span>
        </span>
        <div className="flex items-center gap-2.5">
          {committing && (
            <Loader2
              aria-label={t("picture.syncingDisplay")}
              className="h-3.5 w-3.5 animate-spin text-signal"
            />
          )}
          {rightAccessory}
          <span className="min-w-[3rem] text-right font-mono text-[20px] font-medium leading-[1.4] text-ink tabular-nums">
            {clamped}%
          </span>
        </div>
      </div>

      <div className="-my-2 flex min-h-[40px] items-center px-2 lg:my-0 lg:h-5 lg:min-h-0">
        <div className="relative flex w-full items-center">
          <Slider
            minValue={0}
            maxValue={100}
            step={1}
            value={clamped}
            isDisabled={disabled}
            onChange={(next) => {
              const v = Array.isArray(next) ? next[0] : next;
              if (typeof v === "number") onChange(v);
            }}
            aria-label={ariaLabel}
            className="group relative flex min-h-[40px] w-full cursor-pointer touch-none items-center select-none data-[disabled=true]:cursor-not-allowed lg:h-5 lg:min-h-0"
          >
            <Slider.Track className="relative h-2 w-full cursor-pointer rounded-[4px] border-0 bg-well before:hidden after:hidden">
              <Slider.Fill
                className={`h-full rounded-[4px] ${accent === "signal" ? "bg-signal" : "bg-ink"}`}
              />
              <Slider.Thumb className="top-1/2 block h-4 w-4 cursor-grab rounded-full border-0 bg-ink shadow-[0_0_0_2px_var(--chassis)] transition-[scale,box-shadow] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none after:hidden hover:scale-115 focus:outline-none data-[dragging=true]:scale-125 data-[dragging=true]:cursor-grabbing data-[dragging=true]:ring-4 data-[dragging=true]:ring-signal/25 in-[:root[data-theme='light']]:bg-white in-[:root[data-theme='light']]:shadow-[0_0_0_2px_var(--signal)]" />
            </Slider.Track>
          </Slider>

          {showConfirmedTick && (
            <span
              aria-hidden="true"
              style={{ left: `${confirmedClamped}%` }}
              className="pointer-events-none absolute top-1/2 h-3.5 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-lock transition-[left,opacity] duration-200 ease-out"
            />
          )}
        </div>
      </div>

      {showTicks && (
        <div className="-mt-1 grid grid-cols-8 items-center font-mono text-[12px] leading-[1.6] tabular-nums lg:mt-0">
          {stops.map((stop) => {
            const near = Math.abs(clamped - stop.val) <= 2;
            return (
              <ActionButton
                key={stop.val}
                variant="plain"
                size="xs"
                disabled={disabled}
                onClick={() => onChange(stop.val)}
                className={`h-auto min-h-[40px] w-full rounded-[6px] px-0 font-mono text-[12px] lg:min-h-0 ${stop.span} ${
                  near ? "font-medium text-signal" : "font-normal text-ink-3 hover:text-ink"
                }`}
              >
                {stop.val}%
              </ActionButton>
            );
          })}
        </div>
      )}
    </div>
  );
}
