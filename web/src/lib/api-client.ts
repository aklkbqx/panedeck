import { treaty } from "@elysiajs/eden";
import type { App } from "../../../backend/src/app";
import { demoFetch, isBrowserDemoMode } from "./demo-transport";

let cachedCsrfToken = "";
let stepUpRequester: (() => Promise<boolean>) | null = null;

export function setStepUpRequester(fn: (() => Promise<boolean>) | null) {
  stepUpRequester = fn;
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

export const activeFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
  isBrowserDemoMode() ? demoFetch(input, init) : fetch(input, init)) as typeof fetch;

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

export async function deckFetch<T>(
  path: string,
  init: { method?: string; body?: unknown; skipStepUpRetry?: boolean } = {}
): Promise<{ status: number; data: T }> {
  const method = init.method ?? "GET";
  const headers: Record<string, string> = {};
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
    const csrf = readCsrfToken();
    if (csrf) headers["X-PaneDeck-CSRF"] = csrf;
  }

  const doCall = async (): Promise<{ status: number; data: T }> => {
    try {
      const res = await activeFetch(`${origin}${path}`, {
        method,
        credentials: "same-origin",
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
      const text = await res.text();
      let parsed: unknown = {};
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { ok: false, error: text || "invalid_response" };
      }
      return { status: res.status, data: parsed as T };
    } catch {
      return { status: 0, data: { ok: false, error: "network_error" } as T };
    }
  };

  const first = await doCall();
  const maybeErr = first.data as { code?: string; error?: string } | null;
  if (
    first.status === 403 &&
    maybeErr?.code === "STEP_UP_REQUIRED" &&
    !init.skipStepUpRetry &&
    stepUpRequester
  ) {
    const verified = await stepUpRequester();
    if (verified) {
      const csrf = readCsrfToken();
      if (csrf && !["GET", "HEAD", "OPTIONS"].includes(method)) {
        headers["X-PaneDeck-CSRF"] = csrf;
      }
      return doCall();
    }
  }
  return first;
}
