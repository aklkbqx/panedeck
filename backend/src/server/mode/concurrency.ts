import type { AppContext } from "../context";

export interface ModeWakeGuard {
  acquire(seconds?: number): void;
  release(): void;
  isHeld(): boolean;
}

/** Per-AppContext, per-monitor Phase 1 async mutex chains preventing interleaved I2C writes. */
const phase1MutexChains = new WeakMap<AppContext["runtime"], Map<string, Promise<void>>>();
/** Per-AppContext, per-monitor active Phase 2 AbortControllers for clean timer cancellation. */
const phase2Controllers = new WeakMap<AppContext["runtime"], Map<string, AbortController>>();
/** Per-AppContext, per-monitor generation numbers so switching monitor B never aborts monitor A. */
const monitorGenerations = new WeakMap<AppContext["runtime"], Map<string, number>>();

function getMutexMap(runtime: AppContext["runtime"]): Map<string, Promise<void>> {
  let map = phase1MutexChains.get(runtime);
  if (!map) {
    map = new Map();
    phase1MutexChains.set(runtime, map);
  }
  return map;
}

function getPhase2Map(runtime: AppContext["runtime"]): Map<string, AbortController> {
  let map = phase2Controllers.get(runtime);
  if (!map) {
    map = new Map();
    phase2Controllers.set(runtime, map);
  }
  return map;
}

function getGenerationMap(runtime: AppContext["runtime"]): Map<string, number> {
  let map = monitorGenerations.get(runtime);
  if (!map) {
    map = new Map();
    monitorGenerations.set(runtime, map);
  }
  return map;
}

export function monitorKeyFor(serviceIndex?: number): string {
  return typeof serviceIndex === "number" && serviceIndex > 0 ? `svc:${serviceIndex}` : "svc:0";
}

/** Allocates a monotonically increasing generation ID scoped to `monitorKey` (while bumping global transitionGen). */
export function nextMonitorGen(runtime: AppContext["runtime"], monitorKey: string): number {
  const gen = ++runtime.transitionGen;
  getGenerationMap(runtime).set(monitorKey, gen);
  return gen;
}

/** Returns true when a newer mode transition has superseded `gen` on the same monitor. */
export function isMonitorGenStale(runtime: AppContext["runtime"], monitorKey: string, gen: number): boolean {
  return getGenerationMap(runtime).get(monitorKey) !== gen;
}

/** Acquires the per-monitor Phase 1 mutex so concurrent mode/control operations never interleave DDC writes. */
export async function acquirePhase1Lock(
  runtime: AppContext["runtime"],
  monitorKey: string
): Promise<() => void> {
  const map = getMutexMap(runtime);
  const previous = map.get(monitorKey) ?? Promise.resolve();
  let releaseFn!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseFn = resolve;
  });
  const tail = previous.then(() => current);
  map.set(monitorKey, tail);

  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseFn();
    if (map.get(monitorKey) === tail) {
      map.delete(monitorKey);
    }
  };
}

/** Runs an exclusive hardware operation under the per-monitor Phase 1 lock. */
export async function withPhase1Lock<T>(
  runtime: AppContext["runtime"],
  monitorKey: string,
  fn: () => Promise<T>
): Promise<T> {
  const release = await acquirePhase1Lock(runtime, monitorKey);
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Aborts any active Phase 2 background sync timers for the given monitor. */
export function cancelPhase2(runtime: AppContext["runtime"], monitorKey: string): void {
  const map = getPhase2Map(runtime);
  const existing = map.get(monitorKey);
  if (existing) {
    existing.abort("superseded");
    map.delete(monitorKey);
  }
}

/** Registers a fresh AbortController for a new Phase 2 sync, cancelling any prior one first. */
export function registerPhase2Controller(
  runtime: AppContext["runtime"],
  monitorKey: string
): AbortController {
  cancelPhase2(runtime, monitorKey);
  const ctrl = new AbortController();
  getPhase2Map(runtime).set(monitorKey, ctrl);
  return ctrl;
}

/** Removes a finished Phase 2 controller if it is still the registered one for this monitor. */
export function clearPhase2Controller(
  runtime: AppContext["runtime"],
  monitorKey: string,
  ctrl: AbortController
): void {
  const map = getPhase2Map(runtime);
  if (map.get(monitorKey) === ctrl) {
    map.delete(monitorKey);
  }
}

/** Creates an idempotent wake-assertion guard so releaseWake() is guaranteed on every exit path. */
export function createWakeGuard(holdWake: (seconds?: number) => () => void): ModeWakeGuard {
  let releaseFn: (() => void) | null = null;
  return {
    acquire(seconds = 14) {
      if (!releaseFn) releaseFn = holdWake(seconds);
    },
    release() {
      if (!releaseFn) return;
      const fn = releaseFn;
      releaseFn = null;
      fn();
    },
    isHeld() {
      return releaseFn !== null;
    },
  };
}

/** Sleeps for `ms`, resolving immediately with `false` and clearing real timers if `signal` aborts. */
export async function waitCancelable(
  ctx: AppContext,
  ms: number,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) return false;
  if (ms <= 0) return !signal?.aborted;

  if (ctx.deps.sleepMs) {
    if (!signal) {
      await ctx.waitMs(ms);
      return true;
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        resolve(false);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void ctx
        .waitMs(ms)
        .then(() => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(!signal.aborted);
        })
        .catch(() => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(false);
        });
    });
  }

  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(!signal?.aborted);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
