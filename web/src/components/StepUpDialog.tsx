import { startAuthentication } from "@simplewebauthn/browser";
import { classifyWebAuthnError } from "../lib/webauthn-error";
import { Fingerprint, KeyRound, Loader2, ShieldAlert } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useState } from "react";
import { useI18n } from "../i18n";
import {
  postStepUpPasskeyOptions,
  postStepUpPasskeyVerify,
  postStepUpPin,
  postStepUpToken,
} from "../lib/api";
import { COLLAPSE_TRANSITION } from "../lib/motion";
import { FieldInput } from "./ui/FieldPrimitives";
import { ModalBody, ModalHeader, ModalShell } from "./ui/ModalShell";

interface StepUpDialogProps {
  open: boolean;
  passkeysEnrolled: boolean;
  pinEnabled: boolean;
  onCancel: () => void;
  onVerified: () => void;
}

export function StepUpDialog({
  open,
  passkeysEnrolled,
  pinEnabled,
  onCancel,
  onVerified,
}: StepUpDialogProps) {
  const { t } = useI18n();

  const currentHost = typeof window !== "undefined" ? window.location.hostname : "";
  const isRawIpHost =
    currentHost !== "localhost" &&
    (/^(\d{1,3}\.){3}\d{1,3}$/.test(currentHost) || currentHost.includes(":"));
  const passkeySupportedHere =
    typeof window !== "undefined" &&
    window.isSecureContext &&
    typeof PublicKeyCredential !== "undefined" &&
    !isRawIpHost;
  const canUsePasskey = passkeysEnrolled && passkeySupportedHere;

  const [showToken, setShowToken] = useState(!(canUsePasskey || pinEnabled));
  const [pin, setPin] = useState("");
  const [token, setToken] = useState("");
  const [busyKind, setBusyKind] = useState<"passkey" | "pin" | "token" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setShowToken(!(canUsePasskey || pinEnabled));
      setPin("");
      setError(null);
    }
  }, [open, canUsePasskey, pinEnabled]);

  const isBusy = busyKind !== null;

  const handlePasskey = async () => {
    if (isBusy) return;
    setBusyKind("passkey");
    setError(null);
    try {
      const opt = await postStepUpPasskeyOptions();
      if (!opt.ok || !opt.challengeId || !opt.options) {
        setError(
          opt.error === "no_passkey_for_origin"
            ? t("lock.passkeyDifferentOrigin", { host: opt.rpId ?? currentHost })
            : t("stepUp.noPasskey")
        );
        setBusyKind(null);
        return;
      }
      const assertion = await startAuthentication({ optionsJSON: opt.options });
      const res = await postStepUpPasskeyVerify(opt.challengeId, assertion);
      setBusyKind(null);
      if (res.ok) {
        setToken("");
        setPin("");
        onVerified();
      } else {
        setError(t("stepUp.passkeyFailed"));
      }
    } catch (err) {
      setBusyKind(null);
      const kind = classifyWebAuthnError(err);
      setError(
        kind === "domain_error"
          ? t("lock.passkeyUnavailableOrigin")
          : kind === "cancelled_or_no_match"
            ? t("stepUp.passkeyUnavailable")
            : t("stepUp.passkeyFailed")
      );
    }
  };

  const handlePin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pin.length < 6 || isBusy) return;
    setBusyKind("pin");
    setError(null);
    const res = await postStepUpPin(pin);
    setBusyKind(null);
    if (res.ok) {
      setPin("");
      onVerified();
    } else {
      setError(
        res.error === "rate_limited"
          ? t("stepUp.tooManyAttempts", { sec: res.retryAfterSec ?? 60 })
          : t("stepUp.incorrectPin")
      );
    }
  };

  const handleToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token.trim() || isBusy) return;
    setBusyKind("token");
    setError(null);
    const res = await postStepUpToken(token.trim());
    setBusyKind(null);
    if (res.ok) {
      setToken("");
      onVerified();
    } else {
      setError(
        res.error === "rate_limited"
          ? t("stepUp.tooManyAttempts", { sec: res.retryAfterSec ?? 60 })
          : t("stepUp.invalidToken")
      );
    }
  };

  return (
    <ModalShell
      open={open}
      onOpenChange={(v) => !v && onCancel()}
      maxWidthClass="w-[min(420px,calc(100vw-24px))]"
      zIndexClass="z-[60]"
    >
      <ModalHeader
        leading={
          <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-signal-dim text-signal">
            <ShieldAlert className="h-4 w-4" />
          </span>
        }
        title={t("stepUp.title")}
        description={t("stepUp.description")}
        closeLabel={t("stepUp.close")}
        onClose={onCancel}
      />

      <div className="h-px w-full bg-line/70" />

      <ModalBody className="flex flex-col gap-3">
        {canUsePasskey && (
          <button
            type="button"
            disabled={isBusy}
            aria-busy={busyKind === "passkey" || undefined}
            onClick={handlePasskey}
            className="tactile inline-flex h-11 w-full items-center justify-center gap-2 rounded-[10px] bg-signal px-4 text-sm font-semibold text-signal-fg hover:opacity-92 focus:outline-none focus-visible:ring-2 focus-visible:ring-signal/60 disabled:opacity-50"
          >
            {busyKind === "passkey" ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Fingerprint className="h-4 w-4" />
            )}
            <span>
              {busyKind === "passkey"
                ? t("stepUp.passkeyWaiting")
                : t("stepUp.passkeyVerify")
            }</span>
          </button>
        )}

        {pinEnabled && (
          <form onSubmit={handlePin} className="flex flex-col gap-2.5 rounded-[14px] bg-well/80 p-3.5">
            <FieldInput
              label={t("stepUp.pinLabel")}
              type="password"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={8}
              mono
              leadingIcon={<KeyRound className="h-3.5 w-3.5" />}
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 8))}
              placeholder={t("stepUp.pinPlaceholder")}
            />
            <button
              type="submit"
              disabled={isBusy || pin.length < 6}
              aria-busy={busyKind === "pin" || undefined}
              className={`tactile inline-flex h-10 items-center justify-center gap-2 rounded-[10px] px-3 text-xs font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-signal/60 disabled:opacity-40 ${
                canUsePasskey
                  ? "bg-signal-dim text-signal hover:bg-signal hover:text-signal-fg"
                  : "bg-signal text-signal-fg hover:opacity-92"
              }`}
            >
              {busyKind === "pin" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>
                {busyKind === "pin"
                  ? t("stepUp.pinVerifying")
                  : t("stepUp.pinVerify")
              }</span>
            </button>
          </form>
        )}

        {(canUsePasskey || pinEnabled) && !showToken && (
          <button
            type="button"
            onClick={() => setShowToken(true)}
            className="py-1 text-center text-xs text-ink-3 underline-offset-2 hover:text-ink hover:underline"
          >
            {t("stepUp.useTokenBtn")}
          </button>
        )}

        <AnimatePresence initial={false}>
          {(showToken || (!canUsePasskey && !pinEnabled)) && (
            <motion.form
              key="stepup-token-form"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={COLLAPSE_TRANSITION}
              onSubmit={handleToken}
              className="overflow-hidden"
            >
              <div className="flex flex-col gap-3 rounded-[14px] bg-well/80 p-3.5">
                <FieldInput
                  label="Master Token (~/.config/panedeck/web.token)"
                  type="password"
                  mono
                  leadingIcon={<KeyRound className="h-3.5 w-3.5" />}
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder={t("stepUp.tokenPlaceholder")}
                />
                <button
                  type="submit"
                  disabled={isBusy || !token.trim()}
                  aria-busy={busyKind === "token" || undefined}
                  className="tactile inline-flex h-10 items-center justify-center gap-2 rounded-[10px] bg-signal-dim px-3 text-xs font-semibold text-signal hover:bg-signal hover:text-signal-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-signal/60 disabled:opacity-40"
                >
                  {busyKind === "token" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>
                    {busyKind === "token"
                      ? t("stepUp.tokenVerifying")
                      : t("stepUp.tokenVerify")
                  }</span>
                </button>
              </div>
            </motion.form>
          )}
        </AnimatePresence>

        <AnimatePresence initial={false}>
          {error && (
            <motion.div
              key="stepup-error"
              role="alert"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={COLLAPSE_TRANSITION}
              className="overflow-hidden"
            >
              <div className="rounded-[10px] bg-fault-dim px-3 py-2 text-xs text-fault">
                {error}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </ModalBody>
    </ModalShell>
  );
}
