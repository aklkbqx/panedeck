import { MotionConfig } from "motion/react";
import { Suspense, lazy } from "react";
import { Toaster, toast } from "sonner";
import { ConsoleWorkspace } from "./components/ConsoleWorkspace";
import { ConsoleSkeleton } from "./components/ui/Skeleton";
import { useI18n } from "./i18n";
import { ConsoleProviders, useConsoleAuth, useConsoleNav, useConsoleTelemetry } from "./state";

const LockScreen = lazy(() =>
  import("./components/LockScreen").then((m) => ({ default: m.LockScreen }))
);
const StepUpDialog = lazy(() =>
  import("./components/StepUpDialog").then((m) => ({ default: m.StepUpDialog }))
);
const SetupWizardDialog = lazy(() =>
  import("./components/SetupWizardDialog").then((m) => ({ default: m.SetupWizardDialog }))
);

export function App() {
  return (
    <MotionConfig reducedMotion="user">
      <ConsoleProviders>
        <AppRoot />
      </ConsoleProviders>
    </MotionConfig>
  );
}

function AppRoot() {
  const { theme, setupOpen } = useConsoleNav();
  const { authState, stepUpOpen } = useConsoleAuth();

  return (
    <>
      {authState === "checking" && <ConsoleSkeleton showHeader />}
      {authState === "locked" && <LockedOverlay />}
      {authState === "unlocked" && <ConsoleWorkspace />}

      {authState === "unlocked" && setupOpen && <SetupWizardOverlay />}
      {stepUpOpen && <StepUpOverlay />}

      <Toaster
        theme={theme}
        position="top-center"
        offset={{ top: "calc(env(safe-area-inset-top, 0px) + 18px)" }}
        mobileOffset={{ top: "calc(env(safe-area-inset-top, 0px) + 18px)", left: 16, right: 16 }}
        toastOptions={{
          style: { background: "var(--bay)", border: "1px solid var(--line)", color: "var(--ink)" },
        }}
      />
    </>
  );
}

function LockedOverlay() {
  const { theme } = useConsoleNav();
  const auth = useConsoleAuth();

  return (
    <Suspense fallback={<ConsoleSkeleton showHeader />}>
      <LockScreen
        passkeysEnrolled={auth.passkeysEnrolled}
        tokenLoginAllowed={auth.tokenLoginAllowed}
        pinEnabled={auth.pinEnabled}
        autoUnlockEligible={auth.autoUnlockEligible}
        autoUnlockScope={auth.autoUnlockScope}
        publicHttpsUrl={auth.publicHttpsUrl}
        initialRetryAfterSec={auth.lockRetryAfterSec}
        theme={theme}
        onUnlocked={(opts) => {
          auth.setAuthState("unlocked");
          if (opts?.promptPasskeyEnroll) auth.setDismissPasskeyPrompt(false);
          void auth.refreshAuthMeta();
        }}
      />
    </Suspense>
  );
}

function SetupWizardOverlay() {
  const { setupOpen, setSetupOpen, theme, setActiveView } = useConsoleNav();
  const { state, handleConfigSaved } = useConsoleTelemetry();

  return (
    <Suspense fallback={null}>
      <SetupWizardDialog
        open={setupOpen}
        onOpenChange={setSetupOpen}
        config={state?.config ?? null}
        theme={theme}
        onSaved={handleConfigSaved}
        onOpenInspector={() => {
          setSetupOpen(false);
          setActiveView("inspector");
        }}
      />
    </Suspense>
  );
}

function StepUpOverlay() {
  const { t } = useI18n();
  const { stepUpOpen, passkeysEnrolled, pinEnabled, resolveStepUp } = useConsoleAuth();

  return (
    <Suspense fallback={null}>
      <StepUpDialog
        open={stepUpOpen}
        passkeysEnrolled={passkeysEnrolled}
        pinEnabled={pinEnabled}
        onCancel={() => resolveStepUp(false)}
        onVerified={() => {
          resolveStepUp(true);
          toast.success(t("appToast.stepUpVerified"));
        }}
      />
    </Suspense>
  );
}
