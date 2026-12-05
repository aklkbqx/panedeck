import { useCallback, useState } from "react";
import { useRemoteGestures } from "../../hooks/useRemoteGestures";
import { useRemoteViewport } from "../../hooks/useRemoteViewport";
import { HID_KEY } from "../../lib/remote/remote-input-encoder";
import { useConsoleRemote } from "../../state/ConsoleRemoteContext";
import {
  readStoredLoupeEnabled,
  writeStoredLoupeEnabled,
} from "../../state/remote-context-types";
import { RemoteFloatingBar } from "./RemoteFloatingBar";
import { stickyModsToMask, type useStickyModifiers } from "./RemoteKeyboardCapture";
import { RemoteVideoViewport } from "./RemoteStageOverlays";

export interface RemoteDesktopCanvasProps {
  hostOs: string;
  vvWidth: number;
  vvHeight: number;
  keyboardOpen: boolean;
  barExpanded: boolean;
  onBarExpandedChange: (next: boolean) => void;
  interactionsBlocked: boolean;
  stickyMods: ReturnType<typeof useStickyModifiers>["stickyMods"];
  onTapModifier: ReturnType<typeof useStickyModifiers>["handleTapModifier"];
  onConsumeOneShot: () => void;
  onClearStickyMods: () => void;
  onToggleKeyboard: () => void;
  onOpenClipboard: () => void;
  onOpenQuickDeck: () => void;
  onUserGesture: () => void;
}

function useDesktopCanvasState(props: RemoteDesktopCanvasProps) {
  const remote = useConsoleRemote();
  const [avoidNotch, setAvoidNotch] = useState(false);
  const [autoFollowCursor, setAutoFollowCursor] = useState(true);
  const [loupeEnabled, setLoupeEnabledRaw] = useState(readStoredLoupeEnabled);
  const [twoFingerPan, setTwoFingerPan] = useState(false);
  const [stageMetrics, setStageMetrics] = useState<{ width: number; height: number } | null>(null);

  const setLoupeEnabled = useCallback((next: boolean) => {
    setLoupeEnabledRaw(next);
    writeStoredLoupeEnabled(next);
  }, []);

  const containerWidth = stageMetrics && stageMetrics.width > 0 ? stageMetrics.width : props.vvWidth;
  const containerHeight = stageMetrics && stageMetrics.height > 0 ? stageMetrics.height : props.vvHeight;

  const viewport = useRemoteViewport({
    active: remote.isFullscreenActive,
    displayInfo: remote.displayInfo,
    containerWidth,
    containerHeight,
    keyboardOpen: props.keyboardOpen,
    virtualDisplayEnabled: remote.virtualDisplayEnabled,
    autoFollowCursor,
    onSendResize: remote.sendResizeDisplay,
  });

  const gestures = useRemoteGestures({
    enabled: remote.isFullscreenActive && !props.interactionsBlocked,
    inputMode: remote.inputMode,
    sensitivity: remote.touchpadSensitivity,
    zoom: viewport.transform.zoom,
    naturalScroll: remote.naturalScroll,
    twoFingerPan,
    projectPoint: viewport.clientPointToNormalized,
    onMouseRel: (dx, dy) => {
      remote.sendMouseRel(dx, dy);
      const demoCursor = remote.getDemoCursorNorm();
      if (demoCursor) viewport.followNormalizedCursor(demoCursor.x, demoCursor.y);
    },
    onMouseAbs: (x, y) => remote.sendMouseAbs(x, y, viewport.activeMonitorId),
    onMouseBtn: (btn, down) => {
      remote.sendMouseBtn(btn, down, stickyModsToMask(props.stickyMods));
      if (!down) props.onConsumeOneShot();
    },
    onWheel: remote.sendWheel,
    onReleaseAll: () => {
      props.onClearStickyMods();
      remote.sendReleaseAll();
    },
    onPinchZoomPan: viewport.applyPinchAndPan,
    onToggleKeyboard: props.onToggleKeyboard,
    onToggleFloatingBar: () => props.onBarExpandedChange(!props.barExpanded),
    onCycleRegion: viewport.cycleUltrawideRegion,
    onUserActivity: () => {
      remote.resetIdleTimer();
      props.onUserGesture();
    },
  });

  return {
    remote,
    viewport,
    gestures,
    avoidNotch,
    setAvoidNotch,
    autoFollowCursor,
    setAutoFollowCursor,
    loupeEnabled,
    setLoupeEnabled,
    twoFingerPan,
    setTwoFingerPan,
    setStageMetrics,
  };
}

/**
 * Optical dark-chrome video canvas surface + collapsible thumb-zone floating HUD.
 */
export function RemoteDesktopCanvas(props: RemoteDesktopCanvasProps) {
  const s = useDesktopCanvasState(props);
  const { remote, viewport, gestures } = s;

  return (
    <div data-theme="dark" className="relative h-full w-full bg-black text-ink">
      <RemoteVideoViewport
        isDemoEngine={remote.isDemoEngine}
        wssCanvasActive={remote.wssCanvasActive}
        canvasMountKey={remote.canvasMountKey}
        audioMuted={remote.audioMuted}
        avoidNotch={s.avoidNotch}
        cssSurfaceStyle={viewport.cssSurfaceStyle}
        tapRipple={gestures.tapRipple}
        loupeEnabled={s.loupeEnabled && remote.inputMode === "direct"}
        loupePoint={gestures.loupePoint}
        onRequestWssSample={remote.requestWssLoupeSample}
        registerWssBitmapHandler={remote.setWssLoupeHandler}
        onStageMetricsChange={s.setStageMetrics}
        gestureHandlers={gestures.handlers}
        onAttachVideo={remote.attachVideoElement}
        onAttachCanvas={remote.attachCanvasElement}
        overlaysProps={{
          hostOs: props.hostOs,
          status: remote.status,
          dragActive: gestures.dragActive,
          adjustingDisplay: viewport.adjustingDisplay,
          minimapVisible: viewport.minimapVisible,
          minimapRect: viewport.minimapRect,
          lockScreenActive: remote.lockScreenActive,
          lockScreenDismissed: remote.lockScreenDismissed,
          idleWarningSecLeft: remote.idleWarningSecLeft,
          onSendCad: () => remote.sendCombo([HID_KEY.CONTROL_LEFT, HID_KEY.ALT_LEFT, HID_KEY.DELETE]),
          onOpenKeyboard: props.onToggleKeyboard,
          onDismissLockHint: remote.dismissLockScreenHint,
          onStayConnected: remote.keepSessionAlive,
          onRetryReconnect: () => void remote.retryReconnect(),
          onForceWssFallback: remote.forceWssFallback,
          onDisconnect: () => void remote.disconnect(),
        }}
      />
      <RemoteFloatingBar
        expanded={props.barExpanded}
        onExpandedChange={props.onBarExpandedChange}
        keyboardOpen={props.keyboardOpen}
        hostOs={props.hostOs}
        hostLabel={remote.activeHost?.label ?? remote.activeHostId ?? undefined}
        inputMode={remote.inputMode}
        onToggleInputMode={() => remote.setInputMode(remote.inputMode === "trackpad" ? "direct" : "trackpad")}
        audioMuted={remote.audioMuted}
        audioUnlocked={remote.audioUnlocked}
        onToggleAudioMute={remote.toggleAudioMute}
        onUnlockAudio={remote.unlockAudio}
        qualityProfile={remote.qualityProfile}
        onSelectQuality={remote.setQualityProfile}
        isUltrawide={viewport.isUltrawide}
        regionPreset={viewport.regionPreset}
        onSelectRegion={(p) => viewport.applyRegionPreset(p, remote.getDemoCursorNorm() ?? undefined)}
        virtualDisplayEnabled={remote.virtualDisplayEnabled}
        onToggleVirtualDisplay={remote.setVirtualDisplayEnabled}
        autoFollowCursor={s.autoFollowCursor}
        onToggleAutoFollow={s.setAutoFollowCursor}
        avoidNotch={s.avoidNotch}
        onToggleAvoidNotch={s.setAvoidNotch}
        loupeEnabled={s.loupeEnabled}
        onToggleLoupe={s.setLoupeEnabled}
        naturalScroll={remote.naturalScroll}
        onToggleNaturalScroll={remote.setNaturalScroll}
        showTwoFingerPan={remote.inputMode === "direct" && viewport.transform.zoom > 1.02}
        twoFingerPan={s.twoFingerPan}
        onToggleTwoFingerPan={s.setTwoFingerPan}
        displayInfo={remote.displayInfo}
        activeMonitorId={viewport.activeMonitorId}
        onSelectMonitor={viewport.setActiveMonitorId}
        stickyMods={props.stickyMods}
        onTapModifier={props.onTapModifier}
        onSendCombo={remote.sendCombo}
        onToggleKeyboard={props.onToggleKeyboard}
        onOpenClipboard={props.onOpenClipboard}
        onOpenQuickDeck={props.onOpenQuickDeck}
        onMinimize={() => remote.setMinimized(true)}
        onDisconnect={(opts) => void remote.disconnect(opts)}
        onKillAll={() => void remote.killAllSessions()}
      />
    </div>
  );
}
