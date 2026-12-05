import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";

export type ConsoleView =
  | "console"
  | "remote"
  | "bridges"
  | "inspector"
  | "logs"
  | "security"
  | "settings";
export type MobileTab = "deck" | "picture" | "inspector" | "system";
export type DesktopView = "console" | "inspector";
export type SettingsTab = "workflow" | "modes" | "security" | "logs";
export type ConsoleTheme = "dark" | "light";

const SIDEBAR_STORAGE_KEY = "panedeck-sidebar-collapsed";

const ALLOWED_VIEWS: ReadonlySet<ConsoleView> = new Set([
  "console",
  "remote",
  "bridges",
  "inspector",
  "logs",
  "security",
  "settings",
]);

function readInitialViewFromUrl(): { view: ConsoleView; action: "touchpad" | null; dirty: boolean } {
  if (typeof window === "undefined") return { view: "console", action: null, dirty: false };
  try {
    const params = new URLSearchParams(window.location.search);
    const rawView = params.get("view");
    const rawAction = params.get("action");
    const view: ConsoleView =
      rawView && ALLOWED_VIEWS.has(rawView as ConsoleView) ? (rawView as ConsoleView) : "console";
    const action = view === "remote" && rawAction === "touchpad" ? "touchpad" : null;
    const expectedKeys =
      (view !== "console" ? 1 : 0) + (action ? 1 : 0);
    const actualKeys = Array.from(params.keys()).length;
    const dirty = actualKeys !== expectedKeys || (rawView !== null && view === "console");
    return { view, action, dirty };
  } catch {
    return { view: "console", action: null, dirty: false };
  }
}

function replaceNavUrl(view: ConsoleView, action?: "touchpad" | null): void {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    const nextParams = new URLSearchParams();
    if (view !== "console") nextParams.set("view", view);
    if (view === "remote" && action === "touchpad") nextParams.set("action", "touchpad");
    const demoParam = url.searchParams.get("demo");
    if (demoParam === "1") nextParams.set("demo", "1");
    const search = nextParams.toString();
    const target = `${url.pathname}${search ? `?${search}` : ""}${url.hash}`;
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (target !== current) {
      window.history.replaceState(null, "", target);
    }
  } catch {
    // ignore history errors in restricted frames
  }
}

function readStoredSidebarCollapsed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function readStoredTheme(): ConsoleTheme {
  if (typeof window === "undefined") return "dark";
  try {
    const saved = localStorage.getItem("panedeck-theme") ?? localStorage.getItem("display-theme");
    return saved === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

function useMediaMatches(query: string, ssrDefault: boolean): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia(query).matches : ssrDefault
  );
  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = (e: MediaQueryListEvent) => setMatches(e.matches);
    setMatches(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

function useConsoleThemeState() {
  const [theme, setTheme] = useState<ConsoleTheme>(readStoredTheme);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.classList.toggle("dark", theme === "dark");
    root.classList.toggle("light", theme === "light");
    try {
      localStorage.setItem("panedeck-theme", theme);
    } catch {
      // ignore storage errors in restricted contexts
    }
    const color = theme === "light" ? "#f5f4f0" : "#090a0c";
    const metas = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
    if (metas.length > 0) {
      metas.forEach((meta) => {
        meta.content = color;
      });
    } else {
      const meta = document.createElement("meta");
      meta.name = "theme-color";
      meta.content = color;
      document.head.appendChild(meta);
    }
  }, [theme]);

  const toggleTheme = useCallback(() => {
    const root = document.documentElement;
    root.classList.add("theme-switching");
    setTheme((prev) => (prev === "dark" ? "light" : "dark"));
    requestAnimationFrame(() => {
      requestAnimationFrame(() => root.classList.remove("theme-switching"));
    });
  }, []);

  return { theme, setTheme, toggleTheme };
}

export interface ConsoleNavContextValue {
  activeView: ConsoleView;
  setActiveView: (view: ConsoleView) => Promise<boolean>;
  registerLeaveGuard: (guard: ((nextView: ConsoleView) => Promise<boolean>) | null) => void;
  pendingRemoteAction: "touchpad" | null;
  consumePendingRemoteAction: () => void;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: Dispatch<SetStateAction<boolean>>;
  toggleSidebarCollapsed: () => void;
  mobileDrawerOpen: boolean;
  setMobileDrawerOpen: Dispatch<SetStateAction<boolean>>;
  setupOpen: boolean;
  setSetupOpen: Dispatch<SetStateAction<boolean>>;
  // Responsive breakpoints
  isTabletOrUp: boolean;
  isDesktop: boolean;
  isWideDesktop: boolean;
  // Theme
  theme: ConsoleTheme;
  setTheme: Dispatch<SetStateAction<ConsoleTheme>>;
  toggleTheme: () => void;
  // Wave 1 compatibility flags (also useful during view transitions)
  tab: MobileTab;
  setTab: Dispatch<SetStateAction<MobileTab>>;
  desktopView: DesktopView;
  setDesktopView: (view: DesktopView) => Promise<boolean>;
  settingsOpen: boolean;
  setSettingsOpen: Dispatch<SetStateAction<boolean>>;
  settingsTab: SettingsTab;
  setSettingsTab: Dispatch<SetStateAction<SettingsTab>>;
  openSettingsAt: (nextTab: SettingsTab) => void;
}

const ConsoleNavContext = createContext<ConsoleNavContextValue | null>(null);

export function ConsoleNavProvider({ children }: { children: ReactNode }) {
  const isTabletOrUp = useMediaMatches("(min-width: 768px)", true);
  const isDesktop = useMediaMatches("(min-width: 1024px)", true);
  const isWideDesktop = useMediaMatches("(min-width: 1280px)", true);
  const { theme, setTheme, toggleTheme } = useConsoleThemeState();

  const [initialUrl] = useState(readInitialViewFromUrl);
  const [activeView, setActiveViewState] = useState<ConsoleView>(initialUrl.view);
  const activeViewRef = useRef<ConsoleView>(activeView);
  activeViewRef.current = activeView;
  const leaveGuardRef = useRef<((nextView: ConsoleView) => Promise<boolean>) | null>(null);
  const inFlightGuardRef = useRef<Promise<boolean> | null>(null);
  const [pendingRemoteAction, setPendingRemoteAction] = useState<"touchpad" | null>(
    initialUrl.action
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readStoredSidebarCollapsed);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);

  // Wave 1 legacy navigation state
  const [tab, setTab] = useState<MobileTab>(initialUrl.view === "inspector" ? "inspector" : "deck");
  const [desktopView, setDesktopViewState] = useState<DesktopView>(
    initialUrl.view === "inspector" ? "inspector" : "console"
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("workflow");

  useEffect(() => {
    if (initialUrl.dirty) {
      replaceNavUrl(initialUrl.view, initialUrl.action);
    }
  }, [initialUrl]);

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_STORAGE_KEY, sidebarCollapsed ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }, [sidebarCollapsed]);

  const consumePendingRemoteAction = useCallback(() => {
    setPendingRemoteAction(null);
    replaceNavUrl("remote", null);
  }, []);

  const registerLeaveGuard = useCallback(
    (guard: ((nextView: ConsoleView) => Promise<boolean>) | null) => {
      leaveGuardRef.current = guard;
    },
    []
  );

  const runWithLeaveGuard = useCallback(
    (nextView: ConsoleView, apply: () => void): Promise<boolean> => {
      const guard = leaveGuardRef.current;
      if (!guard || nextView === activeViewRef.current) {
        apply();
        return Promise.resolve(true);
      }
      if (inFlightGuardRef.current) return inFlightGuardRef.current;
      const p = guard(nextView)
        .then((allowed) => {
          if (allowed) apply();
          return allowed;
        })
        .finally(() => {
          inFlightGuardRef.current = null;
        });
      inFlightGuardRef.current = p;
      return p;
    },
    []
  );

  const setActiveView = useCallback(
    (view: ConsoleView) =>
      runWithLeaveGuard(view, () => {
        activeViewRef.current = view;
        setActiveViewState(view);
        setMobileDrawerOpen(false);
        if (view !== "remote") setPendingRemoteAction(null);
        replaceNavUrl(view, null);
        if (view === "inspector") {
          setDesktopViewState("inspector");
          setTab("inspector");
        } else if (view === "console") {
          setDesktopViewState("console");
          setTab("deck");
        } else {
          setDesktopViewState("console");
        }
      }),
    [runWithLeaveGuard]
  );

  const setDesktopView = useCallback(
    (view: DesktopView) => {
      const mapped: ConsoleView = view === "inspector" ? "inspector" : "console";
      return runWithLeaveGuard(mapped, () => {
        setDesktopViewState(view);
        activeViewRef.current = mapped;
        setActiveViewState(mapped);
        replaceNavUrl(mapped, null);
      });
    },
    [runWithLeaveGuard]
  );

  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => !prev);
  }, []);

  const openSettingsAt = useCallback((nextTab: SettingsTab) => {
    setSettingsTab(nextTab);
    setSettingsOpen(true);
  }, []);

  const value = useMemo<ConsoleNavContextValue>(
    () => ({
      activeView,
      setActiveView,
      registerLeaveGuard,
      pendingRemoteAction,
      consumePendingRemoteAction,
      sidebarCollapsed,
      setSidebarCollapsed,
      toggleSidebarCollapsed,
      mobileDrawerOpen,
      setMobileDrawerOpen,
      setupOpen,
      setSetupOpen,
      isTabletOrUp,
      isDesktop,
      isWideDesktop,
      theme,
      setTheme,
      toggleTheme,
      tab,
      setTab,
      desktopView,
      setDesktopView,
      settingsOpen,
      setSettingsOpen,
      settingsTab,
      setSettingsTab,
      openSettingsAt,
    }),
    [
      activeView,
      setActiveView,
      registerLeaveGuard,
      pendingRemoteAction,
      consumePendingRemoteAction,
      sidebarCollapsed,
      toggleSidebarCollapsed,
      mobileDrawerOpen,
      setupOpen,
      isTabletOrUp,
      isDesktop,
      isWideDesktop,
      theme,
      setTheme,
      toggleTheme,
      tab,
      desktopView,
      setDesktopView,
      settingsOpen,
      settingsTab,
      openSettingsAt,
    ]
  );

  return <ConsoleNavContext.Provider value={value}>{children}</ConsoleNavContext.Provider>;
}

export function useConsoleNav(): ConsoleNavContextValue {
  const ctx = useContext(ConsoleNavContext);
  if (!ctx) throw new Error("useConsoleNav must be used within ConsoleNavProvider");
  return ctx;
}
