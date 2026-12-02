import { useEffect, useState } from "react";
import { KeyRound, Laptop, MonitorPlay, PowerOff, RefreshCw, Smartphone } from "lucide-react";
import { toast } from "sonner";
import { useI18n } from "../../i18n";
import {
  postAuthRotateToken,
  type PublicMonitorConfig,
  type PublicSessionView,
  type RemoteSessionView,
} from "../../lib/api";
import {
  deleteRemoteSession,
  fetchRemoteSessions,
  postKillAllRemoteSessions,
} from "../../lib/api-remote";
import { useConfirm } from "../../state";
import { subscribeRemoteRealtimeEvent } from "../../state/remote-telemetry-store";
import { ActionButton } from "../ui/Button";
import { StatusChip } from "../ui/StatusChip";
import { SettingToggleRow } from "../ui/ToggleSwitch";

interface SessionsSectionProps {
  config: PublicMonitorConfig | null;
  sessions: PublicSessionView[];
  remoteSessions?: RemoteSessionView[];
  busy: string | null;
  savingAccess: "localhost" | "lan" | null;
  onToggleAccess: (field: "localhost" | "lan", nextVal: boolean) => void;
  onRevokeSession: (sid: string, isCurrent: boolean) => void;
  onRevokeAll: () => void;
  onDisconnectRemote?: (sessionId: string) => void;
  onKillAllRemote?: () => void;
  onRotateToken?: () => void;
}

function BrowserSessionsList({
  sessions,
  busy,
  onRevokeSession,
  onRevokeAll,
}: {
  sessions: PublicSessionView[];
  busy: string | null;
  onRevokeSession: (sid: string, isCurrent: boolean) => void;
  onRevokeAll: () => void;
}) {
  const { t } = useI18n();
  const requestConfirm = useConfirm();

  const handleConfirmRevokeAll = async () => {
    const ok = await requestConfirm({
      tone: "danger",
      title: t("confirm.revokeAllSessionsTitle"),
      description: t("confirm.revokeAllSessionsDesc"),
      targetLabel: t("security.activeSessions", { count: sessions.length }),
      confirmLabel: t("confirm.revokeAllSessionsBtn"),
    });
    if (ok) onRevokeAll();
  };

  const handleConfirmRevokeOne = async (session: PublicSessionView) => {
    const ok = await requestConfirm({
      tone: "warning",
      title: t("confirm.revokeSessionTitle"),
      description: t("confirm.revokeSessionDesc"),
      targetLabel: session.deviceLabel,
      detail: `${session.authMethod} · ${session.lastIp}`,
      confirmLabel: t("confirm.revokeSessionBtn"),
    });
    if (ok) onRevokeSession(session.sid, false);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-medium text-ink-2">
          {t("security.activeSessions", { count: sessions.length })}
        </span>
        {sessions.length > 1 && (
          <ActionButton
            variant="fault-ghost"
            size="xs"
            disabled={busy !== null}
            loading={busy === "sess:all"}
            onClick={() => void handleConfirmRevokeAll()}
            className="min-h-[44px] px-3 text-[12px] lg:min-h-[28px]"
          >
            <span>{t("security.revokeAll")}</span>
          </ActionButton>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        {sessions.map((s) => {
          const revoking = busy === `sess:${s.sid}`;
          return (
            <div
              key={s.sid}
              className="flex items-center justify-between gap-3 rounded-[10px] bg-chassis/55 px-3.5 py-2.5"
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
                  <div className="truncate font-mono text-[11.5px] text-ink-3 tabular-nums">
                    {s.authMethod} · {s.lastIp}
                  </div>
                </div>
              </div>
              {s.current ? (
                <span className="shrink-0 text-[12px] font-medium text-ink-3">
                  {t("security.currentSession")}
                </span>
              ) : (
                <ActionButton
                  variant="fault-ghost"
                  size="xs"
                  disabled={busy !== null}
                  loading={revoking}
                  onClick={() => void handleConfirmRevokeOne(s)}
                  className="min-h-[44px] shrink-0 px-3 text-[12.5px] lg:min-h-[28px]"
                >
                  <span>{t("security.revoke")}</span>
                </ActionButton>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function RemoteSessionsList({
  remoteSessions,
  activeBusy,
  onDisconnect,
  onKillAll,
}: {
  remoteSessions: RemoteSessionView[];
  activeBusy: string | null;
  onDisconnect: (sessionId: string) => void;
  onKillAll: () => void;
}) {
  const { t } = useI18n();
  const requestConfirm = useConfirm();

  const handleConfirmKillAll = async () => {
    const ok = await requestConfirm({
      tone: "danger",
      title: t("confirm.remoteKillAllTitle"),
      description: t("confirm.remoteKillAllDesc"),
      targetLabel: t("security.remoteSessionsTitle", { count: remoteSessions.length }),
      confirmLabel: t("confirm.remoteKillAllBtn"),
    });
    if (ok) onKillAll();
  };

  const handleConfirmDisconnect = async (session: RemoteSessionView) => {
    const ok = await requestConfirm({
      tone: "warning",
      title: t("confirm.disconnectRemoteTitle"),
      description: t("confirm.disconnectRemoteDesc"),
      targetLabel: session.hostLabel,
      detail: `${session.provider}${session.clientIp ? ` · ${session.clientIp}` : ""}`,
      confirmLabel: t("confirm.disconnectRemoteBtn"),
    });
    if (ok) onDisconnect(session.id);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-medium text-ink-2">
          {t("security.remoteSessionsTitle", { count: remoteSessions.length })}
        </span>
        {remoteSessions.length > 0 && (
          <ActionButton
            variant="fault-soft"
            size="xs"
            disabled={activeBusy !== null}
            loading={activeBusy === "rem:all"}
            onClick={() => void handleConfirmKillAll()}
            className="min-h-[44px] px-3 text-[12px] lg:min-h-[28px]"
          >
            {activeBusy !== "rem:all" && <PowerOff className="h-3.5 w-3.5" />}
            <span>{t("security.killAllRemote")}</span>
          </ActionButton>
        )}
      </div>

      {remoteSessions.length === 0 ? (
        <p className="rounded-[10px] bg-chassis/40 px-3.5 py-2.5 text-[12px] text-ink-3">
          {t("security.noRemoteSessions")}
        </p>
      ) : (
        <div className="flex flex-col gap-1.5">
          {remoteSessions.map((rs) => {
            const killing = activeBusy === `rem:${rs.id}`;
            return (
              <div
                key={rs.id}
                className="flex items-center justify-between gap-3 rounded-[10px] bg-chassis/55 px-3.5 py-2.5"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <MonitorPlay className="h-4 w-4 shrink-0 text-signal" />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium text-ink">
                        {rs.hostLabel}
                      </span>
                      <StatusChip tone={rs.state === "active" ? "lock" : "signal"} size="xs">
                        {rs.transport}
                      </StatusChip>
                    </div>
                    <div className="truncate font-mono text-[11px] text-ink-3 tabular-nums">
                      {rs.provider}
                      {rs.clientIp ? ` · ${rs.clientIp}` : ""}
                    </div>
                  </div>
                </div>

                <ActionButton
                  variant="fault-ghost"
                  size="xs"
                  disabled={activeBusy !== null}
                  loading={killing}
                  onClick={() => void handleConfirmDisconnect(rs)}
                  className="min-h-[44px] shrink-0 px-3 text-[12px] lg:min-h-[28px]"
                >
                  <span>{t("security.disconnectRemote")}</span>
                </ActionButton>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function RotateTokenRow({
  activeBusy,
  onRotate,
}: {
  activeBusy: string | null;
  onRotate: () => void;
}) {
  const { t } = useI18n();
  const requestConfirm = useConfirm();
  const rotating = activeBusy === "tok:rotate";

  const handleConfirmRotate = async () => {
    const ok = await requestConfirm({
      tone: "danger",
      title: t("confirm.rotateTokenTitle"),
      description: t("confirm.rotateTokenDesc"),
      confirmLabel: t("confirm.rotateTokenBtn"),
    });
    if (ok) onRotate();
  };

  return (
    <div className="flex items-center justify-between gap-3 rounded-[10px] bg-chassis/55 px-3.5 py-2.5">
      <div className="flex min-w-0 items-center gap-3">
        <KeyRound className="h-4 w-4 shrink-0 text-signal" />
        <div className="min-w-0">
          <div className="truncate text-[13px] font-medium text-ink">
            {t("security.rotateTokenTitle")}
          </div>
          <div className="text-[11.5px] leading-[1.4] text-ink-3">
            {t("security.rotateTokenDesc")}
          </div>
        </div>
      </div>
      <ActionButton
        variant="fault-soft"
        size="xs"
        disabled={activeBusy !== null}
        loading={rotating}
        onClick={() => void handleConfirmRotate()}
        className="min-h-[44px] shrink-0 px-3 text-[12px] lg:min-h-[30px]"
      >
        {!rotating && <RefreshCw className="h-3.5 w-3.5" />}
        <span>{t("security.rotateTokenBtn")}</span>
      </ActionButton>
    </div>
  );
}

export function SessionsSection({
  config,
  sessions,
  remoteSessions: remoteSessionsProp,
  busy,
  savingAccess,
  onToggleAccess,
  onRevokeSession,
  onRevokeAll,
  onDisconnectRemote,
  onKillAllRemote,
  onRotateToken,
}: SessionsSectionProps) {
  const { t } = useI18n();
  const [localRemoteSessions, setLocalRemoteSessions] = useState<RemoteSessionView[]>([]);
  const [remoteBusy, setRemoteBusy] = useState<string | null>(null);
  const authAccess = config?.authAccess ?? {
    autoUnlockLocalhost: false,
    autoUnlockLan: false,
  };

  const usesPropRemote = remoteSessionsProp !== undefined;
  const remoteSessions = usesPropRemote ? remoteSessionsProp : localRemoteSessions;

  useEffect(() => {
    if (usesPropRemote) return;
    let active = true;
    const refresh = () => {
      void fetchRemoteSessions().then((res) => {
        if (active && res.ok && Array.isArray(res.sessions)) {
          setLocalRemoteSessions(res.sessions);
        }
      });
    };
    refresh();
    const unsub = subscribeRemoteRealtimeEvent((eventType) => {
      if (eventType === "remote_sessions_changed") refresh();
    });
    return () => {
      active = false;
      unsub();
    };
  }, [usesPropRemote]);

  const handleDisconnect = async (sessionId: string) => {
    if (onDisconnectRemote) {
      onDisconnectRemote(sessionId);
      return;
    }
    setRemoteBusy(`rem:${sessionId}`);
    const res = await deleteRemoteSession(sessionId);
    setRemoteBusy(null);
    if (res.ok) {
      setLocalRemoteSessions((prev) => prev.filter((s) => s.id !== sessionId));
      toast.info(t("security.remoteDisconnected"));
    }
  };

  const handleKillAll = async () => {
    if (onKillAllRemote) {
      onKillAllRemote();
      return;
    }
    setRemoteBusy("rem:all");
    const res = await postKillAllRemoteSessions();
    setRemoteBusy(null);
    if (res.ok) {
      setLocalRemoteSessions([]);
      toast.info(t("security.remoteKilledAll"));
    }
  };

  const handleRotate = async () => {
    if (onRotateToken) {
      onRotateToken();
      return;
    }
    setRemoteBusy("tok:rotate");
    const res = await postAuthRotateToken();
    setRemoteBusy(null);
    if (res.ok) {
      if (res.envOverrideWarning) toast.warning(t("security.tokenRotatedEnvWarn"));
      else toast.success(t("security.tokenRotated"));
    } else {
      toast.error(t("security.tokenRotateFailed"));
    }
  };

  const activeBusy = busy ?? remoteBusy;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <span className="text-[13px] font-medium text-ink-2">{t("security.trustedNetTitle")}</span>
        {config?.securityTier === "tunnel" && (
          <p className="text-[11.5px] text-ink-3">{t("security.tunnelNote")}</p>
        )}
        <SettingToggleRow
          title={t("security.autoLocalTitle")}
          description={t("security.autoLocalDesc")}
          checked={authAccess.autoUnlockLocalhost}
          loading={savingAccess === "localhost"}
          disabled={config?.securityTier === "tunnel"}
          onCheckedChange={(v) => onToggleAccess("localhost", v)}
        />
        <SettingToggleRow
          title={t("security.autoLanTitle")}
          description={t("security.autoLanDesc")}
          checked={authAccess.autoUnlockLan}
          loading={savingAccess === "lan"}
          disabled={config?.securityTier === "tunnel"}
          onCheckedChange={(v) => onToggleAccess("lan", v)}
        />
      </div>

      <RotateTokenRow activeBusy={activeBusy} onRotate={() => void handleRotate()} />

      <BrowserSessionsList
        sessions={sessions}
        busy={busy}
        onRevokeSession={onRevokeSession}
        onRevokeAll={onRevokeAll}
      />

      <RemoteSessionsList
        remoteSessions={remoteSessions}
        activeBusy={activeBusy}
        onDisconnect={(id) => void handleDisconnect(id)}
        onKillAll={() => void handleKillAll()}
      />
    </div>
  );
}
