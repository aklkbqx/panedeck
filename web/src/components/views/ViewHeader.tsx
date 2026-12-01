import type { ReactNode } from "react";

interface ViewHeaderProps {
  title: string;
  description?: string;
  badge?: ReactNode;
  action?: ReactNode;
}

/**
 * Consistent anti-slop section header for full-height Sidebar views:
 * crisp section title + concise 1-line description + optional right action slot.
 */
export function ViewHeader({ title, description, badge, action }: ViewHeaderProps) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-3 border-b border-line pb-4">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-[20px] font-medium leading-[1.3] tracking-tight text-ink sm:text-[22px]">
            {title}
          </h1>
          {badge}
        </div>
        {description && (
          <p className="mt-1 text-[13px] leading-[1.5] text-ink-3">{description}</p>
        )}
      </div>
      {action && <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div>}
    </header>
  );
}
