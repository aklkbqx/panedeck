import { useCallback, useEffect, useRef, useState } from "react";
import type { WakeLockStatus } from "../state/remote-telemetry-store";

const RETRY_COOLDOWN_MS = 10_000;

export interface WakeLockHandle {
  locked: boolean;
  status: WakeLockStatus;
  requestOnGesture: () => void;
}

/**
 * Acquires Screen Wake Lock while a Remote or Touchpad session is live.
 * Re-acquires cleanly on `visibilitychange === "visible"` and on the next user gesture,
 * with a 10s cooldown after Low Power Mode / Battery Saver rejections (`NotAllowedError`)
 * so mobile devices never spin in a retry loop.
 */
export function useWakeLock(active: boolean): WakeLockHandle {
  const [locked, setLocked] = useState(false);
  const [status, setStatus] = useState<WakeLockStatus>("unsupported");
  const sentinelRef = useRef<WakeLockSentinel | null>(null);
  const lastBlockedAtRef = useRef(0);
  const activeRef = useRef(active);
  const acquireRef = useRef<((force?: boolean) => Promise<void>) | null>(null);

  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  useEffect(() => {
    if (!active || typeof navigator === "undefined" || !("wakeLock" in navigator)) {
      setLocked(false);
      setStatus("unsupported");
      return;
    }

    let cancelled = false;

    const acquire = async (ignoreCooldown = false) => {
      if (cancelled || !activeRef.current || document.visibilityState !== "visible") return;
      if (sentinelRef.current && !sentinelRef.current.released) return;
      if (!ignoreCooldown && Date.now() - lastBlockedAtRef.current < RETRY_COOLDOWN_MS) return;

      try {
        const sentinel = await navigator.wakeLock.request("screen");
        if (cancelled) {
          void sentinel.release().catch(() => undefined);
          return;
        }
        sentinelRef.current = sentinel;
        setLocked(true);
        setStatus("active");
        sentinel.addEventListener("release", () => {
          if (sentinelRef.current === sentinel) {
            sentinelRef.current = null;
            setLocked(false);
          }
        });
      } catch (err) {
        setLocked(false);
        const name = err instanceof DOMException ? err.name : "";
        if (name === "NotAllowedError" || name === "AbortError") {
          lastBlockedAtRef.current = Date.now();
          setStatus("battery_blocked");
        } else {
          setStatus("unsupported");
        }
      }
    };

    acquireRef.current = acquire;

    const onVisibility = () => {
      if (document.visibilityState === "visible" && !sentinelRef.current) {
        void acquire(false);
      }
    };

    void acquire(true);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      acquireRef.current = null;
      document.removeEventListener("visibilitychange", onVisibility);
      const current = sentinelRef.current;
      sentinelRef.current = null;
      setLocked(false);
      if (current && !current.released) {
        void current.release().catch(() => undefined);
      }
    };
  }, [active]);

  const requestOnGesture = useCallback(() => {
    if (!activeRef.current || sentinelRef.current) return;
    if (Date.now() - lastBlockedAtRef.current < RETRY_COOLDOWN_MS) return;
    void acquireRef.current?.(false);
  }, []);

  return { locked, status, requestOnGesture };
}
