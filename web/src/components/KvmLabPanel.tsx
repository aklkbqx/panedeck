import {
  Check,
  Copy,
  Cpu,
  Globe,
  Headphones,
  Loader2,
  Lock,
  MousePointer2,
  Power,
  PowerOff,
  RefreshCw,
  Sliders,
  Usb,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import { toast } from "sonner";
import { useI18n } from "../i18n";
import type { LogEntry, ModeSyncState, MonitorStatePayload } from "../lib/api";
import { EASE_OUT } from "../lib/motion";
import { ActivityLogsPanel } from "./ActivityLogsPanel";

interface KvmLabPanelProps {
  state: MonitorStatePayload | null;
  busyAction: string | null;
  syncState?: ModeSyncState | null;
  refreshing?: boolean;
  latestLogEntry?: LogEntry | null;
  onToggleDeskflow: () => void;
  onToggleAudio: () => void;
  onStopAllWorkflow: () => void;
  onWakeWindows: () => void;
  onRefresh?: () => void;
  onOpenSetup?: () => void;
  onLockConsole?: () => void;
}

/**
 * Clean Hairline System, Telemetry & Logs View (Mobile/Tablet "System" tab):
 * Bilingual TH/EN, 44px+ touch targets, exposes Refresh/Setup/Lock + live ActivityLogsPanel.
 */
export function KvmLabPanel({
  state,
  busyAction,
  syncState = null,
  refreshing = false,
  latestLogEntry,
  onToggleDeskflow,
  onToggleAudio,
  onStopAllWorkflow,
  onWakeWindows,
  onRefresh,
  onOpenSetup,
  onLockConsole,
}: KvmLabPanelProps) {
  const { t } = useI18n();
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const isBusy = busyAction !== null;
  const kvm = state?.kvm;
  const audio = state?.audio;
  const hubOnMac = state?.usbHub?.hubAttachedToMac ?? true;
  const peripherals = state?.usbHub?.peripherals ?? [];
  const urls = state?.urls;

  const kvmBusy = busyAction === "kvm:toggle" || busyAction === "workflow:stop-all";
  const kvmSyncing = Boolean(syncState?.active && syncState.targets.kvm);
  const wakeBusy = busyAction === "win:wake";
  const audioBusy = busyAction === "audio:toggle" || busyAction === "workflow:stop-all";
  const audioSyncing = Boolean(syncState?.active && syncState.targets.audio);
  const usbSyncing = Boolean(syncState?.active && syncState.targets.usb);
  const stopAllBusy = busyAction === "workflow:stop-all";
  const lockBusy = busyAction === "auth:logout";

  const allUrls = [
    ...(urls?.publicHost ? [{ label: t("kvmLab.configuredOrigin"), url: urls.publicHost }] : []),
    ...(urls?.lan ?? []).map((u) => ({ label: "Local LAN", url: u })),
    ...(urls?.zerotier ?? []).map((u) => ({ label: "Overlay VPN", url: u })),
  ];

  const copyUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(url);
      toast.success(t("kvmLab.copiedUrl"));
      setTimeout(() => setCopiedUrl((prev) => (prev === url ? null : prev)), 1500);
    } catch {
      toast.error(t("kvmLab.clipboardBlocked"));
    }
  };

  return (
    <div className="flex flex-col gap-5">
      {/* Mobile/Tablet Quick Console Actions */}
      {(onRefresh || onOpenSetup || onLockConsole) && (
        <>
          <section className="flex flex-col gap-2.5">
            <h3 className="text-base font-medium text-ink">{t("system.quickActions")}</h3>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {onRefresh && (
                <button
                  type="button"
                  disabled={refreshing}
                  aria-busy={refreshing || undefined}
                  onClick={onRefresh}
                  className="tactile inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[10px] bg-well px-3 text-[13px] font-medium text-ink hover:bg-keycap-hover disabled:opacity-55"
                >
                  <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin text-signal" : "text-ink-2"}`} />
                  <span>{t("system.refreshState")}</span>
                </button>
              )}
              {onOpenSetup && (
                <button
                  type="button"
                  onClick={onOpenSetup}
                  className="tactile inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[10px] bg-well px-3 text-[13px] font-medium text-ink hover:bg-keycap-hover"
                >
                  <Sliders className="h-4 w-4 text-ink-2" />
                  <span>{t("system.openSetup")}</span>
                </button>
              )}
              {onLockConsole && (
                <button
                  type="button"
                  disabled={lockBusy}
                  aria-busy={lockBusy || undefined}
                  onClick={onLockConsole}
                  className="tactile inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[10px] bg-well px-3 text-[13px] font-medium text-ink-2 hover:bg-keycap-hover hover:text-ink disabled:opacity-55"
                >
                  {lockBusy ? (
                    <Loader2 className="h-4 w-4 animate-spin text-signal" />
                  ) : (
                    <Lock className="h-4 w-4" />
                  )}
                  <span>{t("system.lockConsole")}</span>
                </button>
              )}
            </div>
          </section>
          <div className="h-px w-full bg-line" />
        </>
      )}

      {/* Deskflow KVM Telemetry */}
      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <div className="inline-flex items-center gap-2">
            <MousePointer2 className="h-4 w-4 text-signal" />
            <h3 className="text-base font-medium text-ink">{t("bridges.kvmTitle")}</h3>
          </div>
          <span
            className={`inline-flex items-center gap-1.5 font-mono text-xs font-medium ${
              kvmSyncing
                ? "text-signal"
                : kvm?.serverRunning && kvm?.windowsClientConnected
                  ? "text-lock"
                  : kvm?.serverRunning
                    ? "text-signal"
                    : "text-ink-3"
            }`}
          >
            {kvmSyncing && <Loader2 className="h-3 w-3 animate-spin text-signal" />}
            <span>
              {kvmSyncing
                ? t("bridges.syncing")
                : kvm?.serverRunning && kvm?.windowsClientConnected
                  ? t("bridges.connected")
                  : kvm?.serverRunning
                    ? t("bridges.waiting")
                    : t("bridges.stopped")}
            </span>
          </span>
        </div>

        <div className="hairline-band grid grid-cols-2 gap-3 p-3.5 text-xs">
          <div>
            <div className="text-[11px] text-ink-3">{t("kvmLab.peerHost")}</div>
            <div className="mt-0.5 truncate font-mono font-medium text-ink">
              {kvm?.windowsHost || t("kvmLab.notConfigured")}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-ink-3">{t("kvmLab.tlsPort")}</div>
            <div className="mt-0.5 font-mono font-medium text-ink-2">
              :{kvm?.deskflowPort ?? 24800}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-ink-3">{t("kvmLab.layout")}</div>
            <div className="mt-0.5 font-mono font-medium text-ink-2">
              {kvm?.layout ?? "mac-left"}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-ink-3">{t("kvmLab.peerStatus")}</div>
            <div
              className={`mt-0.5 font-mono font-medium ${
                kvm?.windowsReachable ? "text-lock" : "text-ink-3"
              }`}
            >
              {kvm?.windowsReachable
                ? t("kvmLab.online")
                : t("kvmLab.offline")}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={isBusy}
            aria-busy={kvmBusy || undefined}
            onClick={onToggleDeskflow}
            className="tactile inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[10px] bg-bay px-3 text-[13px] font-medium text-ink hover:bg-keycap-hover disabled:opacity-50"
          >
            {kvmBusy && <Loader2 className="h-3.5 w-3.5 animate-spin text-signal" />}
            <span>
              {kvmBusy
                ? kvm?.serverRunning
                  ? t("kvmLab.stopping")
                  : t("kvmLab.starting")
                : kvm?.serverRunning
                  ? t("kvmLab.stopKvm")
                  : t("kvmLab.startKvm")}
            </span>
          </button>
          <button
            type="button"
            disabled={isBusy}
            aria-busy={wakeBusy || undefined}
            onClick={onWakeWindows}
            className="tactile inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[10px] bg-well px-3 text-[13px] font-medium text-ink-2 hover:bg-keycap-hover hover:text-ink disabled:opacity-50"
          >
            {wakeBusy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-signal" />
            ) : (
              <Power className="h-3.5 w-3.5 text-signal" />
            )}
            <span>
              {wakeBusy ? t("kvmLab.sending") : t("bridges.wolButton")}
            </span>
          </button>
        </div>
      </section>

      <div className="h-px w-full bg-line" />

      {/* 48 kHz LAN Audio Bridge */}
      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <div className="inline-flex items-center gap-2">
            <Headphones className="h-4 w-4 text-lock" />
            <h3 className="text-base font-medium text-ink">{t("bridges.audioTitle")}</h3>
          </div>
          <span
            className={`inline-flex items-center gap-1.5 font-mono text-xs font-medium ${
              audioSyncing
                ? "text-signal"
                : audio?.state === "streaming"
                  ? "text-lock"
                  : audio?.active
                    ? "text-signal"
                    : "text-ink-3"
            }`}
          >
            {audioSyncing && <Loader2 className="h-3 w-3 animate-spin text-signal" />}
            <span>
              {audioSyncing
                ? t("bridges.syncing")
                : audio?.state === "streaming"
                  ? t("bridges.streaming")
                  : audio?.active
                    ? t("bridges.waiting")
                    : t("bridges.stopped")}
            </span>
          </span>
        </div>

        <div className="hairline-band grid grid-cols-2 gap-3 p-3.5 text-xs">
          <div>
            <div className="text-[11px] text-ink-3">{t("kvmLab.outputDevice")}</div>
            <div className="mt-0.5 truncate font-mono font-medium text-ink">
              {audio?.outputDevice ?? "System Default"}
              {audio?.direction === "mac-to-win"
                ? " (Mac → Win)"
                : audio?.direction === "win-to-mac"
                  ? " (Win → Mac)"
                  : ""}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-ink-3">
              {t("kvmLab.formatPort")} :{audio?.serverPort ?? 10999}
            </div>
            <div className="mt-0.5 font-mono font-medium text-ink-2">
              48 kHz · {audio?.codecLabel ?? "PCM 32-bit"}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-ink-3">{t("kvmLab.hostReceiver")}</div>
            <div
              className={`mt-0.5 font-mono font-medium ${
                audio?.macReceiverRunning && audio?.aooServerRunning ? "text-lock" : "text-ink-3"
              }`}
            >
              {audio?.macReceiverRunning && audio?.aooServerRunning
                ? t("kvmLab.active")
                : t("kvmLab.released")}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-ink-3">{t("kvmLab.peerSender")}</div>
            <div
              className={`mt-0.5 font-mono font-medium ${
                audio?.windowsPeerConnected ? "text-lock" : "text-ink-3"
              }`}
            >
              {audio?.windowsPeerConnected ? t("bridges.streaming") : t("bridges.stopped")}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={isBusy}
            aria-busy={audioBusy || undefined}
            onClick={onToggleAudio}
            className="tactile inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[10px] bg-bay px-3 text-[13px] font-medium text-ink hover:bg-keycap-hover disabled:opacity-50"
          >
            {audioBusy && <Loader2 className="h-3.5 w-3.5 animate-spin text-signal" />}
            <span>
              {audioBusy
                ? audio?.active
                  ? t("kvmLab.stopping")
                  : t("kvmLab.starting")
                : audio?.active
                  ? t("kvmLab.stopAudio")
                  : t("kvmLab.startAudio")}
            </span>
          </button>
          <button
            type="button"
            disabled={isBusy || (!kvm?.serverRunning && !audio?.active)}
            aria-busy={stopAllBusy || undefined}
            onClick={onStopAllWorkflow}
            className="tactile inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[10px] bg-fault-dim px-3 text-[13px] font-medium text-fault hover:opacity-90 disabled:opacity-40"
          >
            {stopAllBusy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <PowerOff className="h-3.5 w-3.5" />
            )}
            <span>{stopAllBusy ? t("kvmLab.stopping") : t("bridges.stopAll")}</span>
          </button>
        </div>
      </section>

      <div className="h-px w-full bg-line" />

      {/* USB Hub Peripherals */}
      <section className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="inline-flex items-center gap-2">
            <Usb className="h-4 w-4 text-ink-2" />
            <h3 className="text-base font-medium text-ink">
              {t("kvmLab.usbDevices")}
            </h3>
          </div>
          <span
            className={`inline-flex items-center gap-1.5 font-mono text-xs ${
              usbSyncing ? "text-signal" : hubOnMac ? "text-lock" : "text-signal"
            }`}
          >
            {usbSyncing && <Loader2 className="h-3 w-3 animate-spin text-signal" />}
            <span>
              {usbSyncing
                ? t("bridges.syncing")
                : hubOnMac
                  ? t("bridges.usbOnPrimary")
                  : t("bridges.usbOnPeer")}
            </span>
          </span>
        </div>
        <div className="hairline-band p-3.5">
          {peripherals.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {peripherals.map((dev) => (
                <span
                  key={dev}
                  className="inline-flex items-center gap-1.5 rounded-md bg-bay px-2 py-1 text-xs text-ink-2"
                >
                  <Cpu className="h-3 w-3 text-ink-3" />
                  {dev}
                </span>
              ))}
            </div>
          ) : (
            <p className="text-xs text-ink-3">
              {t("kvmLab.noUsbPeripherals")}
            </p>
          )}
        </div>
      </section>

      <div className="h-px w-full bg-line" />

      {/* Activity & Performance Logs */}
      <ActivityLogsPanel active latestEntry={latestLogEntry} compact />

      {/* Local LAN Endpoints */}
      {allUrls.length > 0 && (
        <>
          <div className="h-px w-full bg-line" />
          <section className="flex flex-col gap-2">
            <div className="inline-flex items-center gap-2">
              <Globe className="h-4 w-4 text-ink-2" />
              <h3 className="text-base font-medium text-ink">
                {t("kvmLab.networkEndpoints")}
              </h3>
            </div>
            <div className="divide-y divide-line rounded-[12px] bg-well px-3.5">
              {allUrls.map((entry) => (
                <div key={entry.url} className="flex items-center justify-between gap-2 py-2.5">
                  <div className="min-w-0">
                    <div className="text-[11px] text-ink-3">{entry.label}</div>
                    <div className="truncate font-mono text-xs text-ink">{entry.url}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void copyUrl(entry.url)}
                    className="tactile inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-bay text-ink-2 hover:bg-keycap-hover hover:text-ink"
                    aria-label={`Copy ${entry.url}`}
                  >
                    <AnimatePresence mode="wait" initial={false}>
                      {copiedUrl === entry.url ? (
                        <motion.span
                          key="copied"
                          initial={{ scale: 0.75, opacity: 0 }}
                          animate={{ scale: 1, opacity: 1 }}
                          exit={{ scale: 0.75, opacity: 0 }}
                          transition={{ duration: 0.14, ease: EASE_OUT }}
                          className="inline-flex"
                        >
                          <Check className="h-3.5 w-3.5 text-lock" />
                        </motion.span>
                      ) : (
                        <motion.span
                          key="copy"
                          initial={{ scale: 0.75, opacity: 0 }}
                          animate={{ scale: 1, opacity: 1 }}
                          exit={{ scale: 0.75, opacity: 0 }}
                          transition={{ duration: 0.14, ease: EASE_OUT }}
                          className="inline-flex"
                        >
                          <Copy className="h-3.5 w-3.5" />
                        </motion.span>
                      )}
                    </AnimatePresence>
                  </button>
                </div>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
