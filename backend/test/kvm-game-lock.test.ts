import { describe, expect, it } from "bun:test";
import { defaultSplitConfig, type PeerRelayConfig, type SplitModeConfig } from "../src/config";
import { createKvmGameLockController, parseDeskflowActiveScreen } from "../src/kvm-game-lock";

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
  });

  it("applies defaultLockToComputerState when Windows game runs, persists across brief Mac hops, and debounces unlock by 4000ms", async () => {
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

      // Game is running on Windows -> engages defaultLockToComputerState=true so switching to AKLKBQX locks cursor
      await ctrl.tick();
      expect(appliedLocks).toEqual([true]);
      expect(ctrl.getStatus().locked).toBe(true);
      expect(ctrl.getStatus().processName).toBe("javaw");
      expect(ctrl.getStatus().reason).toBe("cursor_clipped");
      expect(ctrl.getStatus().activeScreen).toBe("macmini");

      // Hopping onto Windows and back to Mac while game remains open does NOT bounce Deskflow
      logTail = '[2026-12-09T19:00:05] INFO: switch from "macmini" to "AKLKBQX" at 0,500';
      await ctrl.tick();
      expect(ctrl.getStatus().activeScreen).toBe("AKLKBQX");
      expect(appliedLocks).toEqual([true]);

      logTail = '[2026-12-09T19:00:10] INFO: switch from "AKLKBQX" to "macmini" at 2554,500';
      await ctrl.tick();
      expect(ctrl.getStatus().activeScreen).toBe("macmini");
      expect(ctrl.getStatus().locked).toBe(true);
      expect(appliedLocks).toEqual([true]);

      // Transient non-game state before 4000ms debounce -> stays locked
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
      expect(ctrl.getStatus().processName).toBeNull();
      expect(ctrl.getStatus().reason).toBeNull();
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

      // And auto re-locks immediately once a game is detected
      gameState = { ok: true, shouldLock: true, reason: "cursor_hidden", processName: "cs2" };
      await ctrl.tick();
      expect(ctrl.getStatus().locked).toBe(true);
      expect(appliedLocks).toEqual([true, false, true]);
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
});
