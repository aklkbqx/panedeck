import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { createApp } from "../src/app";
import { createAppContext } from "../src/server/context";
import { executeModeSwitch } from "../src/server/mode-orchestrator";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

describe("Mode Orchestrator Refactor: Phase 1 mutex, wake guard & Phase 2 timer cancellation", () => {
  it("serializes concurrent Phase 1 DDC writes via per-monitor mutex without interleaving and balances transition hooks", async () => {
    const cfg = tempCfg();
    let inFlightSetCount = 0;
    let maxConcurrentSets = 0;
    const setLog: string[] = [];
    let firstSetStarted!: () => void;
    const firstSetStartedP = new Promise<void>((r) => {
      firstSetStarted = r;
    });
    let transitionBalance = 0;

    const app = createApp({
      authDisabled: true,
      configPath: cfg,
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      sleepMs: async () => {},
      onModeTransitionStart: () => {
        transitionBalance++;
      },
      onModeTransitionEnd: () => {
        transitionBalance--;
      },
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({
        hubAttachedToMac: false,
        webcamDetected: false,
        monitorLanDetected: false,
        peripherals: [],
      }),
      ddc: {
        run: async (args) => {
          if (args[0] === "set") {
            inFlightSetCount++;
            maxConcurrentSets = Math.max(maxConcurrentSets, inFlightSetCount);
            const tag = `${args[1]}=${args[2]}`;
            setLog.push(`enter:${tag}`);
            if (setLog.length === 1) firstSetStarted();
            await Bun.sleep(45);
            setLog.push(`exit:${tag}`);
            inFlightSetCount--;
            return { ok: true };
          }
          if (args[0] === "get") return { ok: true, current: 0 };
          return { ok: true, mirroredCount: 0 };
        },
      },
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ modes: { mac: { usbBounceInputVcp: 16 } } }),
        })
      );

      // Fire first request (split: would normally write 0x60=16, 0x60=15, 0xA5=512)
      const splitPromise = app.handle(new Request("http://localhost/api/mode/split?sync=1", { method: "POST" }));
      await firstSetStartedP;

      // Immediately click Windows while split's first DDC write is still on the wire
      const winPromise = app.handle(new Request("http://localhost/api/mode/windows?sync=1", { method: "POST" }));

      const [splitRes, winRes] = await Promise.all([splitPromise, winPromise]);
      const splitJson = (await splitRes.json()) as { ok: boolean; aborted?: boolean; error?: string };
      const winJson = (await winRes.json()) as { ok: boolean; mode: string; inputHex: string };

      // Strict serialization: never >1 concurrent DDC set on the wire
      expect(maxConcurrentSets).toBe(1);
      for (let i = 0; i < setLog.length; i += 2) {
        expect(setLog[i]?.startsWith("enter:")).toBe(true);
        expect(setLog[i + 1]).toBe(setLog[i]?.replace("enter:", "exit:"));
      }

      // First request aborted cleanly without sending subsequent PBP 0xA5=512 write
      expect(splitJson.ok).toBe(false);
      expect(splitJson.aborted).toBe(true);
      expect(splitJson.error).toBe("superseded");
      expect(setLog.some((e) => e.includes("0xA5=512"))).toBe(false);

      // Second request won and completed cleanly
      expect(winRes.status).toBe(200);
      expect(winJson.ok).toBe(true);
      expect(winJson.mode).toBe("windows");
      expect(winJson.inputHex).toBe("0x11");
      expect(transitionBalance).toBe(0);
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("guarantees releaseWake() on stale Phase 1 abort and on Phase 1 DDC failure", async () => {
    const cfg = tempCfg();
    let wakeAcquired = 0;
    let wakeReleased = 0;
    let wakeStarted!: () => void;
    const wakeStartedP = new Promise<void>((r) => {
      wakeStarted = r;
    });
    let failAllSets = false;

    const app = createApp({
      authDisabled: true,
      configPath: cfg,
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      sleepMs: async () => {},
      holdDisplayWake: () => {
        wakeAcquired++;
        let done = false;
        return () => {
          if (done) throw new Error("releaseWake called twice");
          done = true;
          wakeReleased++;
        };
      },
      displayInspector: async () => makeDisplay({ asleep: true, physicalCount: 0 }),
      usbInspector: async () => ({
        hubAttachedToMac: false,
        webcamDetected: false,
        monitorLanDetected: false,
        peripherals: [],
      }),
      ddc: {
        run: async (args) => {
          if (args[0] === "wake") {
            wakeStarted();
            await Bun.sleep(40);
            return { ok: true };
          }
          if (args[0] === "set" && failAllSets) return { ok: false, error: "i2c_nack" };
          return { ok: true, current: 0 };
        },
      },
    });

    try {
      // 1. Stale abort during wake in Phase 1 MUST release wake assertion
      const macP = app.handle(new Request("http://localhost/api/mode/mac?sync=1", { method: "POST" }));
      await wakeStartedP;
      const winP = app.handle(new Request("http://localhost/api/mode/windows?sync=1", { method: "POST" }));
      const [macRes, winRes] = await Promise.all([macP, winP]);
      const macJson = (await macRes.json()) as { aborted?: boolean };
      expect(macJson.aborted).toBe(true);
      expect(winRes.status).toBe(200);
      expect(wakeAcquired).toBe(1);
      expect(wakeReleased).toBe(1);

      // 2. Phase 1 DDC failure (502) MUST also release wake assertion
      failAllSets = true;
      const failRes = await app.handle(new Request("http://localhost/api/mode/mac?sync=1", { method: "POST" }));
      expect(failRes.status).toBe(502);
      expect(wakeAcquired).toBe(2);
      expect(wakeReleased).toBe(2);
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("cancels real Phase 2 polling timers immediately via AbortController when superseded", async () => {
    const cfg = tempCfg();
    const mockKvm = makeMockKvm(false);
    const mockAudio = makeMockAudio(false);
    let transitionBalance = 0;
    let winEndedAt = 0;
    let winEndedOk = null as boolean | null;
    const usbOnMac = true;

    // NOTE: intentionally NO mock sleepMs -> uses real setTimeout timers!
    const app = createApp({
      authDisabled: true,
      configPath: cfg,
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
      onModeTransitionStart: () => {
        transitionBalance++;
      },
      onModeTransitionEnd: (mode, ok) => {
        transitionBalance--;
        if (mode === "windows") {
          winEndedAt = Date.now();
          winEndedOk = ok;
        }
      },
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({
        hubAttachedToMac: usbOnMac,
        webcamDetected: usbOnMac,
        monitorLanDetected: usbOnMac,
        peripherals: usbOnMac ? ["USB Keyboard"] : [],
      }),
      ddc: {
        run: async () => ({ ok: true, current: 0 }),
      },
    });

    try {
      // Windows fast-return starts Phase 2 with 21 x 300ms real timers (6.3s total if uncanceled)
      const winRes = await app.handle(new Request("http://localhost/api/mode/windows", { method: "POST" }));
      expect(winRes.status).toBe(200);
      await Bun.sleep(30);

      // Supersede with Mac mode -> Windows Phase 2 timer MUST cancel immediately (<150ms)
      const overrideAt = Date.now();
      const macRes = await app.handle(new Request("http://localhost/api/mode/mac?sync=1", { method: "POST" }));
      expect(macRes.status).toBe(200);

      expect(winEndedAt).toBeGreaterThan(0);
      expect(winEndedAt - overrideAt).toBeLessThan(150);
      expect(winEndedOk).toBe(false);
      expect(transitionBalance).toBe(0);
      // Stale Windows Phase 2 must NOT have started Deskflow fallback
      expect(mockKvm.events.some((e) => e.startsWith("start:"))).toBe(false);
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("rejects invalid mode and invalid inputVcp before mutating transitionGen", async () => {
    const cfg = tempCfg();
    const ctx = createAppContext({
      authDisabled: true,
      configPath: cfg,
      ddc: { run: async () => ({ ok: true }) },
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: false,
        monitorLanDetected: false,
        peripherals: [],
      }),
    });

    try {
      const set1: { status?: number | string } = {};
      const badMode = await executeModeSwitch(ctx, "cinema", {}, set1);
      expect(set1.status).toBe(400);
      expect(badMode.ok).toBe(false);
      expect(ctx.runtime.transitionGen).toBe(0);

      const set2: { status?: number | string } = {};
      const badInput = await executeModeSwitch(ctx, "mac", { inputVcp: "999" }, set2);
      expect(set2.status).toBe(400);
      expect(badInput.ok).toBe(false);
      expect(ctx.runtime.transitionGen).toBe(0);
    } finally {
      rmSync(cfg, { force: true });
    }
  });
});
