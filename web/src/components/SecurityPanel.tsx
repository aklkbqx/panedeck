import { useI18n } from "../i18n";
import type { PublicMonitorConfig } from "../lib/api";
import { AuditSection } from "./security/AuditSection";
import { PasskeySection } from "./security/PasskeySection";
import { PinSection } from "./security/PinSection";
import { SessionsSection } from "./security/SessionsSection";
import { useSecurityData } from "./security/useSecurityData";
import { ActionButton } from "./ui/Button";
import { SecuritySkeleton } from "./ui/Skeleton";

interface SecurityPanelProps {
  active: boolean;
  config: PublicMonitorConfig | null;
  layout?: "stack" | "grid";
  hideHeader?: boolean;
  onConfigSaved?: (next: PublicMonitorConfig) => void;
  onPinChanged?: (pinEnabled: boolean) => void;
  onPasskeyCountChanged?: (count: number, tokenLoginAllowed: boolean) => void;
  onLoggedOut?: () => void;
}

export function SecurityPanel({
  active,
  config,
  layout = "stack",
  hideHeader = false,
  onConfigSaved,
  onPinChanged,
  onPasskeyCountChanged,
  onLoggedOut,
}: SecurityPanelProps) {
  const { t, toggleLocale } = useI18n();
  const sec = useSecurityData({
    active,
    config,
    onConfigSaved,
    onPinChanged,
    onPasskeyCountChanged,
    onLoggedOut,
  });

  const passkeyNode = (
    <PasskeySection
      passkeys={sec.passkeys}
      label={sec.label}
      onLabelChange={sec.setLabel}
      busy={sec.busy}
      pairData={sec.pairData}
      pairSecLeft={sec.pairSecLeft}
      onRegisterPasskey={() => void sec.handleRegisterPasskey()}
      onDeletePasskey={(id) => void sec.handleDeletePasskey(id)}
      onIssuePair={() => void sec.handleIssuePair()}
    />
  );

  const pinNode = (
    <PinSection
      pinEnabled={sec.pinEnabled}
      pinUpdatedAt={sec.pinUpdatedAt}
      busy={sec.busy}
      onSavePin={sec.handleSavePin}
      onRemovePin={sec.handleRemovePin}
    />
  );

  const sessionsNode = (
    <SessionsSection
      config={config}
      sessions={sec.sessions}
      busy={sec.busy}
      savingAccess={sec.savingAccess}
      onToggleAccess={(f, v) => void sec.handleToggleAccess(f, v)}
      onRevokeSession={(sid, cur) => void sec.handleRevokeSession(sid, cur)}
      onRevokeAll={() => void sec.handleRevokeAll()}
    />
  );

  return (
    <div className="flex flex-col gap-4">
      {!hideHeader && (
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-[17px] font-medium leading-[1.4] text-ink">
              {t("security.title")}
            </h3>
            <p className="mt-0.5 text-[12.5px] text-ink-3">
              {sec.tokenLoginAllowed ? t("security.tierBootstrap") : t("security.tierPasskeyOnly")}
            </p>
          </div>
          <ActionButton
            variant="well"
            size="xs"
            onClick={toggleLocale}
            className="min-h-[40px] shrink-0 px-3 font-mono text-[12px] lg:h-8 lg:min-h-0 lg:px-2.5"
          >
            {t("security.langBtn")}
          </ActionButton>
        </div>
      )}

      {sec.loadingInitial ? (
        <SecuritySkeleton />
      ) : layout === "grid" ? (
        <div className="view-enter-up grid grid-cols-1 gap-4 xl:grid-cols-2">
          <div className="flex flex-col gap-4 rounded-[12px] border border-line bg-well p-4">
            {passkeyNode}
            <div className="h-px w-full bg-line" />
            {pinNode}
          </div>
          <div className="flex flex-col gap-4 rounded-[12px] border border-line bg-well p-4">
            {sessionsNode}
            <div className="h-px w-full bg-line" />
            <AuditSection audit={sec.audit} defaultOpen />
          </div>
        </div>
      ) : (
        <div className="view-enter-up flex flex-col gap-4">
          {passkeyNode}
          <div className="h-px w-full bg-line" />
          {pinNode}
          <div className="h-px w-full bg-line" />
          {sessionsNode}
          <div className="h-px w-full bg-line" />
          <AuditSection audit={sec.audit} />
        </div>
      )}
    </div>
  );
}
