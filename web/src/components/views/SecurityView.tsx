import { useI18n } from "../../i18n";
import { useConsoleAuth, useConsoleTelemetry } from "../../state";
import { SecurityPanel } from "../SecurityPanel";
import { ActionButton } from "../ui/Button";
import { StatusChip } from "../ui/StatusChip";
import { ViewHeader } from "./ViewHeader";

export function SecurityView() {
  const { t, toggleLocale } = useI18n();
  const { state, setState, handleConfigSaved } = useConsoleTelemetry();
  const {
    tokenLoginAllowed,
    setPinEnabled,
    setPasskeysEnrolled,
    setTokenLoginAllowed,
    setAuthState,
    refreshAuthMeta,
  } = useConsoleAuth();

  return (
    <div className="view-enter-up flex min-h-0 flex-1 flex-col gap-5">
      <ViewHeader
        title={t("security.title")}
        description={
          tokenLoginAllowed ? t("security.tierBootstrap") : t("security.tierPasskeyOnly")
        }
        badge={
          <StatusChip tone={tokenLoginAllowed ? "signal" : "lock"} size="sm">
            {state?.config.securityTier?.toUpperCase() ?? "LAN"}
          </StatusChip>
        }
        action={
          <ActionButton
            variant="well"
            size="sm"
            onClick={toggleLocale}
            className="font-mono text-[12px]"
          >
            {t("security.langBtn")}
          </ActionButton>
        }
      />

      <SecurityPanel
        active
        layout="grid"
        hideHeader
        config={state?.config ?? null}
        onConfigSaved={handleConfigSaved}
        onPinChanged={(enabled) => setPinEnabled(enabled)}
        onPasskeyCountChanged={(count, allowTok) => {
          setPasskeysEnrolled(count > 0);
          setTokenLoginAllowed(allowTok);
        }}
        onLoggedOut={() => {
          setState(null);
          void refreshAuthMeta();
          setAuthState("locked");
        }}
      />
    </div>
  );
}
