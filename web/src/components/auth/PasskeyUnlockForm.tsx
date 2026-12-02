import { ExternalLink, Fingerprint } from "lucide-react";
import { useI18n } from "../../i18n";
import { ActionButton } from "../ui/Button";

interface PasskeyUnlockFormProps {
  supported: boolean;
  secondaryEmphasis: boolean;
  submitting: boolean;
  loading: boolean;
  publicHttpsUrl: string | null;
  showOpenHttpsCta: boolean;
  onPasskeyLogin: () => void;
}

export function PasskeyUnlockForm({
  supported,
  secondaryEmphasis,
  submitting,
  loading,
  publicHttpsUrl,
  showOpenHttpsCta,
  onPasskeyLogin,
}: PasskeyUnlockFormProps) {
  const { t } = useI18n();

  if (supported) {
    return (
      <div className="flex flex-col gap-3.5">
        <p className="text-[12.5px] leading-[1.55] text-ink-3">
          {t("signin.passkeyDesc")}
        </p>
        <ActionButton
          variant={secondaryEmphasis ? "ink" : "signal"}
          size="lg"
          disabled={submitting}
          loading={loading}
          onClick={onPasskeyLogin}
          className="h-12 w-full text-[14.5px]"
        >
          {!loading && <Fingerprint className="h-[18px] w-[18px]" />}
          <span>{loading ? t("signin.passkeyBusy") : t("signin.passkeyBtn")}</span>
        </ActionButton>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 rounded-[14px] bg-bay/85 p-4 text-[12.5px] leading-[1.55] text-ink-2">
      <div className="flex items-start gap-2.5">
        <Fingerprint className="mt-0.5 h-4 w-4 shrink-0 text-signal" />
        <span>{t("signin.passkeyHttpsHint")}</span>
      </div>
      {showOpenHttpsCta && publicHttpsUrl && (
        <a
          href={publicHttpsUrl}
          className="tactile inline-flex h-10 items-center justify-center gap-2 rounded-[10px] bg-signal-dim px-3.5 text-[13px] font-semibold text-signal hover:bg-signal hover:text-signal-fg"
        >
          <ExternalLink className="h-3.5 w-3.5" />
          <span>{t("signin.openHttpsBtn")}</span>
        </a>
      )}
    </div>
  );
}
