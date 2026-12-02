import { Modal } from "@heroui/react/modal";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { useI18n } from "../../i18n";

interface ModalShellProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  dismissable?: boolean;
  role?: "dialog" | "alertdialog";
  maxWidthClass?: string;
  zIndexClass?: string;
  children: ReactNode;
}

/**
 * Unified PaneDeck Modal Shell backed by HeroUI v3 Modal (React Aria):
 * - Layered shadow elevation (`--modal-shadow`) on `bg-chassis`
 * - Uses HeroUI `--z-index-overlay` (100000) and supports elevated z-index for nested modals
 * - Preserves PWA safe-area sizing and focus-trap / Escape return
 */
export function ModalShell({
  open,
  onOpenChange,
  dismissable = true,
  role = "dialog",
  maxWidthClass = "w-[min(560px,calc(100vw-24px))]",
  zIndexClass,
  children,
}: ModalShellProps) {
  const handleOpenChange = (next: boolean) => {
    if (!next && !dismissable) return;
    onOpenChange(next);
  };

  return (
    <Modal isOpen={open} onOpenChange={handleOpenChange}>
      <Modal.Backdrop
        variant="blur"
        isDismissable={dismissable}
        isKeyboardDismissDisabled={!dismissable}
        className={`bg-(--scrim) backdrop-blur-[6px] ${zIndexClass ?? ""}`}
      >
        <Modal.Container
          placement="center"
          scroll="inside"
          className="items-center justify-center p-3 sm:p-6"
        >
          <Modal.Dialog
            role={role}
            className={`safe-modal-panel flex max-w-none flex-col overflow-hidden rounded-[20px] border-0 bg-chassis p-0 text-ink shadow-(--modal-shadow) focus:outline-none ${maxWidthClass}`}
          >
            {children}
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}

interface ModalHeaderProps {
  title: ReactNode;
  description?: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
  closeLabel?: string;
  closeDisabled?: boolean;
  onClose?: () => void;
}

export function ModalHeader({
  title,
  description,
  leading,
  trailing,
  closeLabel,
  closeDisabled = false,
  onClose,
}: ModalHeaderProps) {
  const { t } = useI18n();
  const resolvedCloseLabel = closeLabel ?? t("modal.close");
  return (
    <Modal.Header className="flex shrink-0 flex-row items-center justify-between gap-3 px-5 pt-4 pb-3.5">
      <div className="flex min-w-0 items-center gap-3">
        {leading}
        <div className="min-w-0">
          <Modal.Heading className="truncate text-[15px] font-semibold leading-[1.35] tracking-[-0.01em] text-ink">
            {title}
          </Modal.Heading>
          {description && (
            <p className="mt-0.5 truncate text-[12px] leading-[1.45] text-ink-3">{description}</p>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {trailing}
        <Modal.CloseTrigger
          isDisabled={closeDisabled}
          onPress={closeDisabled ? undefined : onClose}
          aria-label={resolvedCloseLabel}
          className="tactile static inline-flex h-10 w-10 items-center justify-center rounded-[10px] bg-well/70 text-ink-3 hover:bg-keycap-hover hover:text-ink focus:outline-none disabled:opacity-40 [&_svg]:m-0 lg:h-8 lg:w-8"
        >
          <X className="h-4 w-4" />
        </Modal.CloseTrigger>
      </div>
    </Modal.Header>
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
    <Modal.Body
      className={`panedeck-scroll m-0 min-h-0 flex-1 overflow-y-auto py-4 pr-4 pl-5 ${className}`}
    >
      {children}
    </Modal.Body>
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
    <Modal.Footer
      className={`mt-0 flex shrink-0 items-center justify-end gap-2 bg-well/45 px-5 py-3.5 ${className}`}
    >
      {children}
    </Modal.Footer>
  );
}
