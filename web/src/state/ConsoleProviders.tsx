import type { ReactNode } from "react";
import { ConsoleAuthProvider } from "./ConsoleAuthContext";
import { ConsoleControlsProvider } from "./ConsoleControlsContext";
import { ConsoleNavProvider } from "./ConsoleNavContext";
import { ConsoleTelemetryProvider } from "./ConsoleTelemetryContext";

/**
 * Composes all scoped PaneDeck console providers in strict acyclic dependency order:
 * Nav (theme/breakpoints/views) -> Auth (session/coalesced step-up) -> Controls (VCP store) -> Telemetry (state/WS/load).
 */
export function ConsoleProviders({ children }: { children: ReactNode }) {
  return (
    <ConsoleNavProvider>
      <ConsoleAuthProvider>
        <ConsoleControlsProvider>
          <ConsoleTelemetryProvider>{children}</ConsoleTelemetryProvider>
        </ConsoleControlsProvider>
      </ConsoleAuthProvider>
    </ConsoleNavProvider>
  );
}
