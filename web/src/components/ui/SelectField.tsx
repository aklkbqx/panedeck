import { Label } from "@heroui/react/label";
import { ListBox } from "@heroui/react/list-box";
import { Select } from "@heroui/react/select";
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
 * Border-minimal HeroUI v3 Select (React Aria) matching PaneDeck's tonal surface ladder.
 * Supports full recessed form field (`field`) and compact mono trigger (`inline`).
 * Translates empty string values transparently via a sentinel so optional
 * "Keep unchanged" options work seamlessly with React Stately keys.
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
  const internalValue = value === "" ? (hasEmptyOption ? EMPTY_SENTINEL : null) : value;
  const isInline = variant === "inline";

  const triggerClass = isInline
    ? "group tactile inline-flex min-h-[40px] w-auto cursor-pointer items-center gap-1 rounded-[6px] bg-transparent px-2 font-mono text-[13px] font-medium text-ink-2 shadow-none outline-none hover:bg-well hover:text-ink focus-visible:ring-2 focus-visible:ring-signal/60 disabled:opacity-50 data-[open=true]:bg-well data-[open=true]:text-signal lg:h-7 lg:min-h-0 lg:px-1.5"
    : "group tactile inline-flex h-10 w-full cursor-pointer items-center justify-between gap-2 rounded-[10px] bg-bay px-3 text-left text-[13px] text-ink shadow-none outline-none hover:bg-keycap-hover focus-visible:ring-2 focus-visible:ring-signal/60 disabled:opacity-45 data-[open=true]:bg-keycap-hover data-[open=true]:ring-1 data-[open=true]:ring-signal/55";

  return (
    <Select
      value={internalValue}
      onChange={(next) => {
        if (next === null || next === undefined) return;
        const str = String(next);
        onValueChange(str === EMPTY_SENTINEL ? "" : str);
      }}
      placeholder={placeholder}
      isDisabled={disabled || loading}
      aria-label={!label || isInline ? (ariaLabel ?? label) : undefined}
      className={isInline ? "inline-flex w-auto min-w-0 items-center" : "flex w-full min-w-0 flex-col gap-1.5"}
    >
      {label && !isInline && (
        <Label className="text-[12px] font-medium text-ink-3">{label}</Label>
      )}
      <Select.Trigger
        aria-label={ariaLabel ?? label}
        aria-busy={loading || undefined}
        className={triggerClass}
      >
        <Select.Value className="truncate text-inherit" />
        {loading ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-signal" />
        ) : (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-3 transition-transform duration-150 ease-out group-data-[open=true]:rotate-180 group-data-[open=true]:text-signal" />
        )}
      </Select.Trigger>
      <Select.Popover
        offset={6}
        placement={isInline ? "bottom end" : "bottom start"}
        className="max-h-60 min-w-[max(140px,var(--trigger-width))] overflow-hidden rounded-[12px] border border-transparent bg-bay p-1 text-ink shadow-(--popover-shadow)"
      >
        <ListBox className="panedeck-scroll max-h-56 overflow-y-auto p-0 pr-1 outline-none">
          {options.map((opt) => {
            const itemVal = opt.value === "" ? EMPTY_SENTINEL : opt.value;
            return (
              <ListBox.Item
                key={itemVal}
                id={itemVal}
                textValue={opt.label}
                className="relative flex cursor-pointer items-center justify-between gap-2.5 rounded-[8px] px-2.5 py-2 text-[13px] text-ink-2 outline-none transition-colors duration-100 select-none data-[focused=true]:bg-well data-[focused=true]:text-ink data-[hovered=true]:bg-well data-[hovered=true]:text-ink data-[selected=true]:font-medium data-[selected=true]:text-ink"
              >
                <span className="truncate">{opt.label}</span>
                <ListBox.ItemIndicator className="shrink-0 text-signal">
                  {({ isSelected }) =>
                    isSelected ? <Check className="h-3.5 w-3.5 shrink-0 text-signal" /> : null
                  }
                </ListBox.ItemIndicator>
              </ListBox.Item>
            );
          })}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}
