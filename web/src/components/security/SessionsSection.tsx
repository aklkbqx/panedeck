import { Laptop, Smartphone } from "lucide-react";
import { useI18n } from "../../i18n";
import type { PublicMonitorConfig, PublicSessionView } from "../../lib/api";
import { ActionButton } from "../ui/Button";
import { SettingToggleRow } from "../ui/ToggleSwitch";

interface SessionsSectionProps {
  config: PublicMonitorConfig | null;
  sessions: PublicSessionView[];
  busy: string | null;
  savingAccess: "localhost" | "lan" | null;
  onToggleAccess: (field: "localhost" | "lan", nextVal: boolean) => void;
  onRevokeSession: (sid: string, isCurrent: boolean) => void;
  onRevokeAll: () => void;
}

export function SessionsSection({
  config,
  sessions,
  busy,
  savingAccess,
  onToggleAccess,
  onRevokeSession,
  onRevokeAll,
}: SessionsSectionProps) {
  const { t } = useI18n();
  const authAccess = config?.authAccess ?? {
    autoUnlockLocalhost: false,
    autoUnlockLan: false,
  };

  return (
    <div className="flex flex-col gap-4">
      {/* Trusted Network Auto-Unlock */}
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

      <div className="h-px w-full bg-line" />

      {/* Active Sessions */}
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between">
          <span className="text-[13px] font-medium text-ink-2">
            {t("security.activeSessions", { count: sessions.length })}
          </span>
          {sessions.length > 1 && (
            <ActionButton
              variant="ghost"
              size="xs"
              disabled={busy !== null}
              loading={busy === "sess:all"}
              onClick={onRevokeAll}
              className="-mr-2 min-h-[40px] px-2 text-[12px] text-fault hover:[--button-bg:transparent] hover:underline lg:mr-0 lg:min-h-0 lg:px-0"
            >
              <span>{t("security.revokeAll")}</span>
            </ActionButton>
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
                    variant="ghost"
                    size="xs"
                    disabled={busy !== null}
                    loading={revoking}
                    onClick={() => onRevokeSession(s.sid, false)}
                    className="-mr-2 min-h-[40px] shrink-0 px-2 text-[13px] text-fault hover:[--button-bg:transparent] hover:underline lg:mr-0 lg:min-h-0 lg:px-0"
                  >
                    <span>{t("security.revoke")}</span>
                  </ActionButton>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
