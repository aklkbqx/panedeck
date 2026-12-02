import { Check, Copy, Cpu, Globe, Loader2, Usb } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import { toast } from "sonner";
import { useI18n } from "../../i18n";
import type { ModeSyncState, MonitorStatePayload } from "../../lib/api";
import { EASE_OUT } from "../../lib/motion";
import { ActionButton } from "../ui/Button";
import { StatusChip } from "../ui/StatusChip";

export function UsbHubCard({
  state,
  busyAction,
  syncState,
  onRouteUsb,
}: {
  state: MonitorStatePayload | null;
  busyAction: string | null;
  syncState?: ModeSyncState | null;
  onRouteUsb?: (target: "mac" | "windows") => void;
}) {
  const { t } = useI18n();
  const hubOnMac = state?.usbHub?.hubAttachedToMac ?? true;
  const peripherals = state?.usbHub?.peripherals ?? [];
  const usbSyncing = Boolean(syncState?.active && syncState.targets.usb);

  return (
    <section className="flex flex-col gap-3 rounded-[14px] bg-well/85 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-2">
          <Usb className="h-4 w-4 text-ink-2" />
          <h2 className="text-[15px] font-medium text-ink">{t("kvmLab.usbDevices")}</h2>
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

      {onRouteUsb && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] bg-chassis/65 px-3 py-2.5">
          <span className="text-[12.5px] text-ink-2">{t("bridges.usbTitle")}</span>
          <div role="group" aria-label={t("bridges.usbTitle")} className="inline-flex h-9 items-center gap-1 rounded-[9px] bg-well p-0.5">
            <ActionButton
              aria-pressed={hubOnMac}
              variant={busyAction === "usb:mac" ? "signal-soft" : hubOnMac ? "bay" : "ghost"}
              size="xs"
              disabled={Boolean(busyAction)}
              loading={busyAction === "usb:mac"}
              onClick={() => onRouteUsb("mac")}
              className={`h-7 min-h-0 rounded-[7px] px-3 text-[12px] ${
                busyAction === "usb:mac" || hubOnMac
                  ? "text-ink shadow-(--specular)"
                  : "text-ink-3 hover:text-ink"
              }`}
            >
              <span>{t("bridges.usbMac")}</span>
            </ActionButton>
            <ActionButton
              aria-pressed={!hubOnMac}
              variant={busyAction === "usb:windows" ? "signal-soft" : !hubOnMac ? "bay" : "ghost"}
              size="xs"
              disabled={Boolean(busyAction)}
              loading={busyAction === "usb:windows"}
              onClick={() => onRouteUsb("windows")}
              className={`h-7 min-h-0 rounded-[7px] px-3 text-[12px] ${
                busyAction === "usb:windows" || !hubOnMac
                  ? "text-ink shadow-(--specular)"
                  : "text-ink-3 hover:text-ink"
              }`}
            >
              <span>{t("bridges.usbWin")}</span>
            </ActionButton>
          </div>
        </div>
      )}

      <div className="rounded-[10px] bg-chassis/65 p-3">
        {peripherals.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {peripherals.map((dev) => (
              <StatusChip
                key={dev}
                tone="neutral"
                size="sm"
                mono={false}
                className="bg-bay px-2 py-1 text-xs text-ink-2"
              >
                <Cpu className="h-3 w-3 text-ink-3" />
                <span>{dev}</span>
              </StatusChip>
            ))}
          </div>
        ) : (
          <p className="text-xs text-ink-3">{t("kvmLab.noUsbPeripherals")}</p>
        )}
      </div>
    </section>
  );
}

export function NetworkEndpointsCard({ state }: { state: MonitorStatePayload | null }) {
  const { t } = useI18n();
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const urls = state?.urls;
  const allUrls = [
    ...(urls?.publicHost ? [{ label: t("kvmLab.configuredOrigin"), url: urls.publicHost }] : []),
    ...(urls?.lan ?? []).map((u) => ({ label: t("kvmLab.localLan"), url: u })),
    ...(urls?.zerotier ?? []).map((u) => ({ label: t("kvmLab.overlayVpn"), url: u })),
  ];

  if (allUrls.length === 0) return null;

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
    <section className="flex flex-col gap-2.5 rounded-[14px] bg-well/85 p-4">
      <div className="inline-flex items-center gap-2">
        <Globe className="h-4 w-4 text-ink-2" />
        <h2 className="text-[15px] font-medium text-ink">{t("kvmLab.networkEndpoints")}</h2>
      </div>
      <div className="flex flex-col gap-1.5">
        {allUrls.map((entry) => (
          <div key={entry.url} className="flex items-center justify-between gap-2 rounded-[10px] bg-chassis/65 px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="text-[11px] text-ink-3">{entry.label}</div>
              <div className="truncate font-mono text-xs text-ink">{entry.url}</div>
            </div>
            <ActionButton
              variant="bay"
              size="sm"
              iconOnly
              onClick={() => void copyUrl(entry.url)}
              className="shrink-0 rounded-md text-ink-2 hover:text-ink"
              aria-label={t("kvmLab.copyUrlAria", { url: entry.url })}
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
            </ActionButton>
          </div>
        ))}
      </div>
    </section>
  );
}
