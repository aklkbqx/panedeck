import { Chip } from "@heroui/react/chip";
import type { ReactNode } from "react";

export type StatusChipTone = "neutral" | "signal" | "lock" | "fault" | "info";

interface StatusChipProps {
  tone?: StatusChipTone;
  size?: "xs" | "sm";
  mono?: boolean;
  className?: string;
  children: ReactNode;
}

const TONE_CLASSES: Record<StatusChipTone, string> = {
  neutral: "bg-well text-ink-3 border-line",
  signal: "bg-signal-dim text-signal border-signal/35",
  lock: "bg-lock-dim text-lock border-lock-border",
  fault: "bg-fault-dim text-fault border-fault/35",
  info: "bg-well text-info border-line",
};

const SIZE_CLASSES: Record<"xs" | "sm", string> = {
  xs: "px-1.5 py-0.5 text-[10px] leading-tight",
  sm: "px-2 py-0.5 text-[11px] leading-tight",
};

/**
 * PaneDeck thin adapter over HeroUI v3 Chip for hardware badges, transport pills, and tier tags.
 */
export function StatusChip({
  tone = "neutral",
  size = "xs",
  mono = true,
  className = "",
  children,
}: StatusChipProps) {
  return (
    <Chip
      size="sm"
      variant="soft"
      className={`inline-flex items-center gap-1 rounded-[6px] border font-medium ${
        mono ? "font-mono" : ""
      } ${TONE_CLASSES[tone]} ${SIZE_CLASSES[size]} ${className}`}
    >
      {children}
    </Chip>
  );
}
