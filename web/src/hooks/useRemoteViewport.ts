import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RemoteDisplayInfo } from "../lib/remote/remote-webrtc-client";
import {
  clampViewportTransform,
  computePresetTransform,
  computeViewportMetrics,
  computeVirtualDisplayTarget,
  MAX_VIEWPORT_ZOOM,
  MIN_VIEWPORT_ZOOM,
  type MinimapRect,
  type RemoteRegionPreset,
  type ViewportTransform,
} from "./remote-viewport-math";

export { computeVirtualDisplayTarget };
export type { MinimapRect, RemoteRegionPreset, ViewportTransform };

export interface UseRemoteViewportOptions {
  active: boolean;
  displayInfo: RemoteDisplayInfo;
  containerWidth: number;
  containerHeight: number;
  keyboardOpen?: boolean;
  virtualDisplayEnabled: boolean;
  autoFollowCursor: boolean;
  onSendResize: (req: {
    width: number;
    height: number;
    dpr: number;
    refreshHz: number;
    mode: "virtual-fit" | "native";
  }) => void;
}

const RESIZE_DEBOUNCE_MS = 400;

export function useRemoteViewport({
  active,
  displayInfo,
  containerWidth,
  containerHeight,
  keyboardOpen = false,
  virtualDisplayEnabled,
  autoFollowCursor,
  onSendResize,
}: UseRemoteViewportOptions) {
  const isUltrawide = displayInfo.width / Math.max(1, displayInfo.height) >= 2.15;
  const [regionPreset, setRegionPreset] = useState<RemoteRegionPreset>("full");
  const [transform, setTransform] = useState<ViewportTransform>({
    zoom: 1,
    centerX: 0.5,
    centerY: 0.5,
  });
  const [adjustingDisplay, setAdjustingDisplay] = useState(false);
  const [activeMonitorId, setActiveMonitorId] = useState<number>(0);
  const [minimapVisible, setMinimapVisible] = useState(false);

  const minimapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const adjustingClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const initializedUltrawideRef = useRef(false);
  const lastResizeSigRef = useRef("");
  const wasVirtualEnabledRef = useRef(virtualDisplayEnabled);

  useEffect(() => {
    if (displayInfo.monitors.length > 0 && activeMonitorId >= displayInfo.monitors.length) {
      setActiveMonitorId(0);
    }
  }, [activeMonitorId, displayInfo.monitors.length]);

  const flashMinimap = useCallback(() => {
    setMinimapVisible(true);
    if (minimapTimerRef.current) clearTimeout(minimapTimerRef.current);
    minimapTimerRef.current = setTimeout(() => setMinimapVisible(false), 1600);
  }, []);

  const applyRegionPreset = useCallback(
    (preset: RemoteRegionPreset, cursorHint?: { x: number; y: number }) => {
      setRegionPreset(preset);
      setTransform(
        computePresetTransform(
          preset,
          displayInfo.width,
          displayInfo.height,
          containerWidth,
          containerHeight,
          cursorHint
        )
      );
      if (preset !== "full") flashMinimap();
    },
    [containerHeight, containerWidth, displayInfo.height, displayInfo.width, flashMinimap]
  );

  useEffect(() => {
    if (!active) {
      initializedUltrawideRef.current = false;
      return;
    }
    if (
      isUltrawide &&
      !displayInfo.isVirtual &&
      !virtualDisplayEnabled &&
      containerHeight > containerWidth &&
      !initializedUltrawideRef.current
    ) {
      initializedUltrawideRef.current = true;
      applyRegionPreset("left-50");
    }
  }, [active, applyRegionPreset, containerHeight, containerWidth, displayInfo.isVirtual, isUltrawide, virtualDisplayEnabled]);

  useEffect(() => {
    if (!active || containerWidth <= 0 || containerHeight <= 0) return;
    setTransform((prev) =>
      clampViewportTransform(prev, displayInfo.width, displayInfo.height, containerWidth, containerHeight)
    );
  }, [active, containerHeight, containerWidth, displayInfo.height, displayInfo.width]);

  useEffect(() => {
    const turnedOffVirtual = wasVirtualEnabledRef.current && !virtualDisplayEnabled;
    wasVirtualEnabledRef.current = virtualDisplayEnabled;
    if (!active || keyboardOpen || containerWidth < 200 || containerHeight < 200) {
      setAdjustingDisplay(false);
      return;
    }
    if (!virtualDisplayEnabled && !turnedOffVirtual) return;
    const mode: "virtual-fit" | "native" = virtualDisplayEnabled ? "virtual-fit" : "native";
    const target = computeVirtualDisplayTarget(containerWidth, containerHeight);
    const sig = `${mode}:${target.width}x${target.height}@${target.dpr}`;
    if (sig === lastResizeSigRef.current) return;

    if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
    if (adjustingClearTimerRef.current) {
      clearTimeout(adjustingClearTimerRef.current);
      adjustingClearTimerRef.current = null;
    }
    setAdjustingDisplay(true);
    resizeTimerRef.current = setTimeout(() => {
      resizeTimerRef.current = null;
      lastResizeSigRef.current = sig;
      onSendResize({ ...target, mode });
      adjustingClearTimerRef.current = setTimeout(() => {
        adjustingClearTimerRef.current = null;
        setAdjustingDisplay(false);
      }, 320);
    }, RESIZE_DEBOUNCE_MS);

    return () => {
      if (resizeTimerRef.current) {
        clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
      if (adjustingClearTimerRef.current) {
        clearTimeout(adjustingClearTimerRef.current);
        adjustingClearTimerRef.current = null;
      }
      setAdjustingDisplay(false);
    };
  }, [active, containerHeight, containerWidth, keyboardOpen, onSendResize, virtualDisplayEnabled]);

  useEffect(() => {
    return () => {
      if (minimapTimerRef.current) clearTimeout(minimapTimerRef.current);
      if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
      if (adjustingClearTimerRef.current) clearTimeout(adjustingClearTimerRef.current);
    };
  }, []);

  const cycleUltrawideRegion = useCallback(
    (direction: -1 | 1) => {
      const order: RemoteRegionPreset[] = isUltrawide
        ? ["left-50", "center", "right-50", "full"]
        : ["full", "one-to-one"];
      const idx = order.indexOf(regionPreset);
      applyRegionPreset(order[(idx + direction + order.length) % order.length]!);
    },
    [applyRegionPreset, isUltrawide, regionPreset]
  );

  const applyPinchAndPan = useCallback(
    (scaleMultiplier: number, panDeltaCssX: number, panDeltaCssY: number) => {
      setTransform((prev) => {
        const dispW = Math.max(1, displayInfo.width);
        const dispH = Math.max(1, displayInfo.height);
        const viewW = Math.max(1, containerWidth);
        const viewH = Math.max(1, containerHeight);
        const fitScale = Math.min(viewW / dispW, viewH / dispH);
        const nextZoom = Math.max(MIN_VIEWPORT_ZOOM, Math.min(MAX_VIEWPORT_ZOOM, prev.zoom * scaleMultiplier));
        const renderedW = Math.max(1, dispW * fitScale * nextZoom);
        const renderedH = Math.max(1, dispH * fitScale * nextZoom);
        return clampViewportTransform(
          {
            zoom: nextZoom,
            centerX: prev.centerX - panDeltaCssX / renderedW,
            centerY: prev.centerY - panDeltaCssY / renderedH,
          },
          dispW,
          dispH,
          viewW,
          viewH
        );
      });
      flashMinimap();
    },
    [containerHeight, containerWidth, displayInfo.height, displayInfo.width, flashMinimap]
  );

  const followNormalizedCursor = useCallback(
    (cursorX: number, cursorY: number) => {
      if (!autoFollowCursor) return;
      setTransform((prev) => {
        if (prev.zoom <= 1.02) return prev;
        const dispW = Math.max(1, displayInfo.width);
        const dispH = Math.max(1, displayInfo.height);
        const viewW = Math.max(1, containerWidth);
        const viewH = Math.max(1, containerHeight);
        const fitScale = Math.min(viewW / dispW, viewH / dispH);
        const visW = Math.min(1, viewW / Math.max(1, dispW * fitScale * prev.zoom));
        const visH = Math.min(1, viewH / Math.max(1, dispH * fitScale * prev.zoom));
        const marginX = visW * 0.12;
        const marginY = visH * 0.12;
        let nextCx = prev.centerX;
        let nextCy = prev.centerY;
        if (cursorX < prev.centerX - visW / 2 + marginX) nextCx -= (prev.centerX - visW / 2 + marginX - cursorX) * 0.25;
        else if (cursorX > prev.centerX + visW / 2 - marginX) nextCx += (cursorX - (prev.centerX + visW / 2 - marginX)) * 0.25;
        if (cursorY < prev.centerY - visH / 2 + marginY) nextCy -= (prev.centerY - visH / 2 + marginY - cursorY) * 0.25;
        else if (cursorY > prev.centerY + visH / 2 - marginY) nextCy += (cursorY - (prev.centerY + visH / 2 - marginY)) * 0.25;
        if (nextCx === prev.centerX && nextCy === prev.centerY) return prev;
        return clampViewportTransform({ ...prev, centerX: nextCx, centerY: nextCy }, dispW, dispH, viewW, viewH);
      });
    },
    [autoFollowCursor, containerHeight, containerWidth, displayInfo.height, displayInfo.width]
  );

  const metrics = useMemo(
    () => computeViewportMetrics(displayInfo.width, displayInfo.height, containerWidth, containerHeight, transform),
    [containerHeight, containerWidth, displayInfo.height, displayInfo.width, transform]
  );

  const clientPointToNormalized = useCallback(
    (clientX: number, clientY: number, rect: DOMRect): { x: number; y: number } => {
      const localX = clientX - rect.left - rect.width / 2 - metrics.tx;
      const localY = clientY - rect.top - rect.height / 2 - metrics.ty;
      return {
        x: Math.max(0, Math.min(1, localX / Math.max(1, metrics.scaledW) + 0.5)),
        y: Math.max(0, Math.min(1, localY / Math.max(1, metrics.scaledH) + 0.5)),
      };
    },
    [metrics.scaledH, metrics.scaledW, metrics.tx, metrics.ty]
  );

  const cssSurfaceStyle = useMemo(
    () => ({
      width: `${metrics.baseW}px`,
      height: `${metrics.baseH}px`,
      transform: `translate3d(${metrics.tx}px, ${metrics.ty}px, 0) scale(${transform.zoom})`,
      transformOrigin: "center center",
    }),
    [metrics.baseH, metrics.baseW, metrics.tx, metrics.ty, transform.zoom]
  );

  return {
    isUltrawide,
    regionPreset,
    transform,
    adjustingDisplay,
    activeMonitorId,
    setActiveMonitorId,
    minimapVisible: minimapVisible && transform.zoom > 1.05,
    minimapRect: metrics.minimapRect,
    cssSurfaceStyle,
    applyRegionPreset,
    cycleUltrawideRegion,
    applyPinchAndPan,
    followNormalizedCursor,
    clientPointToNormalized,
  };
}
