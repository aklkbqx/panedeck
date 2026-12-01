import { Check, ChevronDown, ClipboardPaste, Copy } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import { toast } from "sonner";
import { useI18n } from "../../i18n";
import { COLLAPSE_TRANSITION } from "../../lib/motion";
import { ActionButton } from "../ui/Button";
import { FieldInput } from "../ui/FieldPrimitives";

interface PairCodeFormProps {
  collapsible: boolean;
  expanded: boolean;
  onToggleExpanded: () => void;
  pairCode: string;
  onPairCodeChange: (next: string) => void;
  submitting: boolean;
  loading: boolean;
  onExchange: (rawCode: string) => Promise<void>;
  onError: (message: string) => void;
}

export function PairCodeForm({
  collapsible,
  expanded,
  onToggleExpanded,
  pairCode,
  onPairCodeChange,
  submitting,
  loading,
  onExchange,
  onError,
}: PairCodeFormProps) {
  const { t } = useI18n();
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);

  const copyCommand = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(cmd);
      setTimeout(() => setCopiedCmd((prev) => (prev === cmd ? null : prev)), 1800);
    } catch {
      toast.error(t("lock.clipboardBlocked"));
    }
  };

  return (
    <div className="flex flex-col gap-3">
      {collapsible && (
        <ActionButton
          variant="well"
          size="md"
          onClick={onToggleExpanded}
          aria-expanded={expanded}
          className="w-full justify-between px-3.5"
        >
          <span>{expanded ? t("signin.hidePairOptions") : t("signin.showPairOptions")}</span>
          <ChevronDown
            className={`h-4 w-4 text-ink-3 transition-transform duration-200 ${
              expanded ? "rotate-180 text-signal" : ""
            }`}
          />
        </ActionButton>
      )}

      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            key="pair-form"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={COLLAPSE_TRANSITION}
            className="overflow-hidden"
          >
            <div className="flex flex-col gap-5 pt-1">
              {/* Terminal Command Copy Band */}
              <div className="flex flex-col gap-2">
                <span className="text-[12px] font-medium leading-[1.6] text-ink-3">
                  {t("signin.orTerminal")}
                </span>
                <div className="rounded-[12px] border border-line bg-well px-4 py-1">
                  {[
                    { label: "panedeck open", note: t("signin.openNote") },
                    { label: "panedeck pair", note: t("signin.pairNote") },
                  ].map(({ label, note }, idx) => (
                    <div
                      key={label}
                      className={`flex items-center justify-between gap-3 py-3 ${
                        idx === 0 ? "border-b border-line" : ""
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="select-all font-mono text-[13px] font-medium leading-[1.6] text-ink">
                          {label}
                        </div>
                        <div className="text-[12px] leading-[1.5] text-ink-3">{note}</div>
                      </div>
                      <ActionButton
                        variant="bay"
                        size="sm"
                        onClick={() => void copyCommand(label)}
                        className="min-h-[40px] w-[93px] shrink-0 text-ink-2 hover:text-ink lg:h-9 lg:min-h-0"
                      >
                        {copiedCmd === label ? (
                          <>
                            <Check className="h-4 w-4 text-lock" />
                            <span className="text-lock">{t("signin.copied")}</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-4 w-4 text-ink-2" />
                            <span>{t("signin.copy")}</span>
                          </>
                        )}
                      </ActionButton>
                    </div>
                  ))}
                </div>
                <p className="text-[11px] leading-[1.5] text-ink-3">
                  {t("signin.sourceFallbackNote")}
                </p>
              </div>

              {/* 60-bit One-Time Pairing Code Form */}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void onExchange(pairCode);
                }}
                className="flex flex-col gap-3"
              >
                <div className="flex items-end gap-2">
                  <div className="min-w-0 flex-1">
                    <FieldInput
                      id="pair-code-input"
                      label={t("signin.codeLabel")}
                      type="text"
                      mono
                      value={pairCode}
                      onChange={(e) => onPairCodeChange(e.target.value.toUpperCase())}
                      autoComplete="one-time-code"
                      autoCapitalize="characters"
                      autoCorrect="off"
                      enterKeyHint="go"
                      spellCheck={false}
                      placeholder="K7M2-9X4P-3Q8R"
                    />
                  </div>
                  <ActionButton
                    variant="well"
                    size="md"
                    disabled={submitting}
                    onClick={async () => {
                      try {
                        const clip = (await navigator.clipboard.readText()).trim();
                        const m = /#pair=([A-Za-z0-9-]+)/.exec(clip);
                        const extracted = (m?.[1] ?? clip).toUpperCase();
                        onPairCodeChange(extracted);
                        if (extracted.replace(/-/g, "").length >= 10) {
                          void onExchange(extracted);
                        }
                      } catch {
                        onError(t("lock.clipboardReadDenied"));
                      }
                    }}
                    className="w-24 shrink-0 text-ink"
                  >
                    <ClipboardPaste className="h-4 w-4 text-ink-2" />
                    <span>{t("signin.paste")}</span>
                  </ActionButton>
                </div>

                <ActionButton
                  type="submit"
                  variant={pairCode.trim() ? "signal" : "well"}
                  size="lg"
                  disabled={submitting || !pairCode.trim()}
                  loading={loading}
                  className="h-12 w-full text-[15px]"
                >
                  <span>{loading ? t("signin.pairing") : t("signin.pairBtn")}</span>
                </ActionButton>
              </form>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
