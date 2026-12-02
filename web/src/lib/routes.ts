import { useCallback, useEffect, useState } from "react";

export type AppRoute = "login" | "console";

export interface RouteLocationLike {
  pathname: string;
  search: string;
  hash: string;
}

const PAIR_HASH_RE = /^#pair=[A-Za-z0-9-]+$/;

export function hasPairHash(hash: string): boolean {
  return PAIR_HASH_RE.test(hash);
}

export function normalizeBasePath(rawBase = "/"): string {
  const trimmed = rawBase.trim() || "/";
  const withLead = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLead.endsWith("/") ? withLead : `${withLead}/`;
}

export function getRuntimeBasePath(): string {
  const envBase =
    typeof import.meta !== "undefined"
      ? (import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL
      : undefined;
  return normalizeBasePath(envBase ?? "/");
}

export function resolveAppRoute(pathname: string, basePath = "/"): AppRoute {
  const base = normalizeBasePath(basePath);
  const rel = pathname.startsWith(base)
    ? pathname.slice(base.length)
    : pathname.replace(/^\/+/, "");
  const clean = rel.replace(/\/+$/, "");
  return clean === "login" ? "login" : "console";
}

export function buildAppPath(route: AppRoute, basePath = "/"): string {
  const base = normalizeBasePath(basePath);
  return route === "login" ? `${base}login` : base;
}

/**
 * Computes the canonical URL to `history.replaceState` to when reconciling
 * auth state with the current browser location, or `null` if no change is needed.
 */
export function buildRedirectUrl(
  target: AppRoute,
  current: RouteLocationLike,
  basePath = "/"
): string | null {
  const currentRoute = resolveAppRoute(current.pathname, basePath);
  if (target === "login") {
    const loginPath = buildAppPath("login", basePath);
    const preservedHash = hasPairHash(current.hash) ? current.hash : "";
    const desired = `${loginPath}${current.search}${preservedHash}`;
    const existing = `${current.pathname}${current.search}${current.hash}`;
    return existing === desired ? null : desired;
  }

  if (currentRoute === "login") {
    const consolePath = buildAppPath("console", basePath);
    return `${consolePath}${current.search}`;
  }
  return null;
}

export function useAppRoute() {
  const basePath = getRuntimeBasePath();
  const [route, setRoute] = useState<AppRoute>(() => {
    if (typeof window === "undefined") return "console";
    return resolveAppRoute(window.location.pathname, basePath);
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => {
      setRoute(resolveAppRoute(window.location.pathname, basePath));
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [basePath]);

  const syncRoute = useCallback(
    (target: AppRoute) => {
      if (typeof window === "undefined") return;
      const nextUrl = buildRedirectUrl(target, window.location, basePath);
      if (nextUrl !== null) {
        window.history.replaceState(null, "", nextUrl);
      }
      setRoute(target);
    },
    [basePath]
  );

  const initialPairHash =
    typeof window !== "undefined" && hasPairHash(window.location.hash);

  return { route, initialPairHash, syncRoute };
}
