import {
  computeTrackpadGain,
  DIRECT_LOUPE_MS,
  DIRECT_RCLICK_HOLD_MS,
  DOUBLE_TAP_WINDOW_MS,
  DRAG_HOLD_MS,
  PINCH_DEADZONE_PX,
  TAP_MAX_MOVE_PX,
  TAP_MAX_MS,
  THREE_FINGER_SWIPE_PX,
  vibrateTick,
  type LoupePoint,
  type TapRipple,
  type TrackedPointer,
  type UseRemoteGesturesOptions,
} from "./remote-gesture-utils";

export interface GestureEngineSink {
  setDragActive: (active: boolean) => void;
  setTapRipple: (ripple: TapRipple | null | ((prev: TapRipple | null) => TapRipple | null)) => void;
  setLoupePoint: (pt: LoupePoint | null) => void;
}

export class RemoteGestureEngine {
  private opts: UseRemoteGesturesOptions;
  private sink: GestureEngineSink;
  private pointers = new Map<number, TrackedPointer>();
  private gestureStartTs = 0;
  private maxFingerCount = 0;
  private movedExceedTap = false;
  private dragLock = false;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private loupeTimer: ReturnType<typeof setTimeout> | null = null;
  private loupeEngaged = false;
  private lastTapTs = 0;
  private rippleId = 0;

  private twoFingerStartDist = 0;
  private twoFingerLastDist = 0;
  private twoFingerLastMid: { x: number; y: number } | null = null;
  private pinchEngaged = false;
  private threeFingerStartMid: { x: number; y: number } | null = null;
  private threeFingerHandled = false;
  private multiTouchReleaseGuard = false;

  private pendingDx = 0;
  private pendingDy = 0;
  private pendingWheelX = 0;
  private pendingWheelY = 0;
  private rafId: number | null = null;

  constructor(opts: UseRemoteGesturesOptions, sink: GestureEngineSink) {
    this.opts = opts;
    this.sink = sink;
  }

  updateOptions(opts: UseRemoteGesturesOptions): void {
    this.opts = opts;
  }

  dispose(): void {
    this.clearTimers();
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  pointerDown(pointerId: number, clientX: number, clientY: number, rect: DOMRect): void {
    if (!this.opts.enabled) return;
    this.opts.onUserActivity?.();
    const now = performance.now();
    this.pointers.set(pointerId, {
      id: pointerId,
      startX: clientX,
      startY: clientY,
      lastX: clientX,
      lastY: clientY,
      lastTs: now,
    });
    const count = this.pointers.size;
    this.maxFingerCount = Math.max(this.maxFingerCount, count);
    if (count > 1) {
      this.multiTouchReleaseGuard = true;
      this.beginMultiFinger(count);
      return;
    }

    this.multiTouchReleaseGuard = false;
    this.gestureStartTs = now;
    this.movedExceedTap = false;
    this.pinchEngaged = false;
    this.threeFingerHandled = false;
    this.clearTimers();

    if (this.opts.inputMode === "trackpad") {
      this.beginTrackpadSingle(now);
    } else {
      this.beginDirectSingle(pointerId, clientX, clientY, rect);
    }
  }

  pointerMove(pointerId: number, clientX: number, clientY: number, rect: DOMRect): void {
    if (!this.opts.enabled) return;
    const tracked = this.pointers.get(pointerId);
    if (!tracked) return;

    const now = performance.now();
    const dx = clientX - tracked.lastX;
    const dy = clientY - tracked.lastY;
    const dt = Math.max(1, now - tracked.lastTs);
    tracked.lastX = clientX;
    tracked.lastY = clientY;
    tracked.lastTs = now;

    if (Math.hypot(clientX - tracked.startX, clientY - tracked.startY) > TAP_MAX_MOVE_PX) {
      this.movedExceedTap = true;
      if (this.holdTimer) {
        clearTimeout(this.holdTimer);
        this.holdTimer = null;
      }
    }

    if (this.pointers.size === 1) {
      if (!this.multiTouchReleaseGuard) this.moveSingle(clientX, clientY, dx, dy, dt, rect);
    } else if (this.pointers.size === 2) this.moveTwoFinger();
    else if (this.pointers.size === 3) this.moveThreeFinger();
  }

  pointerUp(pointerId: number, rect: DOMRect): void {
    if (!this.opts.enabled) return;
    const tracked = this.pointers.get(pointerId);
    this.pointers.delete(pointerId);
    this.clearTimers();
    this.clearLoupe();
    if (this.pointers.size > 0) return;

    this.multiTouchReleaseGuard = false;
    const elapsed = performance.now() - this.gestureStartTs;
    const fingers = this.maxFingerCount;
    this.maxFingerCount = 0;
    this.twoFingerLastMid = null;
    this.threeFingerStartMid = null;

    if (this.dragLock) {
      this.dragLock = false;
      this.sink.setDragActive(false);
      this.opts.onMouseBtn(1, false);
      return;
    }

    if (!this.movedExceedTap && elapsed <= TAP_MAX_MS) {
      if (fingers === 1) {
        this.lastTapTs = performance.now();
        if (this.opts.inputMode === "direct" && tracked && this.opts.projectPoint) {
          const pt = this.opts.projectPoint(tracked.lastX, tracked.lastY, rect);
          this.opts.onMouseAbs(pt.x, pt.y);
          this.emitRipple(tracked.lastX - rect.left, tracked.lastY - rect.top);
        }
        this.opts.onMouseBtn(1, true);
        this.opts.onMouseBtn(1, false);
      } else if (fingers === 2) {
        this.opts.onMouseBtn(3, true);
        this.opts.onMouseBtn(3, false);
        vibrateTick(8);
      } else if (fingers === 3) {
        this.opts.onToggleKeyboard?.();
        vibrateTick(8);
      }
    }
  }

  pointerCancel(): void {
    this.clearTimers();
    this.clearLoupe();
    this.pointers.clear();
    this.multiTouchReleaseGuard = false;
    if (this.dragLock) {
      this.dragLock = false;
      this.sink.setDragActive(false);
    }
    this.opts.onReleaseAll();
  }

  /**
   * Per W3C Pointer Events, normal finger/button lift fires `pointerup` immediately followed by
   * `lostpointercapture`. Only cancel if `pointerId` is still tracked (capture lost mid-gesture).
   */
  pointerLostCapture(pointerId: number): void {
    if (!this.pointers.has(pointerId)) return;
    this.pointerCancel();
  }

  private beginTrackpadSingle(now: number): void {
    if (now - this.lastTapTs <= DOUBLE_TAP_WINDOW_MS) {
      this.dragLock = true;
      this.sink.setDragActive(true);
      this.opts.onMouseBtn(1, true);
      vibrateTick(8);
      return;
    }
    this.holdTimer = setTimeout(() => {
      if (this.pointers.size === 1 && !this.movedExceedTap) {
        this.dragLock = true;
        this.sink.setDragActive(true);
        this.opts.onMouseBtn(1, true);
        vibrateTick(10);
      }
    }, DRAG_HOLD_MS);
  }

  private beginDirectSingle(pointerId: number, clientX: number, clientY: number, rect: DOMRect): void {
    const initialPt = this.opts.projectPoint ? this.opts.projectPoint(clientX, clientY, rect) : { x: 0.5, y: 0.5 };
    if (this.opts.projectPoint) this.opts.onMouseAbs(initialPt.x, initialPt.y);

    this.loupeTimer = setTimeout(() => {
      const cur = this.pointers.get(pointerId);
      if (this.pointers.size === 1 && cur) {
        this.loupeEngaged = true;
        const pt = this.opts.projectPoint ? this.opts.projectPoint(cur.lastX, cur.lastY, rect) : initialPt;
        this.sink.setLoupePoint({ clientX: cur.lastX, clientY: cur.lastY, normX: pt.x, normY: pt.y });
      }
    }, DIRECT_LOUPE_MS);

    this.holdTimer = setTimeout(() => {
      if (this.pointers.size === 1 && !this.movedExceedTap) {
        this.movedExceedTap = true;
        this.opts.onMouseBtn(3, true);
        this.opts.onMouseBtn(3, false);
        vibrateTick(12);
        this.emitRipple(clientX - rect.left, clientY - rect.top);
      }
    }, DIRECT_RCLICK_HOLD_MS);
  }

  private beginMultiFinger(count: number): void {
    this.clearTimers();
    this.clearLoupe();
    if (this.dragLock) {
      this.dragLock = false;
      this.sink.setDragActive(false);
      this.opts.onMouseBtn(1, false);
    }
    const pts = Array.from(this.pointers.values());
    if (count === 2) {
      const [a, b] = pts;
      const dist = Math.hypot(b!.lastX - a!.lastX, b!.lastY - a!.lastY);
      this.twoFingerStartDist = dist;
      this.twoFingerLastDist = dist;
      this.twoFingerLastMid = { x: (a!.lastX + b!.lastX) / 2, y: (a!.lastY + b!.lastY) / 2 };
      this.pinchEngaged = false;
    } else if (count === 3) {
      this.threeFingerStartMid = {
        x: (pts[0]!.lastX + pts[1]!.lastX + pts[2]!.lastX) / 3,
        y: (pts[0]!.lastY + pts[1]!.lastY + pts[2]!.lastY) / 3,
      };
      this.threeFingerHandled = false;
    }
  }

  private moveSingle(clientX: number, clientY: number, dx: number, dy: number, dt: number, rect: DOMRect): void {
    if (this.opts.inputMode === "trackpad") {
      const gain = computeTrackpadGain(Math.hypot(dx, dy) / dt, this.opts.sensitivity);
      this.pendingDx += dx * gain;
      this.pendingDy += dy * gain;
      this.scheduleFlush();
    } else if (this.opts.projectPoint) {
      const pt = this.opts.projectPoint(clientX, clientY, rect);
      if (!this.dragLock && this.movedExceedTap) {
        this.dragLock = true;
        this.opts.onMouseBtn(1, true);
      }
      this.opts.onMouseAbs(pt.x, pt.y);
      if (this.loupeEngaged) {
        this.sink.setLoupePoint({ clientX, clientY, normX: pt.x, normY: pt.y });
      }
    }
  }

  private moveTwoFinger(): void {
    const [a, b] = Array.from(this.pointers.values());
    const dist = Math.hypot(b!.lastX - a!.lastX, b!.lastY - a!.lastY);
    const mid = { x: (a!.lastX + b!.lastX) / 2, y: (a!.lastY + b!.lastY) / 2 };
    const lastMid = this.twoFingerLastMid ?? mid;
    const panDx = mid.x - lastMid.x;
    const panDy = mid.y - lastMid.y;

    if (!this.pinchEngaged && Math.abs(dist - this.twoFingerStartDist) > PINCH_DEADZONE_PX) {
      this.pinchEngaged = true;
    }
    if (this.pinchEngaged && this.opts.onPinchZoomPan && this.twoFingerLastDist > 1) {
      this.opts.onPinchZoomPan(dist / this.twoFingerLastDist, panDx, panDy);
    } else if (this.opts.inputMode === "direct" && this.opts.zoom > 1.02 && this.opts.onPinchZoomPan) {
      this.opts.onPinchZoomPan(1, panDx, panDy);
    } else {
      const dir = (this.opts.naturalScroll ?? true) ? -1 : 1;
      this.pendingWheelX += panDx * dir * 1.4;
      this.pendingWheelY += panDy * dir * 1.8;
      this.scheduleFlush();
    }
    this.twoFingerLastDist = dist;
    this.twoFingerLastMid = mid;
  }

  private moveThreeFinger(): void {
    if (this.threeFingerHandled || !this.threeFingerStartMid) return;
    const pts = Array.from(this.pointers.values());
    const sdx = (pts[0]!.lastX + pts[1]!.lastX + pts[2]!.lastX) / 3 - this.threeFingerStartMid.x;
    const sdy = (pts[0]!.lastY + pts[1]!.lastY + pts[2]!.lastY) / 3 - this.threeFingerStartMid.y;
    if (Math.abs(sdx) > THREE_FINGER_SWIPE_PX && Math.abs(sdx) > Math.abs(sdy) * 1.3) {
      this.threeFingerHandled = true;
      this.opts.onCycleRegion?.(sdx > 0 ? -1 : 1);
      vibrateTick(8);
    } else if (Math.abs(sdy) > THREE_FINGER_SWIPE_PX && Math.abs(sdy) > Math.abs(sdx) * 1.3) {
      this.threeFingerHandled = true;
      this.opts.onToggleFloatingBar?.();
      vibrateTick(8);
    }
  }

  private scheduleFlush(): void {
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      if (this.pendingDx !== 0 || this.pendingDy !== 0) {
        const dx = this.pendingDx;
        const dy = this.pendingDy;
        this.pendingDx = 0;
        this.pendingDy = 0;
        this.opts.onMouseRel(dx, dy);
      }
      if (this.pendingWheelX !== 0 || this.pendingWheelY !== 0) {
        const wx = this.pendingWheelX;
        const wy = this.pendingWheelY;
        this.pendingWheelX = 0;
        this.pendingWheelY = 0;
        this.opts.onWheel(wx, wy);
      }
    });
  }

  private clearTimers(): void {
    if (this.holdTimer) { clearTimeout(this.holdTimer); this.holdTimer = null; }
    if (this.loupeTimer) { clearTimeout(this.loupeTimer); this.loupeTimer = null; }
  }

  private clearLoupe(): void {
    if (this.loupeTimer) { clearTimeout(this.loupeTimer); this.loupeTimer = null; }
    if (this.loupeEngaged) {
      this.loupeEngaged = false;
      this.sink.setLoupePoint(null);
    }
  }

  private emitRipple(x: number, y: number): void {
    const id = ++this.rippleId;
    this.sink.setTapRipple({ id, x, y });
    setTimeout(() => this.sink.setTapRipple((prev) => (prev?.id === id ? null : prev)), 200);
  }
}
