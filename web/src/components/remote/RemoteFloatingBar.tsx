import { Popover } from "@heroui/react/popover";
import {
  ChevronDown,
  ChevronUp,
  Clipboard,
  GripHorizontal,
  Hand,
  Keyboard,
  Lock,
  Minimize2,
  Monitor,
  Moon,
  MousePointer2,
  PowerOff,
  ShieldOff,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { RemoteRegionPreset } from "../../hooks/useRemoteViewport";
import { useI18n } from "../../i18n";
import type { RemoteDisplayInfo } from "../../lib/remote/remote-webrtc-client";
import type { RemoteInputMode, RemoteQualityProfile } from "../../state/ConsoleRemoteContext";
import {
  readStoredDockSide,
  writeStoredDockSide,
  type RemoteDockSide,
} from "../../state/remote-context-types";
import { useConfirm } from "../../state";
import { ActionButton } from "../ui/Button";
import {
  RemoteModifierRail,
  type StickyModsMap,
  type StickyModState,
} from "./RemoteModifierRail";
import { RemoteTelemetryPopover } from "./RemoteTelemetryPopover";
import { RemoteViewPopover } from "./RemoteViewPopover";

export type { StickyModsMap, StickyModState };

interface RemoteFloatingBarProps {
  expanded: boolean;
  onExpandedChange: (next: boolean) => void;
  keyboardOpen: boolean;
  hostOs: string;
  hostLabel?: string;
  inputMode: RemoteInputMode;
  onToggleInputMode: () => void;
  audioMuted: boolean;
  audioUnlocked: boolean;
  onToggleAudioMute: () => void;
  onUnlockAudio: () => void;
  qualityProfile: RemoteQualityProfile;
  onSelectQuality: (p: RemoteQualityProfile) => void;
  isUltrawide: boolean;
  regionPreset: RemoteRegionPreset;
  onSelectRegion: (preset: RemoteRegionPreset) => void;
  virtualDisplayEnabled: boolean;
  onToggleVirtualDisplay: (next: boolean) => void;
  autoFollowCursor: boolean;
  onToggleAutoFollow: (next: boolean) => void;
  avoidNotch: boolean;
  onToggleAvoidNotch: (next: boolean) => void;
  loupeEnabled: boolean;
  onToggleLoupe: (next: boolean) => void;
  naturalScroll: boolean;
  onToggleNaturalScroll: (next: boolean) => void;
  showTwoFingerPan?: boolean;
  twoFingerPan?: boolean;
  onToggleTwoFingerPan?: (next: boolean) => void;
  displayInfo: RemoteDisplayInfo;
  activeMonitorId: number;
  onSelectMonitor: (id: number) => void;
  stickyMods: StickyModsMap;
  onTapModifier: (key: keyof StickyModsMap) => void;
  onSendCombo: (hidCodes: number[]) => void;
  onToggleKeyboard: () => void;
  onOpenClipboard: () => void;
  onOpenQuickDeck: () => void;
  onMinimize: () => void;
  onDisconnect: (opts?: { lockHost?: boolean; sleepHost?: boolean }) => void;
  onKillAll: () => void;
}

function RemoteSessionMenu({
  hostLabel,
  onMinimize,
  onDisconnect,
  onKillAll,
}: {
  hostLabel?: string;
  onMinimize: () => void;
  onDisconnect: (opts?: { lockHost?: boolean; sleepHost?: boolean }) => void;
  onKillAll: () => void;
}) {
  const { t } = useI18n();
  const requestConfirm = useConfirm();
  const [menuOpen, setMenuOpen] = useState(false);

  const handleDisconnectOnly = async () => {
    setMenuOpen(false);
    const ok = await requestConfirm({
      tone: "warning",
      title: t("confirm.remoteDisconnectTitle"),
      description: t("confirm.remoteDisconnectDesc"),
      targetLabel: hostLabel,
      confirmLabel: t("confirm.remoteDisconnectBtn"),
    });
    if (ok) onDisconnect();
  };

  const handleLockAndDisconnect = async () => {
    setMenuOpen(false);
    const ok = await requestConfirm({
      tone: "warning",
      title: t("confirm.remoteLockDisconnectTitle"),
      description: t("confirm.remoteLockDisconnectDesc"),
      targetLabel: hostLabel,
      confirmLabel: t("confirm.remoteLockDisconnectBtn"),
    });
    if (ok) onDisconnect({ lockHost: true });
  };

  const handleSleepAndDisconnect = async () => {
    setMenuOpen(false);
    const ok = await requestConfirm({
      tone: "warning",
      title: t("confirm.remoteSleepDisconnectTitle"),
      description: t("confirm.remoteSleepDisconnectDesc"),
      targetLabel: hostLabel,
      confirmLabel: t("confirm.remoteSleepDisconnectBtn"),
    });
    if (ok) onDisconnect({ sleepHost: true });
  };

  const handleKillAll = async () => {
    setMenuOpen(false);
    const ok = await requestConfirm({
      tone: "danger",
      title: t("confirm.remoteKillAllTitle"),
      description: t("confirm.remoteKillAllDesc"),
      confirmLabel: t("confirm.remoteKillAllBtn"),
    });
    if (ok) onKillAll();
  };

  return (
    <Popover isOpen={menuOpen} onOpenChange={setMenuOpen}>
      <Popover.Trigger>
        <ActionButton
          variant="fault-soft"
          size="sm"
          iconOnly
          aria-label={t("remote.sessionMenu")}
          className="min-h-[44px] min-w-[44px] shrink-0 md:min-h-[36px] md:min-w-[36px]"
        >
          <PowerOff className="h-4 w-4" />
        </ActionButton>
      </Popover.Trigger>
      <Popover.Content
        placement="top end"
        offset={10}
        className="w-56 rounded-[14px] bg-bay p-2 text-ink shadow-(--popover-shadow)"
      >
        <Popover.Dialog className="flex flex-col gap-1 outline-none">
          <ActionButton
            variant="ghost"
            size="sm"
            onClick={() => {
              setMenuOpen(false);
              onMinimize();
            }}
            className="min-h-[40px] w-full justify-start md:min-h-[34px]"
          >
            <Minimize2 className="h-3.5 w-3.5" />
            <span>{t("remote.minimize")}</span>
          </ActionButton>
          <ActionButton
            variant="ghost"
            size="sm"
            onClick={() => void handleDisconnectOnly()}
            className="min-h-[40px] w-full justify-start md:min-h-[34px]"
          >
            <PowerOff className="h-3.5 w-3.5" />
            <span>{t("remote.disconnect")}</span>
          </ActionButton>
          <ActionButton
            variant="ghost"
            size="sm"
            onClick={() => void handleLockAndDisconnect()}
            className="min-h-[40px] w-full justify-start md:min-h-[34px]"
          >
            <Lock className="h-3.5 w-3.5" />
            <span>{t("remote.lockAndDisconnect")}</span>
          </ActionButton>
          <ActionButton
            variant="ghost"
            size="sm"
            onClick={() => void handleSleepAndDisconnect()}
            className="min-h-[40px] w-full justify-start md:min-h-[34px]"
          >
            <Moon className="h-3.5 w-3.5" />
            <span>{t("remote.sleepHost")}</span>
          </ActionButton>
          <ActionButton
            variant="fault-soft"
            size="sm"
            onClick={() => void handleKillAll()}
            className="mt-1 min-h-[40px] w-full justify-start md:min-h-[34px]"
          >
            <ShieldOff className="h-3.5 w-3.5" />
            <span>{t("remote.killAll")}</span>
          </ActionButton>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}

/**
 * Thumb-zone collapsible, edge-dockable Floating Action Bar for Mobile & Desktop Remote.
 * Persists Bottom/Left/Right dock side, honors 44px mobile touch targets, and docks above IME.
 */
export function RemoteFloatingBar({
  expanded,
  onExpandedChange,
  keyboardOpen,
  hostOs,
  hostLabel,
  inputMode,
  onToggleInputMode,
  audioMuted,
  audioUnlocked,
  onToggleAudioMute,
  onUnlockAudio,
  qualityProfile,
  onSelectQuality,
  isUltrawide,
  regionPreset,
  onSelectRegion,
  virtualDisplayEnabled,
  onToggleVirtualDisplay,
  autoFollowCursor,
  onToggleAutoFollow,
  avoidNotch,
  onToggleAvoidNotch,
  loupeEnabled,
  onToggleLoupe,
  naturalScroll,
  onToggleNaturalScroll,
  showTwoFingerPan,
  twoFingerPan,
  onToggleTwoFingerPan,
  displayInfo,
  activeMonitorId,
  onSelectMonitor,
  stickyMods,
  onTapModifier,
  onSendCombo,
  onToggleKeyboard,
  onOpenClipboard,
  onOpenQuickDeck,
  onMinimize,
  onDisconnect,
  onKillAll,
}: RemoteFloatingBarProps) {
  const { t } = useI18n();
  const [dockSide, setDockSide] = useState<RemoteDockSide>(readStoredDockSide);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);

  const onGripDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    dragStartRef.current = { x: e.clientX, y: e.clientY };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch (err) {
      void err;
    }
  };

  const onGripUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const start = dragStartRef.current;
    dragStartRef.current = null;
    if (!start || typeof window === "undefined") return;
    if (Math.abs(e.clientX - start.x) < 36) return;
    const frac = e.clientX / Math.max(1, window.innerWidth);
    const nextSide: RemoteDockSide = frac < 0.32 ? "left" : frac > 0.68 ? "right" : "bottom";
    setDockSide(nextSide);
    writeStoredDockSide(nextSide);
  };

  const dockAlignClass =
    keyboardOpen || expanded || dockSide === "bottom"
      ? "left-1/2 -translate-x-1/2"
      : dockSide === "left"
        ? "left-[calc(10px+env(safe-area-inset-left,0px))]"
        : "right-[calc(10px+env(safe-area-inset-right,0px))]";

  const bottomOffsetClass = keyboardOpen
    ? "bottom-2"
    : "bottom-[calc(10px+env(safe-area-inset-bottom,0px))]";

  const leftHandedCompact = !expanded && !keyboardOpen && dockSide === "left";

  return (
    <div
      onPointerDown={(e) => e.stopPropagation()}
      className={`fixed z-50 max-w-[calc(100vw-16px-env(safe-area-inset-left,0px)-env(safe-area-inset-right,0px))] transition-[left,right,bottom,transform,opacity] duration-200 ${dockAlignClass} ${bottomOffsetClass}`}
    >
      <div className="flex flex-col gap-1.5 rounded-[18px] bg-chassis/90 p-2 text-ink shadow-(--popover-shadow) backdrop-blur-xl">
        {/* Top / Collapsed Row */}
        <div
          className={`flex items-center justify-between gap-2 ${
            leftHandedCompact ? "flex-row-reverse" : ""
          }`}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              onPointerDown={onGripDown}
              onPointerUp={onGripUp}
              aria-label={t("remote.dockToolbar")}
              className="inline-flex min-h-[40px] w-8 shrink-0 cursor-grab items-center justify-center rounded-full text-ink-4 hover:text-ink-2 active:cursor-grabbing md:min-h-[32px] md:w-6"
            >
              <GripHorizontal className="h-4 w-4 md:h-3.5 md:w-3.5" />
            </button>

            <RemoteTelemetryPopover
              qualityProfile={qualityProfile}
              onSelectQuality={onSelectQuality}
              audioUnlocked={audioUnlocked}
              audioMuted={audioMuted}
              onUnlockAudio={onUnlockAudio}
            />
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <ActionButton
              variant={keyboardOpen ? "signal-soft" : "well"}
              size="sm"
              iconOnly
              onClick={onToggleKeyboard}
              aria-label={t("remote.keyboard")}
              className="min-h-[44px] min-w-[44px] rounded-full md:min-h-[36px] md:min-w-[36px]"
            >
              <Keyboard className="h-4 w-4" />
            </ActionButton>

            <ActionButton
              variant="well"
              size="sm"
              iconOnly
              onClick={() => onExpandedChange(!expanded)}
              aria-label={expanded ? t("remote.barCollapse") : t("remote.barExpand")}
              aria-expanded={expanded}
              className="min-h-[44px] min-w-[44px] rounded-full md:min-h-[36px] md:min-w-[36px]"
            >
              {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />}
            </ActionButton>
          </div>
        </div>

        {/* Keyboard-open quick modifier rail even when tray collapsed */}
        {keyboardOpen && !expanded && (
          <RemoteModifierRail
            hostOs={hostOs}
            stickyMods={stickyMods}
            onTapModifier={onTapModifier}
            onSendCombo={onSendCombo}
          />
        )}

        {/* Expanded 2-Row Thumb Tray */}
        {expanded && (
          <div className="flex flex-col gap-1.5 pt-0.5">
            <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
              <ActionButton
                variant={inputMode === "trackpad" ? "signal-soft" : "bay"}
                size="sm"
                onClick={onToggleInputMode}
                className="min-h-[44px] shrink-0 px-3 text-[12px] md:min-h-[36px] md:px-2.5"
              >
                {inputMode === "trackpad" ? (
                  <MousePointer2 className="h-3.5 w-3.5" />
                ) : (
                  <Hand className="h-3.5 w-3.5" />
                )}
                <span>
                  {inputMode === "trackpad" ? t("remote.modeTrackpad") : t("remote.modeDirect")}
                </span>
              </ActionButton>

              <RemoteViewPopover
                isUltrawide={isUltrawide}
                regionPreset={regionPreset}
                onSelectRegion={onSelectRegion}
                displayInfo={displayInfo}
                activeMonitorId={activeMonitorId}
                onSelectMonitor={onSelectMonitor}
                virtualDisplayEnabled={virtualDisplayEnabled}
                onToggleVirtualDisplay={onToggleVirtualDisplay}
                autoFollowCursor={autoFollowCursor}
                onToggleAutoFollow={onToggleAutoFollow}
                avoidNotch={avoidNotch}
                onToggleAvoidNotch={onToggleAvoidNotch}
                loupeEnabled={loupeEnabled}
                onToggleLoupe={onToggleLoupe}
                naturalScroll={naturalScroll}
                onToggleNaturalScroll={onToggleNaturalScroll}
                showTwoFingerPan={showTwoFingerPan}
                twoFingerPan={twoFingerPan}
                onToggleTwoFingerPan={onToggleTwoFingerPan}
              />

              <ActionButton
                variant="bay"
                size="sm"
                onClick={onOpenClipboard}
                className="min-h-[44px] shrink-0 px-3 text-[12px] md:min-h-[36px] md:px-2.5"
              >
                <Clipboard className="h-3.5 w-3.5" />
                <span>{t("remote.clipboard")}</span>
              </ActionButton>

              <ActionButton
                variant={audioMuted ? "well" : "lock-soft"}
                size="sm"
                iconOnly
                onClick={onToggleAudioMute}
                aria-label={audioMuted ? t("remote.audioOff") : t("remote.audioOn")}
                className="min-h-[44px] min-w-[44px] shrink-0 md:min-h-[36px] md:min-w-[36px]"
              >
                {audioMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
              </ActionButton>

              <ActionButton
                variant="signal-soft"
                size="sm"
                onClick={onOpenQuickDeck}
                className="min-h-[44px] shrink-0 px-3 text-[12px] md:min-h-[36px] md:px-2.5"
              >
                <Monitor className="h-3.5 w-3.5" />
                <span>{t("remote.quickDeck")}</span>
              </ActionButton>

              <RemoteSessionMenu
                hostLabel={hostLabel}
                onMinimize={onMinimize}
                onDisconnect={onDisconnect}
                onKillAll={onKillAll}
              />
            </div>

            <RemoteModifierRail
              hostOs={hostOs}
              stickyMods={stickyMods}
              onTapModifier={onTapModifier}
              onSendCombo={onSendCombo}
            />
          </div>
        )}
      </div>
    </div>
  );
}
