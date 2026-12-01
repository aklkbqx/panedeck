import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";

export type ConsoleView = "console" | "bridges" | "inspector" | "logs" | "security" | "settings";
export type MobileTab = "remote" | "picture" | "inspector" | "system";
export type DesktopView = "console" | "inspector";
export type SettingsTab = "workflow" | "modes" | "security" | "logs";
export type ConsoleTheme = "dark" | "light";

const SIDEBAR_STORAGE_KEY = "panedeck-sidebar-collapsed";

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
  setActiveView: (view: ConsoleView) => void;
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
  setDesktopView: (view: DesktopView) => void;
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

  const [activeView, setActiveViewState] = useState<ConsoleView>("console");
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readStoredSidebarCollapsed);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);

  // Wave 1 legacy navigation state
  const [tab, setTab] = useState<MobileTab>("remote");
  const [desktopView, setDesktopViewState] = useState<DesktopView>("console");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("workflow");

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_STORAGE_KEY, sidebarCollapsed ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }, [sidebarCollapsed]);

  const setActiveView = useCallback((view: ConsoleView) => {
    setActiveViewState(view);
    setMobileDrawerOpen(false);
    if (view === "inspector") {
      setDesktopViewState("inspector");
      setTab("inspector");
    } else if (view === "console") {
      setDesktopViewState("console");
      setTab("remote");
    } else {
      setDesktopViewState("console");
    }
  }, []);

  const setDesktopView = useCallback((view: DesktopView) => {
    setDesktopViewState(view);
    setActiveViewState(view === "inspector" ? "inspector" : "console");
  }, []);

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
