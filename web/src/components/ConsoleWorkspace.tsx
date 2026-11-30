import { Fingerprint } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { Suspense, lazy } from "react";
import { Toaster, toast } from "sonner";
import type { ConsoleActionsHandle } from "../hooks/useConsoleActions";
import type { ConsoleStateHandle } from "../hooks/useConsoleState";
import type { MonitorStatePayload } from "../lib/api";
import { COLLAPSE_TRANSITION } from "../lib/motion";
import { ModeDeck } from "./ModeDeck";
import { PicturePanel } from "./PicturePanel";
import { StepUpDialog } from "./StepUpDialog";
import { ConsoleSkeleton } from "./ui/Skeleton";

const KvmLabPanel = lazy(() =>
  import("./KvmLabPanel").then((m) => ({ default: m.KvmLabPanel }))
);
const ModeSettingsDialog = lazy(() =>
  import("./ModeSettingsDialog").then((m) => ({ default: m.ModeSettingsDialog }))
);
const MonitorInspectorPanel = lazy(() =>
  import("./MonitorInspectorPanel").then((m) => ({ default: m.MonitorInspectorPanel }))
);
const SetupWizardDialog = lazy(() =>
  import("./SetupWizardDialog").then((m) => ({ default: m.SetupWizardDialog }))
);

export interface ActiveDisplayMeta {
  ddcOnline: boolean;
  shortMonitor: string;
  compactModel: string;
  aspectBadge: string;
  displays: NonNullable<MonitorStatePayload["displays"]>;
  activeServiceIndex: number | null;
  activeDdcSupported: boolean;
  activeTransport?: string;
  displayOptions: Array<{ value: string; label: string }>;
  hostText: string;
}

export function resolveActiveDisplayMeta(cs: ConsoleStateHandle): ActiveDisplayMeta {
  const { state, selectedServiceIndex, activeDisplayRef, t } = cs;
  const ddcOnline = Boolean(state?.ddc?.ok && state?.ddc?.responsive !== false);
  const rawDisplayName = state?.display?.name?.trim() || "";
  const cleanDisplayName =
    rawDisplayName && !/^spdisplays_/i.test(rawDisplayName) ? rawDisplayName : "";
  const shortMonitor = (cleanDisplayName || state?.config.monitorName || "Universal Display")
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
    return { value: String(svcVal), label: `${d.name} · ${aspect}${tag}` };
  });
  const hostText =
    typeof window !== "undefined" && window.location.hostname
      ? window.location.hostname
      : (state?.host ?? "localhost");
  return {
    ddcOnline,
    shortMonitor,
    compactModel,
    aspectBadge,
    displays,
    activeServiceIndex,
    activeDdcSupported,
    activeTransport,
    displayOptions,
    hostText,
  };
}

export function PasskeyEnrollBanner({ cs }: { cs: ConsoleStateHandle }) {
  const { t, passkeysEnrolled, dismissPasskeyPrompt, setDismissPasskeyPrompt, openSettingsAt } = cs;
  return (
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
  );
}

interface WorkspaceProps {
  cs: ConsoleStateHandle;
  actions: ConsoleActionsHandle;
  state: MonitorStatePayload;
  meta: ActiveDisplayMeta;
}

function buildDeckProps({ cs, actions, state }: WorkspaceProps, compactStage: boolean) {
  return {
    state,
    busyAction: cs.busyAction,
    syncState: cs.syncState,
    progressLabel: cs.progressLabel,
    elapsedSec: cs.elapsedSec,
    winDiagnostic: cs.winDiagnostic,
    liveBrightness: cs.liveBrightness,
    confirmedBrightness: state.ddc?.values?.["0x10"]?.current ?? null,
    pendingBrightness: Boolean(cs.pendingVcps["0x10"]),
    compactStage,
    onActivateMode: actions.handleActivateMode,
    onToggleDeskflow: actions.handleToggleDeskflow,
    onToggleAudio: actions.handleToggleAudio,
    onSelectAudioOutput: actions.handleSelectAudioOutput,
    onStopAllWorkflow: actions.handleStopAllWorkflow,
    onSwapLayout: actions.handleSwapLayout,
    onWakeWindows: actions.handleWakeWindows,
    onSwitchInput: actions.handleSwitchInput,
    onBrightnessChange: (v: number) => actions.handleSliderChange("0x10", v),
    onFixMirror: actions.handleFixMirror,
    onDismissDiagnostic: () => cs.setWinDiagnostic(null),
    onOpenSettingsTab: (tb: Parameters<ConsoleStateHandle["openSettingsAt"]>[0]) =>
      cs.openSettingsAt(tb),
    onOpenInspector: () => {
      cs.setDesktopView("inspector");
      cs.setTab("inspector");
    },
  };
}

function buildPictureProps({ cs, actions, state, meta }: WorkspaceProps) {
  return {
    state,
    busyAction: cs.busyAction,
    pendingVcps: cs.pendingVcps,
    justCompletedPreset: cs.justCompletedPreset,
    liveBrightness: cs.liveBrightness,
    liveContrast: cs.liveContrast,
    liveVolume: cs.liveVolume,
    multiMonitorCount: meta.displays.length,
    syncAllBrightness: cs.syncAllBrightness,
    onToggleSyncBrightness: () => cs.setSyncAllBrightness((v) => !v),
    ddcSupported: meta.activeDdcSupported,
    activeTransport: meta.activeTransport,
    onSliderChange: actions.handleSliderChange,
    onToggleMute: actions.handleToggleMute,
    onSendVcp: actions.handleSendVcp,
    onRunPreset: actions.handleRunPreset,
    onResetPicture: () => void actions.handleResetPicture(),
    onOpenInspector: () => {
      cs.setDesktopView("inspector");
      cs.setTab("inspector");
    },
  };
}

export function ConsoleDesktopMain(props: WorkspaceProps) {
  const { cs, state } = props;
  if (cs.desktopView === "inspector") {
    return (
      <div key="desktop-inspector" className="view-enter-right">
        <Suspense fallback={<ConsoleSkeleton showHeader={false} />}>
          <MonitorInspectorPanel
            state={state}
            onRefresh={() => void cs.load(true, { full: true })}
            onBack={() => cs.setDesktopView("console")}
          />
        </Suspense>
      </div>
    );
  }
  return (
    <main
      key="desktop-console"
      className="grid grid-cols-1 items-start gap-0 lg:grid-cols-[minmax(0,1.62fr)_1px_minmax(320px,1fr)]"
    >
      <div className="view-enter-up min-w-0 lg:pr-6 xl:pr-8">
        <ModeDeck {...buildDeckProps(props, false)} />
      </div>
      <div className="hidden min-h-[420px] w-px self-stretch bg-line lg:block" aria-hidden="true" />
      <div className="view-enter-up-delay hidden min-w-0 lg:block lg:pl-6 xl:pl-8">
        <PicturePanel {...buildPictureProps(props)} />
      </div>
    </main>
  );
}

export function ConsoleMobileMain(props: WorkspaceProps) {
  const { cs, actions, state } = props;
  return (
    <main>
      {cs.tab === "remote" && (
        <div key="mobile-remote" className="view-enter-up">
          <ModeDeck {...buildDeckProps(props, !cs.isTabletOrUp)} />
        </div>
      )}
      {cs.tab === "picture" && (
        <div key="mobile-picture" className="view-enter-up">
          <PicturePanel {...buildPictureProps(props)} />
        </div>
      )}
      {cs.tab === "inspector" && (
        <div key="mobile-inspector" className="view-enter-up">
          <Suspense fallback={<ConsoleSkeleton showHeader={false} />}>
            <MonitorInspectorPanel
              state={state}
              onRefresh={() => void cs.load(true, { full: true })}
            />
          </Suspense>
        </div>
      )}
      {cs.tab === "system" && (
        <div key="mobile-system" className="view-enter-up">
          <Suspense fallback={<ConsoleSkeleton showHeader={false} />}>
            <KvmLabPanel
              state={state}
              busyAction={cs.busyAction}
              syncState={cs.syncState}
              refreshing={cs.refreshing}
              latestLogEntry={cs.latestLogEntry}
              onToggleDeskflow={actions.handleToggleDeskflow}
              onToggleAudio={actions.handleToggleAudio}
              onStopAllWorkflow={actions.handleStopAllWorkflow}
              onWakeWindows={actions.handleWakeWindows}
              onRefresh={() => void cs.load(false)}
              onOpenSetup={() => cs.setSetupOpen(true)}
              onLockConsole={() => void actions.handleLogout()}
            />
          </Suspense>
        </div>
      )}
    </main>
  );
}

export function ConsoleOverlays({
  cs,
  actions,
}: {
  cs: ConsoleStateHandle;
  actions: ConsoleActionsHandle;
}) {
  return (
    <>
      {cs.setupOpen && (
        <Suspense fallback={null}>
          <SetupWizardDialog
            open={cs.setupOpen}
            onOpenChange={cs.setSetupOpen}
            config={cs.state?.config ?? null}
            theme={cs.theme}
            onSaved={cs.handleConfigSaved}
            onOpenInspector={() => {
              cs.setDesktopView("inspector");
              cs.setTab("inspector");
            }}
          />
        </Suspense>
      )}
      {cs.settingsOpen && (
        <Suspense fallback={null}>
          <ModeSettingsDialog
            open={cs.settingsOpen}
            initialTab={cs.settingsTab}
            onOpenChange={cs.setSettingsOpen}
            config={cs.state?.config ?? null}
            usbHub={cs.state?.usbHub ?? null}
            busyAction={cs.busyAction}
            onRouteUsb={actions.handleRouteUsb}
            latestLogEntry={cs.latestLogEntry}
            onSaved={cs.handleConfigSaved}
            onPinChanged={(enabled) => cs.setPinEnabled(enabled)}
            onPasskeyCountChanged={(count, allowTok) => {
              cs.setPasskeysEnrolled(count > 0);
              cs.setTokenLoginAllowed(allowTok);
            }}
            onLoggedOut={() => {
              cs.setState(null);
              cs.setSettingsOpen(false);
              void cs.refreshAuthMeta();
              cs.setAuthState("locked");
            }}
          />
        </Suspense>
      )}
      <StepUpDialog
        open={cs.stepUpOpen}
        passkeysEnrolled={cs.passkeysEnrolled}
        pinEnabled={cs.pinEnabled}
        onCancel={() => {
          cs.setStepUpOpen(false);
          cs.stepUpResolverRef.current?.(false);
          cs.stepUpResolverRef.current = null;
        }}
        onVerified={() => {
          cs.setStepUpOpen(false);
          cs.stepUpResolverRef.current?.(true);
          cs.stepUpResolverRef.current = null;
          toast.success(cs.t("appToast.stepUpVerified"));
        }}
      />
      <Toaster
        theme={cs.theme}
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
