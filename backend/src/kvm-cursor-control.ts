import type { SplitLayout, SplitModeConfig } from "./config";
import type { DdcRunner } from "./ddc";

export type CursorTargetScreen = "current" | "mac" | "windows";

export interface DeskflowCursorLogState {
  activeScreen: string;
  locked: boolean;
}

// macOS hid_to_macos_keycode maps HID 70->F13(105), 71->F14(107), 72->F15(113)
export const HID_F13 = 70;
export const HID_F14 = 71;
export const HID_F15 = 72;

/** Parses both active screen and cursor-lock state from Deskflow server log tail. */
export function parseDeskflowCursorState(
  logContent: string | null | undefined,
  fallbackScreen: string,
  seed?: { activeScreen?: string | null; locked?: boolean }
): DeskflowCursorLogState {
  let activeScreen = seed?.activeScreen?.trim() || fallbackScreen;
  let locked = Boolean(seed?.locked);
  if (!logContent) return { activeScreen, locked };

  const lines = logContent.split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    if (line.includes("started server, waiting for clients") || line.includes("stopped server")) {
      activeScreen = fallbackScreen;
      locked = false;
      continue;
    }
    if (line.includes("default computer lock is on")) {
      locked = true;
      continue;
    }
    if (line.includes("accepted client connection")) {
      activeScreen = fallbackScreen;
      continue;
    }
    if (line.includes("cursor locked to current computer")) {
      locked = true;
      continue;
    }
    if (line.includes("cursor unlocked from current computer")) {
      locked = false;
      continue;
    }
    const m = line.match(/(?:switch|jump) from "[^"]+" to "([^"]+)"/);
    if (m?.[1]) activeScreen = m[1];
  }

  return { activeScreen, locked };
}

/** Sends a zero-modifier HID key tap via panedeck-hw native CGEventPost. */
export async function sendPanedeckKeyTap(
  ddc: Pick<DdcRunner, "run">,
  hid: number,
  waitMs: (ms: number) => Promise<void>
): Promise<boolean> {
  const down = await ddc.run(["input", "key", String(hid), "0", "1"]);
  await waitMs(35);
  const up = await ddc.run(["input", "key", String(hid), "0", "0"]);
  return down.ok !== false && up.ok !== false;
}

/** Pushes the pointer across the configured Split seam to trigger Deskflow screen switch cleanly. */
export async function pushCursorAcrossEdge(
  ddc: Pick<DdcRunner, "run">,
  opts: {
    fromMac: boolean;
    layout: SplitLayout;
    waitMs: (ms: number) => Promise<void>;
  }
): Promise<void> {
  if (opts.fromMac) {
    const goRight = opts.layout !== "mac-right";
    await ddc.run(["input", "mouse-abs", goRight ? "65535" : "0", "32768", "0"]);
    const dx = goRight ? "25" : "-25";
    for (let i = 0; i < 12; i++) {
      await ddc.run(["input", "mouse-rel", dx, "0"]);
      await opts.waitMs(45);
    }
    return;
  }

  const dx = opts.layout === "mac-right" ? "400" : "-400";
  for (let i = 0; i < 10; i++) {
    await ddc.run(["input", "mouse-rel", dx, "0"]);
    await opts.waitMs(40);
  }
}

async function pollLogCondition(
  maxChecks: number,
  intervalMs: number,
  waitMs: (ms: number) => Promise<void>,
  check: () => boolean
): Promise<boolean> {
  for (let i = 0; i < maxChecks; i++) {
    await waitMs(intervalMs);
    if (check()) return true;
  }
  return false;
}

/**
 * Switches Deskflow target screen and/or toggles cursor lock WITHOUT restarting deskflow-core.
 * Zero server restart prevents the cursor from bouncing back to macmini on Lock ON/OFF.
 */
export async function executeZeroRestartCursorControl(opts: {
  ddc: Pick<DdcRunner, "run">;
  split: SplitModeConfig;
  target: CursorTargetScreen;
  targetLocked: boolean;
  readLogTail: () => string | null;
  waitMs: (ms: number) => Promise<void>;
  seedState?: { activeScreen?: string | null; locked?: boolean };
}): Promise<{ ok: boolean; activeScreen: string; locked: boolean; error?: string }> {
  const { ddc, split, target, targetLocked, readLogTail, waitMs, seedState } = opts;
  const macName = split.macScreenName;
  const winName = split.windowsScreenName;
  const layout: SplitLayout = split.layout === "mac-right" ? "mac-right" : "mac-left";
  const readState = () => parseDeskflowCursorState(readLogTail(), macName, seedState);

  let st = readState();
  const desiredScreen = target === "mac" ? macName : target === "windows" ? winName : st.activeScreen;

  if (desiredScreen !== st.activeScreen) {
    let unlockedTemporarily = false;
    if (st.locked) {
      const unlockTapped = await sendPanedeckKeyTap(ddc, HID_F14, waitMs);
      if (!unlockTapped) {
        return { ok: false, activeScreen: st.activeScreen, locked: st.locked, error: "hotkey_unlock_failed" };
      }
      unlockedTemporarily = true;
      await pollLogCondition(6, 45, waitMs, () => !readState().locked);
      st = readState();
    }

    const switchHid = desiredScreen === macName ? HID_F13 : HID_F15;
    await sendPanedeckKeyTap(ddc, switchHid, waitMs);
    let switched = await pollLogCondition(5, 50, waitMs, () => readState().activeScreen === desiredScreen);
    if (!switched) {
      await pushCursorAcrossEdge(ddc, { fromMac: st.activeScreen === macName, layout, waitMs });
      switched = await pollLogCondition(6, 60, waitMs, () => readState().activeScreen === desiredScreen);
    }
    st = readState();
    if (!switched && st.activeScreen !== desiredScreen) {
      if (unlockedTemporarily && targetLocked && !st.locked) {
        await sendPanedeckKeyTap(ddc, HID_F14, waitMs);
        await pollLogCondition(4, 45, waitMs, () => readState().locked);
        st = readState();
      }
      return { ok: false, activeScreen: st.activeScreen, locked: st.locked, error: "screen_switch_failed" };
    }
  }

  if (st.locked !== targetLocked) {
    const lockTapped = await sendPanedeckKeyTap(ddc, HID_F14, waitMs);
    if (!lockTapped) {
      return { ok: false, activeScreen: st.activeScreen, locked: st.locked, error: "hotkey_lock_failed" };
    }
    await pollLogCondition(6, 45, waitMs, () => readState().locked === targetLocked);
    st = readState();
  }

  const ok = st.locked === targetLocked && (target === "current" || st.activeScreen === desiredScreen);
  return {
    ok,
    activeScreen: st.activeScreen,
    locked: st.locked,
    ...(st.locked !== targetLocked ? { error: "cursor_lock_toggle_unconfirmed" } : {}),
  };
}
