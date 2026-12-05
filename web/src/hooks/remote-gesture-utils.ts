import type { RemoteInputMode } from "../state/remote-context-types";

export interface TrackedPointer {
  id: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  lastTs: number;
}

export interface TapRipple {
  id: number;
  x: number;
  y: number;
}

export interface LoupePoint {
  clientX: number;
  clientY: number;
  normX: number;
  normY: number;
}

export interface UseRemoteGesturesOptions {
  enabled: boolean;
  inputMode: RemoteInputMode;
  sensitivity: number;
  zoom: number;
  naturalScroll?: boolean;
  twoFingerPan?: boolean;
  projectPoint?: (clientX: number, clientY: number, rect: DOMRect) => { x: number; y: number };
  onMouseRel: (dx: number, dy: number) => void;
  onMouseAbs: (xNorm: number, yNorm: number) => void;
  onMouseBtn: (btn: number, down: boolean) => void;
  onWheel: (dx: number, dy: number) => void;
  onReleaseAll: () => void;
  onPinchZoomPan?: (scaleMultiplier: number, panDx: number, panDy: number) => void;
  onToggleKeyboard?: () => void;
  onToggleFloatingBar?: () => void;
  onCycleRegion?: (dir: -1 | 1) => void;
  onUserActivity?: () => void;
}

export const TAP_MAX_MS = 220;
export const TAP_MAX_MOVE_PX = 10;
export const DOUBLE_TAP_WINDOW_MS = 280;
export const DRAG_HOLD_MS = 350;
export const DIRECT_LOUPE_MS = 180;
export const DIRECT_RCLICK_HOLD_MS = 450;
export const PINCH_DEADZONE_PX = 14;
export const THREE_FINGER_SWIPE_PX = 44;

/**
 * Tactile vibration tick guarded by `prefers-reduced-motion: no-preference`,
 * `navigator.vibrate`, and sticky `userActivation` (Android Chrome safe; zero iOS hacks).
 */
export function vibrateTick(ms = 8): void {
  if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    !window.matchMedia("(prefers-reduced-motion: no-preference)").matches
  ) {
    return;
  }
  const activation = (navigator as Navigator & { userActivation?: { hasBeenActive?: boolean } })
    .userActivation;
  if (activation && activation.hasBeenActive === false) return;
  try {
    navigator.vibrate(ms);
  } catch (err) {
    void err;
  }
}

/**
 * Velocity-adaptive trackpad acceleration curve:
 * - Slow precision (<0.35 px/ms) -> 0.65x sub-pixel control
 * - Fast flick (>1.8 px/ms) -> ~2.8x sweep across 32:9 ultrawides
 */
export function computeTrackpadGain(velocityPxPerMs: number, baseSensitivity: number): number {
  const norm = Math.max(0, Math.min(1, (velocityPxPerMs - 0.35) / 1.45));
  return baseSensitivity * (0.65 + 2.15 * norm ** 1.45);
}
