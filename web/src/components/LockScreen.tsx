import { Fingerprint, KeyRound, Languages, LockOpen, Moon, QrCode, Sun } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useI18n } from "../i18n";
import { COLLAPSE_TRANSITION } from "../lib/motion";
import { PaneDeckLogo } from "./PaneDeckLogo";
import { PairCodeForm } from "./auth/PairCodeForm";
import { PasskeyUnlockForm } from "./auth/PasskeyUnlockForm";
import { PinPadForm } from "./auth/PinPadForm";
import { TokenUnlockForm } from "./auth/TokenUnlockForm";
import { useLockAuth, type LockMethod } from "./auth/useLockAuth";
import { AlertBanner } from "./ui/AlertBanner";
import { ActionButton } from "./ui/Button";
import {
  SegmentedTabPanel,
  SegmentedTabs,
  SegmentedTabsList,
  type SegmentedTabItem,
} from "./ui/FieldPrimitives";

type PrimaryAuthTab = Exclude<LockMethod, "token">;

interface LockScreenProps {
  passkeysEnrolled: boolean;
  tokenLoginAllowed: boolean;
  pinEnabled: boolean;
  autoUnlockEligible?: boolean;
  autoUnlockScope?: "localhost" | "lan" | null;
  publicHttpsUrl?: string | null;
  initialRetryAfterSec?: number;
  theme?: "dark" | "light";
  onToggleTheme?: () => void;
  onUnlocked: (opts?: { promptPasskeyEnroll?: boolean }) => void;
}

function resolveDefaultTab({
  hasPairHash,
  passkeysEnrolled,
  passkeySupportedHere,
  pinEnabled,
}: {
  hasPairHash: boolean;
  passkeysEnrolled: boolean;
  passkeySupportedHere: boolean;
  pinEnabled: boolean;
}): PrimaryAuthTab {
  if (hasPairHash) return "pair";
  if (passkeysEnrolled && passkeySupportedHere) return "passkey";
  if (pinEnabled) return "pin";
  if (passkeysEnrolled) return "passkey";
  return "pair";
}

export function LockScreen({
  passkeysEnrolled,
  tokenLoginAllowed,
  pinEnabled,
  autoUnlockEligible = false,
  autoUnlockScope = null,
  publicHttpsUrl = null,
  initialRetryAfterSec = 0,
  theme = "dark",
  onToggleTheme,
  onUnlocked,
}: LockScreenProps) {
  const { t, toggleLocale } = useI18n();

  const currentOrigin = typeof window !== "undefined" ? window.location.origin : "";
  const currentHost = typeof window !== "undefined" ? window.location.hostname : "";
  const hasInitialPairHash =
    typeof window !== "undefined" && /^#pair=[A-Za-z0-9-]+$/.test(window.location.hash);
  const isRawIpHost =
    currentHost !== "localhost" &&
    (/^(\d{1,3}\.){3}\d{1,3}$/.test(currentHost) || currentHost.includes(":"));
  const passkeySupportedHere =
    typeof window !== "undefined" &&
    window.isSecureContext &&
    typeof PublicKeyCredential !== "undefined" &&
    !isRawIpHost;

  const tabItems = useMemo<SegmentedTabItem[]>(() => {
    const items: SegmentedTabItem[] = [];
    if (passkeysEnrolled) {
      items.push({
        value: "passkey",
        label: t("signin.tabPasskey"),
        icon: <Fingerprint className="h-3.5 w-3.5 shrink-0" />,
      });
    }
    if (pinEnabled) {
      items.push({
        value: "pin",
        label: t("signin.tabPin"),
        icon: <KeyRound className="h-3.5 w-3.5 shrink-0" />,
      });
    }
    items.push({
      value: "pair",
      label: t("signin.tabPair"),
      icon: <QrCode className="h-3.5 w-3.5 shrink-0" />,
    });
    return items;
  }, [passkeysEnrolled, pinEnabled, t]);

  const [activeTab, setActiveTab] = useState<PrimaryAuthTab>(() =>
    resolveDefaultTab({
      hasPairHash: hasInitialPairHash,
      passkeysEnrolled,
      passkeySupportedHere,
      pinEnabled,
    })
  );

  useEffect(() => {
    const available = new Set(tabItems.map((i) => i.value));
    if (!available.has(activeTab)) {
      setActiveTab(
        resolveDefaultTab({
          hasPairHash: false,
          passkeysEnrolled,
          passkeySupportedHere,
          pinEnabled,
        })
      );
    }
  }, [activeTab, passkeysEnrolled, passkeySupportedHere, pinEnabled, tabItems]);

  const handlePairHashConsumed = useCallback(() => {
    setActiveTab("pair");
  }, []);

  const auth = useLockAuth({
    passkeysEnrolled,
    initialRetryAfterSec,
    onPairHashConsumed: handlePairHashConsumed,
    onUnlocked,
  });

  const effectiveMethod: LockMethod = auth.showTokenForm ? "token" : activeTab;

  const methodSubtitle =
    effectiveMethod === "token"
      ? t("signin.subToken")
      : effectiveMethod === "passkey"
        ? t("signin.subPasskey")
        : effectiveMethod === "pin"
          ? t("signin.subPin")
          : t("signin.subPair");

  const handleTabChange = (next: string) => {
    setActiveTab(next as PrimaryAuthTab);
    auth.clearError();
  };

  return (
    <div className="safe-screen flex min-h-[100dvh] flex-col bg-chassis text-ink">
      {/* Minimal Borderless Top Utility Strip */}
      <header className="mx-auto flex w-full max-w-[1120px] items-center justify-between gap-3 px-4 pt-1 pb-4 sm:px-6 lg:pt-5">
        <div className="flex min-w-0 items-center gap-2.5">
          <PaneDeckLogo size={30} split theme={theme} />
          <span className="text-[15.5px] font-semibold tracking-tight text-ink">
            {t("app.name")}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <ActionButton
            variant="well"
            size="sm"
            onClick={toggleLocale}
            aria-label={t("nav.switchLang")}
            className="h-8 min-h-[32px] px-2.5 text-[12px] text-ink-2 hover:text-ink"
          >
            <Languages className="h-3.5 w-3.5 text-ink-3" />
            <span className="font-mono font-medium">{t("nav.langShort")}</span>
          </ActionButton>
          {onToggleTheme && (
            <ActionButton
              variant="well"
              size="sm"
              iconOnly
              onClick={onToggleTheme}
              aria-label={t("nav.theme")}
              className="h-8 w-8 min-h-[32px] min-w-[32px] text-ink-2 hover:text-ink"
            >
              {theme === "dark" ? (
                <Sun className="h-3.5 w-3.5" />
              ) : (
                <Moon className="h-3.5 w-3.5" />
              )}
            </ActionButton>
          )}
        </div>
      </header>

      {/* Centered Sculpted Hardware Unlock Console */}
      <main className="mx-auto my-auto flex w-full max-w-[428px] flex-col gap-3.5 px-4 pb-6 sm:px-0">
        {autoUnlockEligible && (
          <div className="view-enter-up">
            <ActionButton
              variant="signal"
              size="lg"
              disabled={auth.submitting}
              loading={auth.submittingKind === "local"}
              onClick={auth.handleLocalUnlock}
              className="h-12 w-full rounded-[14px] text-[14.5px]"
            >
              {auth.submittingKind !== "local" && <LockOpen className="h-4 w-4" />}
              <span>
                {autoUnlockScope === "lan" ? t("signin.lanUnlockBtn") : t("signin.localUnlockBtn")}
              </span>
            </ActionButton>
          </div>
        )}

        {/* Borderless Tonal Auth Dock */}
        <section
          aria-label={t("signin.unlockTitle")}
          className="view-enter-up relative flex flex-col gap-4 overflow-hidden rounded-[20px] bg-well/85 p-5 shadow-(--specular) sm:p-6"
        >
          {/* Subtle top scan beam while verifying */}
          {auth.submitting && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 h-[2px] overflow-hidden bg-chassis/40"
            >
              <div className="stage-scan-beam h-full w-1/3 rounded-full bg-gradient-to-r from-transparent via-signal to-transparent" />
            </div>
          )}

          <div className="flex flex-col gap-0.5">
            <h1 className="text-[19px] font-semibold tracking-tight text-ink">
              {t("signin.unlockTitle")}
            </h1>
            <p className="text-[12.5px] leading-[1.55] text-ink-3">{methodSubtitle}</p>
          </div>

          {!auth.showTokenForm ? (
            tabItems.length > 1 ? (
              <SegmentedTabs
                value={activeTab}
                onValueChange={handleTabChange}
                className="flex flex-col gap-4"
              >
                <SegmentedTabsList items={tabItems} className="bg-chassis/70 p-1" />

                {passkeysEnrolled && (
                  <SegmentedTabPanel value="passkey" className="outline-none p-0">
                    <PasskeyUnlockForm
                      supported={passkeySupportedHere}
                      secondaryEmphasis={autoUnlockEligible}
                      submitting={auth.submitting}
                      loading={auth.submittingKind === "passkey"}
                      publicHttpsUrl={publicHttpsUrl}
                      showOpenHttpsCta={Boolean(publicHttpsUrl && publicHttpsUrl !== currentOrigin)}
                      onPasskeyLogin={auth.handlePasskeyLogin}
                    />
                  </SegmentedTabPanel>
                )}

                {pinEnabled && (
                  <SegmentedTabPanel value="pin" className="outline-none p-0">
                    <PinPadForm
                      pin={auth.pin}
                      onPinChange={auth.setPin}
                      submitting={auth.submitting}
                      loading={auth.submittingKind === "pin"}
                      retryCountdown={auth.retryCountdown}
                      secondaryEmphasis={autoUnlockEligible}
                      onSubmit={auth.handlePinSubmit}
                    />
                  </SegmentedTabPanel>
                )}

                <SegmentedTabPanel value="pair" className="outline-none p-0">
                  <PairCodeForm
                    pairCode={auth.pairCode}
                    onPairCodeChange={auth.setPairCode}
                    submitting={auth.submitting}
                    loading={auth.submittingKind === "pair"}
                    secondaryEmphasis={autoUnlockEligible}
                    onExchange={auth.exchangePairCode}
                    onError={auth.setErrorMsg}
                  />
                </SegmentedTabPanel>
              </SegmentedTabs>
            ) : (
              <PairCodeForm
                pairCode={auth.pairCode}
                onPairCodeChange={auth.setPairCode}
                submitting={auth.submitting}
                loading={auth.submittingKind === "pair"}
                secondaryEmphasis={autoUnlockEligible}
                onExchange={auth.exchangePairCode}
                onError={auth.setErrorMsg}
              />
            )
          ) : (
            <TokenUnlockForm
              token={auth.token}
              onTokenChange={auth.setToken}
              submitting={auth.submitting}
              loading={auth.submittingKind === "token"}
              onBack={() => {
                auth.setShowTokenForm(false);
                auth.clearError();
              }}
              onError={auth.setErrorMsg}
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
                <AlertBanner
                  tone="fault"
                  title={auth.errorMsg}
                  className="px-3.5 py-2.5 text-[12px]"
                />
              </motion.div>
            )}
          </AnimatePresence>
        </section>

        {/* Quiet Zero-Cloud Footer Strip + Optional Break-Glass Token Trigger */}
        <footer className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11.5px] text-ink-3">
          <span>{t("signin.transportFooterShort")}</span>
          {tokenLoginAllowed && !auth.showTokenForm && (
            <ActionButton
              variant="ghost"
              size="xs"
              onClick={() => {
                auth.setShowTokenForm(true);
                auth.clearError();
              }}
              className="h-auto min-h-0 shrink-0 px-1 py-0.5 text-[11.5px] text-signal hover:underline"
            >
              {t("signin.useToken")}
            </ActionButton>
          )}
        </footer>
      </main>
    </div>
  );
}
