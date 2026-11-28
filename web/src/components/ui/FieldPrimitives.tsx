import * as Tabs from "@radix-ui/react-tabs";
import { ChevronDown } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState, type InputHTMLAttributes, type ReactNode } from "react";
import { COLLAPSE_TRANSITION } from "../../lib/motion";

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
        <h3 className={`text-[12px] font-semibold tracking-[0.01em] ${titleColor}`}>{title}</h3>
        {action}
      </div>
      <div className="flex flex-col rounded-[14px] bg-well/80 px-3.5 py-2.5">
        {children}
      </div>
    </section>
  );
}

interface FieldInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "className"> {
  label?: string;
  mono?: boolean;
  leadingIcon?: ReactNode;
}

/**
 * Borderless recessed text/number input using tonal surface contrast (`bg-bay` inside `bg-well`,
 * or `bg-well` on `bg-chassis`) and subtle signal focus ring instead of resting borders.
 */
export function FieldInput({
  label,
  mono = false,
  leadingIcon,
  ...rest
}: FieldInputProps) {
  return (
    <label className="flex min-w-0 flex-col gap-1.5">
      {label && <span className="text-[12px] font-medium text-ink-3">{label}</span>}
      <div className="relative">
        {leadingIcon && (
          <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-3">
            {leadingIcon}
          </span>
        )}
        <input
          {...rest}
          className={`h-10 w-full rounded-[10px] bg-bay text-[13px] text-ink placeholder:text-ink-4 outline-none transition-colors duration-150 hover:bg-keycap-hover focus:bg-bay focus:ring-1 focus:ring-signal/70 disabled:opacity-45 ${
            leadingIcon ? "pr-3 pl-9" : "px-3"
          } ${mono ? "font-mono tabular-nums" : ""}`}
        />
      </div>
    </label>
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
 * Quiet animated collapsible disclosure row — replaces raw `<details>` boxes
 * with smooth GPU-friendly height + opacity motion.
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
    <div className="flex flex-col pt-1">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className={`tactile flex w-full cursor-pointer items-center justify-between gap-3 rounded-[10px] px-3 py-2.5 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-signal/60 ${surfaceClass}`}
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
          <ChevronDown
            className={`h-3.5 w-3.5 shrink-0 text-ink-3 transition-transform duration-200 ease-out ${
              open ? "rotate-180 text-signal" : ""
            }`}
          />
        </div>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="collapsible-body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={COLLAPSE_TRANSITION}
            className="overflow-hidden"
          >
            <div className="pt-3">{children}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export interface SegmentedTabItem {
  value: string;
  label: string;
  icon?: ReactNode;
  badge?: string;
}

interface SegmentedTabsListProps {
  items: SegmentedTabItem[];
  activeValue?: string;
  className?: string;
}

export function SegmentedTabsList({
  items,
  activeValue,
  className = "",
}: SegmentedTabsListProps) {
  const activeIdx = Math.max(
    0,
    items.findIndex((i) => i.value === activeValue)
  );
  const count = Math.max(1, items.length);

  return (
    <Tabs.List
      style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
      className={`relative grid w-full rounded-[12px] bg-well p-1 ${className}`}
    >
      {activeValue !== undefined && (
        <span
          aria-hidden="true"
          style={{
            width: `calc((100% - 8px) / ${count})`,
            transform: `translateX(${activeIdx * 100}%)`,
          }}
          className="pointer-events-none absolute top-1 bottom-1 left-1 rounded-[9px] bg-bay shadow-xs transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]"
        />
      )}
      {items.map((item) => (
        <Tabs.Trigger
          key={item.value}
          value={item.value}
          className="tactile relative z-10 inline-flex h-10 cursor-pointer items-center justify-center gap-1.5 rounded-[9px] px-1.5 text-[11.5px] font-medium text-ink-3 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-signal/60 data-[state=active]:text-ink sm:h-9 sm:px-2.5 sm:text-[12.5px]"
        >
          {item.icon}
          <span className="truncate">{item.label}</span>
          {item.badge && (
            <span className="rounded-full bg-signal-dim px-1.5 py-0.5 font-mono text-[10px] font-semibold text-signal">
              {item.badge}
            </span>
          )}
        </Tabs.Trigger>
      ))}
    </Tabs.List>
  );
}
