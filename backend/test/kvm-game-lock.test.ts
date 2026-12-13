import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { createApp } from "../src/app";
import { defaultSplitConfig, type PeerRelayConfig, type SplitModeConfig } from "../src/config";
import { SystemLogger, type LogEntry } from "../src/logger";
import { makeMockAudio, makeMockKvm, tempCfg } from "./helpers";
import {
  executeZeroRestartCursorControl,
  HID_F13,
  HID_F14,
  HID_F15,
  parseDeskflowCursorState,
} from "../src/kvm-cursor-control";
import {
  createKvmGameLockController,
  parseDeskflowActiveScreen,
} from "../src/kvm-game-lock";

const BASE_SPLIT: SplitModeConfig = {
  ...defaultSplitConfig(),
  macScreenName: "macmini",
  windowsScreenName: "AKLKBQX",
  autoGameLock: true,
};

const BASE_PEER: PeerRelayConfig = {
  enabled: true,
  windowsUrl: "http://192.168.8.200:3850",
  token: "test-token-1234567890",
};

const FAKE_PATHS = {
  dir: "/tmp/deskflow-test",
  settingsFile: "/tmp/deskflow-test/Deskflow.conf",
  layoutFile: "/tmp/deskflow-test/deskflow-server.conf",
  plistPath: "/tmp/deskflow-test/org.deskflow.server.plist",
};

describe("KVM Hybrid Auto Game-Lock Controller", () => {
  it("parses Deskflow active screen from switch lines and resets on server restart/connect", () => {
    expect(parseDeskflowActiveScreen("", "macmini")).toBe("macmini");
    expect(
      parseDeskflowActiveScreen(
        [
          '[2026-12-09T18:52:50] INFO: accepted client connection',
          '[2026-12-09T18:53:45] INFO: switch from "macmini" to "AKLKBQX" at 0,647',
        ].join("\n"),
        "macmini"
      )
    ).toBe("AKLKBQX");
    expect(
      parseDeskflowActiveScreen(
        [
          '[2026-12-09T18:53:45] INFO: switch from "macmini" to "AKLKBQX" at 0,647',
          '[2026-12-09T18:53:55] INFO: switch from "AKLKBQX" to "macmini" at 2554,700',
        ].join("\n"),
        "macmini"
      )
    ).toBe("macmini");
    expect(
      parseDeskflowActiveScreen(
        [
          '[2026-12-09T18:53:45] INFO: switch from "macmini" to "AKLKBQX" at 0,647',
          '[2026-12-09T19:00:00] INFO: accepted client connection',
        ].join("\n"),
        "macmini"
      )
    ).toBe("macmini");

    expect(
      parseDeskflowCursorState(
        [
          '[2026-12-09T21:20:56.979] INFO: accepted client connection',
          '[2026-12-09T21:20:58.311] INFO: cursor locked to current computer',
          '[2026-12-09T21:20:59.286] INFO: cursor unlocked from current computer',
          '[2026-12-09T21:20:59.746] INFO: switch from "macmini" to "AKLKBQX" at 0,756',
          '[2026-12-09T21:21:01.000] INFO: cursor locked to current computer',
        ].join("\n"),
        "macmini"
      )
    ).toEqual({ activeScreen: "AKLKBQX", locked: true });
  });

  it("switches screens via F13/F15 or normalized edge push fallback and locks via F14 with zero server restart", async () => {
    const inputs: string[][] = [];
    let logTail = '[2026-12-09T21:20:56] INFO: accepted client connection';
    let allowF15Switch = true;

    const fakeDdc = {
      async run(args: string[]) {
        inputs.push(args);
        if (args[0] === "input" && args[1] === "key" && args[4] === "1") {
          const hid = Number(args[2]);
          if (hid === HID_F14) {
            const currentlyLocked = parseDeskflowCursorState(logTail, "macmini").locked;
            logTail += currentlyLocked
              ? "\n[2026-12-09T21:20:58] INFO: cursor unlocked from current computer"
              : "\n[2026-12-09T21:20:58] INFO: cursor locked to current computer";
          } else if (hid === HID_F15 && allowF15Switch) {
            logTail += '\n[2026-12-09T21:20:59] INFO: switch from "macmini" to "AKLKBQX" at 0,720';
          } else if (hid === HID_F13) {
            logTail += '\n[2026-12-09T21:21:00] INFO: switch from "AKLKBQX" to "macmini" at 2558,720';
          }
        }
        if (!allowF15Switch && args[0] === "input" && args[1] === "mouse-rel" && args[2] === "25") {
          logTail += '\n[2026-12-09T21:21:05] INFO: switch from "macmini" to "AKLKBQX" at 0,720';
        }
        return { ok: true };
      },
    };

    // 1. Move to Windows + Lock ON via F15 + F14 (zero server restart)
    const winLockRes = await executeZeroRestartCursorControl({
      ddc: fakeDdc,
      split: BASE_SPLIT,
      target: "windows",
      targetLocked: true,
      readLogTail: () => logTail,
      waitMs: async () => {},
    });
    expect(winLockRes).toEqual({ ok: true, activeScreen: "AKLKBQX", locked: true });
    expect(inputs.some((a) => a[1] === "key" && a[2] === String(HID_F15))).toBe(true);
    expect(inputs.some((a) => a[1] === "key" && a[2] === String(HID_F14))).toBe(true);

    // 2. Move locked cursor from Windows -> Mac: unlocks F14 -> switches F13 -> re-locks F14 on Mac
    const macLockRes = await executeZeroRestartCursorControl({
      ddc: fakeDdc,
      split: BASE_SPLIT,
      target: "mac",
      targetLocked: true,
      readLogTail: () => logTail,
      waitMs: async () => {},
    });
    expect(macLockRes).toEqual({ ok: true, activeScreen: "macmini", locked: true });

    // 3. When running Deskflow has no F15 binding, edge-push fallback completes switch cleanly
    allowF15Switch = false;
    inputs.length = 0;
    const edgeRes = await executeZeroRestartCursorControl({
      ddc: fakeDdc,
      split: BASE_SPLIT,
      target: "windows",
      targetLocked: false,
      readLogTail: () => logTail,
      waitMs: async () => {},
    });
    expect(edgeRes).toEqual({ ok: true, activeScreen: "AKLKBQX", locked: false });
    expect(inputs.some((a) => a[1] === "mouse-abs" && a[2] === "65535")).toBe(true);
    expect(inputs.some((a) => a[1] === "mouse-rel" && a[2] === "25")).toBe(true);
  });

  it("auto game-lock locks ONLY when cursor is on Windows, unlocks when moving back to Mac, and debounces exit by 4000ms", async () => {
    let clockMs = 10_000;
    let logTail = '[2026-12-09T19:00:00] INFO: switch from "AKLKBQX" to "macmini" at 2554,500';
    let gameState = { ok: true, shouldLock: true, reason: "cursor_clipped", processName: "javaw" };
    const appliedLocks: boolean[] = [];

    const ctrl = createKvmGameLockController({
      paths: FAKE_PATHS,
      now: () => clockMs,
      pollIntervalMs: 60_000,
      unlockDebounceMs: 4000,
      readLogTail: () => logTail,
      applyLockState: async (locked) => {
        appliedLocks.push(locked);
        return true;
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify(gameState), { status: 200 })) as unknown as typeof fetch,
    });

    try {
      ctrl.syncContext({
        split: BASE_SPLIT,
        peerRelay: BASE_PEER,
        serverRunning: true,
        windowsClientConnected: true,
      });

      // Cursor is still on macmini while Windows game runs -> must NOT lock user on Mac
      await ctrl.tick();
      expect(appliedLocks).toEqual([]);
      expect(ctrl.getStatus().locked).toBe(false);
      expect(ctrl.getStatus().activeScreen).toBe("macmini");

      // Cursor enters AKLKBQX (Windows) -> locks onto AKLKBQX without bouncing
      logTail = '[2026-12-09T19:00:05] INFO: switch from "macmini" to "AKLKBQX" at 0,500';
      await ctrl.tick();
      expect(appliedLocks).toEqual([true]);
      expect(ctrl.getStatus().activeScreen).toBe("AKLKBQX");
      expect(ctrl.getStatus().locked).toBe(true);
      expect(ctrl.getStatus().lockedScreen).toBe("AKLKBQX");
      expect(ctrl.getStatus().processName).toBe("javaw");
      expect(ctrl.getStatus().reason).toBe("cursor_clipped");

      // Transient non-game state before 4000ms debounce while still on AKLKBQX -> stays locked
      gameState = { ok: true, shouldLock: false, reason: "none", processName: "" };
      clockMs += 2500;
      await ctrl.tick();
      expect(appliedLocks).toEqual([true]);
      expect(ctrl.getStatus().locked).toBe(true);

      // After >= 4000ms debounce -> disengages lock
      clockMs += 1600;
      await ctrl.tick();
      expect(appliedLocks).toEqual([true, false]);
      expect(ctrl.getStatus().locked).toBe(false);
      expect(ctrl.getStatus().lockedScreen).toBeNull();
      expect(ctrl.getStatus().processName).toBeNull();
      expect(ctrl.getStatus().reason).toBeNull();

      // Re-lock on Windows, then user unlocks via F14 and returns to Mac -> Auto does not keep locking Mac
      gameState = { ok: true, shouldLock: true, reason: "cursor_clipped", processName: "javaw" };
      await ctrl.tick();
      expect(ctrl.getStatus().locked).toBe(true);
      logTail = '[2026-12-09T19:00:20] INFO: switch from "AKLKBQX" to "macmini" at 2554,500';
      await ctrl.tick();
      expect(ctrl.getStatus().locked).toBe(false);
      expect(appliedLocks).toEqual([true, false, true, false]);
    } finally {
      ctrl.stop();
    }
  });

  it("supports manual on/off override and resumes auto game detection on auto", async () => {
    let clockMs = 20_000;
    const logTail = '[2026-12-09T19:00:05] INFO: switch from "macmini" to "AKLKBQX" at 0,500';
    let gameState = { ok: true, shouldLock: false, reason: "none", processName: "" };
    const appliedLocks: boolean[] = [];

    const ctrl = createKvmGameLockController({
      paths: FAKE_PATHS,
      now: () => clockMs,
      pollIntervalMs: 60_000,
      unlockDebounceMs: 4000,
      readLogTail: () => logTail,
      applyLockState: async (locked) => {
        appliedLocks.push(locked);
        return true;
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify(gameState), { status: 200 })) as unknown as typeof fetch,
    });

    try {
      ctrl.syncContext({
        split: BASE_SPLIT,
        peerRelay: BASE_PEER,
        serverRunning: true,
        windowsClientConnected: true,
      });

      const manualOn = await ctrl.setManualLock("on", BASE_SPLIT, BASE_PEER);
      expect(manualOn.ok).toBe(true);
      expect(manualOn.gameLock.locked).toBe(true);
      expect(manualOn.gameLock.manualOverride).toBe("on");
      expect(appliedLocks).toEqual([true]);

      // Auto tick must NOT unlock while manual override is "on"
      clockMs += 10_000;
      await ctrl.tick();
      expect(ctrl.getStatus().locked).toBe(true);
      expect(appliedLocks).toEqual([true]);

      // Returning to "auto" unlocks when no game is active
      const backToAuto = await ctrl.setManualLock("auto", BASE_SPLIT, BASE_PEER);
      expect(backToAuto.ok).toBe(true);
      expect(backToAuto.gameLock.manualOverride).toBeNull();
      expect(backToAuto.gameLock.locked).toBe(false);
      expect(appliedLocks).toEqual([true, false]);

      // And auto re-locks immediately once a strong game signal is detected
      gameState = { ok: true, shouldLock: true, reason: "d3d_fullscreen", processName: "cs2" };
      await ctrl.tick();
      expect(ctrl.getStatus().locked).toBe(true);
      expect(appliedLocks).toEqual([true, false, true]);
    } finally {
      ctrl.stop();
    }
  });

  it("handles jump-from, default computer lock is on, and 2-tick debounce for cursor_hidden", async () => {
    expect(
      parseDeskflowCursorState(
        [
          '[2026-12-13T10:00:00] INFO: switch from "macmini" to "AKLKBQX" at 0,500',
          '[2026-12-13T10:00:05] INFO: default computer lock is on',
          '[2026-12-13T10:00:10] INFO: jump from "AKLKBQX" to "macmini" at 2560,720',
        ].join("\n"),
        "macmini"
      )
    ).toEqual({ activeScreen: "macmini", locked: true });

    let clockMs = 100_000;
    let logTail = [
      '[2026-12-13T10:00:00] INFO: switch from "macmini" to "AKLKBQX" at 0,500',
      '[2026-12-13T10:00:01] INFO: default computer lock is on',
    ].join("\n");
    let gameState = { ok: true, shouldLock: false, reason: "none", processName: "" };
    const appliedLocks: boolean[] = [];

    const ctrl = createKvmGameLockController({
      paths: FAKE_PATHS,
      now: () => clockMs,
      pollIntervalMs: 60_000,
      unlockDebounceMs: 4000,
      lockAcquireDebounceMs: 1200,
      readLogTail: () => logTail,
      applyLockState: async (locked) => {
        appliedLocks.push(locked);
        return true;
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify(gameState), { status: 200 })) as unknown as typeof fetch,
    });

    try {
      ctrl.syncContext({
        split: BASE_SPLIT,
        peerRelay: BASE_PEER,
        serverRunning: true,
        windowsClientConnected: true,
      });

      // Reconciles "default computer lock is on" as locked=true
      await ctrl.tick();
      expect(ctrl.getStatus().locked).toBe(true);

      // Clear lock after unlock debounce
      clockMs += 5000;
      await ctrl.tick();
      expect(ctrl.getStatus().locked).toBe(false);
      expect(appliedLocks).toEqual([false]);

      // cursor_hidden requires 2 consecutive ticks AND >= 1200ms before locking
      gameState = { ok: true, shouldLock: true, reason: "cursor_hidden", processName: "cs2" };
      await ctrl.tick();
      expect(ctrl.getStatus().locked).toBe(false);
      expect(appliedLocks).toEqual([false]);

      clockMs += 800;
      await ctrl.tick();
      expect(ctrl.getStatus().locked).toBe(false);

      clockMs += 500;
      await ctrl.tick();
      expect(ctrl.getStatus().locked).toBe(true);
      expect(appliedLocks).toEqual([false, true]);
    } finally {
      ctrl.stop();
    }
  });

  it("applies retry backoff on failed applyLockState and avoids double-restart when switching manual on to auto during active game", async () => {
    let clockMs = 30_000;
    const gameState = { ok: true, shouldLock: true, reason: "cursor_clipped", processName: "javaw" };
    let failApply = true;
    const appliedLocks: boolean[] = [];

    const ctrl = createKvmGameLockController({
      paths: FAKE_PATHS,
      now: () => clockMs,
      pollIntervalMs: 60_000,
      unlockDebounceMs: 4000,
      retryBackoffMs: 3000,
      readLogTail: () => '[2026-12-09T19:00:05] INFO: switch from "macmini" to "AKLKBQX" at 0,500',
      applyLockState: async (locked) => {
        appliedLocks.push(locked);
        return !failApply;
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify(gameState), { status: 200 })) as unknown as typeof fetch,
    });

    try {
      ctrl.syncContext({
        split: BASE_SPLIT,
        peerRelay: BASE_PEER,
        serverRunning: true,
        windowsClientConnected: true,
      });

      // Failed apply triggers 3000ms backoff -> subsequent ticks before 3000ms skip applyLockState
      await ctrl.tick();
      expect(appliedLocks).toEqual([true]);
      expect(ctrl.getStatus().locked).toBe(false);

      clockMs += 1500;
      await ctrl.tick();
      expect(appliedLocks).toEqual([true]);

      // Past backoff window -> retries and locks
      failApply = false;
      clockMs += 1600;
      await ctrl.tick();
      expect(appliedLocks).toEqual([true, true]);
      expect(ctrl.getStatus().locked).toBe(true);

      // Unlock via manual "off", then manual "on", then switch to "auto" while game is still active:
      // switching to "auto" while already locked must adopt game state with ZERO extra applyLockState restarts
      await ctrl.setManualLock("off", BASE_SPLIT, BASE_PEER);
      await ctrl.setManualLock("on", BASE_SPLIT, BASE_PEER);
      const countBeforeAuto = appliedLocks.length;
      const autoRes = await ctrl.setManualLock("auto", BASE_SPLIT, BASE_PEER);
      expect(autoRes.ok).toBe(true);
      expect(autoRes.gameLock.manualOverride).toBeNull();
      expect(autoRes.gameLock.locked).toBe(true);
      expect(autoRes.gameLock.reason).toBe("cursor_clipped");
      expect(autoRes.gameLock.processName).toBe("javaw");
      expect(appliedLocks.length).toBe(countBeforeAuto);
    } finally {
      ctrl.stop();
    }
  });

  it("supports choosing active host target with lock preservation/transfer and rejects offline Windows switches", async () => {
    const ops: Array<{ locked: boolean; target: string }> = [];
    let currentScreen = "macmini";
    let windowsConnected = false;

    const ctrl = createKvmGameLockController({
      paths: FAKE_PATHS,
      pollIntervalMs: 60_000,
      readLogTail: () =>
        currentScreen === "AKLKBQX"
          ? '[2026-12-09T21:00:00] INFO: switch from "macmini" to "AKLKBQX" at 0,500'
          : '[2026-12-09T21:00:00] INFO: accepted client connection',
      applyCursorControl: async ({ locked, target }) => {
        ops.push({ locked, target });
        if (target === "windows") currentScreen = "AKLKBQX";
        if (target === "mac") currentScreen = "macmini";
        return { ok: true, activeScreen: currentScreen, locked };
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, shouldLock: false }), { status: 200 })) as unknown as typeof fetch,
    });

    try {
      ctrl.syncContext({
        split: BASE_SPLIT,
        peerRelay: BASE_PEER,
        serverRunning: true,
        windowsClientConnected: false,
      });

      // Cannot switch cursor to Windows while client is disconnected
      const offlineRes = await ctrl.setManualLock("keep", BASE_SPLIT, BASE_PEER, "windows");
      expect(offlineRes.ok).toBe(false);
      expect(offlineRes.error).toBe("windows_client_disconnected");

      windowsConnected = true;
      ctrl.syncContext({
        split: BASE_SPLIT,
        peerRelay: BASE_PEER,
        serverRunning: true,
        windowsClientConnected: windowsConnected,
      });

      // Lock current screen ("macmini") cleanly without jumping to Windows
      const lockMac = await ctrl.setManualLock("on", BASE_SPLIT, BASE_PEER, "current");
      expect(lockMac.ok).toBe(true);
      expect(lockMac.gameLock.activeScreen).toBe("macmini");
      expect(lockMac.gameLock.lockedScreen).toBe("macmini");
      expect(lockMac.gameLock.locked).toBe(true);

      // Selecting Windows while locked moves control to AKLKBQX AND keeps lock engaged on AKLKBQX
      const moveLockedToWin = await ctrl.setManualLock("keep", BASE_SPLIT, BASE_PEER, "windows");
      expect(moveLockedToWin.ok).toBe(true);
      expect(moveLockedToWin.gameLock.activeScreen).toBe("AKLKBQX");
      expect(moveLockedToWin.gameLock.lockedScreen).toBe("AKLKBQX");
      expect(moveLockedToWin.gameLock.locked).toBe(true);

      // Selecting Mac while unlocked moves control cleanly back to macmini
      await ctrl.setManualLock("off", BASE_SPLIT, BASE_PEER, "current");
      const moveFreeToMac = await ctrl.setManualLock("keep", BASE_SPLIT, BASE_PEER, "mac");
      expect(moveFreeToMac.ok).toBe(true);
      expect(moveFreeToMac.gameLock.activeScreen).toBe("macmini");
      expect(moveFreeToMac.gameLock.locked).toBe(false);
      expect(moveFreeToMac.gameLock.lockedScreen).toBeNull();

      expect(ops).toEqual([
        { locked: true, target: "current" },
        { locked: true, target: "windows" },
        { locked: false, target: "current" },
        { locked: false, target: "mac" },
      ]);
    } finally {
      ctrl.stop();
    }
  });

  it("restores F14 lock if zero-restart switch fails after temporary unlock and logs cursor_lock actions", async () => {
    const cmds: string[][] = [];
    let isLocked = true;
    let logTail = [
      '[2026-12-09T21:00:00] INFO: accepted client connection',
      '[2026-12-09T21:00:05] INFO: cursor locked to current computer',
    ].join("\n");

    const failSwitch = await executeZeroRestartCursorControl({
      ddc: {
        run: async (args) => {
          cmds.push(args);
          if (args[0] === "input" && args[1] === "key" && args[2] === String(HID_F14) && args[4] === "1") {
            isLocked = !isLocked;
            logTail += `\n[2026-12-09T21:00:06] INFO: cursor ${isLocked ? "locked to" : "unlocked from"} current computer`;
          }
          return { ok: true };
        },
      },
      split: BASE_SPLIT,
      target: "windows",
      targetLocked: true,
      readLogTail: () => logTail,
      waitMs: async () => {},
    });

    expect(failSwitch.ok).toBe(false);
    expect(failSwitch.error).toBe("screen_switch_failed");
    expect(failSwitch.locked).toBe(true);
    expect(cmds.filter((c) => c[0] === "input" && c[1] === "key" && c[2] === String(HID_F14) && c[4] === "1").length).toBe(2);
    expect(cmds.filter((c) => c[0] === "input" && c[1] === "mouse-rel").length).toBe(12);

    const cfg = tempCfg();
    const logger = new SystemLogger({ filePath: "" });
    const logged: LogEntry[] = [];
    logger.subscribe((e) => logged.push(e));
    const app = createApp({
      authDisabled: true,
      configPath: cfg,
      logger,
      kvm: {
        ...makeMockKvm(true).controller,
        setCursorLock: async () => ({
          ok: true,
          gameLock: {
            enabled: true,
            locked: true,
            reason: "manual",
            processName: null,
            manualOverride: "on",
            activeScreen: "AKLKBQX",
            lockedScreen: "AKLKBQX",
          },
        }),
      },
      audio: makeMockAudio(false).controller,
    });

    try {
      const res = await app.handle(
        new Request("http://localhost/api/kvm/cursor-lock", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode: "on", target: "windows" }),
        })
      );
      expect(res.status).toBe(200);
      const entry = logged.find((e) => e.action === "kvm.cursor_lock");
      expect(entry).toBeDefined();
      expect(entry?.category).toBe("kvm");
      expect(entry?.ok).toBe(true);
      expect(entry?.meta).toMatchObject({
        mode: "on",
        target: "windows",
        activeScreen: "AKLKBQX",
        lockedScreen: "AKLKBQX",
        locked: true,
      });
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("preserves seeded screen/lock state across noisy log tails, reconciles physical F14 hotkeys, and rolls back failed auto switch", async () => {
    // 1. Noisy log tail without switch/lock lines preserves seeded { activeScreen: "AKLKBQX", locked: true }
    const noisyTail = "[2026-12-09T22:00:00] INFO: clipboard data synced\n".repeat(40);
    expect(
      parseDeskflowCursorState(noisyTail, "macmini", { activeScreen: "AKLKBQX", locked: true })
    ).toEqual({ activeScreen: "AKLKBQX", locked: true });

    let tail = noisyTail;
    const sentHids: number[] = [];
    const unlockFromNoisyTail = await executeZeroRestartCursorControl({
      ddc: {
        run: async (args) => {
          if (args[0] === "input" && args[1] === "key" && args[4] === "1") {
            const hid = Number(args[2]);
            sentHids.push(hid);
            if (hid === HID_F14) {
              tail += "\n[2026-12-09T22:00:05] INFO: cursor unlocked from current computer";
            } else if (hid === HID_F13) {
              tail += '\n[2026-12-09T22:00:06] INFO: switch from "AKLKBQX" to "macmini" at 2558,700';
            }
          }
          return { ok: true };
        },
      },
      split: BASE_SPLIT,
      target: "mac",
      targetLocked: false,
      readLogTail: () => tail,
      waitMs: async () => {},
      seedState: { activeScreen: "AKLKBQX", locked: true },
    });
    expect(unlockFromNoisyTail).toEqual({ ok: true, activeScreen: "macmini", locked: false });
    expect(sentHids).toEqual([HID_F14, HID_F13]);

    // 2. Physical F14 lock in Auto mode sets manualOverride="on" (not immediately unlocked by tickOnce),
    //    physical F14 unlock clears manualOverride="on", and failed setManualLock("auto") rolls back manualOverride
    let clockMs = 50_000;
    let ctrlLog = '[2026-12-09T22:10:00] INFO: switch from "macmini" to "AKLKBQX" at 0,500';
    let allowControl = true;
    const ops: Array<{ locked: boolean; target: string }> = [];

    const ctrl = createKvmGameLockController({
      paths: FAKE_PATHS,
      now: () => clockMs,
      pollIntervalMs: 60_000,
      unlockDebounceMs: 1000,
      readLogTail: () => ctrlLog,
      applyCursorControl: async ({ locked, target }) => {
        if (!allowControl) return { ok: false, error: "ddc_error" };
        ops.push({ locked, target });
        ctrlLog += `\n[2026-12-09T22:10:01] INFO: cursor ${locked ? "locked to" : "unlocked from"} current computer`;
        return { ok: true, activeScreen: "AKLKBQX", locked };
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, shouldLock: false, reason: "none", processName: "" }), {
          status: 200,
        })) as unknown as typeof fetch,
    });

    try {
      ctrl.syncContext({
        split: BASE_SPLIT,
        peerRelay: BASE_PEER,
        serverRunning: true,
        windowsClientConnected: true,
      });
      await ctrl.tick();
      expect(ctrl.getStatus().manualOverride).toBeNull();
      expect(ctrl.getStatus().locked).toBe(false);

      // Physical hotkey locks cursor while in Auto mode
      ctrlLog += "\n[2026-12-09T22:10:05] INFO: cursor locked to current computer";
      clockMs += 5_000;
      await ctrl.tick();
      expect(ctrl.getStatus().locked).toBe(true);
      expect(ctrl.getStatus().manualOverride).toBe("on");
      expect(ctrl.getStatus().reason).toBe("manual");
      expect(ops).toEqual([]);

      // Failing setManualLock("auto") preserves previous manualOverride="on"
      allowControl = false;
      const failedAuto = await ctrl.setManualLock("auto", BASE_SPLIT, BASE_PEER, "current");
      expect(failedAuto.ok).toBe(false);
      expect(failedAuto.gameLock.manualOverride).toBe("on");
      expect(failedAuto.gameLock.locked).toBe(true);

      // Physical hotkey unlocks cursor -> clears manualOverride="on" back to Auto
      allowControl = true;
      ctrlLog += "\n[2026-12-09T22:10:10] INFO: cursor unlocked from current computer";
      await ctrl.tick();
      expect(ctrl.getStatus().locked).toBe(false);
      expect(ctrl.getStatus().manualOverride).toBeNull();
      expect(ctrl.getStatus().reason).toBeNull();
    } finally {
      ctrl.stop();
    }
  });
});
