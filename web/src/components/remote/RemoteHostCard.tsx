import { AlertTriangle, Laptop, Monitor, MonitorPlay, Touchpad, Zap } from "lucide-react";
import { useI18n, type MessageKey } from "../../i18n";
import type { HostNode, HostRuntimeStatus, RemoteProvider } from "../../lib/api";
import { useConfirm } from "../../state";
import { ActionButton } from "../ui/Button";
import { StatusChip } from "../ui/StatusChip";

function providerLabelKey(provider: RemoteProvider): MessageKey {
  switch (provider) {
    case "apollo-webrtc":
      return "remote.providerApollo";
    case "sunshine-webrtc":
      return "remote.providerSunshine";
    case "guacd-rdp-vnc":
      return "remote.providerGuacd";
    case "ironrdp-sidecar":
      return "remote.providerIronrdp";
    case "touchpad-only":
      return "remote.providerTouchpad";
    case "ipkvm":
      return "remote.providerIpkvm";
    default:
      return "remote.providerNone";
  }
}

function powerChipTone(st?: HostRuntimeStatus["powerState"]): "lock" | "signal" | "neutral" {
  if (st === "online") return "lock";
  if (st === "waking") return "signal";
  return "neutral";
}

function powerLabelKey(st?: HostRuntimeStatus["powerState"]): MessageKey {
  switch (st) {
    case "online":
      return "hosts.online";
    case "sleeping":
      return "hosts.sleeping";
    case "waking":
      return "hosts.waking";
    case "offline":
      return "hosts.offline";
    default:
      return "hosts.unknown";
  }
}

export interface RemoteHostCardProps {
  host: HostNode;
  runtime?: HostRuntimeStatus;
  defaultProvider: RemoteProvider;
  gatewayConfigured?: boolean;
  isWaking: boolean;
  isConnecting: boolean;
  onWakeAndRemote: () => void;
  onConnect: () => void;
  onConnectTouchpad: () => void;
  onWakeOnly: () => void;
}

const GATEWAY_VIDEO_PROVIDERS = new Set<RemoteProvider>([
  "apollo-webrtc",
  "sunshine-webrtc",
  "guacd-rdp-vnc",
  "ironrdp-sidecar",
  "ipkvm",
]);

export function RemoteHostCard({
  host,
  runtime,
  defaultProvider,
  gatewayConfigured,
  isWaking,
  isConnecting,
  onWakeAndRemote,
  onConnect,
  onConnectTouchpad,
  onWakeOnly,
}: RemoteHostCardProps) {
  const { t } = useI18n();
  const requestConfirm = useConfirm();
  const powerState = runtime?.powerState ?? (isWaking ? "waking" : "unknown");
  const isOnline = powerState === "online";
  const hasWol = Boolean(host.wolMac);
  const provider: RemoteProvider =
    host.remote?.provider && host.remote.provider !== "none"
      ? host.remote.provider
      : defaultProvider;
  const requiresGateway = GATEWAY_VIDEO_PROVIDERS.has(provider);
  const gatewayMissing = requiresGateway && gatewayConfigured === false;
  const remoteNotReady = Boolean(runtime && runtime.remoteReady === false);
  const isTouchpadReady = isOnline && runtime?.touchpadReady === true;
  const isTouchpadBlocked = isOnline && runtime?.touchpadReady === false;
  const isStreamReady = isOnline && !gatewayMissing && !remoteNotReady;
  const promoteTouchpad = gatewayMissing && isTouchpadReady;
  const readinessHintKey: MessageKey | null = gatewayMissing
    ? "remote.gatewayNotConfiguredHint"
    : !isOnline
      ? null
      : remoteNotReady
        ? provider === "touchpad-only"
          ? "remote.touchpadNotReadyHint"
          : "remote.notReadyHint"
        : null;
  const display = runtime?.detectedDisplay;
  const displayMeta = display
    ? `${display.width}×${display.height}${display.aspectRatio ? ` · ${display.aspectRatio}` : ""}`
    : null;

  return (
    <section className="flex flex-col gap-3.5 rounded-[16px] bg-well/85 p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[11px] bg-bay text-ink-2">
            {host.os === "macos" ? <Laptop className="h-4 w-4" /> : <Monitor className="h-4 w-4" />}
          </span>
          <div className="min-w-0">
            <h2 className="truncate text-[15px] font-semibold text-ink">{host.label}</h2>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-ink-3">
              <span className="uppercase">{host.os}</span>
              <span>·</span>
              <span>{t(providerLabelKey(provider))}</span>
              {displayMeta && (
                <>
                  <span>·</span>
                  <span className="tabular-nums">{displayMeta}</span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
          {isOnline && runtime && (
            <StatusChip tone={isStreamReady || promoteTouchpad ? "lock" : "signal"} size="sm">
              <span>
                {t(
                  isStreamReady
                    ? "remote.readyChip"
                    : promoteTouchpad
                      ? "remote.touchpadReadyChip"
                      : "remote.notReadyChip"
                )}
              </span>
            </StatusChip>
          )}
          <StatusChip tone={powerChipTone(powerState)} size="sm" className="shrink-0">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                isOnline
                  ? "status-pulse bg-lock"
                  : powerState === "waking"
                    ? "animate-pulse bg-signal"
                    : "bg-ink-4"
              }`}
            />
            <span>{t(powerLabelKey(powerState))}</span>
          </StatusChip>
        </div>
      </div>

      {readinessHintKey && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-[10px] bg-signal-dim/75 px-3 py-2 text-[11.5px] leading-[1.45] text-ink-2"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-signal" />
          <span>{t(readinessHintKey)}</span>
        </div>
      )}

      <div className="grid grid-cols-2 gap-2.5 rounded-[10px] bg-chassis/65 p-3 font-mono text-[11px] tabular-nums">
        <div className="min-w-0">
          <div className="text-[10px] text-ink-4">{t("hosts.ipAddress")}</div>
          <div className="mt-0.5 truncate text-ink-2">
            {host.ip || host.peerUrl || t("kvmLab.notConfigured")}
          </div>
        </div>
        <div className="min-w-0">
          <div className="text-[10px] text-ink-4">{t("hosts.wolMac")}</div>
          <div className="mt-0.5 truncate text-ink-2">
            {host.wolMac || t("kvmLab.notConfigured")}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {!isOnline && hasWol ? (
          <ActionButton
            variant={gatewayMissing ? "bay" : "signal"}
            size="md"
            loading={isWaking || isConnecting}
            disabled={gatewayMissing || isWaking || isConnecting}
            onClick={() =>
              void requestConfirm({
                tone: "primary",
                title: t("confirm.wakeHostTitle", { host: host.label || host.id }),
                description: t("confirm.remoteConnectDesc", { host: host.label || host.id }),
                targetLabel: host.label || host.id,
                confirmLabel: t("remote.wakeAndRemote"),
              }).then((ok) => {
                if (ok) onWakeAndRemote();
              })
            }
            className="min-h-[44px] min-w-[150px] flex-1"
          >
            {!isWaking && !isConnecting && <Zap className="h-4 w-4" />}
            <span>{t("remote.wakeAndRemote")}</span>
          </ActionButton>
        ) : (
          <ActionButton
            variant={readinessHintKey ? "bay" : "signal"}
            size="md"
            loading={isConnecting}
            disabled={gatewayMissing || isConnecting}
            onClick={() =>
              void requestConfirm({
                tone: "primary",
                title: t("confirm.remoteConnectTitle", { host: host.label || host.id }),
                description: t("confirm.remoteConnectDesc", { host: host.label || host.id }),
                targetLabel: host.label || host.id,
                confirmLabel: t("confirm.remoteConnectBtn"),
              }).then((ok) => {
                if (ok) onConnect();
              })
            }
            className="min-h-[44px] min-w-[140px] flex-1"
          >
            {!isConnecting && <MonitorPlay className="h-4 w-4" />}
            <span>{t("remote.connect")}</span>
          </ActionButton>
        )}

        <ActionButton
          variant={promoteTouchpad ? "signal" : "bay"}
          size="md"
          disabled={isConnecting || isTouchpadBlocked}
          onClick={() =>
            void requestConfirm({
              tone: "primary",
              title: t("confirm.remoteConnectTitle", { host: host.label || host.id }),
              description: t("confirm.remoteConnectDesc", { host: host.label || host.id }),
              targetLabel: `${host.label || host.id} · ${t("remote.connectTouchpad")}`,
              confirmLabel: t("confirm.remoteConnectBtn"),
            }).then((ok) => {
              if (ok) onConnectTouchpad();
            })
          }
          className="min-h-[44px]"
        >
          <Touchpad className={`h-4 w-4 ${promoteTouchpad ? "" : "text-ink-2"}`} />
          <span>{t("remote.connectTouchpad")}</span>
        </ActionButton>

        {!isOnline && hasWol && (
          <ActionButton
            variant="well"
            size="md"
            disabled={isWaking}
            onClick={() =>
              void requestConfirm({
                tone: "primary",
                title: t("confirm.wakeHostTitle", { host: host.label || host.id }),
                description: t("confirm.wakeHostDesc"),
                targetLabel: host.label || host.id,
                confirmLabel: t("confirm.wakeHostBtn"),
              }).then((ok) => {
                if (ok) onWakeOnly();
              })
            }
            aria-label={t("remote.wakeOnly")}
            className="min-h-[44px] min-w-[44px]"
          >
            <Zap className="h-4 w-4 text-signal" />
            <span className="hidden sm:inline">{t("remote.wakeOnly")}</span>
          </ActionButton>
        )}
      </div>
    </section>
  );
}
