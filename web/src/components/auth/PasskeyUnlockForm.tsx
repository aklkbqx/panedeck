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
      <ActionButton
        variant={secondaryEmphasis ? "well" : "ink"}
        size="lg"
        disabled={submitting}
        loading={loading}
        onClick={onPasskeyLogin}
        className={`h-12 w-full text-[15px] ${secondaryEmphasis ? "text-ink" : ""}`}
      >
        {!loading && <Fingerprint className="h-4 w-4" />}
        <span>{loading ? t("signin.passkeyBusy") : t("signin.passkeyBtn")}</span>
      </ActionButton>
    );
  }

  return (
    <div className="flex flex-col gap-2 rounded-[12px] border border-line bg-well px-4 py-3 text-[12.5px] leading-[1.55] text-ink-2">
      <div className="flex items-start gap-2.5">
        <Fingerprint className="mt-0.5 h-4 w-4 shrink-0 text-ink-3" />
        <span>{t("signin.passkeyHttpsHint")}</span>
      </div>
      {showOpenHttpsCta && publicHttpsUrl && (
        <a
          href={publicHttpsUrl}
          className="tactile inline-flex h-10 items-center justify-center gap-2 rounded-[8px] bg-bay px-3 text-[13px] font-medium text-signal hover:bg-keycap-hover"
        >
          <ExternalLink className="h-3.5 w-3.5" />
          <span>{t("signin.openHttpsBtn")}</span>
        </a>
      )}
    </div>
  );
}
