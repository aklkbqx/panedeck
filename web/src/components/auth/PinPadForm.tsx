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
  retryCountdown?: number;
  secondaryEmphasis?: boolean;
  onSubmit: (e: FormEvent) => void;
}

const PIN_SLOTS = [0, 1, 2, 3, 4, 5, 6, 7] as const;

export function PinPadForm({
  pin,
  onPinChange,
  submitting,
  loading,
  retryCountdown = 0,
  secondaryEmphasis = false,
  onSubmit,
}: PinPadFormProps) {
  const { t } = useI18n();
  const [revealPin, setRevealPin] = useState(false);
  const [focused, setFocused] = useState(false);

  const activeIndex = Math.min(pin.length, PIN_SLOTS.length - 1);
  const canSubmit = !submitting && retryCountdown <= 0 && pin.length >= 6;

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="signin-pin-input"
            className="text-[12.5px] font-medium text-ink-2"
          >
            {t("signin.pinLabel")}
          </label>
          <ActionButton
            variant="ghost"
            size="xs"
            aria-pressed={revealPin}
            onClick={() => setRevealPin((v) => !v)}
            aria-label={revealPin ? t("signin.hidePin") : t("signin.showPin")}
            className="h-7 min-h-[28px] px-2 text-[11.5px] text-ink-3 hover:text-ink"
          >
            {revealPin ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            <span>{revealPin ? t("signin.hideValue") : t("signin.showValue")}</span>
          </ActionButton>
        </div>

        {/* Tactile 6+2 recessed hardware PIN slots backed by accessible HeroUI FieldInput */}
        <div className="relative">
          <div
            aria-hidden="true"
            className="grid grid-cols-8 gap-1.5 sm:gap-2"
          >
            {PIN_SLOTS.map((idx) => {
              const digit = pin[idx];
              const isFilled = digit !== undefined;
              const isOptional = idx >= 6;
              const isCurrent = focused && idx === activeIndex && pin.length < 8;
              const isLastFilledFocused = focused && pin.length === 8 && idx === 7;

              return (
                <div
                  key={idx}
                  className={`flex h-12 items-center justify-center rounded-[10px] transition-[background-color,box-shadow] duration-150 ${
                    isFilled
                      ? "bg-bay shadow-(--specular)"
                      : isOptional && pin.length < 6
                        ? "bg-chassis/60"
                        : "bg-bay/85"
                  } ${
                    isCurrent || isLastFilledFocused
                      ? "shadow-[inset_0_-2px_0_var(--signal)]"
                      : ""
                  }`}
                >
                  {isFilled ? (
                    revealPin ? (
                      <span className="font-mono text-[17px] font-semibold tabular-nums text-ink">
                        {digit}
                      </span>
                    ) : (
                      <span className="h-2.5 w-2.5 rounded-full bg-signal transition-transform duration-150" />
                    )
                  ) : isCurrent ? (
                    <span className="status-pulse h-4 w-[2px] rounded-full bg-signal" />
                  ) : isOptional && pin.length < 6 ? (
                    <span className="h-1 w-1 rounded-full bg-ink-4/45" />
                  ) : null}
                </div>
              );
            })}
          </div>

          {/* Transparent accessible HeroUI input overlay spanning full slot grid */}
          <div className="absolute inset-0">
            <FieldInput
              id="signin-pin-input"
              aria-label={t("signin.pinLabel")}
              type={revealPin ? "text" : "password"}
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={8}
              size="lg"
              mono
              autoComplete="one-time-code"
              enterKeyHint="go"
              disabled={submitting}
              value={pin}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              onChange={(e) => onPinChange(e.target.value.replace(/\D/g, "").slice(0, 8))}
              inputClassName="h-12 w-full cursor-text opacity-0 [--input-bg:transparent] [&:-webkit-autofill]:[box-shadow:0_0_0_1000px_transparent_inset]! [&:autofill]:[box-shadow:0_0_0_1000px_transparent_inset]!"
            />
          </div>
        </div>
      </div>

      <ActionButton
        type="submit"
        variant={canSubmit ? (secondaryEmphasis ? "ink" : "signal") : "bay"}
        size="lg"
        disabled={!canSubmit}
        loading={loading}
        className="h-11 w-full text-[14.5px]"
      >
        {!loading && <KeyRound className="h-4 w-4" />}
        <span>
          {loading
            ? t("signin.pinBusy")
            : retryCountdown > 0
              ? `${t("signin.pinBtn")} (${retryCountdown}s)`
              : t("signin.pinBtn")}
        </span>
      </ActionButton>
    </form>
  );
}
