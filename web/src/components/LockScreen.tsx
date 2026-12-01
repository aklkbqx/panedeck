import { LockOpen } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useI18n } from "../i18n";
import { COLLAPSE_TRANSITION } from "../lib/motion";
import { PaneDeckLogo } from "./PaneDeckLogo";
import { PairCodeForm } from "./auth/PairCodeForm";
import { PasskeyUnlockForm } from "./auth/PasskeyUnlockForm";
import { PinPadForm } from "./auth/PinPadForm";
import { SignInHostDiagram } from "./auth/SignInHostDiagram";
import { TokenUnlockForm } from "./auth/TokenUnlockForm";
import { useLockAuth } from "./auth/useLockAuth";
import { AlertBanner } from "./ui/AlertBanner";
import { ActionButton } from "./ui/Button";

interface LockScreenProps {
  passkeysEnrolled: boolean;
  tokenLoginAllowed: boolean;
  pinEnabled: boolean;
  autoUnlockEligible?: boolean;
  autoUnlockScope?: "localhost" | "lan" | null;
  publicHttpsUrl?: string | null;
  initialRetryAfterSec?: number;
  theme?: "dark" | "light";
  onUnlocked: (opts?: { promptPasskeyEnroll?: boolean }) => void;
}

export function LockScreen({
  passkeysEnrolled,
  tokenLoginAllowed,
  pinEnabled,
  autoUnlockEligible = false,
  autoUnlockScope = null,
  publicHttpsUrl = null,
  initialRetryAfterSec = 0,
  theme,
  onUnlocked,
}: LockScreenProps) {
  const { t } = useI18n();
  const auth = useLockAuth({
    passkeysEnrolled,
    pinEnabled,
    autoUnlockEligible,
    initialRetryAfterSec,
    onUnlocked,
  });

  const currentOrigin = typeof window !== "undefined" ? window.location.origin : "";
  const currentHost = typeof window !== "undefined" ? window.location.hostname : "";
  const isRawIpHost =
    currentHost !== "localhost" &&
    (/^(\d{1,3}\.){3}\d{1,3}$/.test(currentHost) || currentHost.includes(":"));
  const passkeySupportedHere =
    typeof window !== "undefined" &&
    window.isSecureContext &&
    typeof PublicKeyCredential !== "undefined" &&
    !isRawIpHost;
  const hostLabel =
    typeof window !== "undefined" && window.location.host
      ? window.location.host
      : "panedeck.local:3190";

  return (
    <div className="safe-screen flex min-h-[100dvh] items-start justify-center bg-chassis text-ink lg:items-center">
      <div className="mx-auto grid w-full max-w-[1280px] grid-cols-1 items-start px-5 py-2 sm:px-6 sm:py-4 lg:grid-cols-[minmax(0,1.04fr)_1px_minmax(0,1fr)] lg:items-center lg:gap-8 lg:px-8 lg:py-6 xl:gap-12 xl:px-16 xl:py-8">
        <section className="view-enter-up flex min-w-0 flex-col gap-4 pb-5 lg:gap-5 lg:pb-0">
          <div className="flex items-center gap-3">
            <PaneDeckLogo size={44} split theme={theme} />
            <div className="min-w-0">
              <div className="text-[20px] font-medium leading-[1.4] text-ink">{t("app.name")}</div>
              <div className="truncate font-mono text-[12px] leading-[1.6] text-ink-3">
                {hostLabel} · {t("signin.localHost")}
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <h1 className="text-[28px] font-medium leading-[1.22] tracking-tight text-ink sm:text-[42px] xl:text-[48px]">
              {t("signin.headline")}
            </h1>
            <p className="text-[14.5px] leading-[1.55] text-ink-2 sm:text-[15px] sm:leading-[1.6]">
              {t("signin.subhead")}
            </p>
          </div>

          <div className="hidden w-full max-w-[480px] sm:block">
            <SignInHostDiagram hostLabel={hostLabel} />
          </div>

          <div className="flex items-center gap-2 font-mono text-[12px] font-medium leading-[1.6] text-ink-2">
            <span className="status-pulse h-2 w-2 shrink-0 rounded-full bg-lock" />
            <span>{t("signin.transportFooter")}</span>
          </div>
        </section>

        <div
          className="hidden max-h-[640px] min-h-[420px] w-px self-stretch bg-line lg:block"
          aria-hidden="true"
        />

        <section className="view-enter-up-delay flex min-w-0 flex-col gap-4 border-t border-line pt-5 lg:gap-5 lg:border-t-0 lg:pt-0">
          <div className="flex flex-col gap-1">
            <h2 className="text-[20px] font-medium leading-[1.4] text-ink">{t("signin.formTitle")}</h2>
            <p className="text-[13px] leading-[1.6] text-ink-3">{t("signin.formSub")}</p>
          </div>

          {autoUnlockEligible && (
            <ActionButton
              variant="signal"
              size="lg"
              disabled={auth.submitting}
              loading={auth.submittingKind === "local"}
              onClick={auth.handleLocalUnlock}
              className="h-12 w-full text-[15px]"
            >
              {auth.submittingKind !== "local" && <LockOpen className="h-4 w-4" />}
              <span>
                {autoUnlockScope === "lan" ? t("signin.lanUnlockBtn") : t("signin.localUnlockBtn")}
              </span>
            </ActionButton>
          )}

          {pinEnabled && !auth.showTokenForm && (
            <PinPadForm
              pin={auth.pin}
              onPinChange={auth.setPin}
              submitting={auth.submitting}
              loading={auth.submittingKind === "pin"}
              onSubmit={auth.handlePinSubmit}
            />
          )}

          <PasskeyUnlockForm
            supported={passkeySupportedHere}
            secondaryEmphasis={autoUnlockEligible || pinEnabled}
            submitting={auth.submitting}
            loading={auth.submittingKind === "passkey"}
            publicHttpsUrl={publicHttpsUrl}
            showOpenHttpsCta={Boolean(publicHttpsUrl && publicHttpsUrl !== currentOrigin)}
            onPasskeyLogin={auth.handlePasskeyLogin}
          />

          <div className="h-px w-full bg-line" />

          {!auth.showTokenForm ? (
            <PairCodeForm
              collapsible={pinEnabled || autoUnlockEligible}
              expanded={auth.showPairSection}
              onToggleExpanded={() => auth.setShowPairSection((v) => !v)}
              pairCode={auth.pairCode}
              onPairCodeChange={auth.setPairCode}
              submitting={auth.submitting}
              loading={auth.submittingKind === "pair"}
              onExchange={auth.exchangePairCode}
              onError={auth.setErrorMsg}
            />
          ) : (
            <TokenUnlockForm
              token={auth.token}
              onTokenChange={auth.setToken}
              submitting={auth.submitting}
              loading={auth.submittingKind === "token"}
              onBack={() => {
                auth.setShowTokenForm(false);
                auth.setErrorMsg(null);
              }}
              onSubmit={auth.handleTokenSubmit}
            />
          )}

          <AnimatePresence initial={false}>
            {auth.errorMsg && (
              <motion.div
                key="signin-error"
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={COLLAPSE_TRANSITION}
                className="overflow-hidden"
              >
                <AlertBanner tone="fault" title={auth.errorMsg} className="px-3.5 py-2.5 text-[12px]" />
              </motion.div>
            )}
          </AnimatePresence>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[12px] leading-[1.6]">
            <span className="text-ink-3">{t("signin.tierFooter")}</span>
            {tokenLoginAllowed && !auth.showTokenForm && (
              <ActionButton
                variant="ghost"
                size="xs"
                onClick={() => {
                  auth.setShowTokenForm(true);
                  auth.setErrorMsg(null);
                }}
                className="h-auto min-h-0 shrink-0 px-1 py-0.5 text-[12px] text-signal hover:[--button-bg:transparent] hover:underline"
              >
                {t("signin.useToken")}
              </ActionButton>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
