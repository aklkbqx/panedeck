import {
  AlertTriangle,
  Monitor,
  MousePointer2,
  RefreshCw,
  ScrollText,
  Settings,
  Terminal,
  Usb,
  X,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useI18n } from "../i18n";
import type { ModeInputDiagnostics } from "../lib/api";
import { COLLAPSE_TRANSITION } from "../lib/motion";
import { ActionButton } from "./ui/Button";

export interface ModeDeckDiagnosticsProps {
  activeMode: "mac" | "split" | "windows" | null;
  hubOnMac: boolean;
  swapBusy: boolean;
  isBusy: boolean;
  layout: "mac-left" | "mac-right";
  kvmRunning: boolean;
  winDiagnostic?: ModeInputDiagnostics | null;
  onSwapLayout: () => void;
  onActivateMode: (modeId: "mac" | "split" | "windows") => void;
  onToggleDeskflow: () => void;
  onDismissDiagnostic?: () => void;
  onOpenSettingsTab?: (tab: "workflow" | "modes" | "logs") => void;
  onOpenInspector?: () => void;
}

/**
 * Actionable USB / KVM diagnostic banners rendered under the live hardware stage:
 * 1. Split PBP USB-on-Peer banner (persists while Split mode is active with USB on Peer Host)
 * 2. Windows USB-stuck diagnostic banner with one-click KVM / settings / logs shortcuts
 */
export function ModeDeckDiagnostics({
  activeMode,
  hubOnMac,
  swapBusy,
  isBusy,
  layout,
  kvmRunning,
  winDiagnostic,
  onSwapLayout,
  onActivateMode,
  onToggleDeskflow,
  onDismissDiagnostic,
  onOpenSettingsTab,
  onOpenInspector,
}: ModeDeckDiagnosticsProps) {
  const { t } = useI18n();

  return (
    <>
      <AnimatePresence initial={false}>
        {activeMode === "split" && !hubOnMac && !swapBusy && (
          <motion.div
            key="split-usb-diagnostic"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={COLLAPSE_TRANSITION}
            className="overflow-hidden"
          >
            <div
              role="status"
              className="rounded-[12px] border border-signal/65 bg-well p-3.5 text-[12.5px] leading-[1.55]"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-signal" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-ink">{t("diag.splitUsbOnPeerTitle")}</div>
                  <p className="mt-0.5 text-[12px] text-ink-2">{t("diag.splitUsbOnPeerBody")}</p>
                  <ul className="mt-2 space-y-1 text-[11.5px] text-ink-3">
                    <li>• {t("diag.splitUsbHintOsd")}</li>
                  </ul>
                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    <ActionButton
                      variant="signal"
                      size="xs"
                      disabled={isBusy}
                      onClick={onSwapLayout}
                      className="min-h-[40px] rounded-[7px] px-3 lg:min-h-[32px] lg:px-2.5"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>{t("diag.swapBackToPrimary")}</span>
                    </ActionButton>
                    <ActionButton
                      variant="bay"
                      size="xs"
                      disabled={isBusy}
                      onClick={() => onActivateMode("mac")}
                      className="min-h-[40px] rounded-[7px] px-3 lg:min-h-[32px] lg:px-2.5"
                    >
                      <Monitor className="h-3.5 w-3.5 text-signal" />
                      <span>{t("diag.switchPrimaryFull")}</span>
                    </ActionButton>
                    {onOpenSettingsTab && (
                      <ActionButton
                        variant="bay"
                        size="xs"
                        onClick={() => onOpenSettingsTab("modes")}
                        className="min-h-[40px] rounded-[7px] px-3 text-ink-2 hover:text-ink lg:min-h-[32px] lg:px-2.5"
                      >
                        <Settings className="h-3.5 w-3.5" />
                        <span>{t("diag.openSettings")}</span>
                      </ActionButton>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence initial={false}>
        {winDiagnostic && !winDiagnostic.usbMoved && (
          <motion.div
            key="win-usb-diagnostic"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={COLLAPSE_TRANSITION}
            className="overflow-hidden"
          >
            <div
              role="status"
              className="rounded-[12px] border border-signal/65 bg-well p-3.5 text-[12.5px] leading-[1.55]"
            >
              <div className="flex items-start justify-between gap-2.5">
                <div className="flex min-w-0 items-start gap-2.5">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-signal" />
                  <div className="min-w-0">
                    <div className="font-medium text-ink">{t("diag.winUsbStuckTitle")}</div>
                    <p className="mt-0.5 text-[12px] text-ink-2">{t("diag.winUsbStuckBody")}</p>
                    {winDiagnostic.deskflowFallbackActive && (
                      <p
                        className={`mt-1.5 text-[12px] font-medium ${
                          winDiagnostic.deskflowClientConnected ? "text-lock" : "text-signal"
                        }`}
                      >
                        {winDiagnostic.deskflowClientConnected
                          ? layout === "mac-right"
                            ? t("diag.deskflowReadyLeft")
                            : t("diag.deskflowReady")
                          : t("diag.deskflowOffline")}
                      </p>
                    )}
                    <ul className="mt-2 space-y-1 text-[11.5px] text-ink-3">
                      <li>• {t("diag.hintOsd")}</li>
                      <li>• {t("diag.hintCable")}</li>
                      {!winDiagnostic.usbVcpConfigured && <li>• {t("diag.hintVcp")}</li>}
                    </ul>
                    <div className="mt-2.5 flex flex-wrap items-center gap-2">
                      {!kvmRunning && (
                        <ActionButton
                          variant="signal"
                          size="xs"
                          disabled={isBusy}
                          onClick={onToggleDeskflow}
                          className="min-h-[40px] rounded-[7px] px-3 lg:min-h-[32px] lg:px-2.5"
                        >
                          <MousePointer2 className="h-3.5 w-3.5" />
                          <span>{t("diag.toggleDeskflow")}</span>
                        </ActionButton>
                      )}
                      {onOpenSettingsTab && (
                        <>
                          <ActionButton
                            variant="bay"
                            size="xs"
                            onClick={() => onOpenSettingsTab("workflow")}
                            className="min-h-[40px] rounded-[7px] px-3 lg:min-h-[32px] lg:px-2.5"
                          >
                            <Usb className="h-3.5 w-3.5 text-signal" />
                            <span>{t("diag.retryUsb")}</span>
                          </ActionButton>
                          <ActionButton
                            variant="bay"
                            size="xs"
                            onClick={() => onOpenSettingsTab("modes")}
                            className="min-h-[40px] rounded-[7px] px-3 text-ink-2 hover:text-ink lg:min-h-[32px] lg:px-2.5"
                          >
                            <Settings className="h-3.5 w-3.5" />
                            <span>{t("diag.openSettings")}</span>
                          </ActionButton>
                          <ActionButton
                            variant="bay"
                            size="xs"
                            onClick={() => onOpenSettingsTab("logs")}
                            className="min-h-[40px] rounded-[7px] px-3 text-ink-2 hover:text-ink lg:min-h-[32px] lg:px-2.5"
                          >
                            <ScrollText className="h-3.5 w-3.5" />
                            <span>{t("diag.openLogs")}</span>
                          </ActionButton>
                        </>
                      )}
                      {onOpenInspector && (
                        <ActionButton
                          variant="bay"
                          size="xs"
                          onClick={onOpenInspector}
                          className="min-h-[40px] rounded-[7px] px-3 text-ink-2 hover:text-ink lg:min-h-[32px] lg:px-2.5"
                        >
                          <Terminal className="h-3.5 w-3.5" />
                          <span>{t("diag.openInspector")}</span>
                        </ActionButton>
                      )}
                    </div>
                  </div>
                </div>
                {onDismissDiagnostic && (
                  <ActionButton
                    variant="ghost"
                    size="xs"
                    iconOnly
                    onClick={onDismissDiagnostic}
                    aria-label={t("diag.dismiss")}
                    className="h-10 w-10 shrink-0 rounded-[6px] text-ink-3 hover:[--button-bg:var(--bay)] hover:text-ink lg:h-7 lg:w-7"
                  >
                    <X className="h-3.5 w-3.5" />
                  </ActionButton>
                )}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
