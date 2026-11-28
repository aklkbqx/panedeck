import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { useRef, type ReactNode } from "react";
import { useI18n } from "../../i18n";

interface ModalShellProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  maxWidthClass?: string;
  zIndexClass?: string;
  children: ReactNode;
}

/**
 * Unified PaneDeck Modal Shell:
 * - Layered shadow elevation (`modal-surface`) on `bg-chassis`
 * - Moves focus into the dialog container on open so keyboard Tab/Escape navigation works cleanly
 */
export function ModalShell({
  open,
  onOpenChange,
  maxWidthClass = "w-[min(560px,calc(100vw-24px))]",
  zIndexClass = "z-50",
  children,
}: ModalShellProps) {
  const contentRef = useRef<HTMLDivElement>(null);
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay
          className={`modal-overlay fixed inset-0 ${zIndexClass} bg-(--overlay) backdrop-blur-[6px]`}
        />
        <Dialog.Content
          ref={contentRef}
          tabIndex={-1}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            contentRef.current?.focus();
          }}
          className={`modal-panel modal-surface safe-modal-panel fixed left-1/2 ${zIndexClass} flex ${maxWidthClass} -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[20px] bg-chassis text-ink focus:outline-none`}
        >
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

interface ModalHeaderProps {
  title: ReactNode;
  description?: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
  closeLabel?: string;
  onClose?: () => void;
}

export function ModalHeader({
  title,
  description,
  leading,
  trailing,
  closeLabel,
  onClose,
}: ModalHeaderProps) {
  const { t } = useI18n();
  const resolvedCloseLabel = closeLabel ?? t("modal.close");
  return (
    <div className="flex shrink-0 items-center justify-between gap-3 px-5 pt-4 pb-3.5">
      <div className="flex min-w-0 items-center gap-3">
        {leading}
        <div className="min-w-0">
          <Dialog.Title className="truncate text-[15px] font-semibold leading-[1.35] tracking-[-0.01em] text-ink">
            {title}
          </Dialog.Title>
          {description && (
            <Dialog.Description className="mt-0.5 truncate text-[12px] leading-[1.45] text-ink-3">
              {description}
            </Dialog.Description>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {trailing}
        <Dialog.Close
          onClick={onClose}
          className="tactile inline-flex h-10 w-10 items-center justify-center rounded-[10px] bg-well/70 text-ink-3 hover:bg-keycap-hover hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-signal/60 lg:h-8 lg:w-8"
          aria-label={resolvedCloseLabel}
        >
          <X className="h-4 w-4" />
        </Dialog.Close>
      </div>
    </div>
  );
}

export function ModalBody({
  className = "",
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={`panedeck-scroll min-h-0 flex-1 overflow-y-auto py-4 pr-4 pl-5 ${className}`}>
      {children}
    </div>
  );
}

export function ModalFooter({
  className = "",
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={`flex shrink-0 items-center justify-end gap-2 bg-well/45 px-5 py-3.5 ${className}`}
    >
      {children}
    </div>
  );
}
