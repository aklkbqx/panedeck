import { Eye, EyeOff, KeyRound } from "lucide-react";
import { useState, type FormEvent } from "react";
import { useI18n } from "../../i18n";
import { ActionButton } from "../ui/Button";
import { FieldInput } from "../ui/FieldPrimitives";

interface PinPadFormProps {
  pin: string;
  onPinChange: (next: string) => void;
  submitting: boolean;
  loading: boolean;
  onSubmit: (e: FormEvent) => void;
}

export function PinPadForm({
  pin,
  onPinChange,
  submitting,
  loading,
  onSubmit,
}: PinPadFormProps) {
  const { t } = useI18n();
  const [revealPin, setRevealPin] = useState(false);

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-2.5">
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <FieldInput
            id="signin-pin-input"
            label={t("signin.pinLabel")}
            type={revealPin ? "text" : "password"}
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={8}
            mono
            autoComplete="current-password"
            enterKeyHint="go"
            value={pin}
            onChange={(e) => onPinChange(e.target.value.replace(/\D/g, "").slice(0, 8))}
            placeholder={t("signin.pinPlaceholder")}
            inputClassName="h-12 text-[18px] tracking-[0.22em] placeholder:text-[14px] placeholder:tracking-normal"
            trailing={
              <ActionButton
                variant="ghost"
                size="sm"
                iconOnly
                onClick={() => setRevealPin((v) => !v)}
                aria-label="Toggle PIN visibility"
                className="text-ink-3 hover:text-ink"
              >
                {revealPin ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </ActionButton>
            }
          />
        </div>
        <ActionButton
          type="submit"
          variant={pin.length >= 6 ? "signal" : "well"}
          size="lg"
          disabled={submitting || pin.length < 6}
          loading={loading}
          className="h-10 shrink-0 px-4 text-[14px]"
        >
          {!loading && <KeyRound className="h-4 w-4" />}
          <span>{loading ? t("signin.pinBusy") : t("signin.pinBtn")}</span>
        </ActionButton>
      </div>
    </form>
  );
}
