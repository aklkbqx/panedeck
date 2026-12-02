import { useEffect, type RefObject } from "react";

/**
 * Prevents iOS Safari edge-swipe-back / forward navigation when dragging near the
 * left/right screen edges (`< edgePx` or `> innerWidth - edgePx`) inside a fullscreen
 * remote desktop stage or wireless touchpad surface.
 *
 * Scoped strictly to `ref.current` (never attached to `window`).
 */
export function useIosEdgeSwipeShield(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  edgePx = 18
): void {
  useEffect(() => {
    const el = ref.current;
    if (!active || !el || typeof window === "undefined") return;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (!touch) return;
      const x = touch.clientX;
      if (x < edgePx || x > window.innerWidth - edgePx) {
        e.preventDefault();
      }
    };

    el.addEventListener("touchstart", onTouchStart, { passive: false });
    return () => {
      el.removeEventListener("touchstart", onTouchStart);
    };
  }, [active, edgePx, ref]);
}
