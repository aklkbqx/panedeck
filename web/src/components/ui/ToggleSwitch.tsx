import * as Switch from "@radix-ui/react-switch";
import { Loader2 } from "lucide-react";

interface ToggleSwitchProps {
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  tone?: "lock" | "signal";
  ariaLabel?: string;
  disabled?: boolean;
  loading?: boolean;
}

export function ToggleSwitch({
  checked,
  onCheckedChange,
  tone = "lock",
  ariaLabel,
  disabled,
  loading = false,
}: ToggleSwitchProps) {
  const checkedBg =
    tone === "signal"
      ? "group-data-[state=checked]:bg-signal"
      : "group-data-[state=checked]:bg-lock";
  return (
    <Switch.Root
      checked={checked}
      onCheckedChange={onCheckedChange}
      aria-label={ariaLabel}
      aria-busy={loading || undefined}
      disabled={disabled || loading}
      className="group relative -my-2.5 inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center focus:outline-none disabled:cursor-not-allowed"
    >
      <span
        className={`relative inline-flex h-6 w-[42px] items-center rounded-full bg-keycap-hover p-[3px] transition-colors duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] group-focus-visible:ring-2 group-focus-visible:ring-signal/60 ${
          loading ? "ring-2 ring-signal/55" : "group-disabled:opacity-50"
        } ${checkedBg}`}
      >
        <Switch.Thumb
          className={`flex h-[18px] w-[18px] translate-x-0 items-center justify-center rounded-full shadow-xs transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] data-[state=checked]:translate-x-[18px] ${
            loading ? "bg-bay ring-1 ring-signal/60" : "bg-white"
          }`}
        >
          {loading && <Loader2 className="h-3 w-3 animate-spin text-signal" />}
        </Switch.Thumb>
      </span>
    </Switch.Root>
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
