import * as Slider from "@radix-ui/react-slider";
import { Loader2 } from "lucide-react";
import type { ReactNode } from "react";

interface PrecisionFaderProps {
  label: string;
  icon?: ReactNode;
  value: number;
  confirmedValue?: number | null;
  committing?: boolean;
  accent?: "signal" | "primary";
  showTicks?: boolean;
  rightAccessory?: ReactNode;
  ariaLabel: string;
  onChange: (next: number) => void;
}

/**
 * Tactile Linear Fader for Desktop, Mobile, and Light modes:
 * - 8px rounded-[4px] track (bg-well), warm champagne/bronze fill for Brightness & crisp ink for Contrast/Volume
 * - 16px circular thumb with grab/grabbing cursors, tactile hover/active scale & signal halo ring
 * - Subtle DDC commit spinner when writing to monitor hardware
 * - Exact 1:2:2:2:1 mathematical tick stops (0% / 25% / 50% / 75% / 100%)
 */
export function PrecisionFader({
  label,
  icon,
  value,
  confirmedValue,
  committing = false,
  accent = "primary",
  showTicks = false,
  rightAccessory,
  ariaLabel,
  onChange,
}: PrecisionFaderProps) {
  const clamped = Math.max(0, Math.min(100, value));
  const showConfirmedTick =
    typeof confirmedValue === "number" && Math.abs(confirmedValue - clamped) >= 3;
  const confirmedClamped =
    typeof confirmedValue === "number" ? Math.max(0, Math.min(100, confirmedValue)) : clamped;

  const stops = [
    { val: 0, span: "col-span-1 text-left" },
    { val: 25, span: "col-span-2 text-center" },
    { val: 50, span: "col-span-2 text-center" },
    { val: 75, span: "col-span-2 text-center" },
    { val: 100, span: "col-span-1 text-right" },
  ];

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-2 text-[15px] font-medium leading-[1.6] text-ink">
          {icon && <span className={accent === "signal" ? "text-signal" : "text-ink-2"}>{icon}</span>}
          <span>{label}</span>
        </span>
        <div className="flex items-center gap-2.5">
          {committing && (
            <Loader2
              aria-label="Syncing with display"
              className="h-3.5 w-3.5 animate-spin text-signal"
            />
          )}
          {rightAccessory}
          <span className="min-w-[3rem] text-right font-mono text-[20px] font-medium leading-[1.4] text-ink tabular-nums">
            {clamped}%
          </span>
        </div>
      </div>

      <div className="relative -my-2 flex min-h-[40px] items-center lg:my-0 lg:h-5 lg:min-h-0">
        <Slider.Root
          className="group relative flex min-h-[40px] w-full cursor-pointer touch-none items-center select-none lg:h-5 lg:min-h-0"
          min={0}
          max={100}
          step={1}
          value={[clamped]}
          onValueChange={([v]) => onChange(v)}
          aria-label={ariaLabel}
        >
          <Slider.Track className="relative h-2 grow cursor-pointer overflow-hidden rounded-[4px] bg-well">
            <Slider.Range
              className={`absolute h-full rounded-[4px] ${
                accent === "signal" ? "bg-signal" : "bg-ink"
              }`}
            />
          </Slider.Track>
          <Slider.Thumb className="block h-4 w-4 cursor-grab rounded-full border-2 border-chassis bg-ink transition-[transform,box-shadow] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:scale-115 focus:outline-none focus-visible:ring-2 focus-visible:ring-signal active:scale-125 active:cursor-grabbing active:ring-4 active:ring-signal/25 in-[:root[data-theme='light']]:border-signal in-[:root[data-theme='light']]:bg-white" />
        </Slider.Root>

        {showConfirmedTick && (
          <span
            aria-hidden="true"
            style={{ left: `${confirmedClamped}%` }}
            className="pointer-events-none absolute top-1/2 h-3.5 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-lock transition-[left,opacity] duration-200 ease-out"
            title={`DDC ${confirmedClamped}%`}
          />
        )}
      </div>

      {showTicks && (
        <div className="-mt-1 grid grid-cols-8 items-center font-mono text-[12px] leading-[1.6] tabular-nums lg:mt-0">
          {stops.map((stop) => {
            const near = Math.abs(clamped - stop.val) <= 2;
            return (
              <button
                key={stop.val}
                type="button"
                onClick={() => onChange(stop.val)}
                className={`tactile min-h-[40px] lg:min-h-0 ${stop.span} ${
                  near ? "font-medium text-signal" : "text-ink-3 hover:text-ink"
                }`}
              >
                {stop.val}%
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
