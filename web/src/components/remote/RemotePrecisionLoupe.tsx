import { useEffect, useRef } from "react";
import type { LoupePoint } from "../../hooks/useRemoteGestures";

interface RemotePrecisionLoupeProps {
  enabled: boolean;
  point: LoupePoint | null;
  sourceEl: HTMLVideoElement | HTMLCanvasElement | null;
  wssMode?: boolean;
  onRequestWssSample?: (normX: number, normY: number, zoom: number) => void;
  registerWssBitmapHandler?: (fn: ((bitmap: ImageBitmap) => void) | null) => void;
  containerRect: DOMRect | null;
}

const LOUPE_SIZE_PX = 96;
const LOUPE_ZOOM = 2.2;
const LOUPE_OFFSET_PX = 72;

function getSourceDimensions(el: HTMLVideoElement | HTMLCanvasElement): { w: number; h: number } {
  if (el instanceof HTMLVideoElement) {
    return { w: el.videoWidth || 0, h: el.videoHeight || 0 };
  }
  return { w: el.width || 0, h: el.height || 0 };
}

/**
 * 96x96px circular 2.2x magnifying loupe for Direct-Touch precision targeting on desktop widgets.
 * Samples the active `<video>` or `<canvas>` surface in rAF with a subtle `--signal` crosshair.
 */
export function RemotePrecisionLoupe({
  enabled,
  point,
  sourceEl,
  wssMode = false,
  onRequestWssSample,
  registerWssBitmapHandler,
  containerRect,
}: RemotePrecisionLoupeProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pointRef = useRef<LoupePoint | null>(point);
  const wssBitmapRef = useRef<ImageBitmap | null>(null);

  useEffect(() => {
    pointRef.current = point;
  }, [point]);

  const active = Boolean(enabled && point);

  useEffect(() => {
    if (!active || !wssMode || !registerWssBitmapHandler) return;
    registerWssBitmapHandler((bitmap) => {
      wssBitmapRef.current?.close();
      wssBitmapRef.current = bitmap;
    });
    return () => {
      registerWssBitmapHandler(null);
      wssBitmapRef.current?.close();
      wssBitmapRef.current = null;
    };
  }, [active, registerWssBitmapHandler, wssMode]);

  useEffect(() => {
    if (!active) return;
    let rafId: number | null = null;

    const draw = () => {
      const cvs = canvasRef.current;
      const cur = pointRef.current;
      if (cvs && cur) {
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const pxSize = Math.round(LOUPE_SIZE_PX * dpr);
        if (cvs.width !== pxSize || cvs.height !== pxSize) {
          cvs.width = pxSize;
          cvs.height = pxSize;
        }
        const ctx = cvs.getContext("2d");
        if (ctx) {
          ctx.save();
          ctx.clearRect(0, 0, pxSize, pxSize);
          ctx.fillStyle = "#0b0d12";
          ctx.fillRect(0, 0, pxSize, pxSize);

          if (wssMode) {
            onRequestWssSample?.(cur.normX, cur.normY, LOUPE_ZOOM);
            const bmp = wssBitmapRef.current;
            if (bmp) {
              try {
                ctx.drawImage(bmp, 0, 0, pxSize, pxSize);
              } catch {
                // ignore closed bitmap during teardown
              }
            }
          } else if (sourceEl) {
            const { w, h } = getSourceDimensions(sourceEl);
            if (w > 0 && h > 0) {
              const sampleSpan = Math.max(24, Math.min(w, h) / (LOUPE_ZOOM * 3.2));
              const cx = cur.normX * w;
              const cy = cur.normY * h;
              const sx = Math.max(0, Math.min(w - sampleSpan, cx - sampleSpan / 2));
              const sy = Math.max(0, Math.min(h - sampleSpan, cy - sampleSpan / 2));
              try {
                ctx.drawImage(sourceEl, sx, sy, sampleSpan, sampleSpan, 0, 0, pxSize, pxSize);
              } catch (err) {
                void err;
              }
            }
          }

          // Crosshair reticle & subtle anodized rim rendered on canvas (zero banned CSS border/ring classes)
          const half = pxSize / 2;
          const arm = Math.round(8 * dpr);
          ctx.strokeStyle = "#caa278";
          ctx.lineWidth = Math.max(1.5, dpr);
          ctx.beginPath();
          ctx.moveTo(half - arm, half);
          ctx.lineTo(half + arm, half);
          ctx.moveTo(half, half - arm);
          ctx.lineTo(half, half + arm);
          ctx.stroke();

          ctx.strokeStyle = "rgba(202, 162, 120, 0.72)";
          ctx.lineWidth = Math.max(2, dpr * 1.5);
          ctx.beginPath();
          ctx.arc(half, half, half - dpr, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }
      }
      rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [active, onRequestWssSample, sourceEl, wssMode]);

  if (!active || !point) return null;

  const localX = containerRect ? point.clientX - containerRect.left : point.clientX;
  const localY = containerRect ? point.clientY - containerRect.top : point.clientY;
  const flipBelow = point.clientY < 110;
  const clampedX = Math.max(
    LOUPE_SIZE_PX / 2 + 8,
    Math.min((containerRect?.width ?? window.innerWidth) - LOUPE_SIZE_PX / 2 - 8, localX)
  );
  const topPx = flipBelow ? localY + LOUPE_OFFSET_PX : localY - LOUPE_OFFSET_PX;

  return (
    <div
      aria-hidden="true"
      style={{
        left: `${clampedX}px`,
        top: `${topPx}px`,
        width: `${LOUPE_SIZE_PX}px`,
        height: `${LOUPE_SIZE_PX}px`,
      }}
      className="pointer-events-none absolute z-40 -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-full bg-bay shadow-(--popover-shadow)"
    >
      <canvas ref={canvasRef} className="h-full w-full" />
    </div>
  );
}
