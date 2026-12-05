import { Popover } from "@heroui/react/popover";
import {
  Keyboard,
  Minimize2,
  Monitor,
  PowerOff,
  Sliders,
  Touchpad,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useIosEdgeSwipeShield } from "../../hooks/useIosEdgeSwipeShield";
import { useRemoteGestures } from "../../hooks/useRemoteGestures";
import { useI18n } from "../../i18n";
import { HID_KEY } from "../../lib/remote/remote-input-encoder";
import { useConsoleRemote } from "../../state/ConsoleRemoteContext";
import { useRemoteTelemetry } from "../../state/remote-telemetry-store";
import { PrecisionFader } from "../PrecisionFader";
import { ActionButton } from "../ui/Button";
import { StatusChip } from "../ui/StatusChip";
import { SettingToggleRow } from "../ui/ToggleSwitch";
import { stickyModsToMask } from "./RemoteKeyboardCapture";
import type { StickyModsMap } from "./RemoteModifierRail";

interface RemoteTouchpadSurfaceProps {
  stickyMods: StickyModsMap;
  onTapModifier: (key: keyof StickyModsMap) => void;
  onConsumeOneShot: () => void;
  onClearStickyMods: () => void;
  onOpenKeyboard: () => void;
  onOpenQuickDeck: () => void;
  onUserGesture?: () => void;
}

const HEADER_ICON_BTN = "min-h-[44px] min-w-[44px] md:min-h-[36px] md:min-w-[36px]";
const MOD_CHIP_BTN = "min-h-[40px] md:min-h-[32px] shrink-0 px-2.5 font-mono text-[11.5px]";

/**
 * Dedicated zero-video wireless capacitive Trackpad & Keyboard surface (`touchpad-only` provider).
 * Theme-aware (`bg-chassis` + `.remote-dot-grid`), protected against iOS edge-swipe-back.
 */
export function RemoteTouchpadSurface({
  stickyMods,
  onTapModifier,
  onConsumeOneShot,
  onClearStickyMods,
  onOpenKeyboard,
  onOpenQuickDeck,
  onUserGesture,
}: RemoteTouchpadSurfaceProps) {
  const { t } = useI18n();
  const remote = useConsoleRemote();
  const stats = useRemoteTelemetry();
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const [middleHeld, setMiddleHeld] = useState(false);

  useIosEdgeSwipeShield(surfaceRef, true);
  const modMask = stickyModsToMask(stickyMods);

  useEffect(() => {
    if (remote.status !== "connected") setMiddleHeld(false);
  }, [remote.status]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const clearHeld = () => setMiddleHeld(false);
    const onVis = () => {
      if (document.visibilityState === "hidden") clearHeld();
    };
    window.addEventListener("blur", clearHeld);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("blur", clearHeld);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  const gestures = useRemoteGestures({
    enabled: true,
    inputMode: "trackpad",
    sensitivity: remote.touchpadSensitivity,
    zoom: 1,
    naturalScroll: remote.naturalScroll,
    onMouseRel: remote.sendMouseRel,
    onMouseAbs: remote.sendMouseAbs,
    onMouseBtn: (btn, down) => {
      if (btn === 1 && !down) setMiddleHeld(false);
      remote.sendMouseBtn(btn, down, modMask);
      if (!down) onConsumeOneShot();
    },
    onWheel: remote.sendWheel,
    onReleaseAll: () => {
      onClearStickyMods();
      setMiddleHeld(false);
      remote.sendReleaseAll();
    },
    onToggleKeyboard: onOpenKeyboard,
    onUserActivity: () => {
      remote.resetIdleTimer();
      onUserGesture?.();
    },
  });

  const sensitivityPct = Math.round(((remote.touchpadSensitivity - 0.5) / 2.0) * 100);
  const isMacHost = remote.activeHost?.os === "macos";

  return (
    <div ref={surfaceRef} className="flex h-full w-full flex-col bg-chassis text-ink select-none">
      {/* Top Safe-Area Control Strip */}
      <header className="safe-top flex shrink-0 items-center justify-between gap-2 bg-well/85 px-3 py-2.5 backdrop-blur-md">
        <div className="flex min-w-0 items-center gap-2">
          <Touchpad className="h-4 w-4 shrink-0 text-signal" />
          <div className="min-w-0">
            <div className="truncate text-[13px] font-semibold text-ink">
              {remote.activeHost?.label ?? t("remote.touchpadTitle")}
            </div>
            <div className="flex items-center gap-1.5 font-mono text-[10.5px] text-ink-3 tabular-nums">
              <span>{t("remote.touchpadTitle")}</span>
              <span>· {stats.rttMs}ms</span>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <ActionButton
            variant="bay"
            size="sm"
            iconOnly
            onClick={onOpenKeyboard}
            aria-label={t("remote.keyboard")}
            className={HEADER_ICON_BTN}
          >
            <Keyboard className="h-4 w-4" />
          </ActionButton>

          <Popover>
            <Popover.Trigger>
              <ActionButton
                variant="bay"
                size="sm"
                iconOnly
                aria-label={t("remote.sensitivity")}
                className={HEADER_ICON_BTN}
              >
                <Sliders className="h-4 w-4" />
              </ActionButton>
            </Popover.Trigger>
            <Popover.Content
              placement="bottom end"
              offset={8}
              className="w-64 rounded-[14px] bg-bay p-3.5 text-ink shadow-(--popover-shadow)"
            >
              <Popover.Dialog className="flex flex-col gap-3 outline-none">
                <PrecisionFader
                  label={t("remote.sensitivity")}
                  value={Math.max(0, Math.min(100, sensitivityPct))}
                  accent="signal"
                  ariaLabel={t("remote.sensitivity")}
                  onChange={(pct) => remote.setTouchpadSensitivity(0.5 + (pct / 100) * 2.0)}
                />
                <div className="rounded-[10px] bg-chassis/70 px-3 py-1">
                  <SettingToggleRow
                    title={t("remote.naturalScroll")}
                    checked={remote.naturalScroll}
                    onCheckedChange={remote.setNaturalScroll}
                    tone="signal"
                  />
                </div>
              </Popover.Dialog>
            </Popover.Content>
          </Popover>

          <ActionButton
            variant="bay"
            size="sm"
            iconOnly
            onClick={onOpenQuickDeck}
            aria-label={t("remote.quickDeck")}
            className={HEADER_ICON_BTN}
          >
            <Monitor className="h-4 w-4" />
          </ActionButton>

          <ActionButton
            variant="bay"
            size="sm"
            iconOnly
            onClick={() => remote.setMinimized(true)}
            aria-label={t("remote.minimize")}
            className={HEADER_ICON_BTN}
          >
            <Minimize2 className="h-4 w-4" />
          </ActionButton>

          <ActionButton
            variant="fault-soft"
            size="sm"
            iconOnly
            onClick={() => void remote.disconnect()}
            aria-label={t("remote.disconnect")}
            className={HEADER_ICON_BTN}
          >
            <PowerOff className="h-4 w-4" />
          </ActionButton>
        </div>
      </header>

      {/* Sticky Modifier & Quick Combo Row */}
      <div className="flex shrink-0 items-center gap-2 overflow-x-auto bg-chassis px-3 py-2">
        {(
          [
            { key: "ctrl" as const, label: "Ctrl" },
            { key: "alt" as const, label: "Alt" },
            { key: "meta" as const, label: isMacHost ? "Cmd" : "Win" },
            { key: "shift" as const, label: "Shift" },
          ] as const
        ).map((mod) => {
          const modState = stickyMods[mod.key];
          return (
            <ActionButton
              key={mod.key}
              variant={modState === 2 ? "signal" : modState === 1 ? "signal-soft" : "well"}
              size="xs"
              aria-pressed={modState > 0}
              onClick={() => onTapModifier(mod.key)}
              className={MOD_CHIP_BTN}
            >
              {mod.label}
            </ActionButton>
          );
        })}
        <ActionButton
          variant="well"
          size="xs"
          onClick={() => remote.sendCombo([HID_KEY.ESCAPE])}
          className={MOD_CHIP_BTN}
        >
          Esc
        </ActionButton>
        <ActionButton
          variant="well"
          size="xs"
          onClick={() => remote.sendCombo([HID_KEY.TAB])}
          className={MOD_CHIP_BTN}
        >
          Tab
        </ActionButton>
        <ActionButton
          variant="well"
          size="xs"
          onClick={() =>
            remote.sendCombo([isMacHost ? HID_KEY.META_LEFT : HID_KEY.ALT_LEFT, HID_KEY.TAB])
          }
          className={MOD_CHIP_BTN}
        >
          {isMacHost ? "Cmd+Tab" : "Alt+Tab"}
        </ActionButton>
      </div>

      {/* Full Capacitive Trackpad Area (uses `.remote-dot-grid` — never `.remote-stage-surface`) */}
      <div
        {...gestures.handlers}
        className="remote-dot-grid relative mx-3 flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden rounded-[20px] bg-well/90 touch-none"
      >
        {gestures.dragActive && (
          <div className="pointer-events-none absolute top-3 left-3">
            <StatusChip tone="signal" size="sm">
              {t("remote.dragActive")}
            </StatusChip>
          </div>
        )}
        <p className="pointer-events-none max-w-[260px] text-center text-[12px] text-ink-4">
          {t("remote.touchpadHint")}
        </p>
      </div>

      {/* Tactile Physical-Style Bottom Keycaps */}
      <div className="safe-bottom-nav grid shrink-0 grid-cols-3 gap-2 px-3 pt-2.5">
        <ActionButton
          variant="bay"
          size="lg"
          className="min-h-[52px]"
          onClick={() => {
            setMiddleHeld(false);
            remote.sendMouseBtn(1, true, modMask);
            remote.sendMouseBtn(1, false, modMask);
            onConsumeOneShot();
          }}
        >
          {t("remote.leftClick")}
        </ActionButton>
        <ActionButton
          variant={middleHeld ? "signal-soft" : "well"}
          size="lg"
          aria-pressed={middleHeld}
          className="min-h-[52px]"
          onClick={() => {
            const next = !middleHeld;
            setMiddleHeld(next);
            remote.sendMouseBtn(1, next, modMask);
            if (!next) onConsumeOneShot();
          }}
        >
          {t("remote.middleDrag")}
        </ActionButton>
        <ActionButton
          variant="bay"
          size="lg"
          className="min-h-[52px]"
          onClick={() => {
            remote.sendMouseBtn(3, true, modMask);
            remote.sendMouseBtn(3, false, modMask);
            onConsumeOneShot();
          }}
        >
          {t("remote.rightClick")}
        </ActionButton>
      </div>
    </div>
  );
}
