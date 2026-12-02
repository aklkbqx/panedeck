import { treaty } from "@elysiajs/eden";
import type { App } from "../../../backend/src/app";
import { demoFetch, isBrowserDemoMode } from "./demo-transport";

export const DEFAULT_READ_TIMEOUT_MS = 15_000;
export const DEFAULT_HARDWARE_TIMEOUT_MS = 45_000;

const HARDWARE_PATH_PREFIXES = [
  "/api/mode/",
  "/api/usb-route",
  "/api/kvm/",
  "/api/audio/",
  "/api/workflow/",
  "/api/windows/wake",
  "/api/primary/wake",
  "/api/hosts/",
  "/api/remote/",
  "/api/display/",
  "/api/macro",
  "/api/scan",
  "/api/inspector/snapshot",
  "/api/vcp",
] as const;

export interface StepUpRequestMeta {
  reason?: string;
  targetLabel?: string;
}

let cachedCsrfToken = "";
let stepUpRequester: ((meta?: StepUpRequestMeta) => Promise<boolean>) | null = null;
let unauthorizedHandler: (() => void) | null = null;

export function setStepUpRequester(fn: ((meta?: StepUpRequestMeta) => Promise<boolean>) | null) {
  stepUpRequester = fn;
}

export function setUnauthorizedHandler(fn: (() => void) | null) {
  unauthorizedHandler = fn;
}

function shouldNotifyUnauthorized(path: string, skipHandler?: boolean): boolean {
  if (skipHandler) return false;
  return !/^\/api\/auth\/(?:status|login|local-unlock|pin\/login|passkey\/login|pair\/exchange|step-up\/)/.test(
    path
  );
}

export function resolveDefaultTimeoutMs(path: string, method: string): number {
  const upper = method.toUpperCase();
  if (upper === "GET" || upper === "HEAD" || upper === "OPTIONS") {
    return DEFAULT_READ_TIMEOUT_MS;
  }
  for (const prefix of HARDWARE_PATH_PREFIXES) {
    if (path.startsWith(prefix)) return DEFAULT_HARDWARE_TIMEOUT_MS;
  }
  return DEFAULT_READ_TIMEOUT_MS;
}

function createTimeoutController(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number
): {
  signal: AbortSignal | undefined;
  didTimeout: () => boolean;
  cleanup: () => void;
} {
  let timedOut = false;

  if (timeoutMs <= 0 || typeof AbortController === "undefined") {
    return { signal: callerSignal, didTimeout: () => false, cleanup: () => {} };
  }

  const timeoutController = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort(new DOMException("Request timed out", "TimeoutError"));
  }, timeoutMs);

  const cleanup = () => {
    clearTimeout(timer);
  };

  if (!callerSignal) {
    return {
      signal: timeoutController.signal,
      didTimeout: () => timedOut,
      cleanup,
    };
  }

  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
    return {
      signal: AbortSignal.any([callerSignal, timeoutController.signal]),
      didTimeout: () => timedOut && !callerSignal.aborted,
      cleanup,
    };
  }

  // Fallback for environments without AbortSignal.any
  const combined = new AbortController();
  const onCallerAbort = () => combined.abort(callerSignal.reason);
  const onTimeoutAbort = () => combined.abort(timeoutController.signal.reason);

  if (callerSignal.aborted) {
    combined.abort(callerSignal.reason);
  } else {
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    timeoutController.signal.addEventListener("abort", onTimeoutAbort, { once: true });
  }

  return {
    signal: combined.signal,
    didTimeout: () => timedOut && !callerSignal.aborted,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal.removeEventListener("abort", onCallerAbort);
      timeoutController.signal.removeEventListener("abort", onTimeoutAbort);
    },
  };
}

function findCookieValue(cookieStr: string, targetName: string): string | null {
  for (const part of cookieStr.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0 || part.slice(0, eq).trim() !== targetName) continue;
    try {
      const val = decodeURIComponent(part.slice(eq + 1).trim());
      if (val) return val;
    } catch {
      // ignore malformed cookie value
    }
  }
  return null;
}

export function readCsrfToken(): string {
  if (typeof document === "undefined") return cachedCsrfToken;
  for (const name of ["__Host-panedeck-csrf", "panedeck_dev_csrf"]) {
    const found = findCookieValue(document.cookie, name);
    if (found) {
      cachedCsrfToken = found;
      return found;
    }
  }
  return cachedCsrfToken;
}

export function setCsrfToken(token?: string) {
  if (token) cachedCsrfToken = token;
}

function extractRequestPath(input: RequestInfo | URL): string {
  const raw =
    typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
  try {
    return new URL(raw, "http://127.0.0.1:3190").pathname;
  } catch {
    return raw;
  }
}

export const activeFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  if (isBrowserDemoMode()) {
    if (init?.signal?.aborted) {
      return Promise.reject(
        init.signal.reason ?? new DOMException("The operation was aborted.", "AbortError")
      );
    }
    return demoFetch(input, init);
  }
  if (init?.signal || typeof AbortSignal === "undefined" || typeof AbortSignal.timeout !== "function") {
    return fetch(input, init);
  }
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  const timeoutMs = resolveDefaultTimeoutMs(extractRequestPath(input), method);
  return fetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}) as typeof fetch;

export const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3190";
export const client = treaty<App>(origin, {
  fetcher: activeFetch,
  fetch: {
    credentials: "same-origin",
  },
  headers: () => {
    const csrf = readCsrfToken();
    return csrf ? { "x-panedeck-csrf": csrf } : {};
  },
});

export interface DeckFetchInit {
  method?: string;
  body?: unknown;
  skipStepUpRetry?: boolean;
  skipUnauthorizedHandler?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface DeckFetchResult<T> {
  status: number;
  data: T;
  aborted?: boolean;
  timedOut?: boolean;
}

export async function deckFetch<T>(
  path: string,
  init: DeckFetchInit = {}
): Promise<DeckFetchResult<T>> {
  const method = init.method ?? "GET";
  const timeoutMs = init.timeoutMs ?? resolveDefaultTimeoutMs(path, method);
  const headers: Record<string, string> = {};
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (!["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())) {
    const csrf = readCsrfToken();
    if (csrf) headers["X-PaneDeck-CSRF"] = csrf;
  }

  const doCall = async (): Promise<DeckFetchResult<T>> => {
    if (init.signal?.aborted) {
      return { status: 0, data: { ok: false, error: "aborted" } as T, aborted: true };
    }
    const { signal, didTimeout, cleanup } = createTimeoutController(init.signal, timeoutMs);
    try {
      const res = await activeFetch(`${origin}${path}`, {
        method,
        credentials: "same-origin",
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal,
      });
      const text = await res.text();
      let parsed: unknown = {};
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { ok: false, error: text || "invalid_response" };
      }
      return { status: res.status, data: parsed as T };
    } catch (err) {
      if (init.signal?.aborted) {
        return { status: 0, data: { ok: false, error: "aborted" } as T, aborted: true };
      }
      const isTimeout =
        didTimeout() ||
        (err instanceof DOMException && err.name === "TimeoutError") ||
        (err instanceof Error && err.name === "TimeoutError");
      if (isTimeout) {
        return { status: 0, data: { ok: false, error: "timeout" } as T, timedOut: true };
      }
      return { status: 0, data: { ok: false, error: "network_error" } as T };
    } finally {
      cleanup();
    }
  };

  const first = await doCall();
  if (first.aborted) return first;

  const maybeErr = first.data as {
    code?: string;
    error?: string;
    reason?: string;
    targetLabel?: string;
  } | null;
  if (
    first.status === 403 &&
    maybeErr?.code === "STEP_UP_REQUIRED" &&
    !init.skipStepUpRetry &&
    stepUpRequester
  ) {
    const verified = await stepUpRequester({
      reason: typeof maybeErr?.reason === "string" ? maybeErr.reason : undefined,
      targetLabel: typeof maybeErr?.targetLabel === "string" ? maybeErr.targetLabel : undefined,
    });
    if (init.signal?.aborted) {
      return { status: 0, data: { ok: false, error: "aborted" } as T, aborted: true };
    }
    if (verified) {
      const csrf = readCsrfToken();
      if (csrf && !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())) {
        headers["X-PaneDeck-CSRF"] = csrf;
      }
      const retryRes = await doCall();
      if (retryRes.status === 401 && shouldNotifyUnauthorized(path, init.skipUnauthorizedHandler)) {
        unauthorizedHandler?.();
      }
      return retryRes;
    }
  }
  if (first.status === 401 && shouldNotifyUnauthorized(path, init.skipUnauthorizedHandler)) {
    unauthorizedHandler?.();
  }
  return first;
}
