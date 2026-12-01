import { Switch } from "@heroui/react/switch";
import { Loader2 } from "lucide-react";

interface ToggleSwitchProps {
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  tone?: "lock" | "signal";
  variant?: "pill" | "braun";
  ariaLabel?: string;
  disabled?: boolean;
  loading?: boolean;
}

/**
 * Unified HeroUI v3 Switch adapter supporting both:
 * - `pill`: 42x24 rounded settings toggle (lock / signal tones)
 * - `braun`: 44x24 industrial hardware toggle used in ModeDeck bridges & USB routing
 */
export function ToggleSwitch({
  checked,
  onCheckedChange,
  tone = "lock",
  variant = "pill",
  ariaLabel,
  disabled,
  loading = false,
}: ToggleSwitchProps) {
  const isBraun = variant === "braun";
  const braunTrackTone = checked
    ? tone === "lock"
      ? "!bg-lock"
      : "!bg-signal"
    : "!bg-line";
  const pillTrackTone = checked
    ? tone === "signal"
      ? "!bg-signal"
      : "!bg-lock"
    : "!bg-line";

  return (
    <Switch
      isSelected={checked}
      onChange={onCheckedChange}
      aria-label={ariaLabel}
      isDisabled={disabled || loading}
      className="group relative -my-2.5 inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center focus:outline-none data-[disabled=true]:cursor-not-allowed"
    >
      <Switch.Content
        aria-busy={loading || undefined}
        className="inline-flex h-11 w-11 items-center justify-center focus:outline-none"
      >
        <Switch.Control
          className={
            isBraun
              ? `relative inline-flex h-6 w-11 items-center rounded-[8px] !p-0 transition-colors duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] group-data-[focus-visible=true]:ring-2 group-data-[focus-visible=true]:ring-signal/60 ${
                  loading ? "ring-2 ring-signal/65" : "group-data-[disabled=true]:opacity-55"
                } ${braunTrackTone}`
              : `relative inline-flex h-6 w-[42px] items-center rounded-full !p-[3px] transition-colors duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] group-data-[focus-visible=true]:ring-2 group-data-[focus-visible=true]:ring-signal/60 ${
                  loading ? "ring-2 ring-signal/55" : "group-data-[disabled=true]:opacity-50"
                } ${pillTrackTone}`
          }
        >
          <Switch.Thumb
            className={
              isBraun
                ? `!m-0 flex h-4 w-4 items-center justify-center rounded-[5px] shadow-xs transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] ${
                    checked ? "!translate-x-6" : "!translate-x-1"
                  } ${
                    loading
                      ? "!bg-bay ring-1 ring-signal/60"
                      : checked
                        ? "!bg-signal-fg"
                        : "!bg-ink-2"
                  }`
                : `!m-0 flex h-[18px] w-[18px] items-center justify-center rounded-full shadow-xs transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] ${
                    checked ? "!translate-x-[18px]" : "!translate-x-0"
                  } ${
                    loading
                      ? "!bg-bay ring-1 ring-signal/60"
                      : checked
                        ? "!bg-signal-fg"
                        : "!bg-ink-2"
                  }`
            }
          >
            {loading && (
              <Switch.Icon className="flex items-center justify-center">
                <Loader2 className="h-3 w-3 animate-spin text-signal" />
              </Switch.Icon>
            )}
          </Switch.Thumb>
        </Switch.Control>
      </Switch.Content>
    </Switch>
  );
}

interface SettingToggleRowProps {
  title: string;
  description?: string;
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  tone?: "lock" | "signal";
  disabled?: boolean;
  loading?: boolean;
}

/**
 * Quiet hairline toggle row — zero boxed border; uses generous spacing and clear ink tiers.
 */
export function SettingToggleRow({
  title,
  description,
  checked,
  onCheckedChange,
  tone = "lock",
  disabled,
  loading,
}: SettingToggleRowProps) {
  return (
    <div className="flex items-center justify-between gap-4 py-3 first:pt-1 last:pb-1">
      <div className="min-w-0">
        <div className="text-[13px] font-medium leading-[1.4] text-ink">{title}</div>
        {description && (
          <div className="mt-0.5 text-[11.5px] leading-[1.5] text-ink-3">{description}</div>
        )}
      </div>
      <ToggleSwitch
        checked={checked}
        onCheckedChange={onCheckedChange}
        tone={tone}
        ariaLabel={title}
        disabled={disabled}
        loading={loading}
      />
    </div>
  );
}
