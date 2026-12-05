import { AlertTriangle, Fingerprint, RefreshCw } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import { useConsoleActions } from "../../hooks/useConsoleActions";
import { useI18n } from "../../i18n";
import { isBrowserDemoMode } from "../../lib/demo-transport";
import { COLLAPSE_TRANSITION } from "../../lib/motion";
import {
  useConsoleAuth,
  useConsoleNav,
  useConsoleRemote,
  useConsoleTelemetry,
  type ConsoleView as ConsoleViewId,
} from "../../state";
import { MobileNavBar } from "../MobileNavBar";
import { RemoteMinimizedBar, RemoteStage } from "../remote/RemoteStage";
import { AlertBanner } from "../ui/AlertBanner";
import { ActionButton } from "../ui/Button";
import {
  BridgesViewSkeleton,
  ConsoleSkeleton,
  InspectorViewSkeleton,
  LogsViewSkeleton,
  SecurityViewSkeleton,
  SettingsViewSkeleton,
} from "../ui/Skeleton";
import { AppSidebar } from "./AppSidebar";
import { ConsoleView } from "./ConsoleView";
import { MobileDrawer } from "./MobileDrawer";
import { TopContextBar } from "./TopContextBar";
import { deriveShellDisplayMeta } from "./nav-items";

const RemoteView = lazy(() =>
  import("../views/RemoteView").then((m) => ({ default: m.RemoteView }))
);
const BridgesView = lazy(() =>
  import("../views/BridgesView").then((m) => ({ default: m.BridgesView }))
);
const InspectorView = lazy(() =>
  import("../views/InspectorView").then((m) => ({ default: m.InspectorView }))
);
const ActivityLogsView = lazy(() =>
  import("../views/ActivityLogsView").then((m) => ({ default: m.ActivityLogsView }))
);
const SecurityView = lazy(() =>
  import("../views/SecurityView").then((m) => ({ default: m.SecurityView }))
);
const SettingsView = lazy(() =>
  import("../views/SettingsView").then((m) => ({ default: m.SettingsView }))
);

function ViewFallback({ view }: { view: Exclude<ConsoleViewId, "console"> }) {
  switch (view) {
    case "remote":
      return <ConsoleSkeleton showHeader={false} />;
    case "bridges":
      return <BridgesViewSkeleton />;
    case "inspector":
      return <InspectorViewSkeleton />;
    case "logs":
      return <LogsViewSkeleton />;
    case "security":
      return <SecurityViewSkeleton />;
    case "settings":
      return <SettingsViewSkeleton />;
  }
}

function DemoModeBanner() {
  const { t } = useI18n();
  if (!isBrowserDemoMode()) return null;

  return (
    <div className="bg-signal-dim px-4 py-1.5 text-[12px] text-ink">
      <div className="mx-auto flex max-w-[1520px] flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-ink-2">{t("demoBanner.label")}</span>
        <a
          href="/"
          className="font-semibold text-signal underline underline-offset-4 hover:opacity-85 focus-visible:outline focus-visible:outline-2 focus-visible:outline-signal"
        >
          {t("demoBanner.backToSite")}
        </a>
      </div>
    </div>
  );
}

function ShellLoadError({
  refreshing,
  onRetry,
}: {
  refreshing: boolean;
  onRetry: () => void;
}) {
  const { t } = useI18n();

  return (
    <div className="mx-auto flex max-w-md flex-col items-center justify-center gap-3 px-6 py-24 text-center">
      <AlertTriangle className="h-7 w-7 text-signal" />
      <h2 className="text-[18px] font-medium text-ink">{t("error.loadTitle")}</h2>
      <p className="text-[13px] text-ink-3">{t("error.loadBody")}</p>
      <ActionButton
        variant="signal"
        size="lg"
        disabled={refreshing}
        onClick={onRetry}
        className="mt-2"
      >
        <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
        <span>{t("error.retryBtn")}</span>
      </ActionButton>
    </div>
  );
}

export function PasskeyEnrollBanner() {
  const { t } = useI18n();
  const { passkeysEnrolled, dismissPasskeyPrompt, setDismissPasskeyPrompt } = useConsoleAuth();
  const { activeView, setActiveView } = useConsoleNav();

  const visible = !passkeysEnrolled && !dismissPasskeyPrompt && activeView !== "security";

  return (
    <AnimatePresence initial={false}>
      {visible && (
        <motion.div
          key="passkey-banner"
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={COLLAPSE_TRANSITION}
          className="overflow-hidden"
        >
          <AlertBanner
            tone="signal"
            icon={<Fingerprint className="h-4 w-4" />}
            title={t("passkey.banner")}
            className="mb-4"
            action={
              <>
                <ActionButton
                  variant="ink"
                  size="xs"
                  onClick={() => setActiveView("security")}
                  className="min-h-[36px] lg:min-h-[28px]"
                >
                  {t("passkey.setupBtn")}
                </ActionButton>
                <ActionButton
                  variant="ghost"
                  size="xs"
                  onClick={() => setDismissPasskeyPrompt(true)}
                  className="min-h-[36px] text-ink-3 lg:min-h-[28px]"
                >
                  {t("passkey.hide")}
                </ActionButton>
              </>
            }
          />
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/**
 * Coordinates sidebar collapse state across desktop tiers (collapsed 64px rail by default
 * on compact desktop 1024–1279px; persisted user preference on >=1280px), drawer dismissal
 * on desktop resize, and backwards-compatible routing of `openSettingsAt(...)`.
 */
function useShellNavigationEffects() {
  const nav = useConsoleNav();
  const [compactCollapsedOverride, setCompactCollapsedOverride] = useState<boolean | null>(null);

  useEffect(() => {
    setCompactCollapsedOverride(null);
  }, [nav.isWideDesktop]);

  useEffect(() => {
    if (nav.isDesktop && nav.mobileDrawerOpen) {
      nav.setMobileDrawerOpen(false);
    }
  }, [nav.isDesktop, nav.mobileDrawerOpen, nav.setMobileDrawerOpen]);

  useEffect(() => {
    if (!nav.settingsOpen) return;
    const mappedView: ConsoleViewId =
      nav.settingsTab === "security"
        ? "security"
        : nav.settingsTab === "logs"
          ? "logs"
          : "settings";
    void nav.setActiveView(mappedView);
    nav.setSettingsOpen(false);
  }, [nav.settingsOpen, nav.settingsTab, nav.setActiveView, nav.setSettingsOpen]);

  const effectiveSidebarCollapsed = nav.isWideDesktop
    ? nav.sidebarCollapsed
    : (compactCollapsedOverride ?? true);

  const handleToggleSidebar = () => {
    if (nav.isWideDesktop) {
      nav.toggleSidebarCollapsed();
    } else {
      setCompactCollapsedOverride((prev) => !(prev ?? true));
    }
  };

  return { nav, effectiveSidebarCollapsed, handleToggleSidebar };
}

function useShellDisplayMeta() {
  const { t } = useI18n();
  const telemetry = useConsoleTelemetry();
  return useMemo(
    () =>
      deriveShellDisplayMeta({
        state: telemetry.state,
        displays: telemetry.displays,
        activeDisplay: telemetry.activeDisplay,
        activeServiceIndex: telemetry.activeServiceIndex,
        activeDdcSupported: telemetry.activeDisplayTarget.ddcSupported,
        activeTransport: telemetry.activeDisplayTarget.transport,
        realtimeStatus: telemetry.realtimeStatus,
        realtimeTransport: telemetry.realtimeTransport,
        t,
      }),
    [
      telemetry.state,
      telemetry.displays,
      telemetry.activeDisplay,
      telemetry.activeServiceIndex,
      telemetry.activeDisplayTarget.ddcSupported,
      telemetry.activeDisplayTarget.transport,
      telemetry.realtimeStatus,
      telemetry.realtimeTransport,
      t,
    ]
  );
}

export function AppShell() {
  const { nav, effectiveSidebarCollapsed, handleToggleSidebar } = useShellNavigationEffects();
  const telemetry = useConsoleTelemetry();
  const remote = useConsoleRemote();
  const actions = useConsoleActions();
  const meta = useShellDisplayMeta();

  const realtimeConnected = telemetry.realtimeStatus === "connected";
  const isLoggingOut = telemetry.busyAction === "auth:logout";
  const isSplitActive = telemetry.state?.activeMode === "split";
  const handleLogout = () => void actions.handleLogout();
  const handleRefresh = () =>
    void telemetry.load(false, { full: nav.activeView === "inspector" });

  return (
    <div className="flex min-h-[100dvh] w-full flex-col bg-chassis text-ink">
      <div aria-hidden={remote.isFullscreenActive || undefined} className="contents">
        <DemoModeBanner />

        <div className="flex min-h-0 flex-1 overflow-x-clip">
          <AppSidebar
            collapsed={effectiveSidebarCollapsed}
            onToggleCollapse={handleToggleSidebar}
            meta={meta}
            isSplitActive={isSplitActive}
            realtimeConnected={realtimeConnected}
            isLoggingOut={isLoggingOut}
            onSelectDisplay={telemetry.handleSelectDisplay}
            onLogout={handleLogout}
          />

          <div className="flex min-w-0 flex-1 flex-col">
            <TopContextBar
              meta={meta}
              realtimeConnected={realtimeConnected}
              refreshing={telemetry.refreshing}
              isLoggingOut={isLoggingOut}
              onSelectDisplay={telemetry.handleSelectDisplay}
              onRefresh={handleRefresh}
              onLogout={handleLogout}
            />

            <main className="safe-shell-main mx-auto w-full max-w-[1520px] min-w-0 flex-1">
              {telemetry.state === null ? (
                telemetry.loadError ? (
                  <ShellLoadError
                    refreshing={telemetry.refreshing}
                    onRetry={() => void telemetry.load(false)}
                  />
                ) : (
                  <ConsoleSkeleton showHeader={false} />
                )
              ) : (
                <>
                  <PasskeyEnrollBanner />
                  <ActiveViewRouter activeView={nav.activeView} />
                </>
              )}
            </main>
          </div>
        </div>

        <MobileNavBar />

        {!nav.isDesktop && (
          <MobileDrawer
            open={nav.mobileDrawerOpen}
            onOpenChange={nav.setMobileDrawerOpen}
            meta={meta}
            isSplitActive={isSplitActive}
            realtimeConnected={realtimeConnected}
            isLoggingOut={isLoggingOut}
            onSelectDisplay={telemetry.handleSelectDisplay}
            onLogout={handleLogout}
          />
        )}
      </div>

      <RemoteStage />
      <RemoteMinimizedBar />
    </div>
  );
}

function ActiveViewRouter({ activeView }: { activeView: ConsoleViewId }) {
  switch (activeView) {
    case "console":
      return <ConsoleView />;
    case "remote":
      return (
        <div key="view-remote" className="view-enter-up min-w-0">
          <Suspense fallback={<ViewFallback view="remote" />}>
            <RemoteView />
          </Suspense>
        </div>
      );
    case "bridges":
      return (
        <div key="view-bridges" className="view-enter-up min-w-0">
          <Suspense fallback={<ViewFallback view="bridges" />}>
            <BridgesView />
          </Suspense>
        </div>
      );
    case "inspector":
      return (
        <div key="view-inspector" className="view-enter-up min-w-0">
          <Suspense fallback={<ViewFallback view="inspector" />}>
            <InspectorView />
          </Suspense>
        </div>
      );
    case "logs":
      return (
        <div key="view-logs" className="view-enter-up min-w-0">
          <Suspense fallback={<ViewFallback view="logs" />}>
            <ActivityLogsView />
          </Suspense>
        </div>
      );
    case "security":
      return (
        <div key="view-security" className="view-enter-up min-w-0">
          <Suspense fallback={<ViewFallback view="security" />}>
            <SecurityView />
          </Suspense>
        </div>
      );
    case "settings":
      return (
        <div key="view-settings" className="view-enter-up min-w-0">
          <Suspense fallback={<ViewFallback view="settings" />}>
            <SettingsView />
          </Suspense>
        </div>
      );
  }
}
