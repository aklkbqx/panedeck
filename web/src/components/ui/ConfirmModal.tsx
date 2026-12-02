import { AlertTriangle, Info, ShieldAlert } from "lucide-react";
import { useI18n } from "../../i18n";
import { ActionButton, type ActionButtonVariant } from "./Button";
import { ModalBody, ModalFooter, ModalHeader, ModalShell } from "./ModalShell";

export type ConfirmTone = "danger" | "warning" | "primary";

export interface ConfirmModalOptions {
  tone?: ConfirmTone;
  title: string;
  description: string;
  detail?: string;
  targetLabel?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm?: () => Promise<void> | void;
}

interface ConfirmModalProps {
  open: boolean;
  options: ConfirmModalOptions | null;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

const TONE_STYLE: Record<
  ConfirmTone,
  {
    badgeClass: string;
    dotClass: string;
    ctaVariant: ActionButtonVariant;
  }
> = {
  danger: {
    badgeClass: "bg-fault-dim text-fault",
    dotClass: "bg-fault",
    ctaVariant: "fault",
  },
  warning: {
    badgeClass: "bg-signal-dim text-signal",
    dotClass: "bg-signal",
    ctaVariant: "signal",
  },
  primary: {
    badgeClass: "bg-well text-info",
    dotClass: "bg-info",
    ctaVariant: "ink",
  },
};

function ConfirmToneIcon({ tone }: { tone: ConfirmTone }) {
  if (tone === "danger") return <ShieldAlert className="h-[18px] w-[18px]" />;
  if (tone === "warning") return <AlertTriangle className="h-[18px] w-[18px]" />;
  return <Info className="h-[18px] w-[18px]" />;
}

/**
 * Unified confirmation dialog layered above all nested modals (`z-[100050]`).
 * - Danger actions focus Cancel by default to prevent accidental Enter confirmation.
 * - While `busy` is true, Escape, backdrop click, and double-submit are locked out.
 */
export function ConfirmModal({
  open,
  options,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmModalProps) {
  const { t } = useI18n();
  const tone: ConfirmTone = options?.tone ?? "warning";
  const style = TONE_STYLE[tone];
  const cancelLabel = options?.cancelLabel ?? t("confirm.cancel");
  const confirmLabel = options?.confirmLabel ?? t("confirm.confirm");

  return (
    <ModalShell
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onCancel();
      }}
      dismissable={!busy}
      role="alertdialog"
      maxWidthClass="w-[min(440px,calc(100vw-24px))]"
      zIndexClass="z-[100050]"
    >
      <ModalHeader
        leading={
          <span
            className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] ${style.badgeClass}`}
          >
            <ConfirmToneIcon tone={tone} />
          </span>
        }
        title={options?.title ?? ""}
        closeDisabled={busy}
        onClose={() => {
          if (!busy) onCancel();
        }}
      />

      <ModalBody className="flex flex-col gap-3 pt-1 pb-4">
        {options?.description && (
          <p className="text-[13px] leading-[1.55] text-ink-2">{options.description}</p>
        )}

        {(options?.targetLabel || options?.detail) && (
          <div className="flex flex-col gap-1.5 rounded-[10px] bg-well/85 px-3.5 py-2.5">
            {options.targetLabel && (
              <div className="inline-flex min-w-0 items-center gap-2">
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${style.dotClass}`} />
                <span className="truncate font-mono text-[12px] font-medium text-ink tabular-nums">
                  {options.targetLabel}
                </span>
              </div>
            )}
            {options.detail && (
              <p className="text-[12px] leading-[1.45] text-ink-3">{options.detail}</p>
            )}
          </div>
        )}
      </ModalBody>

      <ModalFooter className="gap-2">
        <ActionButton
          variant="bay"
          size="md"
          disabled={busy}
          autoFocus={tone === "danger"}
          onClick={onCancel}
          className="min-h-[44px] min-w-[88px] sm:min-h-[38px]"
        >
          <span>{cancelLabel}</span>
        </ActionButton>
        <ActionButton
          variant={style.ctaVariant}
          size="md"
          disabled={busy}
          loading={busy}
          autoFocus={tone !== "danger"}
          onClick={onConfirm}
          className="min-h-[44px] min-w-[104px] sm:min-h-[38px]"
        >
          <span>{confirmLabel}</span>
        </ActionButton>
      </ModalFooter>
    </ModalShell>
  );
}
