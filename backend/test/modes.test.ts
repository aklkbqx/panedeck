import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../src/app";
import { createAudioController, type AudioController } from "../src/audio";
import { defaultAudioConfig, defaultSplitConfig, sanitizeSplit } from "../src/config";
import { type DdcRunner, type DisplaySummary } from "../src/ddc";
import { createPbpWatcher } from "../src/kvm";
import { inferPhysicalSplitLayout } from "../src/server/mode/split-layout";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

describe("PaneDeck Mode Orchestration & USB-C KVM Workflows", () => {
  it("orchestrates hardware PBP (0xA5=512 + mirror + Deskflow OFF by default, manual toggle ON) and exits PBP (0xA5=0) cleanly", async () => {
    const cfg = tempCfg();
    const calls: string[][] = [];
    let usbOnMac = false;
    let pbpActive = false;
    let mainInput = 17;
    // Start with Deskflow running to verify Split closes Deskflow cleanly by default
    const mockKvm = makeMockKvm(true);
    const mockAudio = makeMockAudio(false);

    const mockDdc: DdcRunner = {
      run: async (args) => {
        calls.push(args);
        if (args[0] === "set" && args[1] === "0x60" && args[2] === "16") {
          usbOnMac = true;
          mainInput = 16;
        }
        if (args[0] === "set" && args[1] === "0x60" && args[2] === "15") mainInput = 15;
        if (args[0] === "set" && args[1] === "0x60" && args[2] === "17") {
          usbOnMac = false;
          mainInput = 17;
        }
        if (args[0] === "set" && args[1] === "0xA5" && args[2] === "512") pbpActive = true;
        if (args[0] === "set" && args[1] === "0xA5" && args[2] === "0") pbpActive = false;
        if (args[0] === "set" && args[1] === "0xF6" && args[2] === "1") {
          mainInput = mainInput === 15 ? 17 : 15;
        }
        if (args[0] === "mirror") return { ok: true, mirroredCount: 1, panelCount: 2 };
        if (args[0] === "get" && args[1] === "0x60") return { ok: true, current: mainInput };
        if (args[0] === "get" && args[1] === "0xA5")
          return { ok: true, current: pbpActive ? 256 : 0 };
        return {
          ok: true,
          values: {
            "0x60": { code: 0x60, current: mainInput, max: 255, type: 1 },
            "0xA5": { code: 0xa5, current: pbpActive ? 256 : 0, max: 512, type: 0 },
          },
        };
      },
    };

    const app = createApp({
      ddc: mockDdc,
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
      displayInspector: async () =>
        makeDisplay(
          pbpActive ? { pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true } : {}
        ),
      usbInspector: async () => ({
        hubAttachedToMac: usbOnMac,
        webcamDetected: usbOnMac,
        monitorLanDetected: usbOnMac,
        peripherals: usbOnMac ? ["USB Mechanical Keyboard", "Studio USB Audio DAC"] : [],
      }),
    });

    // Enable Philips 499P9H USB bounce input (0x10 = 16) via config
    await app.handle(
      new Request("http://localhost/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modes: { mac: { usbBounceInputVcp: 16 } } }),
      })
    );

    const splitRes = await app.handle(
      new Request("http://localhost/api/mode/split?sync=1", { method: "POST" })
    );
    expect(splitRes.status).toBe(200);
    const splitJson = (await splitRes.json()) as {
      ok: boolean;
      mode: string;
      usbBounced: boolean;
      pbpVcpSent: boolean;
      mirroredFixed: boolean;
      deskflowRunning: boolean;
      deskflowStopped: boolean;
      manualPbpHint: boolean;
      pbpDetected: boolean;
    };
    expect(splitJson.ok).toBe(true);
    expect(splitJson.mode).toBe("split");
    expect(splitJson.usbBounced).toBe(true);
    expect(splitJson.pbpVcpSent).toBe(true);
    expect(splitJson.mirroredFixed).toBe(true);
    expect(splitJson.pbpDetected).toBe(true);
    expect(splitJson.manualPbpHint).toBe(false);
    // Split closes Deskflow by default
    expect(splitJson.deskflowRunning).toBe(false);
    expect(splitJson.deskflowStopped).toBe(true);
    expect(mockKvm.events).toContain("stop");
    expect(mockAudio.events).toContain("audio:start");
    expect(calls).toEqual([
      ["set", "0x60", "16"],
      ["set", "0x60", "15"],
      ["wake"],
      ["set", "0xA5", "512"],
      ["mirror"],
      ["get", "0x60"],
      ["wake"],
    ]);

    // User can still toggle Deskflow ON manually anytime while in Split
    const manualKvmOn = await app.handle(
      new Request("http://localhost/api/kvm/start", { method: "POST" })
    );
    expect(manualKvmOn.status).toBe(200);
    const manualKvmJson = (await manualKvmOn.json()) as { ok: boolean; running: boolean };
    expect(manualKvmJson.ok).toBe(true);
    expect(manualKvmJson.running).toBe(true);
    expect(mockKvm.controller.getManualOverride()).toBe("on");

    calls.length = 0;
    const swapRes = await app.handle(
      new Request("http://localhost/api/kvm/swap-layout", { method: "POST" })
    );
    expect(swapRes.status).toBe(200);
    const swapJson = (await swapRes.json()) as { layout: string; pbpSwapped: boolean };
    expect(swapJson.pbpSwapped).toBe(true);
    expect(swapJson.layout).toBe("mac-right");
    expect(calls).toEqual([
      ["set", "0xF6", "1"],
      ["get", "0x60"],
    ]);
    expect(mockKvm.events).toContain("restart:mac-right");

    const stRes = await app.handle(new Request("http://localhost/api/state"));
    const stJson = (await stRes.json()) as { activeMode: string; display: DisplaySummary };
    expect(stJson.activeMode).toBe("split");
    expect(stJson.display.pbpDetected).toBe(true);

    calls.length = 0;
    mockKvm.events.length = 0;
    const winRes = await app.handle(
      new Request("http://localhost/api/mode/windows?sync=1", { method: "POST" })
    );
    expect(winRes.status).toBe(200);
    const winJson = (await winRes.json()) as {
      inputHex: string;
      pbpExited: boolean;
      moved: boolean;
      deskflowStopped: boolean;
      deskflowFallback: boolean;
    };
    expect(winJson.inputHex).toBe("0x11");
    expect(winJson.pbpExited).toBe(true);
    expect(winJson.moved).toBe(true);
    expect(winJson.deskflowStopped).toBe(true);
    expect(winJson.deskflowFallback).toBe(false);
    expect(calls).toEqual([
      ["set", "0xA5", "0"],
      ["set", "0x60", "17"],
    ]);

    calls.length = 0;
    mockAudio.events.length = 0;
    const macRes = await app.handle(
      new Request("http://localhost/api/mode/mac?sync=1", { method: "POST" })
    );
    expect(macRes.status).toBe(200);
    const macJson = (await macRes.json()) as {
      usbBounced: boolean;
      inputHex: string;
      deskflowStopped: boolean;
      audioStopped: boolean;
    };
    expect(macJson.usbBounced).toBe(true);
    expect(macJson.inputHex).toBe("0x0F");
    expect(macJson.deskflowStopped).toBe(true);
    expect(macJson.audioStopped).toBe(true);
    expect(mockAudio.events).toContain("audio:stop");
    expect(calls).toEqual([
      ["get", "0xA5"],
      ["set", "0x60", "16"],
      ["set", "0x60", "15"],
    ]);

    rmSync(cfg, { force: true });
  });

  it("enables Deskflow fallback in peer mode & reports moved=false honestly when OSD KVM locks USB", async () => {
    const cfg = tempCfg();
    const mockKvm = makeMockKvm(false);
    const mockAudio = makeMockAudio(false);
    const app = createApp({
      ddc: { run: async () => ({ ok: true, current: 0 }) },
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: true,
        monitorLanDetected: true,
        peripherals: ["USB Mechanical Keyboard", "Wireless Mouse"],
      }),
    });

    const winRes = await app.handle(
      new Request("http://localhost/api/mode/windows?sync=1", { method: "POST" })
    );
    expect(winRes.status).toBe(200);
    const winJson = (await winRes.json()) as {
      ok: boolean;
      moved: boolean;
      deskflowFallback: boolean;
      usbLockedReason?: string;
      inputDiagnostics?: {
        videoSwitched: boolean;
        usbMoved: boolean;
        deskflowFallbackActive: boolean;
        hints: string[];
      };
    };
    expect(winJson.ok).toBe(true);
    expect(winJson.moved).toBe(false);
    expect(winJson.deskflowFallback).toBe(true);
    expect(winJson.usbLockedReason).toBe("osd_kvm_locked_on_mac");
    expect(winJson.inputDiagnostics?.videoSwitched).toBe(true);
    expect(winJson.inputDiagnostics?.usbMoved).toBe(false);
    expect(winJson.inputDiagnostics?.deskflowFallbackActive).toBe(true);
    expect(winJson.inputDiagnostics?.hints).toContain("set_osd_kvm_auto");
    expect(winJson.inputDiagnostics?.hints).toContain("check_usb_b_cable");
    expect(mockKvm.events).toContain("start:mac-left");

    const usbRes = await app.handle(
      new Request("http://localhost/api/usb-route", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target: "windows" }),
      })
    );
    expect(usbRes.status).toBe(200);
    const usbJson = (await usbRes.json()) as { ok: boolean; moved: boolean; reason?: string };
    expect(usbJson.ok).toBe(true);
    expect(usbJson.moved).toBe(false);
    expect(usbJson.reason).toBe("osd_kvm_locked_on_mac");

    rmSync(cfg, { force: true });
  });

  it("coalesces concurrent /api/state requests, uses --fast by default, and honors configured Windows usbVcp", async () => {
    const cfg = tempCfg();
    const ddcCalls: string[][] = [];
    let usbOnMac = true;
    const mockKvm = makeMockKvm(false);
    const mockAudio = makeMockAudio(false);

    const app = createApp({
      ddc: {
        run: async (args) => {
          ddcCalls.push(args);
          if (args[0] === "status") {
            await Bun.sleep(25);
            return {
              ok: true,
              responsive: true,
              values: { "0x60": { code: 0x60, current: 15, max: 255, type: 0 } },
            };
          }
          if (args[0] === "set" && args[1] === "0xE7" && args[2] === "2") {
            usbOnMac = false;
          }
          return { ok: true };
        },
      },
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({
        hubAttachedToMac: usbOnMac,
        webcamDetected: usbOnMac,
        monitorLanDetected: usbOnMac,
        peripherals: usbOnMac ? ["USB Keyboard"] : [],
      }),
    });

    // 3 concurrent /api/state calls share a single in-flight hardware probe using --fast
    const [s1, s2, s3] = await Promise.all([
      app.handle(new Request("http://localhost/api/state")),
      app.handle(new Request("http://localhost/api/state")),
      app.handle(new Request("http://localhost/api/state")),
    ]);
    expect(s1.status).toBe(200);
    expect(s2.status).toBe(200);
    expect(s3.status).toBe(200);
    expect(ddcCalls).toEqual([["status", "--fast"]]);

    // ?full=1 requests full status including vendor registers
    ddcCalls.length = 0;
    const fullRes = await app.handle(new Request("http://localhost/api/state?full=1"));
    expect(fullRes.status).toBe(200);
    expect(ddcCalls).toEqual([["status"]]);

    // Configure custom hardware USB VCP (0xE7 = 2) for Windows mode and verify both /mode/windows and /usb-route use it
    await app.handle(
      new Request("http://localhost/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modes: { windows: { usbVcp: "0xE7", usbValue: 2 } } }),
      })
    );

    ddcCalls.length = 0;
    const winRes = await app.handle(
      new Request("http://localhost/api/mode/windows?sync=1", { method: "POST" })
    );
    expect(winRes.status).toBe(200);
    const winJson = (await winRes.json()) as {
      ok: boolean;
      moved: boolean;
      inputDiagnostics?: { usbVcpConfigured: boolean; usbVcpSent: boolean; usbMoved: boolean };
    };
    expect(winJson.ok).toBe(true);
    expect(winJson.moved).toBe(true);
    expect(winJson.inputDiagnostics?.usbVcpConfigured).toBe(true);
    expect(winJson.inputDiagnostics?.usbVcpSent).toBe(true);
    expect(winJson.inputDiagnostics?.usbMoved).toBe(true);
    expect(ddcCalls).toContainEqual(["set", "0xE7", "2"]);

    // Verify /api/usb-route also sends configured usbVcp
    usbOnMac = true;
    ddcCalls.length = 0;
    const routeRes = await app.handle(
      new Request("http://localhost/api/usb-route", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target: "windows" }),
      })
    );
    expect(routeRes.status).toBe(200);
    const routeJson = (await routeRes.json()) as { ok: boolean; moved: boolean; usbVcpSent: boolean };
    expect(routeJson.moved).toBe(true);
    expect(routeJson.usbVcpSent).toBe(true);
    expect(ddcCalls).toContainEqual(["set", "0xE7", "2"]);

    rmSync(cfg, { force: true });
  });

  it("prevents PbpWatcher from stopping manually enabled Deskflow right after API Split, preserves Windows activeMode on silent Mac DDC, avoids side effects on failed DDC switch, and falls back to Peer Relay in /api/usb-route", async () => {
    const cfg = tempCfg();
    let pbpActive = false;
    let ddcResponsive = true;
    let ddcWriteOk = true;
    let currentInput = 15;
    let usbOnMac = true;
    const relayCalls: Array<{ code: string; value: number }> = [];

    const mockKvm = makeMockKvm(true);
    const mockAudio = makeMockAudio(false);

    let syncPbpObserved: ((inPbp: boolean) => void) | null = null;
    const app = createApp({
      ddc: {
        run: async (args) => {
          if (args[0] === "status") {
            if (!ddcResponsive) return { ok: false, responsive: false, error: "bus_silent" };
            return {
              ok: true,
              responsive: true,
              values: {
                "0x60": { code: 0x60, current: currentInput, max: 255, type: 0 },
                "0xA5": { code: 0xa5, current: pbpActive ? 256 : 0, max: 512, type: 0 },
              },
            };
          }
          if (args[0] === "get" && args[1] === "0xA5") {
            return ddcResponsive ? { ok: true, current: pbpActive ? 256 : 0 } : { ok: false };
          }
          if (args[0] === "get" && args[1] === "0x60") {
            return ddcResponsive ? { ok: true, current: currentInput } : { ok: false };
          }
          if (args[0] === "set") {
            if (!ddcWriteOk) return { ok: false, error: "ddc_offline" };
            if (args[1] === "0xA5" && args[2] === "512") pbpActive = true;
            if (args[1] === "0xA5" && args[2] === "0") pbpActive = false;
            if (args[1] === "0x60") currentInput = Number(args[2]);
            return { ok: true };
          }
          return { ok: true };
        },
      },
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
      onModeTransition: (mode) => syncPbpObserved?.(mode === "split"),
      displayInspector: async () =>
        !ddcResponsive
          ? makeDisplay({
              asleep: true,
              physicalCount: 0,
              pixelWidth: null,
              pixelHeight: null,
              pbpDetected: false,
            })
          : makeDisplay(
              pbpActive ? { pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true } : {}
            ),
      usbInspector: async () => ({
        hubAttachedToMac: usbOnMac,
        webcamDetected: usbOnMac,
        monitorLanDetected: usbOnMac,
        peripherals: usbOnMac ? ["USB Keyboard"] : [],
      }),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/vcp") && init?.body) {
          const parsed = JSON.parse(String(init.body)) as { code: string; value: number };
          relayCalls.push(parsed);
          if (parsed.code === "0x60" && parsed.value === 16) usbOnMac = true;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });

    const watcher = createPbpWatcher({
      getSplitConfig: () => defaultSplitConfig(),
      getAudioConfig: () => defaultAudioConfig(),
      inspectDisplay: async () =>
        makeDisplay(
          pbpActive ? { pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true } : {}
        ),
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
    });
    syncPbpObserved = watcher.syncObservedPbp;

    // 1. Watcher observes fullscreen Mac (lastPbp = false)
    await watcher.tick();

    // 2. User switches to Split via API -> Deskflow closes by default
    const splitRes = await app.handle(
      new Request("http://localhost/api/mode/split?sync=1", { method: "POST" })
    );
    expect(splitRes.status).toBe(200);
    expect(mockKvm.events).toContain("stop");

    // 3. Within <4s, user manually turns Deskflow ON -> next watcher tick MUST NOT kill it!
    mockKvm.events.length = 0;
    const kvmOnRes = await app.handle(new Request("http://localhost/api/kvm/start", { method: "POST" }));
    expect(kvmOnRes.status).toBe(200);
    await watcher.tick();
    expect(mockKvm.events).toEqual(["start:mac-left:manual"]);
    expect((await mockKvm.controller.getStatus(defaultSplitConfig())).serverRunning).toBe(true);

    // 4. Failed Windows DDC switch must return 502 with ZERO KVM/Audio side effects
    mockKvm.events.length = 0;
    mockAudio.events.length = 0;
    pbpActive = false;
    ddcWriteOk = false;
    const failedWinRes = await app.handle(
      new Request("http://localhost/api/mode/windows", { method: "POST" })
    );
    expect(failedWinRes.status).toBe(502);
    const failedWinJson = (await failedWinRes.json()) as {
      ok: boolean;
      usbLockedReason?: string;
      inputDiagnostics?: { videoSwitched: boolean; hints: string[] };
    };
    expect(failedWinJson.ok).toBe(false);
    expect(failedWinJson.usbLockedReason).toBeUndefined();
    expect(failedWinJson.inputDiagnostics?.videoSwitched).toBe(false);
    expect(failedWinJson.inputDiagnostics?.hints).toEqual([]);
    expect(mockKvm.events).toEqual([]);
    expect(mockAudio.events).toEqual([]);

    // 5. Successful Windows switch -> Mac DDC goes silent -> GET /api/state preserves activeMode="windows"
    ddcWriteOk = true;
    const okWinRes = await app.handle(
      new Request("http://localhost/api/mode/windows?sync=1", { method: "POST" })
    );
    expect(okWinRes.status).toBe(200);
    ddcResponsive = false;
    const winStateRes = await app.handle(new Request("http://localhost/api/state"));
    const winStateJson = (await winStateRes.json()) as { activeMode: string | null };
    expect(winStateJson.activeMode).toBe("windows");

    // 6. /api/usb-route falls back to Peer Relay when local Mac DDC is offline
    await app.handle(
      new Request("http://localhost/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          peerRelay: { enabled: true, windowsUrl: "http://192.0.2.200:3850" },
        }),
      })
    );
    ddcWriteOk = false;
    usbOnMac = false;
    const relayUsbRes = await app.handle(
      new Request("http://localhost/api/usb-route", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target: "mac" }),
      })
    );
    expect(relayUsbRes.status).toBe(200);
    const relayUsbJson = (await relayUsbRes.json()) as { ok: boolean; moved: boolean };
    expect(relayUsbJson.ok).toBe(true);
    expect(relayUsbJson.moved).toBe(true);
    expect(relayCalls.some((c) => c.code === "0x60" && c.value === 16)).toBe(true);

    rmSync(cfg, { force: true });
  });

  it("supports Two-Phase Fast-Return with SSE sync_status/mode_diagnostics and cancels stale Phase 2 via transitionGen", async () => {
    const cfg = tempCfg();
    const mockKvm = makeMockKvm(false);
    const mockAudio = makeMockAudio(false);
    let pauseWinPhase2 = false;
    let winPhase2Paused!: () => void;
    let releaseWinPhase2!: () => void;
    const winPhase2PausedP = new Promise<void>((r) => {
      winPhase2Paused = r;
    });
    const winPhase2Gate = new Promise<void>((r) => {
      releaseWinPhase2 = r;
    });
    let transitionBalance = 0;

    const app = createApp({
      ddc: { run: async () => ({ ok: true, current: 0 }) },
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
      authDisabled: true,
      configPath: cfg,
      onModeTransitionStart: () => {
        transitionBalance++;
      },
      onModeTransitionEnd: () => {
        transitionBalance--;
      },
      sleepMs: async (ms) => {
        if (pauseWinPhase2 && ms === 300) {
          pauseWinPhase2 = false;
          winPhase2Paused();
          await winPhase2Gate;
        }
      },
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: true,
        monitorLanDetected: true,
        peripherals: ["USB Keyboard"],
      }),
    });

    // Subscribe to SSE to capture Phase 2 sync_status and mode_diagnostics
    const abortCtrl = new AbortController();
    const sseRes = await app.handle(
      new Request("http://localhost/api/events", { signal: abortCtrl.signal })
    );
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const sseChunks: string[] = [];
    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseChunks.push(decoder.decode(value));
        }
      } catch {
        // stream aborted
      }
    })();

    // 1. Default POST /api/mode/windows returns Phase 1 immediately (syncing: true)
    const fastWinRes = await app.handle(
      new Request("http://localhost/api/mode/windows", { method: "POST" })
    );
    expect(fastWinRes.status).toBe(200);
    const fastWinJson = (await fastWinRes.json()) as {
      ok: boolean;
      mode: string;
      syncing: boolean;
      syncId: number;
      syncTargets: { usb: boolean; kvm: boolean; audio: boolean };
      phase1DisplayMs: number;
    };
    expect(fastWinJson.ok).toBe(true);
    expect(fastWinJson.mode).toBe("windows");
    expect(fastWinJson.syncing).toBe(true);
    expect(fastWinJson.syncId).toBe(1);
    expect(fastWinJson.syncTargets.usb).toBe(true);
    expect(typeof fastWinJson.phase1DisplayMs).toBe("number");

    // Wait briefly for Phase 2 async task to complete and flush SSE frames
    for (let i = 0; i < 40; i++) {
      const joined = sseChunks.join("");
      if (joined.includes("event: mode_diagnostics") && joined.includes('"phase":"done"')) break;
      await Bun.sleep(15);
    }
    const allSse = sseChunks.join("");
    expect(allSse).toContain("event: sync_status");
    expect(allSse).toContain("event: mode_diagnostics");
    expect(allSse).toContain('"usbMoved":false');
    expect(allSse).toContain('"deskflowFallbackActive":true');
    expect(transitionBalance).toBe(0);

    // Logs must capture separate Phase 1 (mode.switch) and Phase 2 (mode.sync) entries
    const logsRes = await app.handle(new Request("http://localhost/api/logs?category=mode&limit=10"));
    const logsJson = (await logsRes.json()) as {
      entries: Array<{ action: string }>;
      stats: { p50ModeSwitchMs: number | null; p50Phase2SyncMs: number | null };
    };
    expect(logsJson.entries.some((e) => e.action === "mode.switch")).toBe(true);
    expect(logsJson.entries.some((e) => e.action === "mode.sync")).toBe(true);
    expect(logsJson.stats.p50ModeSwitchMs).not.toBeNull();
    expect(logsJson.stats.p50Phase2SyncMs).not.toBeNull();

    // 2. Generation cancellation: start Windows switch whose Phase 2 pauses, then immediately switch to Mac
    mockKvm.events.length = 0;
    mockAudio.events.length = 0;
    pauseWinPhase2 = true;
    const win2Res = await app.handle(
      new Request("http://localhost/api/mode/windows", { method: "POST" })
    );
    expect(win2Res.status).toBe(200);
    await winPhase2PausedP;

    const macOverrideRes = await app.handle(
      new Request("http://localhost/api/mode/mac?sync=1", { method: "POST" })
    );
    expect(macOverrideRes.status).toBe(200);
    releaseWinPhase2();
    await Bun.sleep(40);

    // Stale Windows Phase 2 MUST NOT trigger Deskflow fallback start after Mac override!
    expect(mockKvm.events.some((ev) => ev.startsWith("start:"))).toBe(false);
    expect(mockKvm.events).toContain("stop");
    expect(mockAudio.events).toContain("audio:stop");
    expect(transitionBalance).toBe(0);

    abortCtrl.abort();
    await reader.cancel().catch(() => {});
    await pump;
    rmSync(cfg, { force: true });
  });

  it("handles USB-C KVM Auto workflow: Split from Windows uses Peer Relay + audio direction auto, Mac Phase 2 waits for USB + restores DAC, and /usb-route reads Relay 0x60", async () => {
    const cfg = tempCfg();
    const peerIp = "192.0.2.88";
    const relayPosts: Array<{ code: string; value: number }> = [];
    const relayGets: string[] = [];
    const localDdcCalls: string[][] = [];
    const audioDirections: Array<string | undefined> = [];
    const ensureCalls: string[] = [];

    let monitorInput = 17;
    let pbpActive = false;
    let usbOnMac = false;
    let usbPollsDuringMac = 0;

    const mockKvm = makeMockKvm(false);
    const mockAudio = makeMockAudio(false);
    const audioWithRestore: AudioController = {
      ...mockAudio.controller,
      async start(audioCfg, opts) {
        audioDirections.push(opts?.direction);
        return mockAudio.controller.start(audioCfg, opts);
      },
      async ensureMacOutput(audioCfg) {
        ensureCalls.push(audioCfg.outputDevice);
        if (!usbOnMac) {
          return { ok: false, error: "output_device_not_attached" };
        }
        return { ok: true, selected: audioCfg.outputDevice };
      },
    };

    const app = createApp({
      ddc: {
        run: async (args) => {
          localDdcCalls.push(args);
          if (args[0] === "get" && args[1] === "0x60") {
            return monitorInput === 17 ? { ok: false, error: "no_local_ddc" } : { ok: true, current: monitorInput };
          }
          if (args[0] === "get" && args[1] === "0xA5") {
            return { ok: monitorInput !== 17, current: pbpActive ? 256 : 0 };
          }
          if (args[0] === "set" && monitorInput === 17) {
            return { ok: false, error: "no_local_ddc" };
          }
          if (args[0] === "set" && args[1] === "0xA5") {
            pbpActive = Number(args[2]) === 512;
          }
          if (args[0] === "set" && args[1] === "0x60") {
            monitorInput = Number(args[2]);
            usbOnMac = monitorInput === 16;
          }
          return { ok: true };
        },
      },
      kvm: mockKvm.controller,
      audio: audioWithRestore,
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
      displayInspector: async () =>
        makeDisplay(
          pbpActive ? { pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true } : {}
        ),
      usbInspector: async () => ({
        hubAttachedToMac: usbOnMac,
        webcamDetected: usbOnMac,
        monitorLanDetected: usbOnMac,
        peripherals: usbOnMac ? ["USB Keyboard", "Studio USB Audio DAC"] : [],
      }),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = new URL(String(url));
        if (u.pathname === "/vcp" && (!init?.method || init.method === "GET")) {
          relayGets.push(u.search);
          return new Response(JSON.stringify({ ok: true, code: 96, current: monitorInput }), {
            status: 200,
          });
        }
        if (u.pathname === "/vcp" && init?.body) {
          const parsed = JSON.parse(String(init.body)) as { code: string; value: number };
          relayPosts.push(parsed);
          if (parsed.code === "0x60") {
            monitorInput = parsed.value;
            if (parsed.value === 16) usbOnMac = true;
            if (parsed.value === 17) usbOnMac = false;
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });

    await app.handle(
      new Request("http://localhost/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          modes: {
            mac: { inputVcp: 16, usbBounceInputVcp: null },
            windows: { inputVcp: 17, usbBounceInputVcp: null },
          },
          audio: { outputDevice: "Studio USB Audio DAC" },
          peerRelay: { enabled: true, windowsUrl: `http://${peerIp}:3850`, token: "tok" },
        }),
      })
    );

    // 1. From Windows (monitorInput=17, local DDC silent), /api/usb-route reads Relay 0x60 and bounces 16 -> 17
    const routeRes = await app.handle(
      new Request("http://localhost/api/usb-route", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target: "windows" }),
      })
    );
    expect(routeRes.status).toBe(200);
    const routeJson = (await routeRes.json()) as {
      ok: boolean;
      moved: boolean;
      bouncedVia?: string;
    };
    expect(routeJson.ok).toBe(true);
    expect(routeJson.moved).toBe(true);
    expect(routeJson.bouncedVia).toBe("0x10");
    expect(relayGets).toContain("?code=0x60");
    expect(relayPosts).toEqual([{ code: "0x60", value: 16 }]);
    expect(localDdcCalls).toContainEqual(["set", "0x60", "17"]);
    expect(monitorInput).toBe(17);

    // 2. From Windows (monitorInput=17, local DDC silent), Split switches to 16 via Relay before PBP + starts audio with direction="auto"
    relayPosts.length = 0;
    audioDirections.length = 0;
    const splitRes = await app.handle(
      new Request("http://localhost/api/mode/split?sync=1", { method: "POST" })
    );
    expect(splitRes.status).toBe(200);
    const splitJson = (await splitRes.json()) as { ok: boolean; pbpDetected: boolean };
    expect(splitJson.ok).toBe(true);
    expect(splitJson.pbpDetected).toBe(true);
    expect(relayPosts).toEqual([{ code: "0x60", value: 16 }]);
    expect(localDdcCalls.some((c) => c[0] === "set" && c[1] === "0xA5" && c[2] === "512")).toBe(true);
    expect(audioDirections).toEqual(["auto"]);

    // 3. Switch to Windows, then back to Mac with delayed USB enumeration -> Mac Phase 2 waits & restores configured USB DAC
    monitorInput = 17;
    pbpActive = false;
    usbOnMac = false;
    relayPosts.length = 0;
    ensureCalls.length = 0;
    const macApp = createApp({
      ddc: {
        run: async (args) => {
          if (args[0] === "get" && args[1] === "0x60") {
            return monitorInput === 17 ? { ok: false, error: "no_local_ddc" } : { ok: true, current: monitorInput };
          }
          if (args[0] === "get" && args[1] === "0xA5") {
            return { ok: monitorInput !== 17, current: 0 };
          }
          return { ok: true };
        },
      },
      kvm: mockKvm.controller,
      audio: audioWithRestore,
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => {
        usbPollsDuringMac++;
        if (usbPollsDuringMac >= 3) usbOnMac = true;
        return {
          hubAttachedToMac: usbOnMac,
          webcamDetected: usbOnMac,
          monitorLanDetected: usbOnMac,
          peripherals: usbOnMac ? ["Studio USB Audio DAC"] : [],
        };
      },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/vcp") && init?.body) {
          const parsed = JSON.parse(String(init.body)) as { code: string; value: number };
          relayPosts.push(parsed);
          monitorInput = parsed.value;
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    const macRes = await macApp.handle(
      new Request("http://localhost/api/mode/mac?sync=1", { method: "POST" })
    );
    expect(macRes.status).toBe(200);
    const macJson = (await macRes.json()) as { ok: boolean; hubAttachedToMac: boolean };
    expect(macJson.ok).toBe(true);
    expect(macJson.hubAttachedToMac).toBe(true);
    expect(relayPosts).toEqual([{ code: "0x60", value: 16 }]);
    expect(ensureCalls).toEqual(["Studio USB Audio DAC"]);

    // 4. Direct createAudioController().ensureMacOutput switches CoreAudio output back to configured USB DAC when attached
    let macDefault = "Built-in Speakers";
    let dacPresent = true;
    const realAudio = createAudioController({
      exists: () => true,
      probeHost: async () => false,
      sleepMs: async () => {},
      inspectMacAudio: async () => ({
        defaultOutput: macDefault,
        outputs: dacPresent
          ? ["Built-in Speakers", "PHL 499P9", "BlackHole 2ch", "Studio USB Audio DAC"]
          : ["Built-in Speakers", "PHL 499P9", "BlackHole 2ch"],
        inputs: ["BlackHole 2ch"],
      }),
      setMacOutput: async (dev) => {
        macDefault = dev;
        return { ok: true, selected: dev };
      },
    });
    const dacCfg = { ...defaultAudioConfig(), outputDevice: "Studio USB Audio DAC" };
    const restoredOk = await realAudio.ensureMacOutput?.(dacCfg);
    expect(restoredOk).toEqual({ ok: true, selected: "Studio USB Audio DAC" });
    expect(macDefault).toBe("Studio USB Audio DAC");

    dacPresent = false;
    macDefault = "BlackHole 2ch";
    const missingDac = await realAudio.ensureMacOutput?.(dacCfg);
    expect(missingDac).toEqual({ ok: false, error: "output_device_not_attached" });
    expect(macDefault).toBe("Built-in Speakers");

    rmSync(cfg, { force: true });
  });

  it("ignores stale asleep PBP/mirror flags in /api/state & PbpWatcher and wakes sleeping Mac display before switching back", async () => {
    const cfg = tempCfg();
    const ddcCalls: string[][] = [];
    let mirrorCalls = 0;
    const mockKvm = makeMockKvm(false);
    const mockAudio = makeMockAudio(false);

    const staleAsleepDisplay = makeDisplay({
      pixelWidth: 2560,
      pixelHeight: 1440,
      resolution: "2560 × 1440",
      asleep: true,
      mirrored: false,
      physicalCount: 2,
      pbpDetected: true,
      ghostExtendedRisk: true,
    });

    const app = createApp({
      ddc: {
        run: async (args) => {
          ddcCalls.push(args);
          if (args[0] === "status") {
            return {
              ok: true,
              responsive: true,
              values: {
                "0x60": { code: 96, current: 17, max: 19, type: 0 },
                "0xA5": { code: 165, current: 0, max: 512, type: 0 },
              },
            };
          }
          if (args[0] === "get" && args[1] === "0x60") return { ok: true, current: 17 };
          if (args[0] === "get" && args[1] === "0xA5") return { ok: true, current: 0 };
          return { ok: true };
        },
      },
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
      displayInspector: async () => staleAsleepDisplay,
      usbInspector: async () => ({
        hubAttachedToMac: false,
        webcamDetected: false,
        monitorLanDetected: false,
        peripherals: [],
      }),
    });

    // 1. Stale asleep 2560x1440 with 0x60=17 and 0xA5=0 must report windows (not split)
    const stRes = await app.handle(new Request("http://localhost/api/state"));
    expect(stRes.status).toBe(200);
    const stJson = (await stRes.json()) as { activeMode: string | null };
    expect(stJson.activeMode).toBe("windows");

    // 2. PbpWatcher skips autoMirror, kvm.start, and audio.start while display is asleep
    const watcher = createPbpWatcher({
      getSplitConfig: () => defaultSplitConfig(),
      getAudioConfig: () => defaultAudioConfig(),
      inspectDisplay: async () => staleAsleepDisplay,
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
      autoMirror: async () => {
        mirrorCalls++;
      },
    });
    await watcher.tick();
    expect(mirrorCalls).toBe(0);
    expect(mockKvm.events).toEqual([]);
    expect(mockAudio.events).toEqual([]);

    // 3. POST /api/mode/mac?sync=1 calls wake before 0x60 when display.asleep === true
    ddcCalls.length = 0;
    const macRes = await app.handle(new Request("http://localhost/api/mode/mac?sync=1", { method: "POST" }));
    expect(macRes.status).toBe(200);
    const wakeIdx = ddcCalls.findIndex((c) => c[0] === "wake");
    const set60Idx = ddcCalls.findIndex((c) => c[0] === "set" && c[1] === "0x60");
    expect(wakeIdx).toBeGreaterThanOrEqual(0);
    expect(set60Idx).toBeGreaterThan(wakeIdx);

    rmSync(cfg, { force: true });
  });

  it("falls back to Peer Relay or live USB/Display telemetry when USB-C local DDC is silent and holds display wake across mode switches", async () => {
    const cfg = tempCfg();
    const events: string[] = [];
    const peerWrites: Array<{ code: string; value: number }> = [];
    let peerEnabled = true;
    let peerReachable = true;
    let displayAsleep = false;
    let physicalCount = 1;
    let usbOnMac = true;
    let currentInput = 16;
    let releaseCalls = 0;

    const mockKvm = makeMockKvm(false);
    const mockAudio = makeMockAudio(false);

    const app = createApp({
      ddc: {
        run: async (args) => {
          events.push(`ddc:${args.join(" ")}`);
          if (args[0] === "wake") return { ok: true };
          return { ok: false, error: "No responsive external DDC endpoint available" };
        },
      },
      holdDisplayWake: (seconds = 14) => {
        events.push(`holdWake:${seconds}`);
        return () => {
          releaseCalls++;
          events.push("releaseWake");
        };
      },
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
      displayInspector: async () =>
        makeDisplay({
          asleep: displayAsleep,
          physicalCount,
          pixelWidth: displayAsleep ? null : 5120,
          pixelHeight: displayAsleep ? null : 1440,
          resolution: displayAsleep ? "Standby" : "5120 × 1440",
          pbpDetected: false,
        }),
      usbInspector: async () => ({
        hubAttachedToMac: usbOnMac,
        webcamDetected: usbOnMac,
        monitorLanDetected: usbOnMac,
        peripherals: usbOnMac ? ["USB Keyboard"] : [],
      }),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (!peerReachable) {
          throw new Error("ECONNREFUSED");
        }
        if (u.endsWith("/health")) {
          return new Response(
            JSON.stringify({ ok: true, version: "3.2.2", capabilities: ["vcp", "kvm", "audio"] }),
            { status: 200 }
          );
        }
        if (u.includes("/vcp?code=")) {
          const codeHex = decodeURIComponent(u.split("code=")[1] ?? "");
          const map: Record<string, { code: number; current: number; max: number }> = {
            "0x60": { code: 0x60, current: currentInput, max: 19 },
            "0x10": { code: 0x10, current: 65, max: 100 },
            "0x12": { code: 0x12, current: 50, max: 100 },
            "0x62": { code: 0x62, current: 80, max: 100 },
            "0xA5": { code: 0xa5, current: 0, max: 512 },
          };
          const hit = map[codeHex];
          return hit
            ? new Response(JSON.stringify({ ok: true, ...hit }), { status: 200 })
            : new Response(JSON.stringify({ ok: false, error: "unsupported" }), { status: 502 });
        }
        if (u.endsWith("/vcp") && init?.body) {
          const parsed = JSON.parse(String(init.body)) as { code: string; value: number };
          peerWrites.push(parsed);
          events.push(`peerSet:${parsed.code}=${parsed.value}`);
          if (parsed.code === "0x60") {
            currentInput = parsed.value;
            usbOnMac = parsed.value === 16 || parsed.value === 15;
            displayAsleep = parsed.value === 17;
            physicalCount = displayAsleep ? 0 : 1;
          }
          return new Response(JSON.stringify({ ok: true, code: 0x10, written: parsed.value }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });

    await app.handle(
      new Request("http://localhost/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          modes: { mac: { inputVcp: 16, usbBounceInputVcp: null } },
          peerRelay: { enabled: peerEnabled, windowsUrl: "http://192.0.2.200:3850" },
        }),
      })
    );

    // 1. /api/state falls back to Peer Relay when local USB-C DDC is silent
    const relayStateRes = await app.handle(new Request("http://localhost/api/state"));
    expect(relayStateRes.status).toBe(200);
    const relayState = (await relayStateRes.json()) as {
      activeMode: string | null;
      ddc: { ok: boolean; values?: Record<string, { current: number }> };
    };
    expect(relayState.activeMode).toBe("mac");
    expect(relayState.ddc.ok).toBe(true);
    expect(relayState.ddc.values?.["0x10"]?.current).toBe(65);
    expect(relayState.ddc.values?.["0x60"]?.current).toBe(16);

    // 2. /api/state falls back honestly to activeMode="mac" even if Peer Relay is disabled/offline
    peerEnabled = false;
    peerReachable = false;
    await app.handle(
      new Request("http://localhost/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          peerRelay: { enabled: false, windowsUrl: "http://192.0.2.200:3850" },
        }),
      })
    );
    const offlineStateRes = await app.handle(new Request("http://localhost/api/state?fresh=1"));
    expect(offlineStateRes.status).toBe(200);
    const offlineState = (await offlineStateRes.json()) as {
      activeMode: string | null;
      ddc: { ok: boolean };
    };
    expect(offlineState.ddc.ok).toBe(false);
    expect(offlineState.activeMode).toBe("mac");

    // Re-enable Peer Relay for /api/vcp & mode switch verification
    peerEnabled = true;
    peerReachable = true;
    await app.handle(
      new Request("http://localhost/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          peerRelay: { enabled: true, windowsUrl: "http://192.0.2.200:3850" },
        }),
      })
    );

    // 3. GET /api/vcp/0x10 and POST /api/vcp fall back to Peer Relay; 0x04 reset stays strictly blocked
    const vcpGetRes = await app.handle(new Request("http://localhost/api/vcp/0x10"));
    expect(vcpGetRes.status).toBe(200);
    const vcpGetJson = (await vcpGetRes.json()) as { ok: boolean; current: number };
    expect(vcpGetJson.ok).toBe(true);
    expect(vcpGetJson.current).toBe(65);

    const vcpPostRes = await app.handle(
      new Request("http://localhost/api/vcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "0x10", value: 72 }),
      })
    );
    expect(vcpPostRes.status).toBe(200);
    expect(peerWrites).toContainEqual({ code: "0x10", value: 72 });

    const blockedRes = await app.handle(
      new Request("http://localhost/api/vcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "0x04", value: 1 }),
      })
    );
    expect(blockedRes.status).toBe(400);
    expect(peerWrites.some((w) => w.code === "0x04")).toBe(false);

    // 4. POST /api/mode/mac?sync=1 holds display wake before switching 0x60 when display is asleep and releases afterwards
    displayAsleep = true;
    physicalCount = 0;
    usbOnMac = false;
    currentInput = 17;
    events.length = 0;
    releaseCalls = 0;
    const wakeMacRes = await app.handle(
      new Request("http://localhost/api/mode/mac?sync=1", { method: "POST" })
    );
    expect(wakeMacRes.status).toBe(200);
    const holdIdx = events.findIndex((e) => e.startsWith("holdWake:"));
    const switchIdx = events.findIndex((e) => e === "peerSet:0x60=16");
    const relIdx = events.findIndex((e) => e === "releaseWake");
    expect(holdIdx).toBeGreaterThanOrEqual(0);
    expect(switchIdx).toBeGreaterThan(holdIdx);
    expect(relIdx).toBeGreaterThan(switchIdx);
    expect(releaseCalls).toBe(1);

    rmSync(cfg, { force: true });
  });

  it("waits up to 6.3s for slow USB-C KVM Auto hub detach before deciding Deskflow fallback and audio direction", async () => {
    const cfg = tempCfg();
    const audioDirs: Array<string | undefined> = [];
    let usbPollCount = 0;

    const mockKvm = makeMockKvm(false);
    const mockAudio = makeMockAudio(false);

    const app = createApp({
      ddc: {
        run: async () => ({ ok: false, error: "No responsive external DDC endpoint available" }),
      },
      kvm: mockKvm.controller,
      audio: {
        ...mockAudio.controller,
        start: async (audioCfg, startOpts) => {
          audioDirs.push(startOpts?.direction);
          return mockAudio.controller.start(audioCfg, startOpts);
        },
      },
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
      displayInspector: async () => makeDisplay({ asleep: false, physicalCount: 1 }),
      usbInspector: async () => {
        usbPollCount++;
        const attached = usbPollCount <= 10;
        return {
          hubAttachedToMac: attached,
          webcamDetected: attached,
          monitorLanDetected: attached,
          peripherals: attached ? ["USB Keyboard"] : [],
        };
      },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/vcp") && init?.body) {
          return new Response(JSON.stringify({ ok: true, code: 0x60, written: 17 }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });

    await app.handle(
      new Request("http://localhost/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          modes: { mac: { inputVcp: 16, usbBounceInputVcp: null } },
          peerRelay: { enabled: true, windowsUrl: "http://192.0.2.200:3850" },
        }),
      })
    );

    const winRes = await app.handle(
      new Request("http://localhost/api/mode/windows?sync=1", { method: "POST" })
    );
    expect(winRes.status).toBe(200);
    const winJson = (await winRes.json()) as {
      ok: boolean;
      moved: boolean;
      hubAttachedToMac: boolean;
      deskflowFallback: boolean;
    };
    expect(winJson.ok).toBe(true);
    expect(winJson.moved).toBe(true);
    expect(winJson.hubAttachedToMac).toBe(false);
    expect(winJson.deskflowFallback).toBe(false);
    expect(mockKvm.events.some((e) => e.startsWith("start"))).toBe(false);
    expect(audioDirs).toEqual(["auto"]);

    rmSync(cfg, { force: true });
  });

  it("handles POST /api/mode/mac from mac-right PBP via Peer Relay and runs Phase 2 wake if asleep after PBP exit", async () => {
    const cfg = tempCfg();
    const { controller } = makeMockKvm(true);
    const mockAudio = makeMockAudio(true);
    const ddcCalls: string[][] = [];
    const peerPosts: Array<{ code: string; value: number }> = [];
    let displayState: "pbp" | "asleep" | "awake" = "pbp";

    const app = createApp({
      ddc: {
        run: async (args: string[]) => {
          ddcCalls.push(args);
          if (args[0] === "wake") {
            displayState = "awake";
            return { ok: true };
          }
          return { ok: false, error: "No responsive external DDC endpoint available" };
        },
      },
      displayInspector: async () => {
        if (displayState === "pbp") {
          return makeDisplay({ pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true });
        }
        if (displayState === "asleep") {
          return makeDisplay({ asleep: true, physicalCount: 0, pbpDetected: false });
        }
        return makeDisplay({ pixelWidth: 5120, resolution: "5120 × 1440", pbpDetected: false });
      },
      usbInspector: async () => ({
        hubAttachedToMac: displayState !== "pbp",
        webcamDetected: displayState !== "pbp",
        monitorLanDetected: displayState !== "pbp",
        peripherals: displayState !== "pbp" ? ["USB Keyboard"] : [],
      }),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url);
        if (u.pathname === "/vcp" && init?.method === "POST") {
          const parsed = JSON.parse(String(init.body)) as { code: string; value: number };
          peerPosts.push(parsed);
          if (parsed.code.toUpperCase() === "0XA5" && parsed.value === 0) {
            // Monitor went temporarily asleep on Primary while exiting mac-right PBP
            displayState = "asleep";
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      kvm: controller,
      audio: mockAudio.controller,
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            modes: { mac: { inputVcp: 16 }, windows: { inputVcp: 17 } },
            split: { layout: "mac-right", pbpOffVcp: "0xA5", pbpOffValue: 0 },
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.200:3850", token: "tok" },
          }),
        })
      );

      const macRes = await app.handle(
        new Request("http://localhost/api/mode/mac?sync=1", { method: "POST" })
      );
      expect(macRes.status).toBe(200);
      const macJson = (await macRes.json()) as {
        ok: boolean;
        pbpExited: boolean;
        usedRelay: boolean;
        hubAttachedToMac: boolean;
      };
      expect(macJson.ok).toBe(true);
      expect(macJson.pbpExited).toBe(true);
      expect(macJson.usedRelay).toBe(true);
      expect(macJson.hubAttachedToMac).toBe(true);

      // 0xA5=0 fallback learned silent -> 0x60=16 skipped dead local DDC (only 1 local `set` call from 0xA5)
      expect(ddcCalls.filter((c) => c[0] === "set").length).toBe(1);
      expect(ddcCalls.some((c) => c[0] === "set" && c[1] === "0x60")).toBe(false);
      expect(peerPosts).toContainEqual({ code: "0xA5", value: 0 });
      expect(peerPosts).toContainEqual({ code: "0x60", value: 16 });
      // Phase 2 caught asleep state after mac-right PBP exit and fired wake even though Phase 1 started awake!
      expect(ddcCalls.some((c) => c[0] === "wake")).toBe(true);
    } finally {
      rmSync(cfg, { force: true });
    }
  });
  it("never misclassifies a non-PBP 2560x1440 monitor as split activeMode", async () => {
    const cfg = tempCfg();
    const { controller } = makeMockKvm(false);
    const app = createApp({
      ddc: {
        run: async (args) => {
          if (args[0] === "status") {
            return {
              ok: true,
              values: {
                "0x10": { code: 0x10, current: 70, max: 100, type: 0 },
                "0x60": { code: 0x60, current: 15, max: 255, type: 0 },
              },
            };
          }
          if (args[0] === "displays") {
            return { ok: true, displays: [] };
          }
          return { ok: true };
        },
      },
      displayInspector: async () =>
        makeDisplay({
          name: "ProArt PA279CRV",
          pixelWidth: 2560,
          pixelHeight: 1440,
          resolution: "2560 × 1440",
          pbpDetected: false,
          edidPnp: "AUS",
        }),
      kvm: controller,
      audio: makeMockAudio().controller,
      authDisabled: true,
      configPath: cfg,
    });

    try {
      const res = await app.handle(new Request("http://localhost/api/state"));
      expect(res.status).toBe(200);
      const st = (await res.json()) as {
        activeMode: string | null;
        display: { pbpDetected: boolean };
      };
      expect(st.display.pbpDetected).toBe(false);
      expect(st.activeMode).toBe("mac");
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("prevents Main==SavedSub PBP collisions across mac-right exit, mac-right Split entry, repairSources, and dispatches pbpSubInputVcp", async () => {
    const cfg = tempCfg();
    const writes: Array<{ code: string; value: number }> = [];
    let pbpActive = true;
    let mainInput = 17;
    let savedSubInput = 16;
    let usbOnMac = false;

    const app = createApp({
      ddc: {
        run: async (args) => {
          if (args[0] === "get" && args[1] === "0x60") {
            return { ok: true, current: mainInput };
          }
          if (args[0] === "get" && args[1] === "0xA5") {
            return { ok: true, current: pbpActive ? 256 : 0 };
          }
          if (args[0] === "set") {
            const code = args[1]!.toUpperCase();
            const val = Number(args[2]);
            writes.push({ code, value: val });
            if (code === "0XA5" && val === 512) {
              pbpActive = true;
            } else if (code === "0XA5" && val === 0) {
              pbpActive = false;
            } else if (code === "0XF6" && val === 1 && pbpActive) {
              const prevMain = mainInput;
              mainInput = savedSubInput;
              savedSubInput = prevMain;
              usbOnMac = mainInput === 16;
            } else if (code === "0X60") {
              mainInput = val;
              usbOnMac = mainInput === 16;
            }
            return { ok: true };
          }
          if (args[0] === "status") {
            return {
              ok: true,
              values: {
                "0x60": { code: 0x60, current: mainInput, max: 19, type: 0 },
                "0xA5": { code: 0xa5, current: pbpActive ? 256 : 0, max: 512, type: 0 },
              },
            };
          }
          return { ok: true };
        },
      },
      displayInspector: async () =>
        makeDisplay(
          pbpActive ? { pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true } : {}
        ),
      usbInspector: async () => ({
        hubAttachedToMac: usbOnMac,
        webcamDetected: usbOnMac,
        monitorLanDetected: usbOnMac,
        peripherals: usbOnMac ? ["USB Keyboard"] : [],
      }),
      kvm: makeMockKvm(true).controller,
      audio: makeMockAudio(false).controller,
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
    });

    try {
      // 1. Exiting Split PBP from mac-right to mac swaps 0xF6=1 BEFORE 0xA5=0 so SavedSub=17 and layout persists as mac-left
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            modes: { mac: { inputVcp: 16, usbBounceInputVcp: null }, windows: { inputVcp: 17 } },
            split: { layout: "mac-right", pbpOnVcp: "0xA5", pbpOnValue: 512, pbpOffVcp: "0xA5", pbpOffValue: 0, pbpSwapVcp: "0xF6", pbpSwapValue: 1 },
          }),
        })
      );
      writes.length = 0;
      const macExitRes = await app.handle(new Request("http://localhost/api/mode/mac?sync=1", { method: "POST" }));
      expect(macExitRes.status).toBe(200);
      expect(writes.slice(0, 2)).toEqual([
        { code: "0XF6", value: 1 },
        { code: "0XA5", value: 0 },
      ]);
      expect(mainInput).toBe(16);
      expect(savedSubInput).toBe(17);

      const stAfterExit = (await (await app.handle(new Request("http://localhost/api/state"))).json()) as {
        config: { split: { layout: string } };
      };
      expect(stAfterExit.config.split.layout).toBe("mac-left");

      // 2. Entering Split PBP with layout === "mac-right" (usbBounceInputVcp: null) routes via Windows (0x60=17 -> 0xA5=512 -> 0xF6=1)
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ split: { layout: "mac-right" } }),
        })
      );
      writes.length = 0;
      pbpActive = false;
      mainInput = 16;
      savedSubInput = 16; // Simulate previously collided Sub=USB-C
      const revSplitRes = await app.handle(new Request("http://localhost/api/mode/split?sync=1", { method: "POST" }));
      expect(revSplitRes.status).toBe(200);
      const revSplitJson = (await revSplitRes.json()) as { ok: boolean; layout: string; pbpDetected: boolean };
      expect(revSplitJson.ok).toBe(true);
      expect(revSplitJson.layout).toBe("mac-left");
      expect(revSplitJson.pbpDetected).toBe(true);
      expect(writes).toEqual([
        { code: "0X60", value: 17 },
        { code: "0XA5", value: 512 },
        { code: "0XF6", value: 1 },
      ]);
      expect(mainInput).toBe(16);
      expect(savedSubInput).toBe(17);

      // 3. repairSources=true while already in collided PBP resets cleanly via 0xA5=0 -> 0x60=17 -> 0xA5=512 -> 0xF6=1
      writes.length = 0;
      pbpActive = true;
      mainInput = 16;
      savedSubInput = 16;
      const repairRes = await app.handle(
        new Request("http://localhost/api/mode/split?sync=1", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repairSources: true }),
        })
      );
      expect(repairRes.status).toBe(200);
      const repairJson = (await repairRes.json()) as { ok: boolean; layout: string; pbpDetected: boolean };
      expect(repairJson.ok).toBe(true);
      expect(repairJson.layout).toBe("mac-left");
      expect(repairJson.pbpDetected).toBe(true);
      expect(writes).toEqual([
        { code: "0XA5", value: 0 },
        { code: "0X60", value: 17 },
        { code: "0XA5", value: 512 },
        { code: "0XF6", value: 1 },
      ]);
      expect(mainInput).toBe(16);
      expect(savedSubInput).toBe(17);

      // 4. sanitizeSplit preserves pbpSubInputVcp/Value and Split PBP dispatches it after 0xA5=512
      const san = sanitizeSplit({ pbpSubInputVcp: "0xE8", pbpSubInputValue: 17 }, defaultSplitConfig());
      expect(san.pbpSubInputVcp).toBe("0xE8");
      expect(san.pbpSubInputValue).toBe(17);

      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ split: { layout: "mac-left", pbpSubInputVcp: "0xE8", pbpSubInputValue: 17 } }),
        })
      );
      writes.length = 0;
      pbpActive = false;
      mainInput = 16;
      usbOnMac = true;
      const subRes = await app.handle(new Request("http://localhost/api/mode/split?sync=1", { method: "POST" }));
      expect(subRes.status).toBe(200);
      expect(writes).toEqual([
        { code: "0XA5", value: 512 },
        { code: "0XE8", value: 17 },
      ]);
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("waits for delayed hubAttachedToMac=false before 0xA5=512, guards drifted mac-right exits, and auto-repairs Split after Windows exit from mac-right", async () => {
    const cfg = tempCfg();
    const writes: Array<{ code: string; value: number }> = [];
    let pbpActive = true;
    let mainInput = 17;
    let savedSubInput = 16;
    let usbOnMac = false;
    let delayedDetachPolls = 0;
    let assertUsbDetachedOnPbp = false;

    const app = createApp({
      ddc: {
        run: async (args) => {
          if (args[0] === "get" && args[1] === "0x60") {
            return { ok: true, current: pbpActive ? 16 : mainInput };
          }
          if (args[0] === "get" && args[1] === "0xA5") {
            return { ok: true, current: pbpActive ? 256 : 0 };
          }
          if (args[0] === "set") {
            const code = args[1]!.toUpperCase();
            const val = Number(args[2]);
            writes.push({ code, value: val });
            if (code === "0XA5" && val === 512) {
              // Must not fire 0xA5=512 while hub is still attached to Mac during delayed 0x60=17 transition
              if (assertUsbDetachedOnPbp) expect(usbOnMac).toBe(false);
              pbpActive = true;
            } else if (code === "0XA5" && val === 0) {
              pbpActive = false;
            } else if (code === "0XF6" && val === 1 && pbpActive) {
              const prevMain = mainInput;
              mainInput = savedSubInput;
              savedSubInput = prevMain;
              usbOnMac = mainInput === 16;
            } else if (code === "0X60") {
              mainInput = val;
              if (val === 17) {
                delayedDetachPolls = 3;
              } else {
                usbOnMac = true;
              }
            }
            return { ok: true };
          }
          if (args[0] === "status") {
            return {
              ok: true,
              values: {
                "0x60": { code: 0x60, current: pbpActive ? 16 : mainInput, max: 19, type: 0 },
                "0xA5": { code: 0xa5, current: pbpActive ? 256 : 0, max: 512, type: 0 },
              },
            };
          }
          return { ok: true };
        },
      },
      displayInspector: async () =>
        makeDisplay(pbpActive ? { pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true } : {}),
      usbInspector: async () => {
        if (delayedDetachPolls > 0) {
          delayedDetachPolls -= 1;
          if (delayedDetachPolls === 0) usbOnMac = false;
        }
        return {
          hubAttachedToMac: usbOnMac,
          webcamDetected: usbOnMac,
          monitorLanDetected: usbOnMac,
          peripherals: usbOnMac ? ["USB Keyboard"] : [],
        };
      },
      kvm: makeMockKvm(true).controller,
      audio: makeMockAudio(false).controller,
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
    });

    try {
      // 1. Even if layout drifted to mac-left while 0x60 reads phantom 16, mode/mac sees hubAttachedToMac=false and swaps 0xF6=1 before 0xA5=0
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            modes: { mac: { inputVcp: 16, usbBounceInputVcp: null }, windows: { inputVcp: 17 } },
            split: { layout: "mac-left", pbpOnVcp: "0xA5", pbpOnValue: 512, pbpOffVcp: "0xA5", pbpOffValue: 0, pbpSwapVcp: "0xF6", pbpSwapValue: 1 },
          }),
        })
      );
      writes.length = 0;
      const macExitRes = await app.handle(new Request("http://localhost/api/mode/mac?sync=1", { method: "POST" }));
      expect(macExitRes.status).toBe(200);
      expect(writes.slice(0, 2)).toEqual([
        { code: "0XF6", value: 1 },
        { code: "0XA5", value: 0 },
      ]);
      expect(savedSubInput).toBe(17);

      // 2. Exit from mac-right to Windows flags pbpSubRepairNeeded so subsequent Mac -> Split self-heals via 0x60=17 -> wait(!hubAttachedToMac) -> 0xA5=512 -> 0xF6=1
      pbpActive = true;
      mainInput = 17;
      savedSubInput = 16;
      usbOnMac = false;
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ split: { layout: "mac-right" } }),
        })
      );
      writes.length = 0;
      const winRes = await app.handle(new Request("http://localhost/api/mode/windows?sync=1", { method: "POST" }));
      expect(winRes.status).toBe(200);
      expect(writes.some((w) => w.code === "0XF6")).toBe(false);

      // Switch to Mac full, then back to Split: auto-heals once despite layout=mac-left and delayed USB detach
      pbpActive = false;
      mainInput = 16;
      usbOnMac = true;
      savedSubInput = 16;
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ split: { layout: "mac-left" } }),
        })
      );
      writes.length = 0;
      assertUsbDetachedOnPbp = true;
      const healedSplitRes = await app.handle(new Request("http://localhost/api/mode/split?sync=1", { method: "POST" }));
      assertUsbDetachedOnPbp = false;
      expect(healedSplitRes.status).toBe(200);
      const healedJson = (await healedSplitRes.json()) as { ok: boolean; layout: string; pbpDetected: boolean };
      expect(healedJson.ok).toBe(true);
      expect(healedJson.layout).toBe("mac-left");
      expect(healedJson.pbpDetected).toBe(true);
      expect(writes).toEqual([
        { code: "0X60", value: 17 },
        { code: "0XA5", value: 512 },
        { code: "0XF6", value: 1 },
      ]);
      expect(mainInput).toBe(16);
      expect(savedSubInput).toBe(17);

      // Philips 499P9H 0x60=16 while hubAttachedToMac=false (mac-right) must return null rather than falsely overwriting mac-right -> mac-left
      const cfgNow = (await (await app.handle(new Request("http://localhost/api/state"))).json()) as {
        config: Parameters<typeof inferPhysicalSplitLayout>[0]["config"];
      };
      expect(
        inferPhysicalSplitLayout({ config: cfgNow.config, mainInput: 16, via: "windows-relay", hubAttachedToMac: false })
      ).toBeNull();
      expect(
        inferPhysicalSplitLayout({ config: cfgNow.config, mainInput: 16, via: "windows-relay", hubAttachedToMac: true })
      ).toBe("mac-left");

      // Next normal Mac -> Split does NOT re-run reverse/repair (no 0x60=17 or 0xF6=1) once pbpSubRepairNeeded is cleared
      pbpActive = false;
      writes.length = 0;
      const normalSplitRes = await app.handle(new Request("http://localhost/api/mode/split?sync=1", { method: "POST" }));
      expect(normalSplitRes.status).toBe(200);
      expect(writes.some((w) => w.code === "0X60" && w.value === 17)).toBe(false);
      expect(writes.some((w) => w.code === "0XF6")).toBe(false);
      expect(writes).toContainEqual({ code: "0XA5", value: 512 });
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("wakes asleep display in reverse PBP, blocks blind 0xF6=1 when pbpDetected stays false, and heals display before starting Split KVM", async () => {
    const cfg = tempCfg();
    const events: string[] = [];
    const writes: Array<{ code: string; value: number }> = [];
    let displayAsleep = true;

    const baseKvm = makeMockKvm(false).controller;
    const app = createApp({
      ddc: {
        run: async (args) => {
          events.push(`ddc:${args.join(" ")}`);
          if (args[0] === "wake") {
            displayAsleep = false;
            return { ok: true };
          }
          if (args[0] === "set") {
            writes.push({ code: String(args[1]).toUpperCase(), value: Number(args[2]) });
          }
          return { ok: true };
        },
      },
      displayInspector: async () =>
        displayAsleep ? makeDisplay({ asleep: true, physicalCount: 0, edidMissing: true, pbpDetected: false }) : makeDisplay({ pbpDetected: false }),
      usbInspector: async () => ({
        hubAttachedToMac: false,
        webcamDetected: false,
        monitorLanDetected: false,
        peripherals: [],
      }),
      kvm: {
        ...baseKvm,
        start: async (split, opts) => {
          events.push("kvm:start");
          return baseKvm.start(split, opts);
        },
      },
      audio: makeMockAudio(false).controller,
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            modes: { mac: { inputVcp: 16, usbBounceInputVcp: null }, windows: { inputVcp: 17 } },
            split: {
              layout: "mac-right",
              autoStartDeskflowOnSplit: true,
              pbpOnVcp: "0xA5",
              pbpOnValue: 512,
              pbpOffVcp: "0xA5",
              pbpOffValue: 0,
              pbpSwapVcp: "0xF6",
              pbpSwapValue: 1,
            },
          }),
        })
      );
      const res = await app.handle(new Request("http://localhost/api/mode/split?sync=1", { method: "POST" }));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { pbpDetected: boolean; layout: string };
      expect(body.pbpDetected).toBe(false);
      expect(body.layout).toBe("mac-right");
      expect(events).toContain("ddc:wake");
      expect(writes.some((w) => w.code === "0XF6")).toBe(false);
      const wakeIdx = events.indexOf("ddc:wake");
      const kvmIdx = events.indexOf("kvm:start");
      expect(wakeIdx).toBeGreaterThan(-1);
      expect(kvmIdx).toBeGreaterThan(wakeIdx);
    } finally {
      rmSync(cfg, { force: true });
    }
  });
});
