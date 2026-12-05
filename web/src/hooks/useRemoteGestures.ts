import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { RemoteGestureEngine } from "./remote-gesture-engine";
import {
  computeTrackpadGain,
  type LoupePoint,
  type TapRipple,
  type UseRemoteGesturesOptions,
} from "./remote-gesture-utils";

export { computeTrackpadGain };
export type { LoupePoint, TapRipple, UseRemoteGesturesOptions };

/**
 * React binding over `RemoteGestureEngine`: velocity-adaptive trackpad acceleration,
 * Direct Touch + 2.2x precision loupe trigger, 2-finger pinch/scroll, and 3-finger shortcuts.
 */
export function useRemoteGestures(opts: UseRemoteGesturesOptions) {
  const [dragActive, setDragActive] = useState(false);
  const [tapRipple, setTapRipple] = useState<TapRipple | null>(null);
  const [loupePoint, setLoupePoint] = useState<LoupePoint | null>(null);

  const engineRef = useRef<RemoteGestureEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new RemoteGestureEngine(opts, {
      setDragActive,
      setTapRipple,
      setLoupePoint,
    });
  }

  useEffect(() => {
    engineRef.current?.updateOptions(opts);
  });

  useEffect(() => {
    return () => {
      engineRef.current?.dispose();
    };
  }, []);

  const handlers = useMemo(
    () => ({
      onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch (err) {
          void err;
        }
        engineRef.current?.pointerDown(
          e.pointerId,
          e.clientX,
          e.clientY,
          e.currentTarget.getBoundingClientRect()
        );
      },
      onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
        engineRef.current?.pointerMove(
          e.pointerId,
          e.clientX,
          e.clientY,
          e.currentTarget.getBoundingClientRect()
        );
      },
      onPointerUp: (e: ReactPointerEvent<HTMLElement>) => {
        engineRef.current?.pointerUp(e.pointerId, e.currentTarget.getBoundingClientRect());
      },
      onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => {
        engineRef.current?.pointerCancel(e.pointerId);
      },
      onLostPointerCapture: (e: ReactPointerEvent<HTMLElement>) => {
        engineRef.current?.pointerLostCapture(e.pointerId);
      },
    }),
    []
  );

  return { dragActive, tapRipple, loupePoint, handlers };
}
