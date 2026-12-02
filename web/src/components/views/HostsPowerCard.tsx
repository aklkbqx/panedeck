import {
  Laptop,
  Lock,
  Monitor,
  MonitorPlay,
  Moon,
  Power,
  RotateCw,
  Server,
  Touchpad,
  Zap,
} from "lucide-react";
import { useState } from "react";
import { useI18n, type MessageKey } from "../../i18n";
import type {
  HostNode,
  HostPowerAction,
  HostPowerState,
  HostRuntimeStatus,
  MonitorStatePayload,
} from "../../lib/api";
import { ActionButton } from "../ui/Button";
import { StatusChip, type StatusChipTone } from "../ui/StatusChip";

interface HostsPowerCardProps {
  state: MonitorStatePayload | null;
  busyAction: string | null;
  onWakeHost: (hostId: string) => void;
  onHostPower: (hostId: string, hostLabel: string, action: HostPowerAction) => void;
  onConnectRemote?: (hostId: string, opts?: { touchpadOnly?: boolean }) => void;
  onWakeAndRemote?: (hostId: string) => void;
}

interface ConfirmPowerTarget {
  hostId: string;
  hostLabel: string;
  action: "reboot" | "shutdown";
  isMac: boolean;
}

function powerBadgeMeta(
  powerState: HostPowerState,
  t: (key: MessageKey) => string
): { tone: StatusChipTone; label: string; dotClass: string } {
  switch (powerState) {
    case "online":
      return { tone: "lock", label: t("hosts.online"), dotClass: "status-pulse bg-lock" };
    case "waking":
      return { tone: "signal", label: t("hosts.waking"), dotClass: "status-pulse bg-signal" };
    case "sleeping":
      return { tone: "neutral", label: t("hosts.sleeping"), dotClass: "bg-signal" };
    case "offline":
      return { tone: "neutral", label: t("hosts.offline"), dotClass: "bg-ink-4" };
    default:
      return { tone: "neutral", label: t("hosts.unknown"), dotClass: "bg-ink-4" };
  }
}

function HostOsIcon({ os }: { os: HostNode["os"] }) {
  if (os === "macos") return <Laptop className="h-4 w-4 shrink-0 text-signal" />;
  if (os === "windows") return <Monitor className="h-4 w-4 shrink-0 text-lock" />;
  return <Server className="h-4 w-4 shrink-0 text-ink-2" />;
}

function HostPowerConfirmBanner({
  target,
  isBusy,
  busyAction,
  onConfirm,
  onCancel,
}: {
  target: ConfirmPowerTarget;
  isBusy: boolean;
  busyAction: string | null;
  onConfirm: (target: ConfirmPowerTarget) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const actionBusy = busyAction === `power:${target.hostId}:${target.action}`;
  const actionLabel =
    target.action === "reboot" ? t("hosts.powerReboot") : t("hosts.powerShutdown");

  return (
    <div className="flex flex-col gap-2 rounded-[10px] bg-fault-dim px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[12px] font-medium text-fault">
          {t("hosts.confirmPower", { action: actionLabel })}
        </span>
        <div className="flex items-center gap-1.5">
          <ActionButton
            variant="fault"
            size="xs"
            disabled={isBusy}
            loading={actionBusy}
            onClick={() => onConfirm(target)}
            className="min-h-[44px] px-3 sm:min-h-[32px]"
          >
            <span>{actionLabel}</span>
          </ActionButton>
          <ActionButton
            variant="well"
            size="xs"
            onClick={onCancel}
            className="min-h-[44px] px-3 sm:min-h-[32px]"
          >
            <span>{t("hosts.cancel")}</span>
          </ActionButton>
        </div>
      </div>
      {target.isMac && target.action === "shutdown" && (
        <p className="text-[11px] leading-[1.4] text-ink-2">{t("hosts.macShutdownWarn")}</p>
      )}
    </div>
  );
}

function HostPowerActionsRow({
  host,
  isBusy,
  busyAction,
  isOnline,
  isWaking,
  canWol,
  remoteEnabled,
  isTouchpad,
  caps,
  onWakeHost,
  onHostPower,
  onRequestConfirm,
  onConnectRemote,
  onWakeAndRemote,
}: {
  host: HostNode;
  isBusy: boolean;
  busyAction: string | null;
  isOnline: boolean;
  isWaking: boolean;
  canWol: boolean;
  remoteEnabled: boolean;
  isTouchpad: boolean;
  caps: Set<HostPowerNodeCap>;
  onWakeHost: (hostId: string) => void;
  onHostPower: (hostId: string, hostLabel: string, action: HostPowerAction) => void;
  onRequestConfirm: (target: ConfirmPowerTarget) => void;
  onConnectRemote?: (hostId: string, opts?: { touchpadOnly?: boolean }) => void;
  onWakeAndRemote?: (hostId: string) => void;
}) {
  const { t } = useI18n();
  const hostWakeBusy = busyAction === `wake:${host.id}`;
  const lockBusy = busyAction === `power:${host.id}:lock`;
  const sleepBusy = busyAction === `power:${host.id}:sleep`;
  const rebootBusy = busyAction === `power:${host.id}:reboot`;
  const shutdownBusy = busyAction === `power:${host.id}:shutdown`;
  const btnClass = "min-h-[44px] px-3 text-[12.5px] sm:min-h-[36px]";

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {remoteEnabled && isOnline && onConnectRemote && (
        <ActionButton
          variant="lock-soft"
          size="sm"
          disabled={isBusy}
          onClick={() => onConnectRemote(host.id, { touchpadOnly: isTouchpad })}
          className={btnClass}
        >
          {isTouchpad ? (
            <Touchpad className="h-3.5 w-3.5" />
          ) : (
            <MonitorPlay className="h-3.5 w-3.5" />
          )}
          <span>{isTouchpad ? t("remote.connectTouchpad") : t("remote.connect")}</span>
        </ActionButton>
      )}

      {remoteEnabled && !isOnline && canWol && onWakeAndRemote && (
        <ActionButton
          variant="signal-soft"
          size="sm"
          disabled={isBusy}
          loading={isWaking}
          onClick={() => onWakeAndRemote(host.id)}
          className={btnClass}
        >
          {!isWaking && <Zap className="h-3.5 w-3.5" />}
          <span>{isWaking ? t("hosts.waking") : t("remote.wakeAndRemote")}</span>
        </ActionButton>
      )}

      {canWol && (
        <ActionButton
          variant="bay"
          size="sm"
          disabled={isBusy}
          loading={hostWakeBusy}
          onClick={() => onWakeHost(host.id)}
          className="min-h-[44px] px-2.5 text-[12.5px] sm:min-h-[36px]"
        >
          {!hostWakeBusy && <Zap className="h-3.5 w-3.5 text-signal" />}
          <span>{t("hosts.powerWake")}</span>
        </ActionButton>
      )}

      {caps.has("lock") && (
        <ActionButton
          variant="bay"
          size="sm"
          disabled={isBusy || !isOnline}
          loading={lockBusy}
          onClick={() => onHostPower(host.id, host.label || host.id, "lock")}
          className="min-h-[44px] px-2.5 text-[12.5px] sm:min-h-[36px]"
        >
          {!lockBusy && <Lock className="h-3.5 w-3.5 text-ink-2" />}
          <span>{t("hosts.powerLock")}</span>
        </ActionButton>
      )}

      {caps.has("sleep") && (
        <ActionButton
          variant="bay"
          size="sm"
          disabled={isBusy || !isOnline}
          loading={sleepBusy}
          onClick={() => onHostPower(host.id, host.label || host.id, "sleep")}
          className="min-h-[44px] px-2.5 text-[12.5px] sm:min-h-[36px]"
        >
          {!sleepBusy && <Moon className="h-3.5 w-3.5 text-ink-2" />}
          <span>{t("hosts.powerSleep")}</span>
        </ActionButton>
      )}

      {caps.has("reboot") && (
        <ActionButton
          variant="fault-soft"
          size="sm"
          disabled={isBusy || !isOnline}
          loading={rebootBusy}
          onClick={() =>
            onRequestConfirm({
              hostId: host.id,
              hostLabel: host.label || host.id,
              action: "reboot",
              isMac: host.os === "macos",
            })
          }
          className="min-h-[44px] px-2.5 text-[12.5px] sm:min-h-[36px]"
        >
          {!rebootBusy && <RotateCw className="h-3.5 w-3.5" />}
          <span>{t("hosts.powerReboot")}</span>
        </ActionButton>
      )}

      {caps.has("shutdown") && (
        <ActionButton
          variant="fault-soft"
          size="sm"
          disabled={isBusy || !isOnline}
          loading={shutdownBusy}
          onClick={() =>
            onRequestConfirm({
              hostId: host.id,
              hostLabel: host.label || host.id,
              action: "shutdown",
              isMac: host.os === "macos",
            })
          }
          className="min-h-[44px] px-2.5 text-[12.5px] sm:min-h-[36px]"
        >
          {!shutdownBusy && <Power className="h-3.5 w-3.5" />}
          <span>{t("hosts.powerShutdown")}</span>
        </ActionButton>
      )}
    </div>
  );
}

type HostPowerNodeCap = NonNullable<HostNode["powerCapabilities"]>[number];

function HostPowerCardItem({
  host,
  state,
  busyAction,
  confirmTarget,
  setConfirmTarget,
  onWakeHost,
  onHostPower,
  onConnectRemote,
  onWakeAndRemote,
}: {
  host: HostNode;
  state: MonitorStatePayload;
  busyAction: string | null;
  confirmTarget: ConfirmPowerTarget | null;
  setConfirmTarget: (target: ConfirmPowerTarget | null) => void;
  onWakeHost: (hostId: string) => void;
  onHostPower: (hostId: string, hostLabel: string, action: HostPowerAction) => void;
  onConnectRemote?: (hostId: string, opts?: { touchpadOnly?: boolean }) => void;
  onWakeAndRemote?: (hostId: string) => void;
}) {
  const { t } = useI18n();
  const remoteModuleOn = state.config.modules?.remote !== false;
  const wolModuleOn = state.config.modules?.wol !== false;
  const st: HostRuntimeStatus | undefined = state.hostsStatus?.[host.id];
  const fallbackOnline =
    host.role === "peer"
      ? Boolean(state.peerHealth?.reachable || state.kvm?.windowsReachable)
      : Boolean(state.primaryHealth?.reachable || state.runtimeMode !== "hub");
  const powerState: HostPowerState = st?.powerState ?? (fallbackOnline ? "online" : "offline");
  const badge = powerBadgeMeta(powerState, t);
  const caps = new Set<HostPowerNodeCap>(
    st?.capabilities ?? host.powerCapabilities ?? ["wol", "lock", "sleep", "remote"]
  );
  const provider = st?.remoteProvider ?? host.remote?.provider ?? "none";
  const remoteEnabled =
    remoteModuleOn && (host.remote?.enabled ?? provider !== "none") && provider !== "none";
  const canWol = wolModuleOn && Boolean(host.wolMac) && caps.has("wol");
  const isWaking = powerState === "waking";
  const isOnline = powerState === "online";
  const isTouchpad = provider === "touchpad-only";
  const isBusy = busyAction !== null;
  const confirmingHere = confirmTarget?.hostId === host.id ? confirmTarget : null;

  return (
    <div className="flex flex-col gap-3 rounded-[12px] bg-chassis/65 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <HostOsIcon os={host.os} />
          <div className="min-w-0">
            <div className="truncate text-[14px] font-medium text-ink">{host.label || host.id}</div>
            <div className="truncate font-mono text-[11px] text-ink-3">
              {host.os.toUpperCase()} ·{" "}
              {host.role === "primary" ? t("hosts.rolePrimary") : t("hosts.rolePeer")}
            </div>
          </div>
        </div>
        <StatusChip tone={badge.tone} size="xs">
          <span className={`h-1.5 w-1.5 rounded-full ${badge.dotClass}`} />
          <span>{badge.label}</span>
        </StatusChip>
      </div>

      <div className="grid grid-cols-2 gap-2.5 rounded-[10px] bg-well/65 p-2.5 text-xs sm:grid-cols-4">
        <div className="min-w-0">
          <div className="text-[10.5px] text-ink-3">{t("hosts.ipAddress")}</div>
          <div className="mt-0.5 truncate font-mono font-medium text-ink tabular-nums">
            {host.ip || host.peerUrl || t("kvmLab.notConfigured")}
          </div>
        </div>
        <div className="min-w-0">
          <div className="text-[10.5px] text-ink-3">{t("hosts.wolMac")}</div>
          <div className="mt-0.5 truncate font-mono font-medium text-ink-2 tabular-nums">
            {host.wolMac || "—"}
          </div>
        </div>
        <div className="min-w-0">
          <div className="text-[10.5px] text-ink-3">{t("hosts.remoteProvider")}</div>
          <div className="mt-0.5 truncate font-mono font-medium text-ink-2">
            {remoteEnabled ? provider : t("remote.providerNone")}
          </div>
        </div>
        <div className="min-w-0">
          <div className="text-[10.5px] text-ink-3">{t("hosts.detectedDisplay")}</div>
          <div className="mt-0.5 truncate font-mono font-medium text-ink-2 tabular-nums">
            {st?.detectedDisplay
              ? `${st.detectedDisplay.width}×${st.detectedDisplay.height}`
              : "—"}
          </div>
        </div>
      </div>

      {confirmingHere && (
        <HostPowerConfirmBanner
          target={confirmingHere}
          isBusy={isBusy}
          busyAction={busyAction}
          onConfirm={(target) => {
            setConfirmTarget(null);
            onHostPower(target.hostId, target.hostLabel, target.action);
          }}
          onCancel={() => setConfirmTarget(null)}
        />
      )}

      <HostPowerActionsRow
        host={host}
        isBusy={isBusy}
        busyAction={busyAction}
        isOnline={isOnline}
        isWaking={isWaking}
        canWol={canWol}
        remoteEnabled={remoteEnabled}
        isTouchpad={isTouchpad}
        caps={caps}
        onWakeHost={onWakeHost}
        onHostPower={onHostPower}
        onRequestConfirm={setConfirmTarget}
        onConnectRemote={onConnectRemote}
        onWakeAndRemote={onWakeAndRemote}
      />
    </div>
  );
}

export function HostsPowerCard({
  state,
  busyAction,
  onWakeHost,
  onHostPower,
  onConnectRemote,
  onWakeAndRemote,
}: HostsPowerCardProps) {
  const { t } = useI18n();
  const [confirmTarget, setConfirmTarget] = useState<ConfirmPowerTarget | null>(null);

  const hosts = state?.config.hosts ?? [];
  if (!state || hosts.length === 0) return null;

  return (
    <section className="flex flex-col gap-3 rounded-[14px] bg-well/85 p-4 xl:col-span-2">
      <div className="flex items-center justify-between gap-2">
        <div className="inline-flex min-w-0 items-center gap-2">
          <Server className="h-4 w-4 shrink-0 text-signal" />
          <h2 className="truncate text-[15px] font-medium text-ink">{t("hosts.sectionTitle")}</h2>
        </div>
        <StatusChip tone="neutral" size="xs">
          {hosts.length}
        </StatusChip>
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        {hosts.map((host) => (
          <HostPowerCardItem
            key={host.id}
            host={host}
            state={state}
            busyAction={busyAction}
            confirmTarget={confirmTarget}
            setConfirmTarget={setConfirmTarget}
            onWakeHost={onWakeHost}
            onHostPower={onHostPower}
            onConnectRemote={onConnectRemote}
            onWakeAndRemote={onWakeAndRemote}
          />
        ))}
      </div>
    </section>
  );
}
