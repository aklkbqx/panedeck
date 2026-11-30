import { startAuthentication } from "@simplewebauthn/browser";
import { classifyWebAuthnError } from "../lib/webauthn-error";
import {
  Check,
  ChevronDown,
  ClipboardPaste,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Fingerprint,
  KeyRound,
  Loader2,
  LockOpen,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { useI18n } from "../i18n";
import {
  postAuthLocalUnlock,
  postAuthLoginPin,
  postAuthLoginToken,
  postAuthPairExchange,
  postPasskeyLoginOptions,
  postPasskeyLoginVerify,
} from "../lib/api";
import { COLLAPSE_TRANSITION } from "../lib/motion";
import { PaneDeckLogo } from "./PaneDeckLogo";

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

/**
 * Screen 3 — Sign-In & Quick-Pair Gate:
 * - Zero-click Localhost/LAN unlock CTA when eligible, plus 6-8 digit PIN + FIDO2 Passkey
 * - Scoped loading states (`local` | `pin` | `passkey` | `pair` | `token`) so only the clicked action spins
 * - Architectural 2-beat entrance + animated FIDO2 LAN signal pulse + form swap crossfade
 */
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
  const [showTokenForm, setShowTokenForm] = useState(false);
  const [showPairSection, setShowPairSection] = useState(!(pinEnabled || autoUnlockEligible));
  const [pin, setPin] = useState("");
  const [revealPin, setRevealPin] = useState(false);
  const [pairCode, setPairCode] = useState("");
  const [token, setToken] = useState("");
  const [revealToken, setRevealToken] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);
  const [submittingKind, setSubmittingKind] = useState<
    "local" | "pin" | "passkey" | "pair" | "token" | null
  >(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(
    initialRetryAfterSec > 0 ? `Too many attempts. Retry in ${initialRetryAfterSec}s.` : null
  );

  const submitting = submittingKind !== null;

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

  useEffect(() => {
    if (!pinEnabled && !autoUnlockEligible) {
      setShowPairSection(true);
    }
  }, [pinEnabled, autoUnlockEligible]);

  const hostLabel =
    typeof window !== "undefined" && window.location.host
      ? window.location.host
      : "panedeck.local:3190";

  const copyCommand = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(cmd);
      setTimeout(() => setCopiedCmd((prev) => (prev === cmd ? null : prev)), 1800);
    } catch {
      toast.error(
        t("lock.clipboardBlocked")
      );
    }
  };

  const exchangePairCode = useCallback(
    async (rawCode: string) => {
      const clean = rawCode.trim();
      if (!clean) return;
      setSubmittingKind("pair");
      setErrorMsg(null);
      const res = await postAuthPairExchange(clean);
      setSubmittingKind(null);
      if (res.ok && res.authenticated) {
        setPairCode("");
        onUnlocked({ promptPasskeyEnroll: res.promptPasskeyEnroll });
        return;
      }
      if (res.error === "rate_limited") {
        setErrorMsg(`Rate limited. Retry in ${res.retryAfterSec ?? 60}s.`);
      } else {
        setErrorMsg(
          t("lock.invalidPairCode")
        );
      }
    },
    [onUnlocked, t]
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const consumeHash = () => {
      const m = /^#pair=([A-Za-z0-9-]+)$/.exec(window.location.hash);
      if (!m?.[1]) return;
      const extracted = decodeURIComponent(m[1]);
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
      setShowPairSection(true);
      setPairCode(extracted);
      void exchangePairCode(extracted);
    };
    consumeHash();
    window.addEventListener("hashchange", consumeHash);
    return () => window.removeEventListener("hashchange", consumeHash);
  }, [exchangePairCode]);

  const handleLocalUnlock = async () => {
    if (submitting) return;
    setSubmittingKind("local");
    setErrorMsg(null);
    const res = await postAuthLocalUnlock();
    setSubmittingKind(null);
    if (res.ok && res.authenticated) {
      onUnlocked();
      return;
    }
    setErrorMsg(
      t("lock.directUnlockUnavailable")
    );
  };

  const handlePinSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = pin.trim();
    if (clean.length < 6 || submitting) return;
    setSubmittingKind("pin");
    setErrorMsg(null);
    const res = await postAuthLoginPin(clean);
    setSubmittingKind(null);
    if (res.ok && res.authenticated) {
      setPin("");
      onUnlocked({ promptPasskeyEnroll: res.promptPasskeyEnroll });
      return;
    }
    if (res.error === "rate_limited") {
      setErrorMsg(
        t("lock.tooManyPin", { sec: res.retryAfterSec ?? 60 })
      );
    } else if (res.error === "pin_not_configured") {
      setErrorMsg(t("lock.pinNotConfigured"));
    } else {
      setErrorMsg(t("lock.incorrectPin"));
    }
  };

  const handlePasskeyLogin = async () => {
    if (submitting) return;
    setSubmittingKind("passkey");
    setErrorMsg(null);
    try {
      const optRes = await postPasskeyLoginOptions();
      if (!optRes.ok || !optRes.challengeId || !optRes.options) {
        if (optRes.error === "no_passkey_for_origin") {
          setErrorMsg(t("lock.passkeyDifferentOrigin", { host: optRes.rpId ?? currentHost }));
          setShowPairSection(true);
        } else {
          setErrorMsg(t("lock.noPasskeyYet"));
        }
        setSubmittingKind(null);
        return;
      }
      const assertion = await startAuthentication({ optionsJSON: optRes.options });
      const verRes = await postPasskeyLoginVerify(optRes.challengeId, assertion);
      setSubmittingKind(null);
      if (verRes.ok && verRes.authenticated) {
        onUnlocked();
        return;
      }
      setErrorMsg(t("lock.passkeyFailed"));
    } catch (err) {
      setSubmittingKind(null);
      const kind = classifyWebAuthnError(err);
      if (kind === "cancelled_or_no_match") {
        setErrorMsg(t("lock.passkeyNoMatchOrCancelled"));
        setShowPairSection(true);
      } else if (kind === "domain_error") {
        setErrorMsg(t("lock.passkeyUnavailableOrigin"));
      } else {
        setErrorMsg(t("lock.passkeyFailed"));
      }
    }
  };

  const handleTokenSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed || submitting) return;
    setSubmittingKind("token");
    setErrorMsg(null);
    const res = await postAuthLoginToken(trimmed);
    setSubmittingKind(null);
    if (res.ok && res.authenticated) {
      setToken("");
      onUnlocked({ promptPasskeyEnroll: !passkeysEnrolled });
      return;
    }
    if (res.error === "token_login_disabled_use_passkey") {
      setErrorMsg(t("lock.passkeyOnlyPolicy"));
    } else if (res.error === "rate_limited") {
      setErrorMsg(`Rate limited. Retry in ${res.retryAfterSec ?? 60}s.`);
    } else {
      setErrorMsg(t("lock.invalidToken"));
    }
  };

  const showOpenHttpsCta = Boolean(publicHttpsUrl && publicHttpsUrl !== currentOrigin);

  return (
    <div className="safe-screen flex min-h-[100dvh] items-start justify-center bg-chassis text-ink lg:items-center">
      <div className="mx-auto grid w-full max-w-[1280px] grid-cols-1 items-start px-5 py-2 sm:px-6 sm:py-4 lg:grid-cols-[minmax(0,1.04fr)_1px_minmax(0,1fr)] lg:items-center lg:gap-8 lg:px-8 lg:py-6 xl:gap-12 xl:px-16 xl:py-8">
        {/* Left Column — Identity + 48px Headline + Monitor-to-Phone LAN Schematic */}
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
            <p className="text-[14.5px] leading-[1.55] text-ink-2 sm:text-[15px] sm:leading-[1.6]">{t("signin.subhead")}</p>
          </div>

          {/* Exact 480x290 Monitor-to-Phone Zero-Cloud LAN Schematic */}
          <div className="hidden w-full max-w-[480px] sm:block">
            <SignInHostDiagram hostLabel={hostLabel} />
          </div>

          <div className="flex items-center gap-2 font-mono text-[12px] font-medium leading-[1.6] text-ink-2">
            <span className="status-pulse h-2 w-2 shrink-0 rounded-full bg-lock" />
            <span>{t("signin.transportFooter")}</span>
          </div>
        </section>

        {/* Crisp 1px Vertical Split Rule */}
        <div
          className="hidden min-h-[420px] max-h-[640px] w-px self-stretch bg-line lg:block"
          aria-hidden="true"
        />

        {/* Right Column — 1-Click Local Unlock / Quick PIN / Passkey / Pairing */}
        <section className="view-enter-up-delay flex min-w-0 flex-col gap-4 border-t border-line pt-5 lg:gap-5 lg:border-t-0 lg:pt-0">
          <div className="flex flex-col gap-1">
            <h2 className="text-[20px] font-medium leading-[1.4] text-ink">
              {t("signin.formTitle")}
            </h2>
            <p className="text-[13px] leading-[1.6] text-ink-3">{t("signin.formSub")}</p>
          </div>

          {/* Direct Localhost / Trusted LAN 1-Click Unlock (shown after manual Lock) */}
          {autoUnlockEligible && (
            <button
              type="button"
              disabled={submitting}
              aria-busy={submittingKind === "local" || undefined}
              onClick={handleLocalUnlock}
              className="tactile inline-flex h-12 w-full items-center justify-center gap-2 rounded-[10px] bg-signal px-4 text-[15px] font-semibold leading-[1.6] text-signal-fg hover:opacity-92 disabled:opacity-60"
            >
              {submittingKind === "local" ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <LockOpen className="h-4 w-4" />
              )}
              <span>
                {autoUnlockScope === "lan" ? t("signin.lanUnlockBtn") : t("signin.localUnlockBtn")}
              </span>
            </button>
          )}

          {/* Quick 6-8 Digit PIN Sign-In */}
          {pinEnabled && !showTokenForm && (
            <form onSubmit={handlePinSubmit} className="flex flex-col gap-2.5">
              <label
                htmlFor="signin-pin-input"
                className="text-[13px] font-medium leading-[1.6] text-ink-2"
              >
                {t("signin.pinLabel")}
              </label>
              <div className="flex items-center gap-2">
                <div className="relative flex flex-1 items-center">
                  <input
                    id="signin-pin-input"
                    type={revealPin ? "text" : "password"}
                    inputMode="numeric"
                    pattern="[0-9]*"
                    maxLength={8}
                    autoComplete="current-password"
                    enterKeyHint="go"
                    value={pin}
                    onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 8))}
                    placeholder={t("signin.pinPlaceholder")}
                    className="h-12 w-full rounded-[10px] bg-well px-4 pr-11 font-mono text-[18px] tracking-[0.22em] text-ink placeholder:text-[14px] placeholder:tracking-normal placeholder:text-ink-4 outline-none transition-colors duration-150 hover:bg-keycap-hover focus:bg-bay focus:ring-1 focus:ring-signal/70"
                  />
                  <button
                    type="button"
                    onClick={() => setRevealPin((v) => !v)}
                    aria-label="Toggle PIN visibility"
                    className="absolute right-1.5 inline-flex h-10 w-10 items-center justify-center rounded-md text-ink-3 hover:text-ink lg:right-2.5 lg:h-8 lg:w-8"
                  >
                    {revealPin ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
                <button
                  type="submit"
                  disabled={submitting || pin.length < 6}
                  aria-busy={submittingKind === "pin" || undefined}
                  className={`tactile inline-flex h-12 shrink-0 items-center justify-center gap-2 rounded-[10px] px-4 text-[14px] font-semibold ${
                    pin.length >= 6
                      ? "bg-signal text-signal-fg hover:opacity-92"
                      : "bg-well text-ink-2 hover:bg-keycap-hover"
                  } disabled:opacity-55`}
                >
                  {submittingKind === "pin" ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>{t("signin.pinBusy")}</span>
                    </>
                  ) : (
                    <>
                      <KeyRound className="h-4 w-4" />
                      <span>{t("signin.pinBtn")}</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          )}

          {/* FIDO2 Passkey CTA or HTTPS Guidance */}
          {passkeySupportedHere ? (
            <button
              type="button"
              disabled={submitting}
              aria-busy={submittingKind === "passkey" || undefined}
              onClick={handlePasskeyLogin}
              className={`tactile inline-flex h-12 w-full items-center justify-center gap-2 rounded-[10px] px-4 text-[15px] font-medium leading-[1.6] disabled:opacity-60 ${
                autoUnlockEligible || pinEnabled
                  ? "bg-well text-ink hover:bg-keycap-hover"
                  : "bg-ink text-ink-inverse hover:opacity-92"
              }`}
            >
              {submittingKind === "passkey" ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>{t("signin.passkeyBusy")}</span>
                </>
              ) : (
                <>
                  <Fingerprint className="h-4 w-4" />
                  <span>{t("signin.passkeyBtn")}</span>
                </>
              )}
            </button>
          ) : (
            <div className="flex flex-col gap-2 rounded-[12px] bg-well/85 px-4 py-3 text-[12.5px] leading-[1.55] text-ink-2">
              <div className="flex items-start gap-2.5">
                <Fingerprint className="mt-0.5 h-4 w-4 shrink-0 text-ink-3" />
                <span>{t("signin.passkeyHttpsHint")}</span>
              </div>
              {showOpenHttpsCta && (
                <a
                  href={publicHttpsUrl!}
                  className="tactile inline-flex h-10 items-center justify-center gap-2 rounded-[8px] bg-bay px-3 text-[13px] font-medium text-signal hover:bg-keycap-hover"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  <span>{t("signin.openHttpsBtn")}</span>
                </a>
              )}
            </div>
          )}

          <div className="h-px w-full bg-line" />

          {!showTokenForm ? (
            <div className="flex flex-col gap-3">
              {(pinEnabled || autoUnlockEligible) && (
                <button
                  type="button"
                  onClick={() => setShowPairSection((v) => !v)}
                  aria-expanded={showPairSection}
                  className="tactile inline-flex items-center justify-between rounded-[10px] bg-well/65 px-3.5 py-2.5 text-[13px] font-medium text-ink-2 hover:bg-keycap-hover hover:text-ink"
                >
                  <span>
                    {showPairSection ? t("signin.hidePairOptions") : t("signin.showPairOptions")}
                  </span>
                  <ChevronDown
                    className={`h-4 w-4 text-ink-3 transition-transform duration-200 ${
                      showPairSection ? "rotate-180 text-signal" : ""
                    }`}
                  />
                </button>
              )}

              <AnimatePresence initial={false}>
                {showPairSection && (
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
                        <div className="rounded-[12px] bg-well px-4 py-1">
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
                              <button
                                type="button"
                                onClick={() => void copyCommand(label)}
                                className="tactile inline-flex min-h-[40px] w-[93px] shrink-0 items-center justify-center gap-2 rounded-[8px] bg-bay px-3 text-[13px] font-medium leading-[1.6] text-ink-2 hover:bg-keycap-hover hover:text-ink lg:h-9 lg:min-h-0"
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
                              </button>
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
                          void exchangePairCode(pairCode);
                        }}
                        className="flex flex-col gap-3"
                      >
                        <label
                          htmlFor="pair-code-input"
                          className="text-[13px] font-medium leading-[1.6] text-ink-2"
                        >
                          {t("signin.codeLabel")}
                        </label>
                        <div className="flex items-center gap-2">
                          <input
                            id="pair-code-input"
                            type="text"
                            value={pairCode}
                            onChange={(e) => setPairCode(e.target.value.toUpperCase())}
                            autoComplete="one-time-code"
                            autoCapitalize="characters"
                            autoCorrect="off"
                            enterKeyHint="go"
                            spellCheck={false}
                            placeholder="K7M2-9X4P-3Q8R"
                            className="h-12 min-w-0 flex-1 rounded-[10px] bg-well px-4 font-mono text-[16px] leading-[1.6] text-ink placeholder:text-ink-4 outline-none transition-colors duration-150 hover:bg-keycap-hover focus:bg-bay focus:ring-1 focus:ring-signal/70 lg:text-[15px]"
                          />
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={async () => {
                              try {
                                const clip = (await navigator.clipboard.readText()).trim();
                                const m = /#pair=([A-Za-z0-9-]+)/.exec(clip);
                                const extracted = (m?.[1] ?? clip).toUpperCase();
                                setPairCode(extracted);
                                if (extracted.replace(/-/g, "").length >= 10) {
                                  void exchangePairCode(extracted);
                                }
                              } catch {
                                setErrorMsg(
                                  t("lock.clipboardReadDenied")
                                );
                              }
                            }}
                            className="tactile inline-flex h-12 w-24 shrink-0 items-center justify-center gap-2 rounded-[10px] bg-well px-3 text-[13px] font-medium leading-[1.6] text-ink hover:bg-keycap-hover disabled:opacity-50"
                          >
                            <ClipboardPaste className="h-4 w-4 text-ink-2" />
                            <span>{t("signin.paste")}</span>
                          </button>
                        </div>

                        <button
                          type="submit"
                          disabled={submitting || !pairCode.trim()}
                          aria-busy={submittingKind === "pair" || undefined}
                          className={`tactile inline-flex h-12 w-full items-center justify-center gap-2 rounded-[10px] px-4 text-[15px] font-medium leading-[1.6] ${
                            pairCode.trim()
                              ? "bg-signal font-semibold text-signal-fg hover:opacity-92"
                              : "bg-well text-ink-2 hover:bg-keycap-hover"
                          } disabled:opacity-55`}
                        >
                          {submittingKind === "pair" ? (
                            <>
                              <Loader2 className="h-4 w-4 animate-spin" />
                              <span>{t("signin.pairing")}</span>
                            </>
                          ) : (
                            <span>{t("signin.pairBtn")}</span>
                          )}
                        </button>
                      </form>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          ) : (
            <form
              key="token-form"
              onSubmit={handleTokenSubmit}
              className="view-enter-right flex flex-col gap-3"
            >
              <div className="flex items-center justify-between">
                <label
                  htmlFor="token-input"
                  className="text-[13px] font-medium leading-[1.6] text-ink-2"
                >
                  {t("signin.tokenLabel")}
                </label>
                <button
                  type="button"
                  onClick={() => {
                    setShowTokenForm(false);
                    setErrorMsg(null);
                  }}
                  className="text-[12px] font-medium text-signal hover:underline"
                >
                  {t("signin.backToPair")}
                </button>
              </div>
              <div className="relative flex items-center">
                <input
                  id="token-input"
                  type={revealToken ? "text" : "password"}
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  enterKeyHint="go"
                  placeholder={t("signin.tokenPlaceholder")}
                  className="h-12 w-full rounded-[10px] bg-well px-4 pr-11 font-mono text-[16px] text-ink placeholder:text-ink-4 outline-none transition-colors duration-150 hover:bg-keycap-hover focus:bg-bay focus:ring-1 focus:ring-signal/70 lg:text-[14px]"
                />
                <button
                  type="button"
                  onClick={() => setRevealToken((v) => !v)}
                  aria-label="Toggle token visibility"
                  className="absolute right-1.5 inline-flex h-10 w-10 items-center justify-center rounded-md text-ink-3 hover:text-ink lg:right-3 lg:h-8 lg:w-8"
                >
                  {revealToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
              <button
                type="submit"
                disabled={submitting || !token.trim()}
                aria-busy={submittingKind === "token" || undefined}
                className="tactile inline-flex h-12 w-full items-center justify-center gap-2 rounded-[10px] bg-signal px-4 text-[15px] font-semibold text-signal-fg hover:opacity-92 disabled:opacity-50"
              >
                {submittingKind === "token" ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <KeyRound className="h-4 w-4" />
                )}
                <span>
                  {submittingKind === "token"
                    ? t("lock.verifyingToken")
                    : t("signin.tokenBtn")}
                </span>
              </button>
            </form>
          )}

          <AnimatePresence initial={false}>
            {errorMsg && (
              <motion.div
                key="signin-error"
                role="alert"
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={COLLAPSE_TRANSITION}
                className="overflow-hidden"
              >
                <div className="rounded-[10px] bg-fault-dim px-3.5 py-2.5 text-[12px] leading-[1.6] text-fault">
                  {errorMsg}
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Footer Row */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[12px] leading-[1.6]">
            <span className="text-ink-3">{t("signin.tierFooter")}</span>
            {tokenLoginAllowed && !showTokenForm && (
              <button
                type="button"
                onClick={() => {
                  setShowTokenForm(true);
                  setErrorMsg(null);
                }}
                className="shrink-0 font-medium text-signal hover:underline"
              >
                {t("signin.useToken")}
              </button>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

/**
 * Exact 480x290 vector schematic with gentle animated FIDO2 LAN signal dashes.
 */
function SignInHostDiagram({ hostLabel }: { hostLabel: string }) {
  return (
    <svg
      viewBox="0 0 480 290"
      className="h-auto w-full select-none"
      fill="none"
      role="img"
      aria-label="Local LAN Zero-Cloud architecture"
    >
      {/* Outer Chassis Card */}
      <rect x="0.5" y="0.5" width="479" height="289" rx="16" fill="var(--well)" stroke="var(--line)" />

      {/* Top Status Strip */}
      <circle cx="28" cy="27" r="4" fill="var(--lock)" className="status-pulse" />
      <text
        x="40"
        y="31"
        fill="var(--ink-2)"
        fontFamily="var(--font-mono)"
        fontSize="10.5"
        fontWeight="500"
        letterSpacing="0.06em"
      >
        LOCAL LAN · ZERO-CLOUD HOST
      </text>
      <text
        x="452"
        y="31"
        textAnchor="end"
        fill="var(--ink-3)"
        fontFamily="var(--font-mono)"
        fontSize="10.5"
      >
        {hostLabel}
      </text>

      {/* Left Monitor Silhouette + Stand */}
      <rect x="28" y="58" width="214" height="110" rx="12" fill="var(--bay)" stroke="var(--line)" />
      <rect x="38" y="68" width="93" height="72" rx="7" fill="var(--chassis)" stroke="var(--signal-border)" />
      <rect x="46" y="78" width="22" height="3.5" rx="1.75" fill="var(--signal)" />
      <text x="46" y="106" fill="var(--ink)" fontFamily="var(--font-sans)" fontSize="12" fontWeight="500">
        Host A
      </text>
      <text x="46" y="122" fill="var(--ink-3)" fontFamily="var(--font-mono)" fontSize="9.5">
        macOS · DDC
      </text>

      <rect x="139" y="68" width="93" height="72" rx="7" fill="var(--chassis)" stroke="var(--line)" />
      <rect x="147" y="78" width="22" height="3.5" rx="1.75" fill="var(--lock)" />
      <text x="147" y="106" fill="var(--ink)" fontFamily="var(--font-sans)" fontSize="12" fontWeight="500">
        Host B
      </text>
      <text x="147" y="122" fill="var(--ink-3)" fontFamily="var(--font-mono)" fontSize="9.5">
        Win/Linux
      </text>

      {/* Monitor chin LED bar + plinth stand */}
      <rect x="112" y="151" width="46" height="4" rx="2" fill="var(--line-2)" />
      <rect x="104" y="168" width="62" height="7" rx="3" fill="var(--line)" />

      {/* Animated Dashed Signal Link + FIDO2 60-bit QR Pill */}
      <line
        x1="242"
        y1="113"
        x2="262"
        y2="113"
        stroke="var(--signal)"
        strokeWidth="1.5"
        strokeDasharray="3 3"
        className="signal-dash-flow"
      />
      <rect x="262" y="94" width="60" height="38" rx="9" fill="var(--signal-dim)" stroke="var(--signal-border)" />
      <text x="292" y="110" textAnchor="middle" fill="var(--signal)" fontFamily="var(--font-mono)" fontSize="10" fontWeight="600">
        FIDO2
      </text>
      <text x="292" y="123" textAnchor="middle" fill="var(--signal)" fontFamily="var(--font-mono)" fontSize="8.5">
        60-bit QR
      </text>
      <line
        x1="322"
        y1="113"
        x2="342"
        y2="113"
        stroke="var(--signal)"
        strokeWidth="1.5"
        strokeDasharray="3 3"
        className="signal-dash-flow"
      />

      {/* Right Vertical Smartphone Silhouette */}
      <rect x="342" y="54" width="110" height="142" rx="16" fill="var(--bay)" stroke="var(--line)" />
      <rect x="356" y="68" width="82" height="30" rx="7" fill="var(--chassis)" stroke="var(--line)" />
      <line x1="364" y1="83" x2="430" y2="83" stroke="var(--line-2)" strokeWidth="2" strokeLinecap="round" />
      <rect x="387" y="80" width="20" height="5" rx="2.5" fill="var(--signal)" />

      {/* Centered QR Icon Box */}
      <rect x="373" y="109" width="48" height="48" rx="9" fill="var(--chassis)" stroke="var(--line)" />
      <rect x="383" y="119" width="11" height="11" rx="2" fill="var(--ink)" />
      <rect x="400" y="119" width="11" height="11" rx="2" fill="var(--signal)" />
      <rect x="383" y="136" width="11" height="11" rx="2" fill="var(--ink)" />
      <rect x="400" y="136" width="11" height="11" rx="2" fill="var(--lock)" />
      <rect x="394" y="130" width="6" height="6" rx="1.5" fill="var(--ink-3)" />

      <text x="397" y="180" textAnchor="middle" fill="var(--lock)" fontFamily="var(--font-mono)" fontSize="9.5">
        Paired · LAN
      </text>

      {/* Bottom 2-line Protocol Strip */}
      <rect x="28" y="218" width="424" height="48" rx="9" fill="var(--chassis)" stroke="var(--line)" />
      <text x="42" y="238" fill="var(--ink-2)" fontFamily="var(--font-mono)" fontSize="10.5" fontWeight="500">
        HttpOnly SameSite=Strict · Origin/Host Guard
      </text>
      <text x="42" y="254" fill="var(--ink-3)" fontFamily="var(--font-mono)" fontSize="9.5">
        Zero cloud relay · Step-Up 10m · Tiered Local / LAN / Tunnel Auth
      </text>
    </svg>
  );
}
