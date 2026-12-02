import { MotionConfig } from "motion/react";
import { Suspense, lazy, useEffect } from "react";
import { Toaster } from "sonner";
import {
  ConsoleSkeleton,
  LockScreenSkeleton,
  SessionBootScreen,
} from "./components/ui/Skeleton";
import { useAppRoute } from "./lib/routes";
import { AppShellProviders, useConsoleAuth, useConsoleNav } from "./state";

const LockScreen = lazy(() =>
  import("./components/LockScreen").then((m) => ({ default: m.LockScreen }))
);
const AuthenticatedConsoleRoute = lazy(() =>
  import("./components/AuthenticatedConsoleRoute").then((m) => ({
    default: m.AuthenticatedConsoleRoute,
  }))
);

export function App() {
  return (
    <MotionConfig reducedMotion="user">
      <AppShellProviders>
        <AppRoot />
      </AppShellProviders>
    </MotionConfig>
  );
}

function AppRoot() {
  const { theme } = useConsoleNav();
  const { authState } = useConsoleAuth();
  const { route, initialPairHash, syncRoute } = useAppRoute();

  useEffect(() => {
    if (authState === "locked") {
      syncRoute("login");
    } else if (authState === "unlocked") {
      syncRoute("console");
    }
  }, [authState, route, syncRoute]);

  return (
    <>
      {authState === "checking" &&
        (route === "login" || initialPairHash ? (
          <LockScreenSkeleton />
        ) : (
          <SessionBootScreen theme={theme} />
        ))}
      {authState === "locked" && <LockedRoute />}
      {authState === "unlocked" && (
        <Suspense fallback={<ConsoleSkeleton showHeader />}>
          <AuthenticatedConsoleRoute />
        </Suspense>
      )}

      <Toaster
        theme={theme}
        position="top-center"
        offset={{ top: "calc(env(safe-area-inset-top, 0px) + 18px)" }}
        mobileOffset={{ top: "calc(env(safe-area-inset-top, 0px) + 18px)", left: 16, right: 16 }}
        toastOptions={{
          style: {
            background: "var(--bay)",
            border: "none",
            color: "var(--ink)",
            boxShadow: "var(--popover-shadow)",
          },
        }}
      />
    </>
  );
}

function LockedRoute() {
  const { theme, toggleTheme } = useConsoleNav();
  const auth = useConsoleAuth();

  return (
    <Suspense fallback={<LockScreenSkeleton />}>
      <LockScreen
        passkeysEnrolled={auth.passkeysEnrolled}
        tokenLoginAllowed={auth.tokenLoginAllowed}
        pinEnabled={auth.pinEnabled}
        autoUnlockEligible={auth.autoUnlockEligible}
        autoUnlockScope={auth.autoUnlockScope}
        publicHttpsUrl={auth.publicHttpsUrl}
        initialRetryAfterSec={auth.lockRetryAfterSec}
        theme={theme}
        onToggleTheme={toggleTheme}
        onUnlocked={(opts) => {
          auth.setAuthState("unlocked");
          if (opts?.promptPasskeyEnroll) auth.setDismissPasskeyPrompt(false);
          void auth.refreshAuthMeta();
        }}
      />
    </Suspense>
  );
}
