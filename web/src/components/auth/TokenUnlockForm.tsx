import { ArrowLeft, ClipboardPaste, Eye, EyeOff, KeyRound } from "lucide-react";
import { useState, type FormEvent } from "react";
import { useI18n } from "../../i18n";
import { ActionButton } from "../ui/Button";
import { FieldInput } from "../ui/FieldPrimitives";

interface TokenUnlockFormProps {
  token: string;
  onTokenChange: (next: string) => void;
  submitting: boolean;
  loading: boolean;
  onBack: () => void;
  onError: (message: string) => void;
  onSubmit: (e: FormEvent) => void;
}

export function TokenUnlockForm({
  token,
  onTokenChange,
  submitting,
  loading,
  onBack,
  onError,
  onSubmit,
}: TokenUnlockFormProps) {
  const { t } = useI18n();
  const [revealToken, setRevealToken] = useState(false);

  const handlePaste = async () => {
    try {
      const clip = (await navigator.clipboard.readText()).trim();
      if (clip) onTokenChange(clip);
    } catch {
      onError(t("lock.clipboardReadDenied"));
    }
  };

  const canSubmit = !submitting && Boolean(token.trim());

  return (
    <form onSubmit={onSubmit} className="view-enter-up flex flex-col gap-3.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor="token-input" className="text-[12.5px] font-medium text-ink-2">
          {t("signin.tokenLabel")}
        </label>
        <ActionButton
          variant="ghost"
          size="xs"
          onClick={onBack}
          className="h-7 min-h-[28px] shrink-0 px-2 text-[12px] text-signal"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>{t("signin.backToSignIn")}</span>
        </ActionButton>
      </div>

      <FieldInput
        id="token-input"
        type={revealToken ? "text" : "password"}
        mono
        value={token}
        onChange={(e) => onTokenChange(e.target.value)}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        enterKeyHint="go"
        disabled={submitting}
        placeholder={t("signin.tokenPlaceholder")}
        aria-label={t("signin.tokenLabel")}
        trailing={
          <div className="flex items-center gap-1">
            <ActionButton
              variant="well"
              size="xs"
              disabled={submitting}
              onClick={() => void handlePaste()}
              className="h-7 min-h-[28px] px-2 text-[11.5px] text-ink-2 hover:text-ink"
            >
              <ClipboardPaste className="h-3.5 w-3.5" />
              <span>{t("signin.paste")}</span>
            </ActionButton>
            <ActionButton
              variant="ghost"
              size="xs"
              iconOnly
              aria-pressed={revealToken}
              onClick={() => setRevealToken((v) => !v)}
              aria-label={revealToken ? t("signin.hideToken") : t("signin.showToken")}
              className="text-ink-3 hover:text-ink"
            >
              {revealToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            </ActionButton>
          </div>
        }
      />

      <ActionButton
        type="submit"
        variant={canSubmit ? "signal" : "bay"}
        size="lg"
        disabled={!canSubmit}
        loading={loading}
        className="h-11 w-full text-[14.5px]"
      >
        {!loading && <KeyRound className="h-4 w-4" />}
        <span>{loading ? t("lock.verifyingToken") : t("signin.tokenBtn")}</span>
      </ActionButton>
    </form>
  );
}
