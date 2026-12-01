import { Eye, EyeOff, KeyRound } from "lucide-react";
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
  onSubmit: (e: FormEvent) => void;
}

export function TokenUnlockForm({
  token,
  onTokenChange,
  submitting,
  loading,
  onBack,
  onSubmit,
}: TokenUnlockFormProps) {
  const { t } = useI18n();
  const [revealToken, setRevealToken] = useState(false);

  return (
    <form
      key="token-form"
      onSubmit={onSubmit}
      className="view-enter-right flex flex-col gap-3"
    >
      <div className="flex items-center justify-between">
        <label htmlFor="token-input" className="text-[13px] font-medium leading-[1.6] text-ink-2">
          {t("signin.tokenLabel")}
        </label>
        <ActionButton
          variant="ghost"
          size="xs"
          onClick={onBack}
          className="h-auto min-h-0 px-1 py-0.5 text-[12px] text-signal hover:[--button-bg:transparent] hover:underline"
        >
          {t("signin.backToPair")}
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
        placeholder={t("signin.tokenPlaceholder")}
        aria-label={t("signin.tokenLabel")}
        trailing={
          <ActionButton
            variant="ghost"
            size="sm"
            iconOnly
            onClick={() => setRevealToken((v) => !v)}
            aria-label="Toggle token visibility"
            className="text-ink-3 hover:text-ink"
          >
            {revealToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </ActionButton>
        }
      />
      <ActionButton
        type="submit"
        variant="signal"
        size="lg"
        disabled={submitting || !token.trim()}
        loading={loading}
        className="h-12 w-full text-[15px]"
      >
        {!loading && <KeyRound className="h-4 w-4" />}
        <span>{loading ? t("lock.verifyingToken") : t("signin.tokenBtn")}</span>
      </ActionButton>
    </form>
  );
}
