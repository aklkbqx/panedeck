import { Disclosure } from "@heroui/react/disclosure";
import { Input } from "@heroui/react/input";
import { InputGroup } from "@heroui/react/input-group";
import { Label } from "@heroui/react/label";
import { Tabs } from "@heroui/react/tabs";
import { TextField } from "@heroui/react/textfield";
import { ChevronDown } from "lucide-react";
import { useState, type InputHTMLAttributes, type ReactNode } from "react";

interface SettingSectionProps {
  title: string;
  accent?: "lock" | "signal" | "neutral";
  action?: ReactNode;
  children: ReactNode;
}

/**
 * Borderless tonal section container — replaces `<fieldset>/<legend>` bordered boxes
 * with quiet surface luminance stepping (`bg-well/80`) and generous rhythm.
 */
export function SettingSection({
  title,
  accent = "neutral",
  action,
  children,
}: SettingSectionProps) {
  const titleColor =
    accent === "lock"
      ? "text-lock"
      : accent === "signal"
        ? "text-signal"
        : "text-ink-2";

  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2 px-1">
        <h3 className={`text-[13px] font-medium ${titleColor}`}>{title}</h3>
        {action}
      </div>
      <div className="flex flex-col rounded-[14px] bg-well/80 px-3.5 py-2.5">
        {children}
      </div>
    </section>
  );
}

interface FieldInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "className" | "size"> {
  label?: string;
  mono?: boolean;
  size?: "md" | "lg";
  leadingIcon?: ReactNode;
  trailing?: ReactNode;
  inputClassName?: string;
}

/**
 * Borderless recessed text/password/numeric input backed by HeroUI v3 TextField + Input/InputGroup.
 * Uses tonal surface contrast (`bg-bay`) and HeroUI focus ring instead of resting borders.
 */
export function FieldInput({
  label,
  mono = false,
  size = "md",
  leadingIcon,
  trailing,
  disabled,
  inputClassName = "",
  "aria-label": ariaLabel,
  ...rest
}: FieldInputProps) {
  const hasDecorators = Boolean(leadingIcon || trailing);
  const heightClass = size === "lg" ? "h-11" : "h-10";

  return (
    <TextField
      isDisabled={disabled}
      aria-label={!label ? ariaLabel : undefined}
      className="flex min-w-0 flex-col gap-1.5"
    >
      {label && <Label className="text-[12px] font-medium text-ink-3">{label}</Label>}
      {hasDecorators ? (
        <InputGroup
          className={`flex ${heightClass} w-full items-center rounded-[10px] bg-bay text-ink shadow-none transition-colors duration-150 hover:bg-keycap-hover focus-within:bg-bay data-[disabled=true]:opacity-45`}
        >
          {leadingIcon && (
            <InputGroup.Prefix className="pointer-events-none ps-3 pe-1.5 text-ink-3">
              {leadingIcon}
            </InputGroup.Prefix>
          )}
          <InputGroup.Input
            {...rest}
            disabled={disabled}
            aria-label={!label ? ariaLabel : undefined}
            className={`h-full min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder:text-ink-4 outline-none ${
              leadingIcon ? "ps-1" : "ps-3"
            } ${trailing ? "pe-1.5" : "pe-3"} ${mono ? "font-mono tabular-nums" : ""} ${inputClassName}`}
          />
          {trailing && <InputGroup.Suffix className="pe-1.5">{trailing}</InputGroup.Suffix>}
        </InputGroup>
      ) : (
        <Input
          {...rest}
          disabled={disabled}
          aria-label={!label ? ariaLabel : undefined}
          className={`${heightClass} w-full rounded-[10px] bg-bay px-3 text-[13px] text-ink placeholder:text-ink-4 shadow-none outline-none transition-colors duration-150 hover:bg-keycap-hover focus:bg-bay disabled:opacity-45 ${
            mono ? "font-mono tabular-nums" : ""
          } ${inputClassName}`}
        />
      )}
    </TextField>
  );
}

interface CollapsibleRowProps {
  title: string;
  subtitle?: string;
  leading?: ReactNode;
  trailing?: ReactNode;
  defaultOpen?: boolean;
  surfaceClass?: string;
  children: ReactNode;
}

/**
 * Quiet accessible disclosure row backed by HeroUI v3 Disclosure (React Aria).
 */
export function CollapsibleRow({
  title,
  subtitle,
  leading,
  trailing,
  defaultOpen = false,
  surfaceClass = "bg-bay/75 hover:bg-keycap-hover",
  children,
}: CollapsibleRowProps) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Disclosure isExpanded={open} onExpandedChange={setOpen} className="flex flex-col pt-1">
      <Disclosure.Heading className="m-0">
        <Disclosure.Trigger
          className={`tactile flex w-full cursor-pointer items-center justify-between gap-3 rounded-[10px] px-3 py-2.5 text-left focus:outline-none ${surfaceClass}`}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            {leading}
            <div className="min-w-0">
              <div className="text-[12.5px] font-medium text-ink-2">{title}</div>
              {subtitle && <div className="text-[11px] text-ink-3">{subtitle}</div>}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {trailing}
            <Disclosure.Indicator className="size-3.5 shrink-0 text-ink-3 data-[expanded=true]:text-signal">
              <ChevronDown />
            </Disclosure.Indicator>
          </div>
        </Disclosure.Trigger>
      </Disclosure.Heading>
      <Disclosure.Content className="[&_[data-slot=disclosure-body]]:p-0">
        <Disclosure.Body className="p-0 pt-3">{children}</Disclosure.Body>
      </Disclosure.Content>
    </Disclosure>
  );
}

export interface SegmentedTabItem {
  value: string;
  label: string;
  icon?: ReactNode;
  badge?: string;
}

interface SegmentedTabsProps {
  value: string;
  onValueChange: (next: string) => void;
  className?: string;
  children: ReactNode;
}

/**
 * HeroUI v3 Tabs root wrapper matching PaneDeck's segmented control architecture.
 */
export function SegmentedTabs({
  value,
  onValueChange,
  className = "",
  children,
}: SegmentedTabsProps) {
  return (
    <Tabs
      selectedKey={value}
      onSelectionChange={(key) => onValueChange(String(key))}
      className={className}
    >
      {children}
    </Tabs>
  );
}

interface SegmentedTabsListProps {
  items: SegmentedTabItem[];
  activeValue?: string;
  className?: string;
}

export function SegmentedTabsList({
  items,
  className = "",
}: SegmentedTabsListProps) {
  const count = Math.max(1, items.length);

  return (
    <Tabs.List
      style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
      className={`relative grid w-full min-w-full rounded-[12px] bg-well p-1 ${className}`}
    >
      {items.map((item) => (
        <Tabs.Tab
          key={item.value}
          id={item.value}
          className="relative z-10 inline-flex h-10 w-full cursor-pointer items-center justify-center gap-1.5 rounded-[9px] bg-transparent px-1.5 text-[12px] font-medium text-ink-3 outline-none transition-colors hover:text-ink hover:opacity-100 data-[hovered=true]:text-ink data-[hovered=true]:opacity-100 data-[selected=true]:text-ink sm:h-9 sm:px-2.5 sm:text-[12.5px]"
        >
          <Tabs.Indicator className="rounded-[9px] bg-bay shadow-xs" />
          <span className="relative z-10 inline-flex min-w-0 items-center justify-center gap-1.5">
            {item.icon}
            <span className="truncate">{item.label}</span>
            {item.badge && (
              <span className="rounded-full bg-signal-dim px-1.5 py-0.5 font-mono text-[11px] font-semibold text-signal">
                {item.badge}
              </span>
            )}
          </span>
        </Tabs.Tab>
      ))}
    </Tabs.List>
  );
}

export function SegmentedTabPanel({
  value,
  className = "mt-0 p-0 outline-none",
  children,
}: {
  value: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Tabs.Panel id={value} className={className}>
      {children}
    </Tabs.Panel>
  );
}
