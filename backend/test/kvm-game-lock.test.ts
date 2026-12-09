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

  it("auto-locks with F13 only when active on Windows, debounces unlock by 1500ms, and unlocks immediately on switch to Mac", async () => {
    let clockMs = 10_000;
    let logTail = '[2026-12-09T19:00:00] INFO: switch from "AKLKBQX" to "macmini" at 2554,500';
    let gameState = { ok: true, shouldLock: true, reason: "cursor_clipped", processName: "League of Legends" };
    const keysSent: Array<{ hid: number; mods: number }> = [];

    const ctrl = createKvmGameLockController({
      paths: FAKE_PATHS,
      now: () => clockMs,
      pollIntervalMs: 60_000,
      unlockDebounceMs: 1500,
      readLogTail: () => logTail,
      sendKey: async (hid, mods) => {
        keysSent.push({ hid, mods });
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

      // Active screen is Mac -> must NOT lock even though game runs on Windows
      await ctrl.tick();
      expect(keysSent).toHaveLength(0);
      expect(ctrl.getStatus().locked).toBe(false);

      // Switch cursor to Windows -> locks immediately via F13 (0x46, mods 0x07)
      logTail = '[2026-12-09T19:00:05] INFO: switch from "macmini" to "AKLKBQX" at 0,500';
      await ctrl.tick();
      expect(keysSent).toEqual([{ hid: 0x46, mods: 0x07 }]);
      expect(ctrl.getStatus().locked).toBe(true);
      expect(ctrl.getStatus().processName).toBe("League of Legends");
      expect(ctrl.getStatus().reason).toBe("cursor_clipped");

      // Transient non-game state before 1500ms debounce -> stays locked
      gameState = { ok: true, shouldLock: false, reason: "none", processName: "" };
      clockMs += 1000;
      await ctrl.tick();
      expect(keysSent).toHaveLength(1);
      expect(ctrl.getStatus().locked).toBe(true);

      // After >= 1500ms debounce -> unlocks via F15 (0x48, mods 0x07)
      clockMs += 600;
      await ctrl.tick();
      expect(keysSent).toEqual([
        { hid: 0x46, mods: 0x07 },
        { hid: 0x48, mods: 0x07 },
      ]);
      expect(ctrl.getStatus().locked).toBe(false);
      expect(ctrl.getStatus().processName).toBeNull();

      // Lock again in-game, then switch back to Mac -> unlocks immediately without debounce
      gameState = { ok: true, shouldLock: true, reason: "cursor_hidden", processName: "cs2" };
      await ctrl.tick();
      expect(ctrl.getStatus().locked).toBe(true);

      logTail = '[2026-12-09T19:01:00] INFO: switch from "AKLKBQX" to "macmini" at 2554,500';
      await ctrl.tick();
      expect(ctrl.getStatus().locked).toBe(false);
      expect(keysSent[keysSent.length - 1]).toEqual({ hid: 0x48, mods: 0x07 });
    } finally {
      ctrl.stop();
    }
  });

  it("supports manual on/off override and returns to automatic detection on auto", async () => {
    let clockMs = 20_000;
    const logTail = '[2026-12-09T19:00:05] INFO: switch from "macmini" to "AKLKBQX" at 0,500';
    const gameState = { ok: true, shouldLock: false, reason: "none", processName: "" };
    const keysSent: Array<{ hid: number; mods: number }> = [];

    const ctrl = createKvmGameLockController({
      paths: FAKE_PATHS,
      now: () => clockMs,
      pollIntervalMs: 60_000,
      unlockDebounceMs: 1500,
      readLogTail: () => logTail,
      sendKey: async (hid, mods) => {
        keysSent.push({ hid, mods });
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
      expect(keysSent).toEqual([{ hid: 0x46, mods: 0x07 }]);

      // Auto tick must NOT unlock while manual override is "on"
      clockMs += 5000;
      await ctrl.tick();
      expect(ctrl.getStatus().locked).toBe(true);

      // Returning to "auto" unlocks when no game is active
      const backToAuto = await ctrl.setManualLock("auto", BASE_SPLIT, BASE_PEER);
      expect(backToAuto.ok).toBe(true);
      expect(backToAuto.gameLock.manualOverride).toBeNull();
      expect(backToAuto.gameLock.locked).toBe(false);
      expect(keysSent[keysSent.length - 1]).toEqual({ hid: 0x48, mods: 0x07 });
    } finally {
      ctrl.stop();
    }
  });
});
