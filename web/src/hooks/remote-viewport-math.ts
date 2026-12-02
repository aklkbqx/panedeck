export type RemoteRegionPreset = "left-50" | "right-50" | "center" | "full" | "one-to-one";

export interface ViewportTransform {
  /** Uniform zoom scale relative to fit-contain baseline (`1.0 .. 4.0`). */
  zoom: number;
  /** Normalized pan center in source-display space (`0 .. 1`). */
  centerX: number;
  centerY: number;
}

export interface MinimapRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const MIN_VIEWPORT_ZOOM = 1.0;
export const MAX_VIEWPORT_ZOOM = 4.0;

function roundMult8(n: number): number {
  return Math.max(640, Math.min(2560, Math.round(n / 8) * 8));
}

/**
 * Computes ergonomic mobile Virtual Display resolution rounded to multiples of 8
 * so Windows SudoVDA / hardware encoders deliver legible text at 150–200% scale.
 */
export function computeVirtualDisplayTarget(cssW: number, cssH: number): {
  width: number;
  height: number;
  dpr: number;
  refreshHz: number;
} {
  const safeW = Math.max(320, cssW);
  const safeH = Math.max(320, cssH);
  const isPortrait = safeH > safeW;
  const aspect = safeW / safeH;
  const targetShort = 1080;
  const width = isPortrait ? roundMult8(targetShort) : roundMult8(targetShort * aspect);
  const height = isPortrait ? roundMult8(targetShort / aspect) : roundMult8(targetShort);
  const dpr = typeof window !== "undefined" ? Math.min(3, Math.max(1, window.devicePixelRatio || 2)) : 2;
  return { width, height, dpr, refreshHz: 60 };
}

export function clampViewportTransform(
  t: ViewportTransform,
  dispW: number,
  dispH: number,
  viewW: number,
  viewH: number
): ViewportTransform {
  const zoom = Math.max(MIN_VIEWPORT_ZOOM, Math.min(MAX_VIEWPORT_ZOOM, t.zoom));
  const fitScale = Math.min(viewW / Math.max(1, dispW), viewH / Math.max(1, dispH));
  const renderedW = dispW * fitScale * zoom;
  const renderedH = dispH * fitScale * zoom;

  const visFracX = Math.min(1, viewW / Math.max(1, renderedW));
  const visFracY = Math.min(1, viewH / Math.max(1, renderedH));

  return {
    zoom,
    centerX: visFracX >= 1 ? 0.5 : Math.max(visFracX / 2, Math.min(1 - visFracX / 2, t.centerX)),
    centerY: visFracY >= 1 ? 0.5 : Math.max(visFracY / 2, Math.min(1 - visFracY / 2, t.centerY)),
  };
}

export function computePresetTransform(
  preset: RemoteRegionPreset,
  dispW: number,
  dispH: number,
  viewW: number,
  viewH: number,
  cursorHint?: { x: number; y: number }
): ViewportTransform {
  const fitScale = Math.min(viewW / Math.max(1, dispW), viewH / Math.max(1, dispH));
  if (preset === "full") return { zoom: 1, centerX: 0.5, centerY: 0.5 };
  if (preset === "left-50" || preset === "right-50" || preset === "center") {
    const targetZoom = Math.max(1.5, Math.min(MAX_VIEWPORT_ZOOM, viewW / (dispW * 0.5 * fitScale)));
    const cx = preset === "left-50" ? 0.25 : preset === "right-50" ? 0.75 : 0.5;
    return clampViewportTransform({ zoom: targetZoom, centerX: cx, centerY: 0.5 }, dispW, dispH, viewW, viewH);
  }
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const oneToOneZoom = Math.max(1.2, Math.min(MAX_VIEWPORT_ZOOM, 1 / Math.max(0.15, fitScale * dpr)));
  return clampViewportTransform(
    { zoom: oneToOneZoom, centerX: cursorHint?.x ?? 0.5, centerY: cursorHint?.y ?? 0.5 },
    dispW,
    dispH,
    viewW,
    viewH
  );
}

export function computeViewportMetrics(
  dispW: number,
  dispH: number,
  viewW: number,
  viewH: number,
  transform: ViewportTransform
) {
  const safeDispW = Math.max(1, dispW);
  const safeDispH = Math.max(1, dispH);
  const safeViewW = Math.max(1, viewW);
  const safeViewH = Math.max(1, viewH);
  const fitScale = Math.min(safeViewW / safeDispW, safeViewH / safeDispH);
  const baseW = safeDispW * fitScale;
  const baseH = safeDispH * fitScale;
  const scaledW = baseW * transform.zoom;
  const scaledH = baseH * transform.zoom;
  const tx = (0.5 - transform.centerX) * scaledW;
  const ty = (0.5 - transform.centerY) * scaledH;

  const visW = Math.min(1, safeViewW / Math.max(1, scaledW));
  const visH = Math.min(1, safeViewH / Math.max(1, scaledH));
  const minimapRect: MinimapRect = {
    x: Math.max(0, Math.min(1 - visW, transform.centerX - visW / 2)),
    y: Math.max(0, Math.min(1 - visH, transform.centerY - visH / 2)),
    w: visW,
    h: visH,
  };
  return { baseW, baseH, scaledW, scaledH, tx, ty, minimapRect };
}
