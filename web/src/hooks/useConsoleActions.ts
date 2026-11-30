import { useCallback, useEffect, useRef } from "react";
import type { InputEntry, PresetEntry } from "../lib/api";
import {
  runSelectAudioOutput,
  runStopAllWorkflow,
  runSwapLayout,
  runToggleAudio,
  runToggleDeskflow,
  runWakeWindows,
} from "./console-bridge-actions";
import {
  runFixMirror,
  runPreset,
  runResetPicture,
  runRouteUsb,
  runSendVcp,
  runSwitchInput,
  runToggleMute,
  scheduleSliderChange,
} from "./console-display-actions";
import { runActivateMode, runLogout } from "./console-mode-actions";
import type { ConsoleStateHandle } from "./useConsoleState";

export type ConsoleActionsHandle = ReturnType<typeof useConsoleActions>;

export function useConsoleActions(cs: ConsoleStateHandle) {
  const csRef = useRef(cs);
  csRef.current = cs;
  const { authState, load, settingsOpen, setupOpen } = cs;

  const handleLogout = useCallback(() => runLogout(csRef.current), []);
  const handleActivateMode = useCallback(
    (modeId: "mac" | "split" | "windows") => runActivateMode(csRef.current, modeId),
    []
  );
  const handleToggleDeskflow = useCallback(() => runToggleDeskflow(csRef.current), []);
  const handleSelectAudioOutput = useCallback(
    (deviceName: string) => runSelectAudioOutput(csRef.current, deviceName),
    []
  );
  const handleToggleAudio = useCallback(() => runToggleAudio(csRef.current), []);
  const handleStopAllWorkflow = useCallback(() => runStopAllWorkflow(csRef.current), []);
  const handleSwapLayout = useCallback(() => runSwapLayout(csRef.current), []);
  const handleWakeWindows = useCallback(() => runWakeWindows(csRef.current), []);
  const handleSwitchInput = useCallback(
    (inp: InputEntry) => runSwitchInput(csRef.current, inp),
    []
  );
  const handleRouteUsb = useCallback(
    (target: "mac" | "windows") => runRouteUsb(csRef.current, target),
    []
  );
  const handleFixMirror = useCallback(() => runFixMirror(csRef.current), []);
  const handleSliderChange = useCallback(
    (vcp: "0x10" | "0x12" | "0x62", val: number) => scheduleSliderChange(csRef.current, vcp, val),
    []
  );
  const handleToggleMute = useCallback(() => runToggleMute(csRef.current), []);
  const handleSendVcp = useCallback(
    (code: string, value: number, label: string) => runSendVcp(csRef.current, code, value, label),
    []
  );
  const handleRunPreset = useCallback(
    (preset: PresetEntry) => runPreset(csRef.current, preset),
    []
  );
  const handleResetPicture = useCallback(() => runResetPicture(csRef.current), []);

  useEffect(() => {
    if (authState !== "unlocked") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || settingsOpen || setupOpen) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      if (e.key === "1") void handleActivateMode("mac");
      else if (e.key === "2") void handleActivateMode("split");
      else if (e.key === "3") void handleActivateMode("windows");
      else if (e.key.toLowerCase() === "r") void load();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [authState, handleActivateMode, load, settingsOpen, setupOpen]);

  return {
    handleLogout,
    handleActivateMode,
    handleToggleDeskflow,
    handleSelectAudioOutput,
    handleToggleAudio,
    handleStopAllWorkflow,
    handleSwapLayout,
    handleWakeWindows,
    handleSwitchInput,
    handleRouteUsb,
    handleFixMirror,
    handleSliderChange,
    handleToggleMute,
    handleSendVcp,
    handleRunPreset,
    handleResetPicture,
  };
}
