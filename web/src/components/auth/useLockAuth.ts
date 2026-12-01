import { startAuthentication } from "@simplewebauthn/browser";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useI18n } from "../../i18n";
import {
  postAuthLocalUnlock,
  postAuthLoginPin,
  postAuthLoginToken,
  postAuthPairExchange,
  postPasskeyLoginOptions,
  postPasskeyLoginVerify,
} from "../../lib/api";
import { classifyWebAuthnError } from "../../lib/webauthn-error";

export type LockSubmitKind = "local" | "pin" | "passkey" | "pair" | "token" | null;

interface UseLockAuthOptions {
  passkeysEnrolled: boolean;
  pinEnabled: boolean;
  autoUnlockEligible: boolean;
  initialRetryAfterSec: number;
  onUnlocked: (opts?: { promptPasskeyEnroll?: boolean }) => void;
}

export function useLockAuth({
  passkeysEnrolled,
  pinEnabled,
  autoUnlockEligible,
  initialRetryAfterSec,
  onUnlocked,
}: UseLockAuthOptions) {
  const { t } = useI18n();
  const [showTokenForm, setShowTokenForm] = useState(false);
  const [showPairSection, setShowPairSection] = useState(!(pinEnabled || autoUnlockEligible));
  const [pin, setPin] = useState("");
  const [pairCode, setPairCode] = useState("");
  const [token, setToken] = useState("");
  const [submittingKind, setSubmittingKind] = useState<LockSubmitKind>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(
    initialRetryAfterSec > 0 ? `Too many attempts. Retry in ${initialRetryAfterSec}s.` : null
  );

  const submitting = submittingKind !== null;
  const currentHost = typeof window !== "undefined" ? window.location.hostname : "";

  useEffect(() => {
    if (!pinEnabled && !autoUnlockEligible) setShowPairSection(true);
  }, [pinEnabled, autoUnlockEligible]);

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
      setErrorMsg(
        res.error === "rate_limited"
          ? `Rate limited. Retry in ${res.retryAfterSec ?? 60}s.`
          : t("lock.invalidPairCode")
      );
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
    setErrorMsg(t("lock.directUnlockUnavailable"));
  };

  const handlePinSubmit = async (e: FormEvent) => {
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
      setErrorMsg(t("lock.tooManyPin", { sec: res.retryAfterSec ?? 60 }));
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

  const handleTokenSubmit = async (e: FormEvent) => {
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

  return {
    showTokenForm,
    setShowTokenForm,
    showPairSection,
    setShowPairSection,
    pin,
    setPin,
    pairCode,
    setPairCode,
    token,
    setToken,
    submittingKind,
    submitting,
    errorMsg,
    setErrorMsg,
    exchangePairCode,
    handleLocalUnlock,
    handlePinSubmit,
    handlePasskeyLogin,
    handleTokenSubmit,
  };
}
