import { Tooltip } from "@heroui/react/tooltip";
import type { ComponentProps, ReactNode } from "react";

type Placement = ComponentProps<typeof Tooltip.Content>["placement"];

interface HintTooltipProps {
  content: ReactNode;
  placement?: Placement;
  delay?: number;
  closeDelay?: number;
  /**
   * Set true when `children` is a non-focusable element (e.g. a status badge `<span>`),
   * so HeroUI wraps it in a keyboard-focusable `Tooltip.Trigger`.
   * Leave false (default) when `children` is already a HeroUI `<Button>` or focusable control.
   */
  wrapTrigger?: boolean;
  triggerClassName?: string;
  children: ReactNode;
}

/**
 * Accessible HeroUI v3 Tooltip replacing native HTML `title=` attributes.
 */
export function HintTooltip({
  content,
  placement = "bottom",
  delay = 350,
  closeDelay = 100,
  wrapTrigger = false,
  triggerClassName,
  children,
}: HintTooltipProps) {
  if (!content) return <>{children}</>;

  return (
    <Tooltip delay={delay} closeDelay={closeDelay}>
      {wrapTrigger ? (
        <Tooltip.Trigger className={triggerClassName}>{children}</Tooltip.Trigger>
      ) : (
        children
      )}
      <Tooltip.Content
        placement={placement}
        className="rounded-[8px] border border-line bg-bay px-2.5 py-1.5 text-[11.5px] font-medium leading-[1.35] break-normal text-ink shadow-(--popover-shadow)"
      >
        {content}
      </Tooltip.Content>
    </Tooltip>
  );
}
