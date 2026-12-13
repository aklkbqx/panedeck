import { Lock, Unlock } from "lucide-react";
import { useI18n } from "../../i18n";
import type {
  CursorLockMode,
  CursorTargetScreen,
  KvmGameLockStatus,
  SplitLayout,
} from "../../lib/api";
import { HintTooltip } from "../ui/Tooltip";

export interface KvmFocusControlBarProps {
  macLabel: string;
  winLabel: string;
  macScreenName: string;
  windowsScreenName: string;
  layout: SplitLayout;
  connected: boolean;
  disabled: boolean;
  lockBusy: boolean;
  gameLock?: KvmGameLockStatus;
  onSetCursorLock: (mode: CursorLockMode, target?: CursorTargetScreen) => void;
}

export function resolveActiveCursorHost(
  gameLock: KvmGameLockStatus | undefined,
  macScreenName: string,
  windowsScreenName: string,
  connected: boolean
): "mac" | "windows" {
  const screen = gameLock?.activeScreen?.trim().toLowerCase();
  const winName = windowsScreenName.trim().toLowerCase();
  const macName = macScreenName.trim().toLowerCase();
  if (connected && screen && screen === winName) return "windows";
  if (screen && screen === macName) return "mac";
  if (connected && gameLock?.lockedScreen?.trim().toLowerCase() === winName) return "windows";
  return "mac";
}

/**
 * Recessed precision two-group KVM focus & lock control bar:
 * 1. Left/right ordered host control selector (moves cursor & transfers lock without restarting Deskflow)
 * 2. Three-way cursor lock policy switch (Auto / Lock / Free)
 */
export function KvmFocusControlBar({
  macLabel,
  winLabel,
  macScreenName,
  windowsScreenName,
  layout,
  connected,
  disabled,
  lockBusy,
  gameLock,
  onSetCursorLock,
}: KvmFocusControlBarProps) {
  const { t } = useI18n();
  const isLocked = Boolean(gameLock?.locked);
  const manualMode = gameLock?.manualOverride ?? null;
  const activeHost = resolveActiveCursorHost(gameLock, macScreenName, windowsScreenName, connected);
  const busyOrDisabled = disabled || lockBusy;

  const hosts: Array<{
    key: "mac" | "windows";
    label: string;
    active: boolean;
    dotClass: string;
    canSelect: boolean;
    hint: string;
  }> = [
    {
      key: "mac",
      label: macLabel,
      active: activeHost === "mac",
      dotClass: activeHost === "mac" ? "bg-[#caa278] shadow-[0_0_6px_rgba(202,162,120,0.65)]" : "bg-[#caa278]/40",
      canSelect: true,
      hint: t("bridges.controlTargetSwitchHint", { host: macLabel }),
    },
    {
      key: "windows",
      label: winLabel,
      active: activeHost === "windows",
      dotClass:
        activeHost === "windows" ? "bg-[#7bb395] shadow-[0_0_6px_rgba(123,179,149,0.65)]" : "bg-[#7bb395]/40",
      canSelect: connected,
      hint: connected
        ? t("bridges.controlTargetSwitchHint", { host: winLabel })
        : t("bridges.controlTargetOfflineHint", { host: winLabel }),
    },
  ];
  const orderedHosts = layout === "mac-right" ? [hosts[1]!, hosts[0]!] : hosts;

  const isAutoMode = manualMode === null;
  const isManualLock = manualMode === "on";
  const isFreeMode = manualMode === "off";
  const autoActiveLabel =
    isAutoMode && isLocked && gameLock?.processName
      ? t("bridges.gameLockLockedProc", { proc: gameLock.processName })
      : t("bridges.cursorLockAutoBtn");

  const hostLockDefs: Array<{
    key: "mac" | "windows";
    shortLabel: string;
    fullLabel: string;
    active: boolean;
    canSelect: boolean;
    hint: string;
  }> = [
    {
      key: "mac",
      shortLabel: t("bridges.usbMac"),
      fullLabel: macLabel,
      active: isManualLock && activeHost === "mac",
      canSelect: true,
      hint: t("bridges.cursorLockHostHint", { host: macLabel }),
    },
    {
      key: "windows",
      shortLabel: t("bridges.usbWin"),
      fullLabel: winLabel,
      active: isManualLock && activeHost === "windows",
      canSelect: connected,
      hint: connected
        ? t("bridges.cursorLockHostHint", { host: winLabel })
        : t("bridges.controlTargetOfflineHint", { host: winLabel }),
    },
  ];
  const orderedHostLocks = layout === "mac-right" ? [hostLockDefs[1]!, hostLockDefs[0]!] : hostLockDefs;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-2">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="hidden shrink-0 text-[10.5px] font-medium uppercase tracking-wider text-ink-4 sm:inline">
          {t("bridges.controlTargetCaption")}
        </span>
        <div
          role="group"
          aria-label={t("bridges.controlTargetLabel")}
          className="inline-flex min-w-0 items-center rounded-[8px] border border-white/[0.06] bg-chassis/85 p-0.5"
        >
          {orderedHosts.map((h) => {
            const lockedHere = isLocked && h.active;
            return (
              <HintTooltip key={h.key} content={h.hint}>
                <button
                  type="button"
                  disabled={busyOrDisabled || !h.canSelect}
                  aria-pressed={h.active}
                  onClick={() => onSetCursorLock("keep", h.key)}
                  className={`inline-flex h-6 min-w-0 max-w-[116px] items-center gap-1.5 rounded-[6px] px-2 text-[11px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal disabled:cursor-not-allowed disabled:opacity-45 ${
                    h.active
                      ? "bg-well text-ink shadow-[0_1px_2px_rgba(0,0,0,0.45)]"
                      : "text-ink-3 hover:text-ink-2"
                  }`}
                >
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${h.dotClass}`} />
                  <span className="truncate">{h.label}</span>
                  {lockedHere && <Lock className="h-2.5 w-2.5 shrink-0 text-signal" />}
                </button>
              </HintTooltip>
            );
          })}
        </div>
      </div>

      <div
        role="group"
        aria-label={t("bridges.cursorLockPolicyLabel")}
        className="inline-flex shrink-0 items-center rounded-[8px] border border-white/[0.06] bg-chassis/85 p-0.5"
      >
        <HintTooltip content={t("bridges.gameLockReturnAutoHint")}>
          <button
            type="button"
            disabled={busyOrDisabled}
            aria-pressed={isAutoMode}
            onClick={() => onSetCursorLock("auto", "current")}
            className={`inline-flex h-6 max-w-[120px] items-center gap-1 rounded-[6px] px-2 text-[11px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal disabled:cursor-not-allowed disabled:opacity-45 ${
              isAutoMode
                ? isLocked
                  ? "bg-signal/16 text-signal"
                  : "bg-well text-ink shadow-[0_1px_2px_rgba(0,0,0,0.45)]"
                : "text-ink-3 hover:text-ink-2"
            }`}
          >
            {isAutoMode && isLocked && <Lock className="h-2.5 w-2.5 shrink-0 text-signal" />}
            <span className="truncate">{autoActiveLabel}</span>
          </button>
        </HintTooltip>

        {orderedHostLocks.map((hl) => (
          <HintTooltip key={hl.key} content={hl.hint}>
            <button
              type="button"
              disabled={busyOrDisabled || !hl.canSelect}
              aria-pressed={hl.active}
              aria-label={t("bridges.cursorLockHostAria", { host: hl.fullLabel })}
              onClick={() => onSetCursorLock("on", hl.key)}
              className={`inline-flex h-6 items-center gap-1 rounded-[6px] px-2 text-[11px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal disabled:cursor-not-allowed disabled:opacity-45 ${
                hl.active
                  ? "bg-signal/18 text-signal shadow-[0_1px_2px_rgba(0,0,0,0.45)]"
                  : "text-ink-3 hover:text-ink-2"
              }`}
            >
              <Lock className={`h-2.5 w-2.5 shrink-0 ${hl.active ? "text-signal" : "text-ink-3"}`} />
              <span>{hl.shortLabel}</span>
            </button>
          </HintTooltip>
        ))}

        <HintTooltip content={t("bridges.cursorLockFreeHint")}>
          <button
            type="button"
            disabled={busyOrDisabled}
            aria-pressed={isFreeMode}
            onClick={() => onSetCursorLock("off", "current")}
            className={`inline-flex h-6 items-center gap-1 rounded-[6px] px-2 text-[11px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal disabled:cursor-not-allowed disabled:opacity-45 ${
              isFreeMode
                ? "bg-well text-ink shadow-[0_1px_2px_rgba(0,0,0,0.45)]"
                : "text-ink-3 hover:text-ink-2"
            }`}
          >
            <Unlock className={`h-2.5 w-2.5 shrink-0 ${isFreeMode ? "text-lock" : "text-ink-3"}`} />
            <span>{t("bridges.cursorLockFreeBtn")}</span>
          </button>
        </HintTooltip>
      </div>
    </div>
  );
}
