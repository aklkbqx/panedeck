import { useCallback, useEffect, useRef, useState } from "react";
import { useVisualViewportInset } from "../../hooks/useVisualViewportInset";
import { useWakeLock } from "../../hooks/useWakeLock";
import { useConsoleAuth } from "../../state/ConsoleAuthContext";
import { useConsoleRemote } from "../../state/ConsoleRemoteContext";
import { updateRemoteTelemetry } from "../../state/remote-telemetry-store";
import { RemoteClipboardModal } from "./RemoteClipboardModal";
import { RemoteDesktopCanvas } from "./RemoteDesktopCanvas";
import {
  RemoteKeyboardCapture,
  usePhysicalKeyboardForward,
  useStickyModifiers,
} from "./RemoteKeyboardCapture";
import { RemoteQuickDeckSheet } from "./RemoteQuickDeckSheet";
import { RemoteTouchpadSurface } from "./RemoteTouchpadSurface";

export { RemoteMinimizedBar } from "./RemoteMinimizedBar";

function useStageAutoCollapse(active: boolean, keyboardOpen: boolean) {
  const [barExpanded, setBarExpanded] = useState(true);
  useEffect(() => {
    if (!active || !barExpanded || keyboardOpen) return;
    const id = setTimeout(() => setBarExpanded(false), 4500);
    return () => clearTimeout(id);
  }, [active, barExpanded, keyboardOpen]);
  return { barExpanded, setBarExpanded };
}

interface RemoteStageBodyProps {
  vv: ReturnType<typeof useVisualViewportInset>;
  barExpanded: boolean;
  setBarExpanded: (next: boolean) => void;
  clipboardOpen: boolean;
  quickDeckOpen: boolean;
  stepUpOpen: boolean;
  setClipboardOpen: (next: boolean) => void;
  setQuickDeckOpen: (next: boolean) => void;
  mods: ReturnType<typeof useStickyModifiers>;
  toggleSoftKeyboard: () => void;
  onUserGesture: () => void;
}

function RemoteStageBody({
  vv,
  barExpanded,
  setBarExpanded,
  clipboardOpen,
  quickDeckOpen,
  stepUpOpen,
  setClipboardOpen,
  setQuickDeckOpen,
  mods,
  toggleSoftKeyboard,
  onUserGesture,
}: RemoteStageBodyProps) {
  const remote = useConsoleRemote();
  if (remote.activeProvider === "touchpad-only") {
    return (
      <RemoteTouchpadSurface
        stickyMods={mods.stickyMods}
        onTapModifier={mods.handleTapModifier}
        onConsumeOneShot={mods.consumeOneShotMods}
        onClearStickyMods={mods.clearStickyMods}
        onOpenKeyboard={toggleSoftKeyboard}
        onOpenQuickDeck={() => setQuickDeckOpen(true)}
        onUserGesture={onUserGesture}
      />
    );
  }
  return (
    <RemoteDesktopCanvas
      hostOs={remote.activeHost?.os ?? "windows"}
      vvWidth={vv.viewportWidth}
      vvHeight={vv.viewportHeight}
      keyboardOpen={vv.keyboardOpen}
      barExpanded={barExpanded}
      onBarExpandedChange={setBarExpanded}
      interactionsBlocked={clipboardOpen || quickDeckOpen || stepUpOpen}
      stickyMods={mods.stickyMods}
      onTapModifier={mods.handleTapModifier}
      onConsumeOneShot={mods.consumeOneShotMods}
      onClearStickyMods={mods.clearStickyMods}
      onToggleKeyboard={toggleSoftKeyboard}
      onOpenClipboard={() => setClipboardOpen(true)}
      onOpenQuickDeck={() => setQuickDeckOpen(true)}
      onUserGesture={onUserGesture}
    />
  );
}

/**
 * Fullscreen Mobile & Desktop Remote Control Stage coordinator.
 * Keeps video HUD in dark optical chrome (`data-theme="dark"`) while Touchpad-Only stays theme-aware.
 */
export function RemoteStage() {
  const { stepUpOpen } = useConsoleAuth();
  const remote = useConsoleRemote();
  const vv = useVisualViewportInset(remote.isFullscreenActive);
  const wakeLock = useWakeLock(remote.isFullscreenActive);
  const { barExpanded, setBarExpanded } = useStageAutoCollapse(remote.isFullscreenActive, vv.keyboardOpen);

  const [clipboardOpen, setClipboardOpen] = useState(false);
  const [quickDeckOpen, setQuickDeckOpen] = useState(false);
  const hiddenInputRef = useRef<HTMLInputElement | null>(null);
  const mods = useStickyModifiers();

  useEffect(() => {
    if (remote.isFullscreenActive) updateRemoteTelemetry({ wakeLockStatus: wakeLock.status });
  }, [remote.isFullscreenActive, wakeLock.status]);

  const toggleSoftKeyboard = useCallback(() => {
    const el = hiddenInputRef.current;
    if (!el) return;
    if (document.activeElement === el) el.blur();
    else el.focus({ preventScroll: true });
  }, []);

  const { clearStickyMods } = mods;
  useEffect(() => {
    if (!remote.isFullscreenActive || typeof window === "undefined") return;
    const handleClear = () => {
      clearStickyMods();
    };
    const handleVis = () => {
      if (document.visibilityState === "hidden") handleClear();
    };
    window.addEventListener("blur", handleClear);
    document.addEventListener("visibilitychange", handleVis);
    return () => {
      window.removeEventListener("blur", handleClear);
      document.removeEventListener("visibilitychange", handleVis);
    };
  }, [clearStickyMods, remote.isFullscreenActive]);

  usePhysicalKeyboardForward({
    active: remote.isFullscreenActive && !clipboardOpen && !quickDeckOpen && !stepUpOpen,
    hiddenInputRef,
    stickyMods: mods.stickyMods,
    onKey: remote.sendKey,
    onConsumeOneShot: mods.consumeOneShotMods,
  });

  if (!remote.isFullscreenActive) return null;

  return (
    <div
      data-remote-stage="true"
      style={{
        height: `${vv.viewportHeight}px`,
        transform: vv.offsetTop ? `translate3d(0, ${vv.offsetTop}px, 0)` : undefined,
      }}
      className="fixed inset-x-0 top-0 z-40 overflow-hidden bg-black text-ink select-none"
    >
      <RemoteKeyboardCapture
        inputRef={hiddenInputRef}
        stickyMods={mods.stickyMods}
        onKey={remote.sendKey}
        onTextUtf8={remote.sendTextUtf8}
        onConsumeOneShot={mods.consumeOneShotMods}
      />
      <RemoteStageBody
        vv={vv}
        barExpanded={barExpanded}
        setBarExpanded={setBarExpanded}
        clipboardOpen={clipboardOpen}
        quickDeckOpen={quickDeckOpen}
        stepUpOpen={stepUpOpen}
        setClipboardOpen={setClipboardOpen}
        setQuickDeckOpen={setQuickDeckOpen}
        mods={mods}
        toggleSoftKeyboard={toggleSoftKeyboard}
        onUserGesture={wakeLock.requestOnGesture}
      />
      <RemoteClipboardModal
        open={clipboardOpen}
        onOpenChange={setClipboardOpen}
        onSendToHost={remote.sendClipboardSet}
        onFetchFromHost={remote.requestClipboardGet}
      />
      <RemoteQuickDeckSheet open={quickDeckOpen} onOpenChange={setQuickDeckOpen} />
    </div>
  );
}
