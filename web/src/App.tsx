import { AlertTriangle, RefreshCw } from "lucide-react";
import { MotionConfig } from "motion/react";
import { Toaster } from "sonner";
import { ConsoleHeader } from "./components/ConsoleHeader";
import {
  ConsoleDesktopMain,
  ConsoleMobileMain,
  ConsoleOverlays,
  PasskeyEnrollBanner,
  resolveActiveDisplayMeta,
} from "./components/ConsoleWorkspace";
import { LockScreen } from "./components/LockScreen";
import { MobileNavBar } from "./components/MobileNavBar";
import { ConsoleSkeleton } from "./components/ui/Skeleton";
import { useConsoleActions } from "./hooks/useConsoleActions";
import { useConsoleState } from "./hooks/useConsoleState";
import { isBrowserDemoMode } from "./lib/demo-transport";

export function App() {
  const cs = useConsoleState();
  const actions = useConsoleActions(cs);
  const { t, authState, state, loadError, refreshing, theme } = cs;

  if (authState === "checking") {
    return (
      <MotionConfig reducedMotion="user">
        <ConsoleSkeleton showHeader />
      </MotionConfig>
    );
  }

  if (authState === "locked") {
    return (
      <MotionConfig reducedMotion="user">
        <LockScreen
          passkeysEnrolled={cs.passkeysEnrolled}
          tokenLoginAllowed={cs.tokenLoginAllowed}
          pinEnabled={cs.pinEnabled}
          autoUnlockEligible={cs.autoUnlockEligible}
          autoUnlockScope={cs.autoUnlockScope}
          publicHttpsUrl={cs.publicHttpsUrl}
          initialRetryAfterSec={cs.lockRetryAfterSec}
          theme={theme}
          onUnlocked={(opts) => {
            cs.setAuthState("unlocked");
            if (opts?.promptPasskeyEnroll) cs.setDismissPasskeyPrompt(false);
            void cs.refreshAuthMeta();
            void cs.load(true);
          }}
        />
        <Toaster
          theme={theme}
          position="top-center"
          offset={{ top: "calc(env(safe-area-inset-top, 0px) + 18px)" }}
          mobileOffset={{ top: "calc(env(safe-area-inset-top, 0px) + 18px)", left: 16, right: 16 }}
          toastOptions={{
            style: { background: "var(--bay)", border: "1px solid var(--line)", color: "var(--ink)" },
          }}
        />
      </MotionConfig>
    );
  }

  const meta = resolveActiveDisplayMeta(cs);

  return (
    <MotionConfig reducedMotion="user">
      <div className="min-h-[100dvh] bg-chassis text-ink">
        {isBrowserDemoMode() && (
          <div className="border-b border-signal-border bg-signal-dim px-4 py-1.5 text-[12px] text-ink">
            <div className="mx-auto flex max-w-[1280px] flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-ink-2">{t("demoBanner.label")}</span>
              <a
                href="/"
                className="font-semibold text-signal underline underline-offset-4 hover:opacity-85 focus-visible:outline focus-visible:outline-2 focus-visible:outline-signal"
              >
                {t("demoBanner.backToSite")}
              </a>
            </div>
          </div>
        )}
        <ConsoleHeader
          state={state}
          ddcOnline={meta.ddcOnline}
          compactModel={meta.compactModel}
          shortMonitor={meta.shortMonitor}
          aspectBadge={meta.aspectBadge}
          displays={meta.displays}
          activeServiceIndex={meta.activeServiceIndex}
          displayOptions={meta.displayOptions}
          desktopView={cs.desktopView}
          hostText={meta.hostText}
          realtimeStatus={cs.realtimeStatus}
          realtimeTransport={cs.realtimeTransport}
          refreshing={refreshing}
          busyAction={cs.busyAction}
          theme={theme}
          onSelectConsole={() => cs.setDesktopView("console")}
          onSelectDisplay={cs.handleSelectDisplay}
          onOpenSetup={() => cs.setSetupOpen(true)}
          onRefresh={() => void cs.load()}
          onOpenLogs={() => cs.openSettingsAt("logs")}
          onToggleTheme={cs.toggleTheme}
          onOpenSettings={() => cs.openSettingsAt("workflow")}
          onLogout={() => void actions.handleLogout()}
        />

        {state === null ? (
          loadError ? (
            <div className="mx-auto flex max-w-md flex-col items-center justify-center gap-3 px-6 py-24 text-center">
              <AlertTriangle className="h-7 w-7 text-signal" />
              <h2 className="text-[18px] font-medium text-ink">{t("error.loadTitle")}</h2>
              <p className="text-[13px] text-ink-3">{t("error.loadBody")}</p>
              <button
                type="button"
                disabled={refreshing}
                onClick={() => void cs.load(false)}
                className="tactile mt-2 inline-flex h-11 items-center gap-2 rounded-[10px] bg-signal px-5 text-[14px] font-semibold text-signal-fg hover:opacity-92 disabled:opacity-55"
              >
                <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
                <span>{t("error.retryBtn")}</span>
              </button>
            </div>
          ) : (
            <ConsoleSkeleton showHeader={false} />
          )
        ) : (
          <div className="safe-main-pad mx-auto max-w-[720px] pt-3 lg:max-w-[1280px] lg:pt-5">
            <PasskeyEnrollBanner cs={cs} />
            {cs.isDesktop ? (
              <ConsoleDesktopMain cs={cs} actions={actions} state={state} meta={meta} />
            ) : (
              <ConsoleMobileMain cs={cs} actions={actions} state={state} meta={meta} />
            )}
          </div>
        )}

        <MobileNavBar tab={cs.tab} onSelectTab={cs.setTab} />
        <ConsoleOverlays cs={cs} actions={actions} />
      </div>
    </MotionConfig>
  );
}
