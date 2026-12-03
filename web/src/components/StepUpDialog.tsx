import { startAuthentication } from "@simplewebauthn/browser";
import { classifyWebAuthnError } from "../lib/webauthn-error";
import { Fingerprint, KeyRound, ShieldAlert } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useState } from "react";
import { useI18n, type MessageKey } from "../i18n";
import {
  postStepUpPasskeyOptions,
  postStepUpPasskeyVerify,
  postStepUpPin,
  postStepUpToken,
} from "../lib/api";
import { COLLAPSE_TRANSITION } from "../lib/motion";
import { useConsoleAuth } from "../state";
import { AlertBanner } from "./ui/AlertBanner";
import { ActionButton } from "./ui/Button";
import { FieldInput } from "./ui/FieldPrimitives";
import { ModalBody, ModalHeader, ModalShell } from "./ui/ModalShell";

const STEP_UP_REASON_KEYS: Record<string, MessageKey> = {
  remote_session: "stepUp.reason.remote_session",
  host_power: "stepUp.reason.host_power",
  power_reboot: "stepUp.reason.power_reboot",
  power_shutdown: "stepUp.reason.power_shutdown",
  power_sleep: "stepUp.reason.power_sleep",
  host_config: "stepUp.reason.host_config",
  config_security: "stepUp.reason.config_security",
  detect_mac: "stepUp.reason.detect_mac",
  detect_mac_unconfigured: "stepUp.reason.detect_mac_unconfigured",
};

interface StepUpDialogProps {
  open: boolean;
  passkeysEnrolled: boolean;
  pinEnabled: boolean;
  reason?: string;
  targetLabel?: string;
  onCancel: () => void;
  onVerified: () => void;
}

export function StepUpDialog({
  open,
  passkeysEnrolled,
  pinEnabled,
  reason,
  targetLabel,
  onCancel,
  onVerified,
}: StepUpDialogProps) {
  const { t } = useI18n();
  const { stepUpMeta } = useConsoleAuth();
  const resolvedReason = reason ?? stepUpMeta?.reason;
  const resolvedTarget = targetLabel ?? stepUpMeta?.targetLabel;
  const reasonLabel = resolvedReason
    ? STEP_UP_REASON_KEYS[resolvedReason]
      ? t(STEP_UP_REASON_KEYS[resolvedReason])
      : resolvedReason
    : null;
  const contextLabel =
    reasonLabel && resolvedTarget
      ? `${reasonLabel} · ${resolvedTarget}`
      : reasonLabel || resolvedTarget || null;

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
      zIndexClass="z-[100040]"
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
      />

      <ModalBody className="flex flex-col gap-3">
        {contextLabel && (
          <AlertBanner
            tone="signal"
            icon={<ShieldAlert className="h-3.5 w-3.5" />}
            title={contextLabel}
            className="px-3 py-2 text-xs"
          />
        )}
        {canUsePasskey && (
          <ActionButton
            variant="signal"
            size="lg"
            disabled={isBusy}
            loading={busyKind === "passkey"}
            onClick={handlePasskey}
            className="w-full"
          >
            {busyKind !== "passkey" && <Fingerprint className="h-4 w-4" />}
            <span>
              {busyKind === "passkey"
                ? t("stepUp.passkeyWaiting")
                : t("stepUp.passkeyVerify")}
            </span>
          </ActionButton>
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
            <ActionButton
              type="submit"
              variant={canUsePasskey ? "signal-soft" : "signal"}
              size="md"
              disabled={isBusy || pin.length < 6}
              loading={busyKind === "pin"}
              className="min-h-[44px] w-full text-xs md:min-h-[40px]"
            >
              <span>
                {busyKind === "pin"
                  ? t("stepUp.pinVerifying")
                  : t("stepUp.pinVerify")}
              </span>
            </ActionButton>
          </form>
        )}

        {(canUsePasskey || pinEnabled) && !showToken && (
          <ActionButton
            variant="plain"
            size="xs"
            onClick={() => setShowToken(true)}
            className="mx-auto min-h-[44px] px-3 py-1.5 text-xs font-normal text-ink-3 underline-offset-2 hover:text-signal hover:underline md:min-h-[32px]"
          >
            {t("stepUp.useTokenBtn")}
          </ActionButton>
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
                  label={t("stepUp.tokenLabel")}
                  type="password"
                  mono
                  leadingIcon={<KeyRound className="h-3.5 w-3.5" />}
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder={t("stepUp.tokenPlaceholder")}
                />
                <ActionButton
                  type="submit"
                  variant="signal-soft"
                  size="md"
                  disabled={isBusy || !token.trim()}
                  loading={busyKind === "token"}
                  className="min-h-[44px] w-full text-xs md:min-h-[40px]"
                >
                  <span>
                    {busyKind === "token"
                      ? t("stepUp.tokenVerifying")
                      : t("stepUp.tokenVerify")}
                  </span>
                </ActionButton>
              </div>
            </motion.form>
          )}
        </AnimatePresence>

        <AnimatePresence initial={false}>
          {error && (
            <motion.div
              key="stepup-error"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={COLLAPSE_TRANSITION}
              className="overflow-hidden"
            >
              <AlertBanner tone="fault" title={error} className="px-3 py-2 text-xs" />
            </motion.div>
          )}
        </AnimatePresence>
      </ModalBody>
    </ModalShell>
  );
}
