import type { ReactNode } from "react";
import { ConfirmProvider } from "./ConfirmContext";
import { ConsoleAuthProvider } from "./ConsoleAuthContext";
import { ConsoleControlsProvider } from "./ConsoleControlsContext";
import { ConsoleNavProvider } from "./ConsoleNavContext";
import { ConsoleRemoteProvider } from "./ConsoleRemoteContext";
import { ConsoleTelemetryProvider } from "./ConsoleTelemetryContext";

/**
 * Public / shell-level providers safe to mount on `/login` and during initial session boot.
 * Holds only theme/responsive nav preferences, global confirm modal host, and session auth state.
 */
export function AppShellProviders({ children }: { children: ReactNode }) {
  return (
    <ConsoleNavProvider>
      <ConfirmProvider>
        <ConsoleAuthProvider>{children}</ConsoleAuthProvider>
      </ConfirmProvider>
    </ConsoleNavProvider>
  );
}

/**
 * Authenticated workspace providers — mounted ONLY inside the unlocked console route.
 * Unmounting on lock/logout automatically tears down VCP timers, telemetry polling, and realtime sockets.
 */
export function AuthenticatedConsoleProviders({ children }: { children: ReactNode }) {
  return (
    <ConsoleControlsProvider>
      <ConsoleTelemetryProvider>
        <ConsoleRemoteProvider>{children}</ConsoleRemoteProvider>
      </ConsoleTelemetryProvider>
    </ConsoleControlsProvider>
  );
}

/**
 * Full composed console providers (backwards-compatible wrapper combining public + authenticated layers).
 */
export function ConsoleProviders({ children }: { children: ReactNode }) {
  return (
    <AppShellProviders>
      <AuthenticatedConsoleProviders>{children}</AuthenticatedConsoleProviders>
    </AppShellProviders>
  );
}
