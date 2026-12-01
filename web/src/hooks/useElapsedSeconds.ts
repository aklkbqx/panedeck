import { useEffect, useState } from "react";

/**
 * Leaf-only 100ms elapsed timer hook.
 * Subscribe ONLY inside small transition-strip leaf components so ticking
 * hardware operations never re-render the shell, sidebar, or monitor canvas.
 */
export function useElapsedSeconds(startedAt: number | null, intervalMs = 100): number {
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    if (startedAt === null) {
      setElapsedSec(0);
      return;
    }
    const tick = () => {
      setElapsedSec(Math.max(0, (Date.now() - startedAt) / 1000));
    };
    tick();
    const id = setInterval(tick, intervalMs);
    return () => clearInterval(id);
  }, [startedAt, intervalMs]);

  return elapsedSec;
}
