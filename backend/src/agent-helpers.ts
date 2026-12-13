import type { CaptureHandle } from "./gateway/capture";

export interface AuthFailureLimiter {
  isLimited: (ip: string) => boolean;
  recordFailure: (ip: string) => boolean;
  clear: (ip: string) => void;
}

/** Tracks repeated failed bearer auth attempts per peer IP with a sliding time window. */
export function createAuthFailureLimiter(maxFails = 20, windowMs = 60_000): AuthFailureLimiter {
  const buckets = new Map<string, { windowStartMs: number; count: number }>();
  return {
    isLimited(ip: string): boolean {
      const b = buckets.get(ip);
      if (!b) return false;
      if (Date.now() - b.windowStartMs >= windowMs) {
        buckets.delete(ip);
        return false;
      }
      return b.count >= maxFails;
    },
    recordFailure(ip: string): boolean {
      const now = Date.now();
      let b = buckets.get(ip);
      if (!b || now - b.windowStartMs >= windowMs) {
        b = { windowStartMs: now, count: 0 };
        buckets.set(ip, b);
      }
      b.count += 1;
      if (buckets.size > 256) {
        for (const [k, v] of buckets) {
          if (now - v.windowStartMs >= windowMs) buckets.delete(k);
        }
      }
      return b.count >= maxFails;
    },
    clear(ip: string): void {
      buckets.delete(ip);
    },
  };
}

/** Wraps a screen capture stream so upstream cancel, EOF, or read failure releases the active capture handle. */
export function wrapCancelableCaptureStream(
  capture: CaptureHandle,
  onStop: () => void
): ReadableStream<Uint8Array> {
  const reader = capture.stream.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) {
          onStop();
          controller.close();
          return;
        }
        if (value && value.byteLength > 0) controller.enqueue(value);
      } catch (err) {
        onStop();
        controller.error(err);
      }
    },
    cancel() {
      onStop();
      return reader.cancel().catch(() => undefined);
    },
  });
}
