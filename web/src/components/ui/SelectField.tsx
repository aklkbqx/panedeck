import * as Select from "@radix-ui/react-select";
import { Check, ChevronDown, Loader2 } from "lucide-react";

export interface SelectOption {
  value: string;
  label: string;
}

const EMPTY_SENTINEL = "__panedeck_empty__";

interface SelectFieldProps {
  label?: string;
  value: string;
  onValueChange: (next: string) => void;
  options: SelectOption[];
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
  loading?: boolean;
  variant?: "field" | "inline";
}

/**
 * Border-minimal Radix Select matching PaneDeck's tonal surface ladder.
 * Supports full recessed form field (`field`) and compact mono trigger (`inline`).
 * Translates empty string values transparently via a sentinel so optional
 * "Keep unchanged" options work seamlessly with Radix Select.
 */
export function SelectField({
  label,
  value,
  onValueChange,
  options,
  placeholder,
  ariaLabel,
  disabled,
  loading = false,
  variant = "field",
}: SelectFieldProps) {
  const hasEmptyOption = options.some((opt) => opt.value === "");
  const internalValue = value === "" ? (hasEmptyOption ? EMPTY_SENTINEL : "") : value;
  const isInline = variant === "inline";

  const triggerClass = isInline
    ? "group tactile inline-flex min-h-[40px] cursor-pointer items-center gap-1 rounded-[6px] px-2 font-mono text-[13px] font-medium text-ink-2 outline-none hover:bg-well hover:text-ink focus-visible:ring-2 focus-visible:ring-signal/60 disabled:opacity-50 data-[state=open]:bg-well data-[state=open]:text-signal lg:h-7 lg:min-h-0 lg:px-1.5"
    : "group tactile inline-flex h-10 w-full cursor-pointer items-center justify-between gap-2 rounded-[10px] bg-bay px-3 text-left text-[13px] text-ink outline-none hover:bg-keycap-hover focus-visible:ring-2 focus-visible:ring-signal/60 disabled:opacity-45 data-[state=open]:bg-keycap-hover data-[state=open]:ring-1 data-[state=open]:ring-signal/55";

  return (
    <div className={isInline ? "inline-flex min-w-0 items-center" : "flex min-w-0 flex-col gap-1.5"}>
      {label && !isInline && (
        <span className="text-[12px] font-medium text-ink-3">{label}</span>
      )}
      <Select.Root
        value={internalValue}
        onValueChange={(v) => onValueChange(v === EMPTY_SENTINEL ? "" : v)}
        disabled={disabled || loading}
      >
        <Select.Trigger
          aria-label={ariaLabel ?? label}
          aria-busy={loading || undefined}
          className={triggerClass}
        >
          <span className="truncate">
            <Select.Value placeholder={placeholder} />
          </span>
          <Select.Icon asChild>
            {loading ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-signal" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-3 transition-transform duration-150 ease-out group-data-[state=open]:rotate-180 group-data-[state=open]:text-signal" />
            )}
          </Select.Icon>
        </Select.Trigger>
        <Select.Portal>
          <Select.Content
            position="popper"
            sideOffset={6}
            align={isInline ? "end" : "start"}
            className="popover-panel popover-surface z-[70] max-h-60 min-w-[max(140px,var(--radix-select-trigger-width))] overflow-hidden rounded-[12px] bg-bay p-1 text-ink"
          >
            <Select.Viewport className="panedeck-scroll max-h-56 overflow-y-auto pr-1">
              {options.map((opt) => {
                const itemVal = opt.value === "" ? EMPTY_SENTINEL : opt.value;
                return (
                  <Select.Item
                    key={itemVal}
                    value={itemVal}
                    className="relative flex cursor-pointer items-center justify-between gap-2.5 rounded-[8px] px-2.5 py-2 text-[13px] text-ink-2 outline-none transition-colors duration-100 select-none data-[highlighted]:bg-well data-[highlighted]:text-ink data-[state=checked]:font-medium data-[state=checked]:text-ink"
                  >
                    <Select.ItemText>{opt.label}</Select.ItemText>
                    <Select.ItemIndicator>
                      <Check className="h-3.5 w-3.5 shrink-0 text-signal" />
                    </Select.ItemIndicator>
                  </Select.Item>
                );
              })}
            </Select.Viewport>
          </Select.Content>
        </Select.Portal>
      </Select.Root>
    </div>
  );
}
