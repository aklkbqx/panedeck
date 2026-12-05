import { describe, expect, it } from "bun:test";
import { createHardwareAgentApp } from "../src/agent";
import { createAgentInputStreamController, decodeAgentInputFrame } from "../src/agent-input";
import { handleAgentPower } from "../src/agent-power";
import { defaultAudioConfig, defaultSplitConfig } from "../src/config";
import {
  getLocalInterfaceIps,
  inspectConnectedDisplays,
  inspectDisplaySummary,
  type DdcRunner,
  type DisplaySummary,
} from "../src/ddc";
import type { KvmController } from "../src/kvm";
import { createPbpWatcher } from "../src/pbp-watcher";

function makeStubKvm(): { controller: KvmController; events: string[] } {
  const events: string[] = [];
  let manual: "on" | "off" | null = null;
  let running = true;
  const controller: KvmController = {
    getStatus: async (split) => ({
      deskflowInstalled: true,
      plistInstalled: true,
      tlsCertPresent: true,
      serverRunning: running,
      portListening: running,
      windowsReachable: true,
      windowsClientConnected: true,
      windowsHost: split.windowsHost,
      deskflowPort: split.deskflowPort,
      layout: split.layout,
      autoWatchPbp: split.autoWatchPbp,
      autoManageDeskflow: split.autoManageDeskflow,
      autoStartDeskflowOnSplit: split.autoStartDeskflowOnSplit,
      provider: "deskflow",
      watcherState: "watching",
      manualOverride: manual,
      lastEvent: null,
      lastChangedAt: null,
    }),
    writeConfigs: async () => ({ ok: true, settingsFile: "", layoutFile: "" }),
    start: async () => {
      running = true;
      events.push("start");
      return { ok: true, running: true };
    },
    stop: async () => {
      running = false;
      events.push("stop");
      return { ok: true, running: false };
    },
    restart: async () => ({ ok: true, running: true }),
    syncWindowsOnly: async () => ({ ok: true, synced: true }),
    probeWindows: async () => true,
    wakeWindows: async () => ({ ok: true, via: "stub" }),
    noteWatcherState: () => {},
    getManualOverride: () => manual,
    clearManualOverride: () => {
      manual = null;
    },
  };
  return { controller, events };
}

describe("Hardware/DDC/Agent/PBP remediation regressions", () => {
  it("inspectDisplaySummary resolves profile and detects PBP at half-width automatically", async () => {
    const pbpRunner: DdcRunner = {
      run: async () => ({
        ok: true,
        name: "PHL 499P9",
        pixelWidth: 2560,
        pixelHeight: 1440,
        refreshHz: 70,
        asleep: false,
        physicalCount: 1,
        mirrored: false,
        ghostExtendedRisk: false,
        vendorHex: "0x410C",
        modelHex: "0x092A",
        edidPnp: "PHL",
      }),
    };
    const pbpSummary = await inspectDisplaySummary(pbpRunner);
    expect(pbpSummary.pbpDetected).toBe(true);

    const fullRunner: DdcRunner = {
      run: async () => ({
        ok: true,
        name: "PHL 499P9",
        pixelWidth: 5120,
        pixelHeight: 1440,
        refreshHz: 70,
        asleep: false,
        physicalCount: 1,
        mirrored: false,
        ghostExtendedRisk: false,
        vendorHex: "0x410C",
        modelHex: "0x092A",
        edidPnp: "PHL",
      }),
    };
    const fullSummary = await inspectDisplaySummary(fullRunner);
    expect(fullSummary.pbpDetected).toBe(false);
  });

  it("inspectConnectedDisplays preserves probed DDC support across subsequent --no-ddc-probe calls", async () => {
    const probedRunner: DdcRunner = {
      run: async (args) => {
        if (args.includes("--no-ddc-probe")) {
          return {
            ok: true,
            displays: [
              {
                id: "cg-ddc-preserve-test",
                index: 0,
                serviceIndex: 0,
                name: "PHL 499P9",
                pixelWidth: 5120,
                pixelHeight: 1440,
                refreshHz: 70,
                builtin: false,
                isMain: true,
                asleep: false,
                mirrored: false,
                ddcProbed: false,
                ddcSupported: null,
                transport: "ddc-unprobed",
              },
            ],
          };
        }
        return {
          ok: true,
          displays: [
            {
              id: "cg-ddc-preserve-test",
              index: 0,
              serviceIndex: 0,
              name: "PHL 499P9",
              pixelWidth: 5120,
              pixelHeight: 1440,
              refreshHz: 70,
              builtin: false,
              isMain: true,
              asleep: false,
              mirrored: false,
              ddcProbed: true,
              ddcSupported: true,
              transport: "ddc-native",
            },
          ],
        };
      },
    };
    const probed = await inspectConnectedDisplays(probedRunner, { skipDdcProbe: false });
    expect(probed[0]?.ddcProbed).toBe(true);
    expect(probed[0]?.ddcSupported).toBe(true);
    expect(probed[0]?.transport).toBe("ddc-native");

    const fast = await inspectConnectedDisplays(probedRunner, { skipDdcProbe: true });
    expect(fast[0]?.ddcProbed).toBe(false);
    expect(fast[0]?.ddcSupported).toBe(true);
    expect(fast[0]?.transport).toBe("ddc-native");
  });

  it("pbp-watcher supports non-5120 fullscreen exits and backs off failed autoMirror without SSE spam", async () => {
    const split = { ...defaultSplitConfig(), autoManageDeskflow: true, autoStartDeskflowOnSplit: true };
    const stubKvm = makeStubKvm();
    const stateEvents: string[] = [];
    let mirrorAttempts = 0;
    let currentDisplay: DisplaySummary = {
      name: "Samsung Odyssey G9 57",
      resolution: "3840 × 2160",
      refreshHz: 120,
      asleep: false,
      pixelWidth: 3840,
      pixelHeight: 2160,
      physicalCount: 2,
      mirrored: false,
      ghostExtendedRisk: true,
      pbpDetected: true,
      edidPnp: "SAM",
    };

    const watcher = createPbpWatcher({
      getSplitConfig: () => split,
      getAudioConfig: () => defaultAudioConfig(),
      inspectDisplay: async () => currentDisplay,
      kvm: stubKvm.controller,
      autoMirror: async () => {
        mirrorAttempts++;
        return { ok: false, error: "cg_complete_failed" };
      },
      onStateChanged: (r) => stateEvents.push(r),
    });

    await watcher.tick();
    await watcher.tick();
    expect(mirrorAttempts).toBe(1);
    expect(stateEvents.includes("display_auto_mirror")).toBe(false);

    // Exit PBP to 7680x2160 (non-5120 monitor!) -> 1st sample resists transient flicker; 2nd consecutive sample stops Deskflow and emits pbp_exited
    currentDisplay = {
      ...currentDisplay,
      pixelWidth: 7680,
      resolution: "7680 × 2160",
      ghostExtendedRisk: false,
      pbpDetected: false,
    };
    await watcher.tick();
    expect(stubKvm.events).not.toContain("stop");
    expect(stateEvents).not.toContain("pbp_exited");
    await watcher.tick();
    expect(stubKvm.events).toContain("stop");
    expect(stateEvents).toContain("pbp_exited");
  });

  it("agent-input propagates combo modifier bitmask and prevents stale socket preemption release-all", async () => {
    // 0x13 combo: [0x13][count=2][LGui=0xE3][C=0x06]
    const combo = new Uint8Array([0x13, 2, 0xe3, 0x00, 0x06, 0x00]);
    const cmds = decodeAgentInputFrame(combo);
    expect(cmds).toEqual([
      ["input", "key", "227", "0", "1"],
      ["input", "key", "6", "8", "1"],
      ["input", "key", "6", "8", "0"],
      ["input", "key", "227", "0", "0"],
    ]);

    const calls: string[][] = [];
    let releaseDone!: () => void;
    const firstRelease = new Promise<void>((resolve) => {
      releaseDone = resolve;
    });
    const ctrl = createAgentInputStreamController({
      run: async (args) => {
        calls.push(args);
        if (args[1] === "release-all") releaseDone();
        return { ok: true };
      },
    });
    const ws1 = {};
    const ws2 = {};
    ctrl.open(ws1, () => {});
    ctrl.open(ws2, () => {});
    await firstRelease;
    const releasesAfterPreempt = calls.filter((c) => c[1] === "release-all").length;
    expect(releasesAfterPreempt).toBe(1);

    // Delayed close of preempted ws1 MUST NOT trigger another release-all on ws2
    ctrl.closeSocket(ws1);
    await ctrl.message(ws2, { type: "mouse_rel", dx: 1, dy: 0 });
    expect(calls.filter((c) => c[1] === "release-all").length).toBe(1);

    // After shutdown, messages on closed sockets are ignored
    ctrl.shutdown();
    await ctrl.message(ws2, { type: "mouse_rel", dx: 10, dy: 10 });
    expect(calls.filter((c) => c[1] === "mouse-rel").length).toBe(1);
  });

  it("agent enforces quiet window on POST /vcp, /safe-snapshot, /caps, /scan and validates bridge payloads", async () => {
    const token = "test-agent-token-0123456789abcdef";
    const ddcCalls: string[][] = [];
    const agent = createHardwareAgentApp({
      token,
      ddc: {
        run: async (args) => {
          ddcCalls.push(args);
          return { ok: true };
        },
      },
      getPeerIp: () => "192.168.1.5",
    });

    try {
      // Malformed /kvm/start payload must fail schema validation (not 500 crash)
      const badKvm = await agent.app.handle(
        new Request("http://192.168.1.10:3850/kvm/start", {
          method: "POST",
          headers: { "content-type": "application/json", "x-relay-token": token },
          body: JSON.stringify({}),
        })
      );
      expect(badKvm.status).toBeGreaterThanOrEqual(400);
      expect(badKvm.status).toBeLessThan(500);

      // POST /vcp accepts serviceIndex up to 11
      const okSvc11 = await agent.app.handle(
        new Request("http://192.168.1.10:3850/vcp", {
          method: "POST",
          headers: { "content-type": "application/json", "x-relay-token": token },
          body: JSON.stringify({ code: "0x10", value: 50, serviceIndex: 11 }),
        })
      );
      expect(okSvc11.status).toBe(200);
      expect(ddcCalls[0]).toEqual(["set", "0x10", "50", "--service", "11"]);

      // Arm quiet window via /hold-wake
      await agent.app.handle(
        new Request("http://192.168.1.10:3850/hold-wake", {
          method: "POST",
          headers: { "content-type": "application/json", "x-relay-token": token },
          body: JSON.stringify({ seconds: 2, quietMs: 5000 }),
        })
      );

      for (const req of [
        new Request("http://192.168.1.10:3850/vcp", {
          method: "POST",
          headers: { "content-type": "application/json", "x-relay-token": token },
          body: JSON.stringify({ code: "0x10", value: 40 }),
        }),
        new Request("http://192.168.1.10:3850/safe-snapshot", {
          headers: { "x-relay-token": token },
        }),
        new Request("http://192.168.1.10:3850/caps", {
          headers: { "x-relay-token": token },
        }),
        new Request("http://192.168.1.10:3850/scan", {
          method: "POST",
          headers: { "x-relay-token": token },
        }),
      ]) {
        const res = await agent.app.handle(req);
        const body = (await res.json()) as { error?: string; quietWindow?: boolean };
        expect(body.error).toBe("local_ddc_quiet_window");
        expect(body.quietWindow).toBe(true);
      }
      // None of the quiet-window calls reached ddc.run
      expect(ddcCalls.length).toBe(1);
    } finally {
      agent.close();
    }
  });

  it("handleAgentPower never schedules nonexistent CGSession on modern macOS and getLocalInterfaceIps succeeds", async () => {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const executed: string[][] = [];
    const setObj: { status?: number | string } = {};
    let resolveExec!: () => void;
    const execPromise = new Promise<void>((resolve) => {
      resolveExec = resolve;
    });
    const res = handleAgentPower({
      allowPower: true,
      body: { action: "lock", delaySec: 0 },
      set: setObj,
      pendingPowerTimers: timers,
      powerExec: (cmd) => {
        executed.push(cmd);
        resolveExec();
      },
    });
    expect(res.ok).toBe(true);
    await execPromise;
    expect(executed.length).toBe(1);
    if (process.platform === "darwin") {
      expect(executed[0]?.[0]).not.toContain("CGSession");
    }
    const ips = getLocalInterfaceIps();
    expect(Array.isArray(ips)).toBe(true);
  });
});
