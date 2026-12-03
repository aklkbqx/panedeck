import { TextArea } from "@heroui/react/textarea";
import { AlertTriangle, Clipboard, Download, Send } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useI18n } from "../../i18n";
import { MAX_CLIPBOARD_BYTES, utf8ByteLength } from "../../lib/remote/remote-input-encoder";
import { ActionButton } from "../ui/Button";
import { ModalBody, ModalFooter, ModalHeader, ModalShell } from "../ui/ModalShell";
import { StatusChip } from "../ui/StatusChip";

interface RemoteClipboardModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSendToHost: (text: string) => boolean;
  onFetchFromHost: () => Promise<string | null>;
}

/**
 * Explicit-only clipboard sync sheet (zero silent auto-push per #7, 64 KB UTF-8 hard cap).
 * Backed by PaneDeck ModalShell + HeroUI v3 TextArea.
 */
export function RemoteClipboardModal({
  open,
  onOpenChange,
  onSendToHost,
  onFetchFromHost,
}: RemoteClipboardModalProps) {
  const { t } = useI18n();
  const [text, setText] = useState("");
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  useEffect(() => {
    if (open) setFetchError(null);
  }, [open]);

  const byteCount = utf8ByteLength(text);
  const tooLarge = byteCount > MAX_CLIPBOARD_BYTES;

  const handleSend = () => {
    if (!text) return;
    if (tooLarge) {
      toast.error(t("remote.clipTooLarge"));
      return;
    }
    const ok = onSendToHost(text);
    if (ok) {
      toast.success(t("remote.clipSent", { bytes: byteCount }));
      onOpenChange(false);
    } else {
      toast.error(t("remote.clipTooLarge"));
    }
  };

  const handleFetch = async () => {
    if (fetching) return;
    setFetching(true);
    setFetchError(null);
    const remoteText = await onFetchFromHost();
    setFetching(false);
    if (remoteText !== null) {
      setText(remoteText);
      try {
        await navigator.clipboard?.writeText(remoteText);
      } catch {
        // Mobile Safari may require manual copy from TextArea
      }
      toast.success(t("remote.clipFetched"));
    } else {
      const msg = t("remote.clipFetchFailed");
      setFetchError(msg);
      toast.error(msg);
    }
  };

  const handlePasteFromPhone = async () => {
    try {
      const clip = await navigator.clipboard?.readText();
      if (typeof clip === "string") setText(clip);
    } catch {
      toast.info(t("lock.clipboardReadDenied"));
    }
  };

  return (
    <ModalShell
      open={open}
      onOpenChange={onOpenChange}
      maxWidthClass="w-[min(460px,calc(100vw-24px))]"
      zIndexClass="z-[100020]"
    >
      <ModalHeader
        leading={
          <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-signal-dim text-signal">
            <Clipboard className="h-4 w-4" />
          </span>
        }
        title={t("remote.clipTitle")}
        description={t("remote.clipDesc")}
        onClose={() => onOpenChange(false)}
      />

      <ModalBody className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11.5px] text-ink-3">{t("remote.clipExplicitNote")}</span>
          <StatusChip tone={tooLarge ? "fault" : "neutral"} size="xs">
            {t("remote.clipBytes", { used: byteCount, max: MAX_CLIPBOARD_BYTES })}
          </StatusChip>
        </div>

        <TextArea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={6}
          placeholder={t("remote.clipPlaceholder")}
          aria-label={t("remote.clipTitle")}
          className="w-full rounded-[12px] bg-bay p-3 font-mono text-[14px] text-ink placeholder:text-ink-4 shadow-none outline-none focus:ring-1 focus:ring-signal/70"
        />

        <div className="flex flex-wrap items-center gap-2">
          <ActionButton variant="well" size="sm" onClick={() => void handlePasteFromPhone()}>
            <Clipboard className="h-3.5 w-3.5" />
            <span>{t("signin.paste")}</span>
          </ActionButton>
          <ActionButton
            variant="bay"
            size="sm"
            loading={fetching}
            onClick={() => void handleFetch()}
          >
            {!fetching && <Download className="h-3.5 w-3.5" />}
            <span>{t("remote.clipFetch")}</span>
          </ActionButton>
        </div>

        {fetchError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-[10px] bg-fault-dim/80 px-3 py-2 text-[12px] leading-[1.45] text-fault"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{fetchError}</span>
          </div>
        )}
      </ModalBody>

      <ModalFooter>
        <ActionButton variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
          {t("settingsDlg.cancel")}
        </ActionButton>
        <ActionButton
          variant="signal"
          size="sm"
          disabled={!text || tooLarge}
          onClick={handleSend}
        >
          <Send className="h-3.5 w-3.5" />
          <span>{t("remote.clipSend")}</span>
        </ActionButton>
      </ModalFooter>
    </ModalShell>
  );
}
