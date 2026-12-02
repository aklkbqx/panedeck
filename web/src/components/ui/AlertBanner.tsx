import { Alert } from "@heroui/react/alert";
import type { ReactNode } from "react";

export type AlertBannerTone = "signal" | "fault" | "lock" | "info" | "neutral";

interface AlertBannerProps {
  tone?: AlertBannerTone;
  icon?: ReactNode;
  title?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
  role?: "alert" | "status";
}

const TONE_MAP: Record<
  AlertBannerTone,
  { status: "default" | "accent" | "success" | "warning" | "danger"; container: string; icon: string }
> = {
  signal: {
    status: "warning",
    container: "bg-signal-dim text-ink",
    icon: "text-signal",
  },
  fault: {
    status: "danger",
    container: "bg-fault-dim text-fault",
    icon: "text-fault",
  },
  lock: {
    status: "success",
    container: "bg-lock-dim text-ink",
    icon: "text-lock",
  },
  info: {
    status: "accent",
    container: "bg-well/85 text-ink",
    icon: "text-info",
  },
  neutral: {
    status: "default",
    container: "bg-well/85 text-ink",
    icon: "text-ink-2",
  },
};

/**
 * PaneDeck thin adapter over HeroUI v3 Alert for inline banners, diagnostics, and error states.
 */
export function AlertBanner({
  tone = "signal",
  icon,
  title,
  description,
  action,
  className = "",
  role,
}: AlertBannerProps) {
  const cfg = TONE_MAP[tone];

  return (
    <Alert
      status={cfg.status}
      role={role ?? (tone === "fault" ? "alert" : "status")}
      className={`flex flex-wrap items-center justify-between gap-2.5 rounded-[10px] px-3.5 py-2.5 text-[13px] shadow-none ${cfg.container} ${className}`}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        {icon && (
          <Alert.Indicator className={`mt-0.5 shrink-0 p-0 ${cfg.icon}`}>{icon}</Alert.Indicator>
        )}
        <Alert.Content className="min-w-0 flex-1">
          {title && (
            <Alert.Title className="text-[13px] font-medium leading-[1.45] text-inherit">
              {title}
            </Alert.Title>
          )}
          {description && (
            <Alert.Description className="text-[12px] leading-[1.5] text-ink-2">
              {description}
            </Alert.Description>
          )}
        </Alert.Content>
      </div>
      {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
    </Alert>
  );
}
