import { KeyRound } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState, type FormEvent } from "react";
import { useI18n } from "../../i18n";
import { COLLAPSE_TRANSITION } from "../../lib/motion";
import { ActionButton } from "../ui/Button";
import { FieldInput } from "../ui/FieldPrimitives";

interface PinSectionProps {
  pinEnabled: boolean;
  pinUpdatedAt?: string;
  busy: string | null;
  onSavePin: (newPin: string, confirmPin: string) => Promise<boolean>;
  onRemovePin: () => Promise<void>;
}

export function PinSection({
  pinEnabled,
  pinUpdatedAt,
  busy,
  onSavePin,
  onRemovePin,
}: PinSectionProps) {
  const { t, locale } = useI18n();
  const [editingPin, setEditingPin] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await onSavePin(newPin, confirmPin);
    if (ok) {
      setNewPin("");
      setConfirmPin("");
      setEditingPin(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <KeyRound className="h-[18px] w-[18px] shrink-0 text-ink" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[14.5px] font-medium text-ink">
                {t("security.quickPinTitle")}
              </span>
              <span
                className={`text-[12px] font-medium ${pinEnabled ? "text-lock" : "text-ink-3"}`}
              >
                {pinEnabled ? t("security.active") : t("security.notSet")}
              </span>
            </div>
            <div className="text-[12px] text-ink-3">
              {pinEnabled && pinUpdatedAt
                ? t("security.pinUpdatedMeta", {
                    date: new Date(pinUpdatedAt).toLocaleDateString(
                      locale === "th" ? "th-TH" : "en-US"
                    ),
                  })
                : t("security.pinUnsetDesc")}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {pinEnabled && !editingPin && (
            confirmRemove ? (
              <div className="flex items-center gap-1.5">
                <ActionButton
                  variant="fault"
                  size="sm"
                  disabled={busy !== null}
                  loading={busy === "pin:del"}
                  onClick={() => {
                    setConfirmRemove(false);
                    void onRemovePin();
                  }}
                >
                  <span>{t("security.confirmRemove")}</span>
                </ActionButton>
                <ActionButton
                  variant="well"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => setConfirmRemove(false)}
                >
                  <span>{t("security.cancel")}</span>
                </ActionButton>
              </div>
            ) : (
              <ActionButton
                variant="fault-ghost"
                size="sm"
                disabled={busy !== null}
                loading={busy === "pin:del"}
                onClick={() => setConfirmRemove(true)}
                className="px-2.5 text-[12px]"
              >
                <span>{t("security.remove")}</span>
              </ActionButton>
            )
          )}
          <ActionButton
            variant="bay"
            size="sm"
            disabled={busy !== null}
            onClick={() => {
              setConfirmRemove(false);
              setEditingPin((v) => !v);
              setNewPin("");
              setConfirmPin("");
            }}
            className="text-ink"
          >
            {editingPin
              ? t("security.cancel")
              : pinEnabled
                ? t("security.changePin")
                : t("security.setPin")}
          </ActionButton>
        </div>
      </div>

      <AnimatePresence initial={false}>
        {editingPin && (
          <motion.form
            key="pin-editor-form"
            onSubmit={handleSubmit}
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={COLLAPSE_TRANSITION}
            className="overflow-hidden"
          >
            <div className="flex flex-col gap-2.5 rounded-[12px] bg-chassis/60 p-3">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <FieldInput
                  type="password"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={8}
                  mono
                  value={newPin}
                  onChange={(e) => setNewPin(e.target.value.replace(/\D/g, "").slice(0, 8))}
                  placeholder={t("security.newPinPlaceholder")}
                  aria-label={t("security.newPinPlaceholder")}
                />
                <FieldInput
                  type="password"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={8}
                  mono
                  value={confirmPin}
                  onChange={(e) => setConfirmPin(e.target.value.replace(/\D/g, "").slice(0, 8))}
                  placeholder={t("security.confirmPinPlaceholder")}
                  aria-label={t("security.confirmPinPlaceholder")}
                />
              </div>
              <ActionButton
                type="submit"
                variant="signal"
                size="md"
                disabled={busy !== null || newPin.length < 6 || confirmPin.length < 6}
                loading={busy === "pin:save"}
                className="w-full"
              >
                <span>{t("security.savePin")}</span>
              </ActionButton>
            </div>
          </motion.form>
        )}
      </AnimatePresence>
    </div>
  );
}
