import { Check, Copy, ShieldCheck, Trash2 } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import { toast } from "sonner";
import { useI18n } from "../../i18n";
import type { PublicPasskeyView } from "../../lib/api";
import { COLLAPSE_TRANSITION } from "../../lib/motion";
import { QrSvg } from "../QrSvg";
import { ActionButton } from "../ui/Button";
import { FieldInput } from "../ui/FieldPrimitives";

export interface PairQrData {
  formatted: string;
  url: string;
  expiresAt: number;
}

interface PasskeySectionProps {
  passkeys: PublicPasskeyView[];
  label: string;
  onLabelChange: (next: string) => void;
  busy: string | null;
  pairData: PairQrData | null;
  pairSecLeft: number;
  onRegisterPasskey: () => void;
  onDeletePasskey: (id: string) => void;
  onIssuePair: () => void;
}

export function PasskeySection({
  passkeys,
  label,
  onLabelChange,
  busy,
  pairData,
  pairSecLeft,
  onRegisterPasskey,
  onDeletePasskey,
  onIssuePair,
}: PasskeySectionProps) {
  const { t, locale } = useI18n();
  const [copied, setCopied] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  return (
    <div className="flex flex-col gap-2">
      {passkeys.length === 0 ? (
        <div className="flex items-center justify-between gap-3 rounded-[10px] bg-chassis/55 px-3.5 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <ShieldCheck className="h-[18px] w-[18px] shrink-0 text-ink" />
            <div className="min-w-0">
              <div className="text-[14.5px] font-medium text-ink">{t("security.noPasskey")}</div>
              <div className="text-[12px] text-ink-3">{t("security.noPasskeySub")}</div>
            </div>
          </div>
          <span className="shrink-0 text-[12.5px] font-medium text-signal">
            {t("security.setupBadge")}
          </span>
        </div>
      ) : (
        passkeys.map((pk) => {
          const deleting = busy === `pk:del:${pk.id}`;
          const isConfirming = confirmDeleteId === pk.id;
          return (
            <div
              key={pk.id}
              className="flex items-center justify-between gap-3 rounded-[10px] bg-chassis/55 px-3.5 py-3"
            >
              <div className="flex min-w-0 items-center gap-3">
                <ShieldCheck className="h-[18px] w-[18px] shrink-0 text-ink" />
                <div className="min-w-0">
                  <div className="truncate text-[14.5px] font-medium text-ink">{pk.label}</div>
                  <div className="text-[12px] text-ink-3">
                    FIDO2 Passkey{pk.rpId ? ` · ${pk.rpId}` : ""} ·{" "}
                    {pk.backedUp ? "Synced" : "Hardware"} ·{" "}
                    {new Date(pk.createdAt).toLocaleDateString(
                      locale === "th" ? "th-TH" : "en-US"
                    )}
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {!isConfirming && (
                  <span className="text-[12.5px] font-medium text-lock">{t("security.active")}</span>
                )}
                {isConfirming ? (
                  <div className="flex items-center gap-1.5">
                    <ActionButton
                      variant="fault"
                      size="sm"
                      disabled={busy !== null}
                      loading={deleting}
                      onClick={() => {
                        setConfirmDeleteId(null);
                        onDeletePasskey(pk.id);
                      }}
                      className="min-h-[36px] px-2.5 text-[12px]"
                    >
                      {t("security.confirmDelete")}
                    </ActionButton>
                    <ActionButton
                      variant="well"
                      size="sm"
                      disabled={busy !== null}
                      onClick={() => setConfirmDeleteId(null)}
                      className="min-h-[36px] px-2.5 text-[12px]"
                    >
                      {t("security.cancel")}
                    </ActionButton>
                  </div>
                ) : (
                  <ActionButton
                    variant="fault-ghost"
                    size="sm"
                    iconOnly
                    disabled={busy !== null}
                    loading={deleting}
                    onClick={() => setConfirmDeleteId(pk.id)}
                    className="h-10 w-10 rounded-[8px] text-ink-3 lg:h-8 lg:w-8"
                    aria-label={`Delete ${pk.label}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </ActionButton>
                )}
              </div>
            </div>
          );
        })
      )}

      <div className="flex flex-col gap-2.5 pt-3">
        <FieldInput
          type="text"
          value={label}
          onChange={(e) => onLabelChange(e.target.value)}
          maxLength={48}
          placeholder={t("security.deviceLabelPlaceholder")}
          aria-label={t("security.deviceLabelPlaceholder")}
        />
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <ActionButton
            variant="signal"
            size="lg"
            disabled={busy !== null}
            loading={busy === "pk:add"}
            onClick={onRegisterPasskey}
            className="w-full"
          >
            <span>{busy === "pk:add" ? t("security.enrolling") : t("security.addPasskey")}</span>
          </ActionButton>
          <ActionButton
            variant="bay"
            size="lg"
            disabled={busy !== null}
            loading={busy === "pair"}
            onClick={onIssuePair}
            className="w-full text-ink"
          >
            <span>{busy === "pair" ? t("security.generatingQr") : t("security.pairDevice")}</span>
          </ActionButton>
        </div>
      </div>

      <AnimatePresence initial={false}>
        {pairData && (
          <motion.div
            key="pair-qr-card"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={COLLAPSE_TRANSITION}
            className="overflow-hidden"
          >
            <div className="mt-3 flex flex-col items-center gap-3 rounded-[12px] bg-bay/80 p-3.5 sm:flex-row">
              <QrSvg text={pairData.url} size={128} label="PaneDeck Pairing QR Code" />
              <div className="flex min-w-0 flex-1 flex-col gap-1.5 text-center sm:text-left">
                <div className="select-all font-mono text-[16px] font-medium tracking-wider text-signal">
                  {pairData.formatted}
                </div>
                <div className="text-[12px] text-ink-3 tabular-nums">
                  {t("security.expiresIn")}{" "}
                  <strong className="font-mono text-ink">{pairSecLeft}s</strong>
                </div>
                <ActionButton
                  variant="well"
                  size="xs"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(pairData.url);
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1800);
                    } catch {
                      toast.error(t("security.clipboardBlocked"));
                    }
                  }}
                  className="min-h-[40px] self-center px-3 text-ink-2 hover:text-ink sm:self-start lg:h-8 lg:min-h-0"
                >
                  {copied ? (
                    <Check className="h-3.5 w-3.5 text-lock" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  <span>{copied ? t("security.copied") : t("security.copyLink")}</span>
                </ActionButton>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
