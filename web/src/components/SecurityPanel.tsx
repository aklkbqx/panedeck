import { startRegistration } from "@simplewebauthn/browser";
import { classifyWebAuthnError } from "../lib/webauthn-error";
import {
  Check,
  Copy,
  KeyRound,
  Laptop,
  Loader2,
  ShieldCheck,
  Smartphone,
  Trash2,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { useI18n } from "../i18n";
import {
  deleteAuthPin,
  deletePasskey,
  deleteSession,
  fetchAuthAudit,
  fetchPasskeys,
  fetchSessions,
  postAuthLogoutAll,
  postAuthPairIssue,
  postPasskeyRegisterOptions,
  postPasskeyRegisterVerify,
  putAuthPin,
  putConfig,
  type AuthAuditEntry,
  type PublicMonitorConfig,
  type PublicPasskeyView,
  type PublicSessionView,
} from "../lib/api";
import { COLLAPSE_TRANSITION } from "../lib/motion";
import { QrSvg } from "./QrSvg";
import { SecuritySkeleton } from "./ui/Skeleton";
import { SettingToggleRow } from "./ui/ToggleSwitch";

interface SecurityPanelProps {
  active: boolean;
  config: PublicMonitorConfig | null;
  onConfigSaved?: (next: PublicMonitorConfig) => void;
  onPinChanged?: (pinEnabled: boolean) => void;
  onPasskeyCountChanged?: (count: number, tokenLoginAllowed: boolean) => void;
  onLoggedOut?: () => void;
}

function defaultPasskeyLabel(): string {
  if (typeof navigator === "undefined") return "My Device";
  const ua = navigator.userAgent;
  if (/iPhone/i.test(ua)) return "iPhone · Face ID";
  if (/iPad/i.test(ua)) return "iPad · Face ID";
  if (/Macintosh/i.test(ua)) return "Mac · Touch ID";
  if (/Windows/i.test(ua)) return "Windows · Hello";
  return "Passkey Device";
}

/**
 * Quiet Hairline Security & Preferences:
 * - Zero false-empty flash: shows SecuritySkeleton during initial load
 * - Per-row inline spinners on Delete Passkey, Revoke Session, Revoke All, Add Passkey, Pair QR
 * - Smooth animated QR card & Audit Log reveal with scrollbar right-clearance
 */
export function SecurityPanel({
  active,
  config,
  onConfigSaved,
  onPinChanged,
  onPasskeyCountChanged,
  onLoggedOut,
}: SecurityPanelProps) {
  const { t, locale, toggleLocale } = useI18n();
  const [loadingInitial, setLoadingInitial] = useState(true);
  const [passkeys, setPasskeys] = useState<PublicPasskeyView[]>([]);
  const [tokenLoginAllowed, setTokenLoginAllowed] = useState(true);
  const [pinEnabled, setPinEnabled] = useState(false);
  const [pinUpdatedAt, setPinUpdatedAt] = useState<string | undefined>(undefined);
  const [editingPin, setEditingPin] = useState(false);
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [savingAccess, setSavingAccess] = useState<"localhost" | "lan" | null>(null);
  const [sessions, setSessions] = useState<PublicSessionView[]>([]);
  const [audit, setAudit] = useState<AuthAuditEntry[]>([]);
  const [showAudit, setShowAudit] = useState(false);
  const [label, setLabel] = useState(defaultPasskeyLabel);
  const [busy, setBusy] = useState<string | null>(null);
  const [pairData, setPairData] = useState<{
    formatted: string;
    url: string;
    expiresAt: number;
  } | null>(null);
  const [pairSecLeft, setPairSecLeft] = useState(0);
  const [copied, setCopied] = useState(false);

  const loadAll = useCallback(async () => {
    const [pkRes, sessRes, audRes] = await Promise.all([
      fetchPasskeys(),
      fetchSessions(),
      fetchAuthAudit(),
    ]);
    if (pkRes.ok && pkRes.passkeys) {
      setPasskeys(pkRes.passkeys);
      const allow = Boolean(pkRes.tokenLoginAllowed);
      setTokenLoginAllowed(allow);
      onPasskeyCountChanged?.(pkRes.passkeys.length, allow);
      const hasPin = Boolean(pkRes.pinEnabled);
      setPinEnabled(hasPin);
      setPinUpdatedAt(pkRes.pinUpdatedAt);
      onPinChanged?.(hasPin);
    }
    if (sessRes.ok && sessRes.sessions) setSessions(sessRes.sessions);
    if (audRes.ok && audRes.events) setAudit(audRes.events);
    setLoadingInitial(false);
  }, [onPasskeyCountChanged, onPinChanged]);

  useEffect(() => {
    if (active) void loadAll();
  }, [active, loadAll]);

  useEffect(() => {
    if (!pairData) return;
    const tick = () => {
      const left = Math.max(0, Math.ceil((pairData.expiresAt - Date.now()) / 1000));
      setPairSecLeft(left);
      if (left <= 0) setPairData(null);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [pairData]);

  const handleRegisterPasskey = async () => {
    setBusy("pk:add");
    try {
      const opt = await postPasskeyRegisterOptions();
      if (!opt.ok || !opt.challengeId || !opt.options) {
        toast.error(t("security.pkStartFailed"));
        setBusy(null);
        return;
      }
      const attestation = await startRegistration({ optionsJSON: opt.options });
      const ver = await postPasskeyRegisterVerify(
        opt.challengeId,
        attestation,
        label.trim() || defaultPasskeyLabel()
      );
      setBusy(null);
      if (ver.ok && ver.passkey) {
        toast.success(t("security.pkEnrolled", { label: ver.passkey.label }));
        void loadAll();
      } else {
        toast.error(t("security.pkError", { error: ver.error ?? "verification_failed" }));
      }
    } catch (err) {
      setBusy(null);
      if (classifyWebAuthnError(err) === "cancelled_or_no_match") {
        toast.info(t("security.pkCancelled"));
      } else {
        toast.error(t("security.pkUnavailable"));
      }
    }
  };

  const handleDeletePasskey = async (id: string) => {
    setBusy(`pk:del:${id}`);
    const res = await deletePasskey(id);
    setBusy(null);
    if (res.ok) {
      toast.success(t("security.pkRemoved"));
      void loadAll();
    } else {
      toast.error(t("security.pkRemoveFailed"));
    }
  };

  const handleIssuePair = async () => {
    setBusy("pair");
    const res = await postAuthPairIssue();
    setBusy(null);
    if (res.ok && res.formatted && res.expiresAt) {
      const base =
        typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3190";
      const url = `${base}/#pair=${encodeURIComponent(res.formatted)}`;
      setPairData({
        formatted: res.formatted,
        url,
        expiresAt: Date.parse(res.expiresAt),
      });
      toast.success(t("security.pairReady"));
    } else {
      toast.error(t("security.pairFailed"));
    }
  };

  const handleRevokeSession = async (sid: string, isCurrent: boolean) => {
    setBusy(`sess:${sid}`);
    const res = await deleteSession(sid);
    setBusy(null);
    if (res.ok) {
      toast.info(isCurrent ? t("security.signedOut") : t("security.sessionRevoked"));
      if (isCurrent) {
        onLoggedOut?.();
      } else if (res.sessions) {
        setSessions(res.sessions);
      }
    }
  };

  const handleSavePin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy !== null) return;
    if (!/^\d{6,8}$/.test(newPin)) {
      toast.error(t("security.pinInvalidLen"));
      return;
    }
    if (newPin !== confirmPin) {
      toast.error(t("security.pinMismatch"));
      return;
    }
    setBusy("pin:save");
    const res = await putAuthPin(newPin);
    setBusy(null);
    if (res.ok) {
      setNewPin("");
      setConfirmPin("");
      setEditingPin(false);
      setPinEnabled(true);
      setPinUpdatedAt(res.pinUpdatedAt);
      onPinChanged?.(true);
      toast.success(t("security.pinSaved"));
      void loadAll();
    } else {
      toast.error(t("security.pinSaveFailed"));
    }
  };

  const handleRemovePin = async () => {
    if (busy !== null) return;
    setBusy("pin:del");
    const res = await deleteAuthPin();
    setBusy(null);
    if (res.ok) {
      setPinEnabled(false);
      setPinUpdatedAt(undefined);
      setEditingPin(false);
      setNewPin("");
      setConfirmPin("");
      onPinChanged?.(false);
      toast.info(t("security.pinRemoved"));
      void loadAll();
    } else {
      toast.error(t("security.pinRemoveFailed"));
    }
  };

  const authAccess = config?.authAccess ?? {
    autoUnlockLocalhost: false,
    autoUnlockLan: false,
  };

  const handleToggleAccess = async (field: "localhost" | "lan", nextVal: boolean) => {
    if (busy !== null || savingAccess !== null) return;
    setSavingAccess(field);
    const nextAuthAccess = {
      autoUnlockLocalhost: field === "localhost" ? nextVal : authAccess.autoUnlockLocalhost,
      autoUnlockLan: field === "lan" ? nextVal : authAccess.autoUnlockLan,
    };
    const res = await putConfig({ authAccess: nextAuthAccess });
    setSavingAccess(null);
    if (res.ok && res.config) {
      onConfigSaved?.(res.config);
      toast.success(t("security.policyUpdated"));
    } else {
      toast.error(t("security.settingFailed"));
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {/* Header + Quiet Language Switcher */}
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-[17px] font-medium leading-[1.4] text-ink">
            {t("security.title")}
          </h3>
          <p className="mt-0.5 text-[12.5px] text-ink-3">
            {tokenLoginAllowed ? t("security.tierBootstrap") : t("security.tierPasskeyOnly")}
          </p>
        </div>
        <button
          type="button"
          onClick={toggleLocale}
          className="tactile inline-flex min-h-[40px] shrink-0 items-center rounded-[8px] bg-well px-3 font-mono text-[12px] text-ink-2 hover:bg-keycap-hover hover:text-ink lg:h-8 lg:min-h-0 lg:px-2.5"
        >
          {t("security.langBtn")}
        </button>
      </div>

      {loadingInitial ? (
        <SecuritySkeleton />
      ) : (
        <div className="view-enter-up flex flex-col gap-4">
          {/* Passkey Ledger */}
          <div className="flex flex-col">
            {passkeys.length === 0 ? (
              <div className="flex items-center justify-between gap-3 border-b border-line py-3">
                <div className="flex min-w-0 items-center gap-3">
                  <ShieldCheck className="h-[18px] w-[18px] shrink-0 text-ink" />
                  <div className="min-w-0">
                    <div className="text-[15px] font-medium text-ink">
                      {t("security.noPasskey")}
                    </div>
                    <div className="text-[12px] text-ink-3">
                      {t("security.noPasskeySub")}
                    </div>
                  </div>
                </div>
                <span className="shrink-0 text-[13px] font-medium text-signal">
                  {t("security.setupBadge")}
                </span>
              </div>
            ) : (
              passkeys.map((pk) => {
                const deleting = busy === `pk:del:${pk.id}`;
                return (
                  <div
                    key={pk.id}
                    className="flex items-center justify-between gap-3 border-b border-line py-3"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <ShieldCheck className="h-[18px] w-[18px] shrink-0 text-ink" />
                      <div className="min-w-0">
                        <div className="truncate text-[15px] font-medium text-ink">{pk.label}</div>
                        <div className="text-[12px] text-ink-3">
                          FIDO2 Passkey{pk.rpId ? ` · ${pk.rpId}` : ""} ·{" "}
                          {pk.backedUp ? "Synced" : "Hardware"} ·{" "}
                          {new Date(pk.createdAt).toLocaleDateString(
                            locale === "th" ? "th-TH" : "en-US"
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="text-[13px] font-medium text-lock">
                        {t("security.active")}
                      </span>
                      <button
                        type="button"
                        disabled={busy !== null}
                        aria-busy={deleting || undefined}
                        onClick={() => void handleDeletePasskey(pk.id)}
                        className="tactile inline-flex h-10 w-10 items-center justify-center rounded-[6px] text-ink-3 hover:bg-fault-dim hover:text-fault disabled:opacity-50 lg:h-8 lg:w-8"
                        aria-label={`Delete ${pk.label}`}
                      >
                        {deleting ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-fault" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                );
              })
            )}

            {/* Device label input + primary Passkey / Pair buttons */}
            <div className="pt-3">
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                maxLength={48}
                placeholder={t("security.deviceLabelPlaceholder")}
                className="mb-2.5 h-10 w-full rounded-[10px] bg-well px-3 text-[13px] text-ink placeholder:text-ink-4 outline-none transition-colors duration-150 hover:bg-keycap-hover focus:bg-bay focus:ring-1 focus:ring-signal/70"
              />
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  disabled={busy !== null}
                  aria-busy={busy === "pk:add" || undefined}
                  onClick={handleRegisterPasskey}
                  className="tactile inline-flex h-11 items-center justify-center gap-2 rounded-[10px] bg-signal px-4 text-[14px] font-semibold text-signal-fg hover:opacity-92 disabled:opacity-50"
                >
                  {busy === "pk:add" && <Loader2 className="h-4 w-4 animate-spin" />}
                  <span>
                    {busy === "pk:add" ? t("security.enrolling") : t("security.addPasskey")}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  aria-busy={busy === "pair" || undefined}
                  onClick={handleIssuePair}
                  className="tactile inline-flex h-11 items-center justify-center gap-2 rounded-[10px] bg-well px-4 text-[14px] font-medium text-ink hover:bg-keycap-hover disabled:opacity-50"
                >
                  {busy === "pair" && <Loader2 className="h-4 w-4 animate-spin text-signal" />}
                  <span>
                    {busy === "pair" ? t("security.generatingQr") : t("security.pairDevice")}
                  </span>
                </button>
              </div>
            </div>

            <AnimatePresence initial={false}>
              {pairData && (
                <motion.div
                  key="pair-qr-card"
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: "auto", opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={COLLAPSE_TRANSITION}
                  className="overflow-hidden"
                >
                  <div className="mt-3 flex flex-col items-center gap-3 rounded-[14px] bg-well/85 p-3.5 sm:flex-row">
                    <QrSvg text={pairData.url} size={128} label="PaneDeck Pairing QR Code" />
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5 text-center sm:text-left">
                      <div className="select-all font-mono text-[16px] font-medium tracking-wider text-signal">
                        {pairData.formatted}
                      </div>
                      <div className="text-[12px] text-ink-3 tabular-nums">
                        {t("security.expiresIn")}{" "}
                        <strong className="font-mono text-ink">{pairSecLeft}s</strong>
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(pairData.url);
                            setCopied(true);
                            setTimeout(() => setCopied(false), 1800);
                          } catch {
                            toast.error(t("security.clipboardBlocked"));
                          }
                        }}
                        className="tactile inline-flex min-h-[40px] items-center justify-center gap-1.5 self-center rounded-[8px] bg-bay px-3 text-[12px] text-ink-2 hover:bg-keycap-hover hover:text-ink sm:self-start lg:h-8 lg:min-h-0"
                      >
                        {copied ? (
                          <Check className="h-3.5 w-3.5 text-lock" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                        <span>
                          {copied ? t("security.copied") : t("security.copyLink")}
                        </span>
                      </button>
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <div className="h-px w-full bg-line" />

          {/* Quick Sign-In PIN (6-8 digits) */}
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <KeyRound className="h-[18px] w-[18px] shrink-0 text-ink" />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-[14.5px] font-medium text-ink">
                      {t("security.quickPinTitle")}
                    </span>
                    <span
                      className={`text-[12px] font-medium ${pinEnabled ? "text-lock" : "text-ink-3"}`}
                    >
                      {pinEnabled ? t("security.active") : t("security.notSet")}
                    </span>
                  </div>
                  <div className="text-[12px] text-ink-3">
                    {pinEnabled && pinUpdatedAt
                      ? t("security.pinUpdatedMeta", {
                          date: new Date(pinUpdatedAt).toLocaleDateString(
                            locale === "th" ? "th-TH" : "en-US"
                          ),
                        })
                      : t("security.pinUnsetDesc")}
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {pinEnabled && !editingPin && (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void handleRemovePin()}
                    className="tactile inline-flex min-h-[36px] items-center rounded-[8px] px-2.5 text-[12px] font-medium text-fault hover:bg-fault-dim disabled:opacity-50"
                  >
                    {busy === "pin:del" ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <span>{t("security.remove")}</span>
                    )}
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => {
                    setEditingPin((v) => !v);
                    setNewPin("");
                    setConfirmPin("");
                  }}
                  className="tactile inline-flex min-h-[36px] items-center rounded-[8px] bg-well px-3 text-[12.5px] font-medium text-ink hover:bg-keycap-hover disabled:opacity-50"
                >
                  {editingPin
                    ? t("security.cancel")
                    : pinEnabled
                      ? t("security.changePin")
                      : t("security.setPin")}
                </button>
              </div>
            </div>

            <AnimatePresence initial={false}>
              {editingPin && (
                <motion.form
                  key="pin-editor-form"
                  onSubmit={handleSavePin}
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: "auto", opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={COLLAPSE_TRANSITION}
                  className="overflow-hidden"
                >
                  <div className="flex flex-col gap-2.5 rounded-[12px] bg-well/80 p-3">
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <input
                        type="password"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        maxLength={8}
                        value={newPin}
                        onChange={(e) => setNewPin(e.target.value.replace(/\D/g, "").slice(0, 8))}
                        placeholder={t("security.newPinPlaceholder")}
                        className="h-10 rounded-[10px] bg-bay px-3 font-mono text-[14px] text-ink placeholder:font-sans placeholder:text-[12.5px] placeholder:text-ink-4 outline-none focus:ring-1 focus:ring-signal/70"
                      />
                      <input
                        type="password"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        maxLength={8}
                        value={confirmPin}
                        onChange={(e) => setConfirmPin(e.target.value.replace(/\D/g, "").slice(0, 8))}
                        placeholder={t("security.confirmPinPlaceholder")}
                        className="h-10 rounded-[10px] bg-bay px-3 font-mono text-[14px] text-ink placeholder:font-sans placeholder:text-[12.5px] placeholder:text-ink-4 outline-none focus:ring-1 focus:ring-signal/70"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={busy !== null || newPin.length < 6 || confirmPin.length < 6}
                      className="tactile inline-flex h-10 items-center justify-center gap-2 rounded-[10px] bg-signal px-4 text-[13px] font-semibold text-signal-fg hover:opacity-92 disabled:opacity-45"
                    >
                      {busy === "pin:save" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      <span>{t("security.savePin")}</span>
                    </button>
                  </div>
                </motion.form>
              )}
            </AnimatePresence>
          </div>

          <div className="h-px w-full bg-line" />

          {/* Trusted Network Auto-Unlock */}
          <div className="flex flex-col gap-1">
            <span className="text-[13px] font-medium text-ink-2">
              {t("security.trustedNetTitle")}
            </span>
            {config?.securityTier === "tunnel" && (
              <p className="text-[11.5px] text-ink-3">{t("security.tunnelNote")}</p>
            )}
            <SettingToggleRow
              title={t("security.autoLocalTitle")}
              description={t("security.autoLocalDesc")}
              checked={authAccess.autoUnlockLocalhost}
              loading={savingAccess === "localhost"}
              disabled={config?.securityTier === "tunnel"}
              onCheckedChange={(v) => void handleToggleAccess("localhost", v)}
            />
            <SettingToggleRow
              title={t("security.autoLanTitle")}
              description={t("security.autoLanDesc")}
              checked={authAccess.autoUnlockLan}
              loading={savingAccess === "lan"}
              disabled={config?.securityTier === "tunnel"}
              onCheckedChange={(v) => void handleToggleAccess("lan", v)}
            />
          </div>

          <div className="h-px w-full bg-line" />

          {/* Active Sessions */}
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between">
              <span className="text-[13px] font-medium text-ink-2">
                {t("security.activeSessions", { count: sessions.length })}
              </span>
              {sessions.length > 1 && (
                <button
                  type="button"
                  disabled={busy !== null}
                  aria-busy={busy === "sess:all" || undefined}
                  onClick={async () => {
                    setBusy("sess:all");
                    const r = await postAuthLogoutAll();
                    setBusy(null);
                    if (r.ok) {
                      toast.info(t("security.allRevoked"));
                      onLoggedOut?.();
                    }
                  }}
                  className="tactile inline-flex min-h-[40px] items-center gap-1.5 px-2 -mr-2 text-[12px] font-medium text-fault hover:underline disabled:opacity-50 lg:mr-0 lg:min-h-0 lg:px-0"
                >
                  {busy === "sess:all" && <Loader2 className="h-3 w-3 animate-spin" />}
                  <span>{t("security.revokeAll")}</span>
                </button>
              )}
            </div>

            <div className="flex flex-col">
              {sessions.map((s, i) => {
                const revoking = busy === `sess:${s.sid}`;
                return (
                  <div
                    key={s.sid}
                    className={`flex items-center justify-between gap-3 py-3 ${
                      i < sessions.length - 1 ? "border-b border-line" : ""
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      {/iPhone|iPad|Android/i.test(s.deviceLabel) ? (
                        <Smartphone className="h-4 w-4 shrink-0 text-ink-2" />
                      ) : (
                        <Laptop className="h-4 w-4 shrink-0 text-ink-2" />
                      )}
                      <div className="min-w-0">
                        <div className="truncate text-[13px] font-medium text-ink">
                          {s.deviceLabel}
                          {s.current ? t("security.thisDeviceSuffix") : ""}
                        </div>
                        <div className="text-[12px] text-ink-3">
                          {s.authMethod} · {s.lastIp}
                        </div>
                      </div>
                    </div>
                    {s.current ? (
                      <span className="shrink-0 text-[12px] font-medium text-ink-3">
                        {t("security.currentSession")}
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={busy !== null}
                        aria-busy={revoking || undefined}
                        onClick={() => void handleRevokeSession(s.sid, false)}
                        className="tactile inline-flex min-h-[40px] shrink-0 items-center gap-1.5 px-2 -mr-2 text-[13px] font-medium text-fault hover:underline disabled:opacity-50 lg:mr-0 lg:min-h-0 lg:px-0"
                      >
                        {revoking && <Loader2 className="h-3 w-3 animate-spin" />}
                        <span>{t("security.revoke")}</span>
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <div className="h-px w-full bg-line" />

          {/* Audit Log */}
          <div>
            <button
              type="button"
              onClick={() => setShowAudit((v) => !v)}
              aria-expanded={showAudit}
              className="tactile inline-flex min-h-[40px] items-center text-[12px] font-medium text-ink-3 hover:text-ink lg:min-h-0"
            >
              {showAudit
                ? t("security.hideAudit")
                : t("security.showAudit", { count: audit.length })}
            </button>
            <AnimatePresence initial={false}>
              {showAudit && (
                <motion.div
                  key="audit-log-drawer"
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: "auto", opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={COLLAPSE_TRANSITION}
                  className="overflow-hidden"
                >
                  <div className="panedeck-scroll mt-2 flex max-h-36 flex-col gap-1.5 overflow-y-auto rounded-[10px] bg-well py-3 pr-4 pl-3 font-mono text-[11px]">
                    {audit.length === 0 ? (
                      <div className="text-ink-3">{t("security.emptyAudit")}</div>
                    ) : (
                      audit.slice(0, 15).map((ev, i) => (
                        <div
                          key={`${ev.ts}-${i}`}
                          className="flex items-center justify-between gap-3 text-ink-2"
                        >
                          <span className="truncate">
                            <span className={ev.ok ? "text-lock" : "text-fault"}>
                              {ev.ok ? "OK" : "FAIL"}
                            </span>{" "}
                            {ev.kind}
                          </span>
                          <span className="shrink-0 text-ink-3">{ev.clientIp}</span>
                        </div>
                      ))
                    )}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>
      )}
    </div>
  );
}
