import {
  AlertTriangle,
  Keyboard,
  Loader2,
  RotateCcw,
  ShieldAlert,
  WifiOff,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useElapsedSeconds } from "../../hooks/useElapsedSeconds";
import { useIosEdgeSwipeShield } from "../../hooks/useIosEdgeSwipeShield";
import type { LoupePoint, TapRipple } from "../../hooks/useRemoteGestures";
import type { MinimapRect } from "../../hooks/useRemoteViewport";
import { useI18n } from "../../i18n";
import type { RemoteLifecycleStatus } from "../../state/ConsoleRemoteContext";
import { ActionButton } from "../ui/Button";
import { StatusChip } from "../ui/StatusChip";
import { RemotePrecisionLoupe } from "./RemotePrecisionLoupe";

export {
  INITIAL_STICKY_MODS,
  RemoteKeyboardCapture,
  stickyModsToMask,
  usePhysicalKeyboardForward,
  useStickyModifiers,
} from "./RemoteKeyboardCapture";

export interface RemoteVideoViewportProps {
  isDemoEngine: boolean;
  wssCanvasActive: boolean;
  canvasMountKey: number;
  audioMuted: boolean;
  avoidNotch?: boolean;
  cssSurfaceStyle: CSSProperties;
  tapRipple: TapRipple | null;
  loupeEnabled: boolean;
  loupePoint: LoupePoint | null;
  onRequestWssSample?: (normX: number, normY: number, zoom: number) => void;
  registerWssBitmapHandler?: (fn: ((bitmap: ImageBitmap) => void) | null) => void;
  onStageMetricsChange?: (size: { width: number; height: number }) => void;
  gestureHandlers: {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => void;
    onLostPointerCapture: (e: ReactPointerEvent<HTMLElement>) => void;
  };
  onAttachVideo: (el: HTMLVideoElement | null) => void;
  onAttachCanvas: (el: HTMLCanvasElement | null) => void;
  overlaysProps: RemoteStageOverlaysProps;
}

export function RemoteVideoViewport({
  isDemoEngine,
  wssCanvasActive,
  canvasMountKey,
  audioMuted,
  avoidNotch = false,
  cssSurfaceStyle,
  tapRipple,
  loupeEnabled,
  loupePoint,
  onRequestWssSample,
  registerWssBitmapHandler,
  onStageMetricsChange,
  gestureHandlers,
  onAttachVideo,
  onAttachCanvas,
  overlaysProps,
}: RemoteVideoViewportProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const canvasElRef = useRef<HTMLCanvasElement | null>(null);

  // Protect 18px left/right edges from iOS Safari swipe-back navigation while remote stage is active
  useIosEdgeSwipeShield(stageRef, true);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || !onStageMetricsChange) return;
    const sync = () => {
      onStageMetricsChange({ width: el.clientWidth, height: el.clientHeight });
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [avoidNotch, onStageMetricsChange]);

  const handleVideoRef = useCallback(
    (el: HTMLVideoElement | null) => {
      videoElRef.current = el;
      onAttachVideo(el);
    },
    [onAttachVideo]
  );

  const handleCanvasRef = useCallback(
    (el: HTMLCanvasElement | null) => {
      canvasElRef.current = el;
      onAttachCanvas(el);
    },
    [onAttachCanvas]
  );

  const activeSourceEl =
    isDemoEngine || wssCanvasActive ? canvasElRef.current : videoElRef.current;

  return (
    <div
      style={
        avoidNotch
          ? {
              paddingLeft: "env(safe-area-inset-left, 0px)",
              paddingRight: "env(safe-area-inset-right, 0px)",
            }
          : undefined
      }
      className="h-full w-full bg-black"
    >
      <div
        ref={stageRef}
        {...gestureHandlers}
        className="remote-stage-surface relative flex h-full w-full items-center justify-center overflow-hidden bg-black touch-none"
      >
        <div
          style={cssSurfaceStyle}
          className="relative flex items-center justify-center will-change-transform"
        >
          {isDemoEngine ? (
            <canvas
              key={canvasMountKey}
              ref={handleCanvasRef}
              className="h-full w-full bg-[#07090e] object-contain"
            />
          ) : (
            <>
              <video
                ref={handleVideoRef}
                autoPlay
                playsInline
                muted={audioMuted}
                disablePictureInPicture
                className={`h-full w-full object-contain transition-opacity duration-150 ${
                  wssCanvasActive ? "opacity-0" : "opacity-100"
                }`}
              />
              <canvas
                key={canvasMountKey}
                ref={handleCanvasRef}
                className={`pointer-events-none absolute inset-0 h-full w-full object-contain transition-opacity duration-150 ${
                  wssCanvasActive ? "opacity-100" : "opacity-0"
                }`}
              />
            </>
          )}
        </div>

        {tapRipple && (
          <span
            key={tapRipple.id}
            style={{ left: tapRipple.x, top: tapRipple.y }}
            className="pointer-events-none absolute h-8 w-8 -translate-x-1/2 -translate-y-1/2 animate-ping rounded-full bg-signal/45"
          />
        )}

        <RemotePrecisionLoupe
          enabled={loupeEnabled}
          point={loupePoint}
          sourceEl={activeSourceEl}
          wssMode={!isDemoEngine && wssCanvasActive}
          onRequestWssSample={onRequestWssSample}
          registerWssBitmapHandler={registerWssBitmapHandler}
          containerRect={stageRef.current?.getBoundingClientRect() ?? null}
        />

        <RemoteStageOverlays {...overlaysProps} />
      </div>
    </div>
  );
}

export interface RemoteStageOverlaysProps {
  hostOs: string;
  status: RemoteLifecycleStatus;
  dragActive: boolean;
  adjustingDisplay: boolean;
  minimapVisible: boolean;
  minimapRect: MinimapRect;
  lockScreenActive: boolean;
  lockScreenDismissed: boolean;
  idleWarningSecLeft: number | null;
  onSendCad: () => void;
  onOpenKeyboard: () => void;
  onDismissLockHint: () => void;
  onStayConnected: () => void;
  onRetryReconnect: () => void;
  onForceWssFallback: () => void;
  onDisconnect: () => void;
}

export function RemoteStageOverlays({
  hostOs,
  status,
  dragActive,
  adjustingDisplay,
  minimapVisible,
  minimapRect,
  lockScreenActive,
  lockScreenDismissed,
  idleWarningSecLeft,
  onSendCad,
  onOpenKeyboard,
  onDismissLockHint,
  onStayConnected,
  onRetryReconnect,
  onForceWssFallback,
  onDisconnect,
}: RemoteStageOverlaysProps) {
  const { t } = useI18n();
  const [reconnectStartedAt, setReconnectStartedAt] = useState<number | null>(null);
  const reconnectSec = useElapsedSeconds(reconnectStartedAt, 500);
  const stopPointerBubble = (e: ReactPointerEvent<HTMLElement>) => {
    e.stopPropagation();
  };

  useEffect(() => {
    setReconnectStartedAt(status === "reconnecting" ? Date.now() : null);
  }, [status]);

  return (
    <>
      {dragActive && (
        <div className="safe-top pointer-events-none absolute top-3 left-3 z-30">
          <StatusChip tone="signal" size="sm">
            {t("remote.dragActive")}
          </StatusChip>
        </div>
      )}

      {adjustingDisplay && (
        <div className="safe-top pointer-events-none absolute top-3 left-1/2 z-30 -translate-x-1/2">
          <StatusChip tone="neutral" size="sm" className="bg-chassis/85 backdrop-blur-md">
            <Loader2 className="h-3 w-3 animate-spin text-signal" />
            <span>{t("remote.adjustingDisplay")}</span>
          </StatusChip>
        </div>
      )}

      {minimapVisible && (
        <div className="safe-top pointer-events-none absolute top-3 right-3 z-30 rounded-[8px] bg-chassis/85 p-1.5 backdrop-blur-md">
          <div className="relative h-7 w-24 overflow-hidden rounded-[4px] bg-well">
            <div
              style={{
                left: `${minimapRect.x * 100}%`,
                top: `${minimapRect.y * 100}%`,
                width: `${minimapRect.w * 100}%`,
                height: `${minimapRect.h * 100}%`,
              }}
              className="absolute rounded-[2px] bg-signal/55"
            />
          </div>
        </div>
      )}

      {lockScreenActive && !lockScreenDismissed && (
        <div
          onPointerDown={stopPointerBubble}
          onPointerUp={stopPointerBubble}
          className="safe-top absolute top-3 left-1/2 z-30 w-[min(460px,calc(100vw-24px))] -translate-x-1/2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[14px] bg-bay/95 px-3.5 py-2.5 shadow-(--popover-shadow) backdrop-blur-md">
            <div className="flex min-w-0 flex-1 items-center gap-2 text-[12px] text-ink">
              <ShieldAlert className="h-4 w-4 shrink-0 text-signal" />
              <span className="truncate">
                {hostOs === "macos" ? t("remote.lockMacHint") : t("remote.lockWinHint")}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {hostOs !== "macos" && (
                <ActionButton
                  variant="signal-soft"
                  size="xs"
                  onClick={onSendCad}
                  className="min-h-[40px] sm:min-h-[30px]"
                >
                  {t("remote.sendCad")}
                </ActionButton>
              )}
              <ActionButton
                variant="well"
                size="xs"
                onClick={onOpenKeyboard}
                className="min-h-[40px] sm:min-h-[30px]"
              >
                <Keyboard className="h-3 w-3" />
                <span>{t("remote.openKeyboard")}</span>
              </ActionButton>
              <ActionButton
                variant="ghost"
                size="xs"
                iconOnly
                onClick={onDismissLockHint}
                aria-label={t("remote.dismiss")}
                className="min-h-[40px] min-w-[40px] sm:min-h-[30px] sm:min-w-[30px]"
              >
                <X className="h-3.5 w-3.5" />
              </ActionButton>
            </div>
          </div>
        </div>
      )}

      {idleWarningSecLeft !== null && (
        <div
          onPointerDown={stopPointerBubble}
          onPointerUp={stopPointerBubble}
          className="safe-top absolute top-16 left-1/2 z-30 -translate-x-1/2"
        >
          <div className="flex items-center gap-2.5 rounded-full bg-bay/95 px-4 py-2 text-[12px] shadow-(--popover-shadow)">
            <AlertTriangle className="h-3.5 w-3.5 text-signal" />
            <span>{t("remote.idleWarnBanner", { sec: idleWarningSecLeft })}</span>
            <ActionButton
              variant="signal-soft"
              size="xs"
              onClick={onStayConnected}
              className="min-h-[36px] sm:min-h-[28px]"
            >
              {t("remote.stayConnected")}
            </ActionButton>
          </div>
        </div>
      )}

      {status === "reconnecting" && (
        <div
          onPointerDown={stopPointerBubble}
          onPointerUp={stopPointerBubble}
          className="absolute inset-0 z-30 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
        >
          <div className="flex w-[min(360px,100%)] flex-col items-center gap-3 rounded-[18px] bg-chassis/95 p-5 text-center shadow-(--modal-shadow)">
            <WifiOff className="h-6 w-6 animate-pulse text-signal" />
            <div>
              <h3 className="text-[15px] font-semibold text-ink">
                {t("remote.reconnectingTitle")}
              </h3>
              <p className="mt-1 text-[12px] text-ink-3">
                {t("remote.reconnectingDesc")} ({Math.floor(reconnectSec)}s)
              </p>
            </div>
            <div className="flex flex-wrap justify-center gap-2 pt-1">
              <ActionButton variant="signal" size="sm" onClick={onRetryReconnect} className="min-h-[40px] sm:min-h-[34px]">
                <RotateCcw className="h-3.5 w-3.5" />
                <span>{t("remote.reconnect")}</span>
              </ActionButton>
              <ActionButton variant="bay" size="sm" onClick={onForceWssFallback} className="min-h-[40px] sm:min-h-[34px]">
                <span>{t("remote.fallbackWssBtn")}</span>
              </ActionButton>
              <ActionButton variant="fault-soft" size="sm" onClick={onDisconnect} className="min-h-[40px] sm:min-h-[34px]">
                <span>{t("remote.disconnect")}</span>
              </ActionButton>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
