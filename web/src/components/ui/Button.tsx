import { Button as HeroButton, type ButtonProps as HeroButtonProps } from "@heroui/react/button";
import { Loader2 } from "lucide-react";
import type { ReactNode } from "react";

export type ActionButtonVariant =
  | "signal"
  | "signal-soft"
  | "ink"
  | "bay"
  | "well"
  | "ghost"
  | "plain"
  | "fault"
  | "fault-soft"
  | "fault-ghost"
  | "lock-soft";

export type ActionButtonSize = "xs" | "sm" | "md" | "lg";

export interface ActionButtonProps
  extends Omit<
    HeroButtonProps,
    "variant" | "size" | "isDisabled" | "isPending" | "isIconOnly" | "className" | "onClick"
  > {
  variant?: ActionButtonVariant;
  size?: ActionButtonSize;
  disabled?: boolean;
  loading?: boolean;
  iconOnly?: boolean;
  className?: string;
  onClick?: () => void;
  children?: ReactNode;
}

const VARIANT_CLASSES: Record<ActionButtonVariant, string> = {
  signal:
    "[--button-bg:var(--signal)] [--button-bg-hover:color-mix(in_oklab,var(--signal)_92%,var(--signal-fg)_8%)] [--button-bg-pressed:color-mix(in_oklab,var(--signal)_85%,var(--signal-fg)_15%)] [--button-fg:var(--signal-fg)] font-semibold",
  "signal-soft":
    "[--button-bg:var(--signal-dim)] [--button-bg-hover:var(--signal)] [--button-bg-pressed:var(--signal)] [--button-fg:var(--signal)] hover:[--button-fg:var(--signal-fg)] data-[hovered=true]:[--button-fg:var(--signal-fg)] font-semibold",
  ink: "[--button-bg:var(--ink)] [--button-bg-hover:color-mix(in_oklab,var(--ink)_90%,var(--chassis)_10%)] [--button-bg-pressed:color-mix(in_oklab,var(--ink)_82%,var(--chassis)_18%)] [--button-fg:var(--ink-inverse)] font-medium",
  bay: "[--button-bg:var(--bay)] [--button-bg-hover:var(--keycap-hover)] [--button-bg-pressed:var(--keycap-hover)] [--button-fg:var(--ink)] font-medium",
  well: "[--button-bg:var(--well)] [--button-bg-hover:var(--keycap-hover)] [--button-bg-pressed:var(--keycap-hover)] [--button-fg:var(--ink-2)] hover:[--button-fg:var(--ink)] data-[hovered=true]:[--button-fg:var(--ink)] font-medium",
  ghost:
    "[--button-bg:transparent] [--button-bg-hover:var(--well)] [--button-bg-pressed:var(--well)] [--button-fg:var(--ink-2)] hover:[--button-fg:var(--ink)] data-[hovered=true]:[--button-fg:var(--ink)] font-medium",
  plain:
    "[--button-bg:transparent] [--button-bg-hover:transparent] [--button-bg-pressed:transparent] [--button-fg:var(--ink-3)] hover:[--button-fg:var(--ink)] data-[hovered=true]:[--button-fg:var(--ink)] font-medium",
  fault:
    "[--button-bg:var(--fault)] [--button-bg-hover:color-mix(in_oklab,var(--fault)_90%,var(--ink-inverse)_10%)] [--button-bg-pressed:color-mix(in_oklab,var(--fault)_82%,var(--ink-inverse)_18%)] [--button-fg:var(--ink-inverse)] font-semibold",
  "fault-soft":
    "[--button-bg:var(--fault-dim)] [--button-bg-hover:var(--fault)] [--button-bg-pressed:var(--fault)] [--button-fg:var(--fault)] hover:[--button-fg:var(--ink-inverse)] data-[hovered=true]:[--button-fg:var(--ink-inverse)] font-medium",
  "fault-ghost":
    "[--button-bg:transparent] [--button-bg-hover:var(--fault-dim)] [--button-bg-pressed:var(--fault-dim)] [--button-fg:var(--fault)] font-medium",
  "lock-soft":
    "[--button-bg:var(--lock-dim)] [--button-bg-hover:var(--lock)] [--button-bg-pressed:var(--lock)] [--button-fg:var(--lock)] hover:[--button-fg:var(--ink-inverse)] data-[hovered=true]:[--button-fg:var(--ink-inverse)] font-medium",
};

const SIZE_CLASSES: Record<ActionButtonSize, string> = {
  xs: "h-8 min-h-[32px] rounded-[8px] px-2.5 text-[12px] gap-1.5",
  sm: "h-9 min-h-[36px] rounded-[8px] px-3 text-[12.5px] gap-1.5",
  md: "h-10 min-h-[40px] rounded-[10px] px-4 text-[13px] gap-2",
  lg: "h-11 min-h-[44px] rounded-[10px] px-5 text-[14px] gap-2",
};

const ICON_SIZE_CLASSES: Record<ActionButtonSize, string> = {
  xs: "h-7 w-7 min-h-[28px] min-w-[28px] rounded-[6px] p-0",
  sm: "h-8 w-8 min-h-[32px] min-w-[32px] rounded-[8px] p-0",
  md: "h-10 w-10 min-h-[40px] min-w-[40px] rounded-[10px] p-0",
  lg: "h-11 w-11 min-h-[44px] min-w-[44px] rounded-[8px] p-0",
};

/**
 * PaneDeck thin adapter over HeroUI v3 Button:
 * - Preserves Obsidian / Warm Braun Bone token palette and crisp hardware radii
 * - Bridges both `onClick` and React Aria `onPress`, plus HTML `form` submit forwarding
 * - Built-in `loading` spinner and `aria-busy` state
 */
export function ActionButton({
  variant = "well",
  size = "md",
  disabled = false,
  loading = false,
  iconOnly = false,
  className = "",
  onClick,
  onPress,
  type = "button",
  children,
  ...rest
}: ActionButtonProps) {
  const sizeClass = iconOnly ? ICON_SIZE_CLASSES[size] : SIZE_CLASSES[size];
  const handlePress = onPress ?? (onClick ? () => onClick() : undefined);

  return (
    <HeroButton
      type={type}
      variant="ghost"
      isIconOnly={iconOnly}
      isDisabled={disabled || loading}
      isPending={loading}
      aria-busy={loading || undefined}
      onPress={handlePress}
      className={`[&_svg]:m-0 disabled:opacity-50 ${VARIANT_CLASSES[variant]} ${sizeClass} ${className}`}
      {...rest}
    >
      {loading && !iconOnly && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />}
      {loading && iconOnly ? <Loader2 className="h-4 w-4 shrink-0 animate-spin text-signal" /> : children}
    </HeroButton>
  );
}
