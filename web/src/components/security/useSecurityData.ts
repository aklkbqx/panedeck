import { startRegistration } from "@simplewebauthn/browser";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { useI18n } from "../../i18n";
import {
  deleteAuthPin,
  deletePasskey,
  deleteSession,
  fetchAuthAudit,
  fetchPasskeys,
  fetchSessions,
  postAuthLogoutAll,
  postAuthPairIssue,
  postAuthRotateToken,
  postPasskeyRegisterOptions,
  postPasskeyRegisterVerify,
  putAuthPin,
  putConfig,
  type AuthAuditEntry,
  type PublicMonitorConfig,
  type PublicPasskeyView,
  type PublicSessionView,
  type RemoteSessionView,
} from "../../lib/api";
import {
  deleteRemoteSession,
  fetchRemoteSessions,
  postKillAllRemoteSessions,
} from "../../lib/api-remote";
import { classifyWebAuthnError } from "../../lib/webauthn-error";
import { subscribeRemoteRealtimeEvent } from "../../state/remote-telemetry-store";
import type { PairQrData } from "./PasskeySection";

function defaultPasskeyLabel(): string {
  if (typeof navigator === "undefined") return "My Device";
  const ua = navigator.userAgent;
  if (/iPhone/i.test(ua)) return "iPhone · Face ID";
  if (/iPad/i.test(ua)) return "iPad · Face ID";
  if (/Macintosh/i.test(ua)) return "Mac · Touch ID";
  if (/Windows/i.test(ua)) return "Windows · Hello";
  return "Passkey Device";
}

interface UseSecurityDataOptions {
  active: boolean;
  config: PublicMonitorConfig | null;
  onConfigSaved?: (next: PublicMonitorConfig) => void;
  onPinChanged?: (pinEnabled: boolean) => void;
  onPasskeyCountChanged?: (count: number, tokenLoginAllowed: boolean) => void;
  onLoggedOut?: () => void;
}

export function useSecurityData({
  active,
  config,
  onConfigSaved,
  onPinChanged,
  onPasskeyCountChanged,
  onLoggedOut,
}: UseSecurityDataOptions) {
  const { t } = useI18n();
  const [loadingInitial, setLoadingInitial] = useState(true);
  const [passkeys, setPasskeys] = useState<PublicPasskeyView[]>([]);
  const [tokenLoginAllowed, setTokenLoginAllowed] = useState(true);
  const [pinEnabled, setPinEnabled] = useState(false);
  const [pinUpdatedAt, setPinUpdatedAt] = useState<string | undefined>(undefined);
  const [savingAccess, setSavingAccess] = useState<"localhost" | "lan" | null>(null);
  const [sessions, setSessions] = useState<PublicSessionView[]>([]);
  const [remoteSessions, setRemoteSessions] = useState<RemoteSessionView[]>([]);
  const [audit, setAudit] = useState<AuthAuditEntry[]>([]);
  const [label, setLabel] = useState(defaultPasskeyLabel);
  const [busy, setBusy] = useState<string | null>(null);
  const [pairData, setPairData] = useState<PairQrData | null>(null);
  const [pairSecLeft, setPairSecLeft] = useState(0);

  const loadAll = useCallback(async () => {
    const [pkRes, sessRes, audRes, remRes] = await Promise.all([
      fetchPasskeys(),
      fetchSessions(),
      fetchAuthAudit(),
      fetchRemoteSessions().catch(() => ({ ok: false, sessions: undefined })),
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
    if (remRes.ok && Array.isArray(remRes.sessions)) setRemoteSessions(remRes.sessions);
    if (audRes.ok && audRes.events) setAudit(audRes.events);
    setLoadingInitial(false);
  }, [onPasskeyCountChanged, onPinChanged]);

  useEffect(() => {
    if (active) void loadAll();
  }, [active, loadAll]);

  useEffect(() => {
    if (!active) return;
    return subscribeRemoteRealtimeEvent((eventType) => {
      if (eventType === "remote_sessions_changed") {
        void fetchRemoteSessions().then((res) => {
          if (res.ok && Array.isArray(res.sessions)) setRemoteSessions(res.sessions);
        });
      }
    });
  }, [active]);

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
    } else toast.error(t("security.pkRemoveFailed"));
  };

  const handleIssuePair = async () => {
    setBusy("pair");
    const res = await postAuthPairIssue();
    setBusy(null);
    if (res.ok && res.formatted && res.expiresAt) {
      const base =
        typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3190";
      setPairData({
        formatted: res.formatted,
        url: `${base}/#pair=${encodeURIComponent(res.formatted)}`,
        expiresAt: Date.parse(res.expiresAt),
      });
      toast.success(t("security.pairReady"));
    } else toast.error(t("security.pairFailed"));
  };

  const handleRevokeSession = async (sid: string, isCurrent: boolean) => {
    setBusy(`sess:${sid}`);
    const res = await deleteSession(sid);
    setBusy(null);
    if (res.ok) {
      toast.info(isCurrent ? t("security.signedOut") : t("security.sessionRevoked"));
      if (isCurrent) onLoggedOut?.();
      else if (res.sessions) setSessions(res.sessions);
    }
  };

  const handleRevokeAll = async () => {
    setBusy("sess:all");
    const r = await postAuthLogoutAll();
    setBusy(null);
    if (r.ok) {
      toast.info(t("security.allRevoked"));
      onLoggedOut?.();
    }
  };

  const handleSavePin = async (newPin: string, confirmPin: string): Promise<boolean> => {
    if (busy !== null) return false;
    if (!/^\d{6,8}$/.test(newPin)) {
      toast.error(t("security.pinInvalidLen"));
      return false;
    }
    if (newPin !== confirmPin) {
      toast.error(t("security.pinMismatch"));
      return false;
    }
    setBusy("pin:save");
    const res = await putAuthPin(newPin);
    setBusy(null);
    if (res.ok) {
      setPinEnabled(true);
      setPinUpdatedAt(res.pinUpdatedAt);
      onPinChanged?.(true);
      toast.success(t("security.pinSaved"));
      void loadAll();
      return true;
    }
    toast.error(t("security.pinSaveFailed"));
    return false;
  };

  const handleRemovePin = async () => {
    if (busy !== null) return;
    setBusy("pin:del");
    const res = await deleteAuthPin();
    setBusy(null);
    if (res.ok) {
      setPinEnabled(false);
      setPinUpdatedAt(undefined);
      onPinChanged?.(false);
      toast.info(t("security.pinRemoved"));
      void loadAll();
    } else toast.error(t("security.pinRemoveFailed"));
  };

  const handleToggleAccess = async (field: "localhost" | "lan", nextVal: boolean) => {
    if (busy !== null || savingAccess !== null) return;
    const cur = config?.authAccess ?? { autoUnlockLocalhost: false, autoUnlockLan: false };
    setSavingAccess(field);
    const res = await putConfig({
      authAccess: {
        autoUnlockLocalhost: field === "localhost" ? nextVal : cur.autoUnlockLocalhost,
        autoUnlockLan: field === "lan" ? nextVal : cur.autoUnlockLan,
      },
    });
    setSavingAccess(null);
    if (res.ok && res.config) {
      onConfigSaved?.(res.config);
      toast.success(t("security.policyUpdated"));
    } else toast.error(t("security.settingFailed"));
  };

  const handleDisconnectRemote = async (sessionId: string) => {
    setBusy(`rem:${sessionId}`);
    const res = await deleteRemoteSession(sessionId);
    setBusy(null);
    if (res.ok) {
      toast.info(t("security.remoteDisconnected"));
      setRemoteSessions((prev) => prev.filter((s) => s.id !== sessionId));
    }
  };

  const handleKillAllRemote = async () => {
    setBusy("rem:all");
    const res = await postKillAllRemoteSessions();
    setBusy(null);
    if (res.ok) {
      toast.info(t("security.remoteKilledAll"));
      setRemoteSessions([]);
    }
  };

  const handleRotateToken = async () => {
    if (busy !== null) return;
    setBusy("tok:rotate");
    const res = await postAuthRotateToken();
    setBusy(null);
    if (res.ok) {
      if (res.envOverrideWarning) {
        toast.warning(t("security.tokenRotatedEnvWarn"));
      } else {
        toast.success(t("security.tokenRotated"));
      }
      void loadAll();
    } else {
      toast.error(t("security.tokenRotateFailed"));
    }
  };

  return {
    loadingInitial,
    passkeys,
    tokenLoginAllowed,
    pinEnabled,
    pinUpdatedAt,
    savingAccess,
    sessions,
    remoteSessions,
    audit,
    label,
    setLabel,
    busy,
    pairData,
    pairSecLeft,
    handleRegisterPasskey,
    handleDeletePasskey,
    handleIssuePair,
    handleRevokeSession,
    handleRevokeAll,
    handleSavePin,
    handleRemovePin,
    handleToggleAccess,
    handleDisconnectRemote,
    handleKillAllRemote,
    handleRotateToken,
  };
}
