import { useEffect, useState } from "react";

export interface VisualViewportInset {
  viewportWidth: number;
  viewportHeight: number;
  offsetTop: number;
  offsetLeft: number;
  keyboardInsetPx: number;
  keyboardOpen: boolean;
}

function readVisualViewport(): VisualViewportInset {
  if (typeof window === "undefined") {
    return {
      viewportWidth: 390,
      viewportHeight: 844,
      offsetTop: 0,
      offsetLeft: 0,
      keyboardInsetPx: 0,
      keyboardOpen: false,
    };
  }
  const vv = window.visualViewport;
  if (!vv) {
    return {
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      offsetTop: 0,
      offsetLeft: 0,
      keyboardInsetPx: 0,
      keyboardOpen: false,
    };
  }
  const keyboardInsetPx = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
  return {
    viewportWidth: Math.round(vv.width),
    viewportHeight: Math.round(vv.height),
    offsetTop: Math.round(vv.offsetTop),
    offsetLeft: Math.round(vv.offsetLeft),
    keyboardInsetPx,
    keyboardOpen: keyboardInsetPx > 110,
  };
}

/**
 * Tracks iOS Safari & Android Chrome `window.visualViewport` resize + scroll events
 * so `<RemoteStage />` and its Modifier/Combo accessory bar dock flush above the virtual keyboard.
 */
export function useVisualViewportInset(active: boolean): VisualViewportInset {
  const [inset, setInset] = useState<VisualViewportInset>(readVisualViewport);

  useEffect(() => {
    if (!active || typeof window === "undefined") return;
    const sync = () => setInset(readVisualViewport());
    sync();

    const vv = window.visualViewport;
    vv?.addEventListener("resize", sync);
    vv?.addEventListener("scroll", sync);
    window.addEventListener("resize", sync);
    window.addEventListener("orientationchange", sync);
    return () => {
      vv?.removeEventListener("resize", sync);
      vv?.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
      window.removeEventListener("orientationchange", sync);
    };
  }, [active]);

  return inset;
}
