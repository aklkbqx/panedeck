import { AppShell, PasskeyEnrollBanner } from "./shell/AppShell";

export { PasskeyEnrollBanner };

/**
 * Primary authenticated workspace container.
 * Delegates cleanly to the responsive Sidebar Shell (`AppShell`) with zero
 * prop-drilling mega-objects and zero render-phase ref mutations.
 */
export function ConsoleWorkspace() {
  return <AppShell />;
}
