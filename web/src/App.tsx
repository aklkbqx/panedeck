import { AlertTriangle, Fingerprint, RefreshCw } from "lucide-react";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import { Suspense, lazy } from "react";
import { Toaster, toast } from "sonner";
import { ConsoleHeader } from "./components/ConsoleHeader";
import { LockScreen } from "./components/LockScreen";
import { MobileNavBar } from "./components/MobileNavBar";
import { ModeDeck } from "./components/ModeDeck";
import { PicturePanel } from "./components/PicturePanel";
import { StepUpDialog } from "./components/StepUpDialog";
import { ConsoleSkeleton } from "./components/ui/Skeleton";
import { useConsoleActions } from "./hooks/useConsoleActions";
import { useConsoleState } from "./hooks/useConsoleState";
import { isBrowserDemoMode } from "./lib/demo-transport";
import { COLLAPSE_TRANSITION } from "./lib/motion";

const KvmLabPanel = lazy(() =>
  import("./components/KvmLabPanel").then((m) => ({ default: m.KvmLabPanel }))
);
const ModeSettingsDialog = lazy(() =>
  import("./components/ModeSettingsDialog").then((m) => ({ default: m.ModeSettingsDialog }))
);
const MonitorInspectorPanel = lazy(() =>
  import("./components/MonitorInspectorPanel").then((m) => ({ default: m.MonitorInspectorPanel }))
);
const SetupWizardDialog = lazy(() =>
  import("./components/SetupWizardDialog").then((m) => ({ default: m.SetupWizardDialog }))
);

export function App() {
  const cs = useConsoleState();
  const actions = useConsoleActions(cs);
  const {
    t,
    isDesktop,
    isTabletOrUp,
    authState,
    setAuthState,
    lockRetryAfterSec,
    passkeysEnrolled,
    setPasskeysEnrolled,
    tokenLoginAllowed,
    setTokenLoginAllowed,
    pinEnabled,
    setPinEnabled,
    autoUnlockEligible,
    autoUnlockScope,
    publicHttpsUrl,
    dismissPasskeyPrompt,
    setDismissPasskeyPrompt,
    stepUpOpen,
    setStepUpOpen,
    stepUpResolverRef,
    state,
    setState,
    loadError,
    tab,
    setTab,
    desktopView,
    setDesktopView,
    selectedServiceIndex,
    syncAllBrightness,
    setSyncAllBrightness,
    activeDisplayRef,
    busyAction,
    elapsedSec,
    syncState,
    winDiagnostic,
    setWinDiagnostic,
    latestLogEntry,
    pendingVcps,
    justCompletedPreset,
    refreshing,
    settingsOpen,
    setSettingsOpen,
    settingsTab,
    setupOpen,
    setSetupOpen,
    theme,
    toggleTheme,
    liveBrightness,
    liveContrast,
    liveVolume,
    openSettingsAt,
    load,
    refreshAuthMeta,
    progressLabel,
    handleConfigSaved,
    handleSelectDisplay,
  } = cs;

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
          passkeysEnrolled={passkeysEnrolled}
          tokenLoginAllowed={tokenLoginAllowed}
          pinEnabled={pinEnabled}
          autoUnlockEligible={autoUnlockEligible}
          autoUnlockScope={autoUnlockScope}
          publicHttpsUrl={publicHttpsUrl}
          initialRetryAfterSec={lockRetryAfterSec}
          theme={theme}
          onUnlocked={(opts) => {
            setAuthState("unlocked");
            if (opts?.promptPasskeyEnroll) setDismissPasskeyPrompt(false);
            void refreshAuthMeta();
            void load(true);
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

  const ddcOnline = Boolean(state?.ddc?.ok && state?.ddc?.responsive !== false);
  const rawDisplayName = state?.display?.name?.trim() || "";
  const cleanDisplayName =
    rawDisplayName && !/^spdisplays_/i.test(rawDisplayName) ? rawDisplayName : "";
  const shortMonitor =
    (cleanDisplayName || state?.config.monitorName || "Universal Display")
      .replace(/^Philips Brilliance\s+/i, "Philips ")
      .trim();
  const compactModel = shortMonitor.replace(/^Philips\s+/i, "");
  const aspectBadge =
    state?.matchedProfile?.profile.aspectRatio ?? state?.display?.aspectRatio ?? "32:9";
  const displays = state?.displays ?? [];
  const activeDisplay =
    displays.find((d) =>
      selectedServiceIndex !== null
        ? (d.serviceIndex ?? d.index) === selectedServiceIndex
        : (d.serviceIndex ?? d.index) === state?.selectedServiceIndex
    ) ??
    displays.find((d) => d.isMain && !d.builtin) ??
    displays[0] ??
    null;
  const activeServiceIndex =
    selectedServiceIndex ?? activeDisplay?.serviceIndex ?? state?.selectedServiceIndex ?? null;
  const targetServiceIndex = displays.length > 1 ? activeServiceIndex : null;
  const relayDdcForPrimary =
    ddcOnline &&
    state?.ddc?.via === "windows-relay" &&
    (selectedServiceIndex === null || selectedServiceIndex === 0);
  const activeDdcSupported =
    (activeDisplay ? activeDisplay.ddcSupported : true) || relayDdcForPrimary;
  const activeTransport = activeDisplay?.ddcSupported
    ? activeDisplay.transport
    : relayDdcForPrimary
      ? "windows-relay"
      : (activeDisplay?.transport ?? state?.ddc?.transport);
  activeDisplayRef.current = {
    id: activeDisplay?.id,
    serviceIndex: targetServiceIndex,
    ddcSupported: activeDdcSupported,
  };
  const displayOptions = displays.map((d) => {
    const svcVal = d.serviceIndex ?? d.index;
    const aspect = d.aspectRatio || aspectBadge;
    const tag = d.builtin
      ? ` · ${t("display.builtin")}`
      : d.ddcSupported
        ? ""
        : ` · ${t("display.softwareDim")}`;
    return {
      value: String(svcVal),
      label: `${d.name} · ${aspect}${tag}`,
    };
  });
  const hostText =
    typeof window !== "undefined" && window.location.hostname
      ? window.location.hostname
      : state?.host ?? "localhost";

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
          ddcOnline={ddcOnline}
          compactModel={compactModel}
          shortMonitor={shortMonitor}
          aspectBadge={aspectBadge}
          displays={displays}
          activeServiceIndex={activeServiceIndex}
          displayOptions={displayOptions}
          desktopView={desktopView}
          hostText={hostText}
          refreshing={refreshing}
          busyAction={busyAction}
          theme={theme}
          onSelectConsole={() => setDesktopView("console")}
          onSelectDisplay={handleSelectDisplay}
          onOpenSetup={() => setSetupOpen(true)}
          onRefresh={() => void load()}
          onOpenLogs={() => openSettingsAt("logs")}
          onToggleTheme={toggleTheme}
          onOpenSettings={() => openSettingsAt("workflow")}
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
                onClick={() => void load(false)}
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
            <AnimatePresence initial={false}>
              {!passkeysEnrolled && !dismissPasskeyPrompt && (
                <motion.div
                  key="passkey-banner"
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: "auto", opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={COLLAPSE_TRANSITION}
                  className="overflow-hidden"
                >
                  <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-signal/40 bg-well px-4 py-2.5 text-[13px]">
                    <div className="flex items-center gap-2 text-ink">
                      <Fingerprint className="h-4 w-4 shrink-0 text-signal" />
                      <span>{t("passkey.banner")}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => openSettingsAt("security")}
                        className="tactile inline-flex min-h-[40px] items-center rounded-[8px] bg-ink px-3 text-[12px] font-medium text-ink-inverse lg:min-h-[28px]"
                      >
                        {t("passkey.setupBtn")}
                      </button>
                      <button
                        type="button"
                        onClick={() => setDismissPasskeyPrompt(true)}
                        className="tactile inline-flex min-h-[40px] items-center px-2.5 text-[12px] text-ink-3 hover:text-ink lg:min-h-[28px] lg:px-2"
                      >
                        {t("passkey.hide")}
                      </button>
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {isDesktop ? (
              desktopView === "inspector" ? (
                <div key="desktop-inspector" className="view-enter-right">
                  <Suspense fallback={<ConsoleSkeleton showHeader={false} />}>
                    <MonitorInspectorPanel
                      state={state}
                      onRefresh={() => void load(true, { full: true })}
                      onBack={() => setDesktopView("console")}
                    />
                  </Suspense>
                </div>
              ) : (
                <main
                  key="desktop-console"
                  className="grid grid-cols-1 items-start gap-0 lg:grid-cols-[minmax(0,1.62fr)_1px_minmax(320px,1fr)]"
                >
                  <div className="view-enter-up min-w-0 lg:pr-6 xl:pr-8">
                    <ModeDeck
                      state={state}
                      busyAction={busyAction}
                      syncState={syncState}
                      progressLabel={progressLabel}
                      elapsedSec={elapsedSec}
                      winDiagnostic={winDiagnostic}
                      liveBrightness={liveBrightness}
                      confirmedBrightness={state.ddc?.values?.["0x10"]?.current ?? null}
                      pendingBrightness={Boolean(pendingVcps["0x10"])}
                      compactStage={false}
                      onActivateMode={actions.handleActivateMode}
                      onToggleDeskflow={actions.handleToggleDeskflow}
                      onToggleAudio={actions.handleToggleAudio}
                      onSelectAudioOutput={actions.handleSelectAudioOutput}
                      onStopAllWorkflow={actions.handleStopAllWorkflow}
                      onSwapLayout={actions.handleSwapLayout}
                      onWakeWindows={actions.handleWakeWindows}
                      onSwitchInput={actions.handleSwitchInput}
                      onBrightnessChange={(v) => actions.handleSliderChange("0x10", v)}
                      onFixMirror={actions.handleFixMirror}
                      onDismissDiagnostic={() => setWinDiagnostic(null)}
                      onOpenSettingsTab={(tb) => openSettingsAt(tb)}
                      onOpenInspector={() => {
                        setDesktopView("inspector");
                        setTab("inspector");
                      }}
                    />
                  </div>

                  <div
                    className="hidden min-h-[420px] w-px self-stretch bg-line lg:block"
                    aria-hidden="true"
                  />

                  <div className="view-enter-up-delay hidden min-w-0 lg:block lg:pl-6 xl:pl-8">
                    <PicturePanel
                      state={state}
                      busyAction={busyAction}
                      pendingVcps={pendingVcps}
                      justCompletedPreset={justCompletedPreset}
                      liveBrightness={liveBrightness}
                      liveContrast={liveContrast}
                      liveVolume={liveVolume}
                      multiMonitorCount={displays.length}
                      syncAllBrightness={syncAllBrightness}
                      onToggleSyncBrightness={() => setSyncAllBrightness((v) => !v)}
                      ddcSupported={activeDdcSupported}
                      activeTransport={activeTransport}
                      onSliderChange={actions.handleSliderChange}
                      onToggleMute={actions.handleToggleMute}
                      onSendVcp={actions.handleSendVcp}
                      onRunPreset={actions.handleRunPreset}
                      onOpenInspector={() => {
                        setDesktopView("inspector");
                        setTab("inspector");
                      }}
                    />
                  </div>
                </main>
              )
            ) : (
              <main>
                {tab === "remote" && (
                  <div key="mobile-remote" className="view-enter-up">
                    <ModeDeck
                      state={state}
                      busyAction={busyAction}
                      syncState={syncState}
                      progressLabel={progressLabel}
                      elapsedSec={elapsedSec}
                      winDiagnostic={winDiagnostic}
                      liveBrightness={liveBrightness}
                      confirmedBrightness={state.ddc?.values?.["0x10"]?.current ?? null}
                      pendingBrightness={Boolean(pendingVcps["0x10"])}
                      compactStage={!isTabletOrUp}
                      onActivateMode={actions.handleActivateMode}
                      onToggleDeskflow={actions.handleToggleDeskflow}
                      onToggleAudio={actions.handleToggleAudio}
                      onSelectAudioOutput={actions.handleSelectAudioOutput}
                      onStopAllWorkflow={actions.handleStopAllWorkflow}
                      onSwapLayout={actions.handleSwapLayout}
                      onWakeWindows={actions.handleWakeWindows}
                      onSwitchInput={actions.handleSwitchInput}
                      onBrightnessChange={(v) => actions.handleSliderChange("0x10", v)}
                      onFixMirror={actions.handleFixMirror}
                      onDismissDiagnostic={() => setWinDiagnostic(null)}
                      onOpenSettingsTab={(tb) => openSettingsAt(tb)}
                      onOpenInspector={() => {
                        setDesktopView("inspector");
                        setTab("inspector");
                      }}
                    />
                  </div>
                )}

                {tab === "picture" && (
                  <div key="mobile-picture" className="view-enter-up">
                    <PicturePanel
                      state={state}
                      busyAction={busyAction}
                      pendingVcps={pendingVcps}
                      justCompletedPreset={justCompletedPreset}
                      liveBrightness={liveBrightness}
                      liveContrast={liveContrast}
                      liveVolume={liveVolume}
                      multiMonitorCount={displays.length}
                      syncAllBrightness={syncAllBrightness}
                      onToggleSyncBrightness={() => setSyncAllBrightness((v) => !v)}
                      ddcSupported={activeDdcSupported}
                      activeTransport={activeTransport}
                      onSliderChange={actions.handleSliderChange}
                      onToggleMute={actions.handleToggleMute}
                      onSendVcp={actions.handleSendVcp}
                      onRunPreset={actions.handleRunPreset}
                      onOpenInspector={() => {
                        setDesktopView("inspector");
                        setTab("inspector");
                      }}
                    />
                  </div>
                )}

                {tab === "inspector" && (
                  <div key="mobile-inspector" className="view-enter-up">
                    <Suspense fallback={<ConsoleSkeleton showHeader={false} />}>
                      <MonitorInspectorPanel
                        state={state}
                        onRefresh={() => void load(true, { full: true })}
                      />
                    </Suspense>
                  </div>
                )}

                {tab === "system" && (
                  <div key="mobile-system" className="view-enter-up">
                    <Suspense fallback={<ConsoleSkeleton showHeader={false} />}>
                      <KvmLabPanel
                        state={state}
                        busyAction={busyAction}
                        syncState={syncState}
                        refreshing={refreshing}
                        latestLogEntry={latestLogEntry}
                        onToggleDeskflow={actions.handleToggleDeskflow}
                        onToggleAudio={actions.handleToggleAudio}
                        onStopAllWorkflow={actions.handleStopAllWorkflow}
                        onWakeWindows={actions.handleWakeWindows}
                        onRefresh={() => void load(false)}
                        onOpenSetup={() => setSetupOpen(true)}
                        onLockConsole={() => void actions.handleLogout()}
                      />
                    </Suspense>
                  </div>
                )}
              </main>
            )}
          </div>
        )}

        <MobileNavBar tab={tab} onSelectTab={setTab} />

        {setupOpen && (
          <Suspense fallback={null}>
            <SetupWizardDialog
              open={setupOpen}
              onOpenChange={setSetupOpen}
              config={state?.config ?? null}
              theme={theme}
              onSaved={handleConfigSaved}
              onOpenInspector={() => {
                setDesktopView("inspector");
                setTab("inspector");
              }}
            />
          </Suspense>
        )}

        {settingsOpen && (
          <Suspense fallback={null}>
            <ModeSettingsDialog
              open={settingsOpen}
              initialTab={settingsTab}
              onOpenChange={setSettingsOpen}
              config={state?.config ?? null}
              usbHub={state?.usbHub ?? null}
              busyAction={busyAction}
              onRouteUsb={actions.handleRouteUsb}
              latestLogEntry={latestLogEntry}
              onSaved={handleConfigSaved}
              onPinChanged={(enabled) => setPinEnabled(enabled)}
              onPasskeyCountChanged={(count, allowTok) => {
                setPasskeysEnrolled(count > 0);
                setTokenLoginAllowed(allowTok);
              }}
              onLoggedOut={() => {
                setState(null);
                setSettingsOpen(false);
                void refreshAuthMeta();
                setAuthState("locked");
              }}
            />
          </Suspense>
        )}

        <StepUpDialog
          open={stepUpOpen}
          passkeysEnrolled={passkeysEnrolled}
          pinEnabled={pinEnabled}
          onCancel={() => {
            setStepUpOpen(false);
            stepUpResolverRef.current?.(false);
            stepUpResolverRef.current = null;
          }}
          onVerified={() => {
            setStepUpOpen(false);
            stepUpResolverRef.current?.(true);
            stepUpResolverRef.current = null;
            toast.success(t("appToast.stepUpVerified"));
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
      </div>
    </MotionConfig>
  );
}
