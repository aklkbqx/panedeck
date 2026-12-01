import { useI18n } from "../i18n";
import {
  DEFAULT_VCP_VALUES,
  useConsoleAuth,
  useConsoleControls,
  useConsoleNav,
  useConsoleTelemetry,
  usePendingVcps,
  useVcpValue,
  type DesktopView,
  type MobileTab,
} from "../state";

export type { DesktopView, MobileTab };

/**
 * Compatibility facade over the scoped `web/src/state/*` providers.
 * Keeps existing Wave 1 components compiling and working without the root 10Hz timer.
 * Wave 2 UI views should consume `useConsoleNav`, `useConsoleAuth`, `useConsoleTelemetry`,
 * `useConsoleControls`, `useVcpValue`, and `useElapsedSeconds` directly.
 */
export function useConsoleState() {
  const { t } = useI18n();
  const nav = useConsoleNav();
  const auth = useConsoleAuth();
  const controls = useConsoleControls();
  const telemetry = useConsoleTelemetry();

  const liveBrightness = useVcpValue("0x10", DEFAULT_VCP_VALUES["0x10"]);
  const liveContrast = useVcpValue("0x12", DEFAULT_VCP_VALUES["0x12"]);
  const liveVolume = useVcpValue("0x62", DEFAULT_VCP_VALUES["0x62"]);
  const pendingVcps = usePendingVcps();

  return {
    t,
    ...nav,
    ...auth,
    ...controls,
    ...telemetry,
    liveBrightness,
    liveContrast,
    liveVolume,
    pendingVcps,
    /** Root 10Hz interval removed — leaf strips compute elapsed via useElapsedSeconds(busyStartedAt). */
    elapsedSec: 0,
  };
}

export type ConsoleStateHandle = ReturnType<typeof useConsoleState>;
