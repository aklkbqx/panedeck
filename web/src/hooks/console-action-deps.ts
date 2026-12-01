import type { MessageKey, TranslationVars } from "../i18n";
import type {
  ConsoleAuthContextValue,
  ConsoleControlsContextValue,
  ConsoleNavContextValue,
  ConsoleTelemetryContextValue,
} from "../state";

/**
 * Minimal dependency surface required by console action runners.
 * Intentionally excludes high-frequency slider values (`liveBrightness`, `liveContrast`, `liveVolume`)
 * so calling `useConsoleActions()` inside Wave 2 shell/views causes ZERO re-renders during slider drags.
 */
export interface ConsoleActionDeps
  extends Pick<
      ConsoleNavContextValue,
      "activeView" | "mobileDrawerOpen" | "settingsOpen" | "setSettingsOpen" | "setupOpen" | "setSetupOpen"
    >,
    Pick<ConsoleAuthContextValue, "authState" | "setAuthState" | "stepUpOpen" | "refreshAuthMeta">,
    Pick<
      ConsoleControlsContextValue,
      | "vcpStore"
      | "syncAllBrightnessRef"
      | "setJustCompletedPreset"
      | "presetFlashTimer"
      | "sliderTimers"
      | "setPendingVcps"
      | "setLiveBrightness"
      | "setLiveContrast"
      | "setLiveVolume"
    >,
    Pick<
      ConsoleTelemetryContextValue,
      | "state"
      | "setState"
      | "activeDisplayRef"
      | "hasStateRef"
      | "busyAction"
      | "busyActionRef"
      | "setBusyAction"
      | "setProgressPhase"
      | "setSyncState"
      | "latestSyncIdRef"
      | "completedSyncIdsRef"
      | "activeSyncToastRef"
      | "setWinDiagnostic"
      | "load"
      | "scheduleQuietRefresh"
    > {
  t: (key: MessageKey, vars?: TranslationVars) => string;
}
