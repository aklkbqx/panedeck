import { Suspense, lazy } from "react";
import { toast } from "sonner";
import { useI18n } from "../i18n";
import {
  AuthenticatedConsoleProviders,
  useConsoleAuth,
  useConsoleNav,
  useConsoleTelemetry,
} from "../state";
import { ConsoleWorkspace } from "./ConsoleWorkspace";

const StepUpDialog = lazy(() =>
  import("./StepUpDialog").then((m) => ({ default: m.StepUpDialog }))
);
const SetupWizardDialog = lazy(() =>
  import("./SetupWizardDialog").then((m) => ({ default: m.SetupWizardDialog }))
);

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

function AuthenticatedConsoleBody() {
  const { setupOpen } = useConsoleNav();
  const { stepUpOpen } = useConsoleAuth();

  return (
    <>
      <ConsoleWorkspace />
      {setupOpen && <SetupWizardOverlay />}
      {stepUpOpen && <StepUpOverlay />}
    </>
  );
}

/**
 * Lazy-loaded authenticated console tree.
 * Mounts `ConsoleControlsProvider` and `ConsoleTelemetryProvider` ONLY after auth succeeds,
 * ensuring `/login` holds zero display/VCP/telemetry state and logout unmounts cleanly.
 */
export function AuthenticatedConsoleRoute() {
  return (
    <AuthenticatedConsoleProviders>
      <AuthenticatedConsoleBody />
    </AuthenticatedConsoleProviders>
  );
}
