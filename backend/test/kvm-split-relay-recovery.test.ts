import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHardwareAgentApp } from "../src/agent";
import { createApp } from "../src/app";
import { createConfigStore, readDefaultConfig } from "../src/config";
import type { DdcRunner } from "../src/ddc";
import { probeSingleHostStatus, type StatusProbeContext } from "../src/hosts/status-probe";
import { SystemLogger } from "../src/logger";
import { createPbpWatcher } from "../src/pbp-watcher";
import { createMacosPlatformAdapter } from "../src/platform/macos";
import { createRemotePrimaryDeps } from "../src/remote-primary";
import { PEER_UNREACHABLE_BACKOFF_MS } from "../src/server/vcp-routing";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("KVM Split PBP, Peer Relay Recovery & Hub Parity Regressions", () => {
  it("prevents Apple Silicon phantom local 0x60=17 from flipping Split PBP layout to mac-right when USB hub stays on Primary", async () => {
    const dir = makeTempDir("panedeck-split-phantom60-");
    const cfgPath = join(dir, "config.json");
    const mockKvm = makeMockKvm(false);
    const mockAudio = makeMockAudio(false);
    let pbpOn = false;
    const ddcWrites: Array<string[]> = [];

    try {
      const store = createConfigStore(cfgPath);
      store.patch({
        modes: {
          ...readDefaultConfig().modes,
          mac: { ...readDefaultConfig().modes.mac, inputVcp: 16 },
          windows: { ...readDefaultConfig().modes.windows, inputVcp: 17 },
        },
        split: {
          ...readDefaultConfig().split,
          layout: "mac-left",
          autoStartDeskflowOnSplit: true,
          pbpOnVcp: "0xA5",
          pbpOnValue: 512,
        },
        peerRelay: { enabled: true, windowsUrl: "http://192.168.8.200:3850", token: "tok-123456789012345678901234" },
      });

      const app = createApp({
        port: 3190,
        configPath: cfgPath,
        authDisabled: true,
        kvm: mockKvm.controller,
        audio: mockAudio.controller,
        logger: new SystemLogger({ filePath: "" }),
        sleepMs: async () => undefined,
        fetchImpl: (async () => {
          throw new Error("The operation timed out.");
        }) as unknown as typeof fetch,
        ddc: {
          async run(args) {
            if (args[0] === "set") ddcWrites.push([...args]);
            if (args[0] === "set" && args[1]?.toLowerCase() === "0xa5") {
              pbpOn = true;
              return { ok: true };
            }
            if (args[0] === "get" && args[1]?.toLowerCase() === "0x60") {
              // Before PBP mac reports 16; once in PBP Philips 499P9H over Apple Silicon USB-C reports phantom 17!
              return { ok: true, current: pbpOn ? 17 : 16, max: 19 };
            }
            return { ok: true };
          },
        },
        displayInspector: async () =>
          makeDisplay({
            resolution: pbpOn ? "2560 × 1440" : "5120 × 1440",
            pixelWidth: pbpOn ? 2560 : 5120,
            pixelHeight: 1440,
            physicalCount: 1,
            pbpDetected: pbpOn,
          }),
        usbInspector: async () => ({
          hubAttachedToMac: true,
          webcamDetected: true,
          monitorLanDetected: true,
          peripherals: ["Keychron C75 HE 8K", "MCHOSE L7 Ultra+"],
        }),
      });

      const res = await app.handle(new Request("http://127.0.0.1:3190/api/mode/split?sync=1", { method: "POST" }));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; layout: string };
      expect(body.ok).toBe(true);
      expect(body.layout).toBe("mac-left");
      expect(mockKvm.events).toContain("start:mac-left");
      expect(mockKvm.events).not.toContain("start:mac-right");

      // Re-clicking Split PBP while already in PBP with hubAttachedToMac=true must NOT redundantly write 0x60=16 due to phantom 17
      ddcWrites.length = 0;
      const res2 = await app.handle(new Request("http://127.0.0.1:3190/api/mode/split?sync=1", { method: "POST" }));
      expect(res2.status).toBe(200);
      const body2 = (await res2.json()) as { ok: boolean; layout: string };
      expect(body2.layout).toBe("mac-left");
      expect(ddcWrites.some((a) => a[1]?.toLowerCase() === "0x60")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prevents phantom local 0x60=17 from locking /api/kvm/swap-layout on mac-right when Peer Relay is offline and USB stays on Primary", async () => {
    const cfg = tempCfg();
    const mockKvm = makeMockKvm(true);
    const app = createApp({
      authDisabled: true,
      configPath: cfg,
      kvm: mockKvm.controller,
      audio: makeMockAudio(false).controller,
      logger: new SystemLogger({ filePath: "" }),
      sleepMs: async () => undefined,
      fetchImpl: (async () => {
        throw new Error("The operation timed out.");
      }) as unknown as typeof fetch,
      ddc: {
        async run(args) {
          if (args[0] === "get" && args[1]?.toLowerCase() === "0x60") {
            return { ok: true, current: 17, max: 19 };
          }
          if (args[0] === "set" && args[1]?.toLowerCase() === "0xf6") {
            return { ok: true };
          }
          return { ok: true };
        },
      },
      displayInspector: async () =>
        makeDisplay({ pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true }),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: true,
        monitorLanDetected: true,
        peripherals: ["Keychron"],
      }),
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            modes: { mac: { inputVcp: 16 }, windows: { inputVcp: 17 } },
            split: { layout: "mac-right" },
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.200:3850", token: "tok" },
          }),
        })
      );

      const res = await app.handle(new Request("http://localhost/api/kvm/swap-layout", { method: "POST" }));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; layout: string };
      expect(body.ok).toBe(true);
      expect(body.layout).toBe("mac-left");
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("prefers Peer Relay over local USB-C 0x60 in syncPhysicalSplitLayout when Peer Relay is online", async () => {
    const dir = makeTempDir("panedeck-split-prefer-peer-");
    const cfgPath = join(dir, "config.json");
    let pbpOn = false;
    let peer60Reads = 0;

    try {
      const store = createConfigStore(cfgPath);
      store.patch({
        modes: {
          ...readDefaultConfig().modes,
          mac: { ...readDefaultConfig().modes.mac, inputVcp: 16 },
          windows: { ...readDefaultConfig().modes.windows, inputVcp: 17 },
        },
        split: {
          ...readDefaultConfig().split,
          layout: "mac-left",
          autoStartDeskflowOnSplit: true,
          pbpOnVcp: "0xA5",
          pbpOnValue: 512,
        },
        peerRelay: { enabled: true, windowsUrl: "http://192.168.8.200:3850", token: "tok-123456789012345678901234" },
      });

      const app = createApp({
        port: 3190,
        configPath: cfgPath,
        authDisabled: true,
        kvm: makeMockKvm(false).controller,
        audio: makeMockAudio(false).controller,
        logger: new SystemLogger({ filePath: "" }),
        sleepMs: async () => undefined,
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes("/vcp?code=0x60")) {
            peer60Reads++;
            return new Response(JSON.stringify({ ok: true, code: 0x60, current: 16, max: 19 }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as unknown as typeof fetch,
        ddc: {
          async run(args) {
            if (args[0] === "set" && args[1]?.toLowerCase() === "0xa5") {
              pbpOn = true;
              return { ok: true };
            }
            if (args[0] === "get" && args[1]?.toLowerCase() === "0x60") {
              // Before PBP local returns 16 (so localQuiet stays false); after PBP local returns phantom 17!
              return { ok: true, current: pbpOn ? 17 : 16, max: 19 };
            }
            return { ok: true };
          },
        },
        displayInspector: async () =>
          makeDisplay({
            resolution: pbpOn ? "2560 × 1440" : "5120 × 1440",
            pixelWidth: pbpOn ? 2560 : 5120,
            physicalCount: 1,
            pbpDetected: pbpOn,
          }),
        usbInspector: async () => ({
          hubAttachedToMac: true,
          webcamDetected: true,
          monitorLanDetected: true,
          peripherals: [],
        }),
      });

      const res = await app.handle(new Request("http://127.0.0.1:3190/api/mode/split", { method: "POST" }));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; layout: string };
      expect(body.layout).toBe("mac-left");
      expect(peer60Reads).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps peer backoff >= 10s, syncs offline peer health from /api/state into VCP routing, and skips local DDC status while asleep", async () => {
    expect(PEER_UNREACHABLE_BACKOFF_MS).toBeGreaterThanOrEqual(10_000);

    const cfg = tempCfg();
    let peerFetchCalls = 0;
    let ddcStatusCalls = 0;
    let localSetCalls = 0;

    const app = createApp({
      authDisabled: true,
      configPath: cfg,
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      logger: new SystemLogger({ filePath: "" }),
      ddc: {
        async run(args) {
          if (args[0] === "status") {
            ddcStatusCalls++;
            return { ok: false, error: "No responsive external DDC endpoint available" };
          }
          if (args[0] === "set") {
            localSetCalls++;
            return { ok: true };
          }
          return { ok: true };
        },
      },
      displayInspector: async () =>
        makeDisplay({
          name: "Display Standby",
          resolution: "Standby",
          asleep: true,
          pixelWidth: null,
          pixelHeight: null,
          physicalCount: 0,
          pbpDetected: false,
        }),
      usbInspector: async () => ({
        hubAttachedToMac: false,
        webcamDetected: false,
        monitorLanDetected: false,
        peripherals: [],
      }),
      fetchImpl: (async () => {
        peerFetchCalls++;
        throw new Error("The operation timed out.");
      }) as unknown as typeof fetch,
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.205:3850", token: "tok" },
          }),
        })
      );

      // Cold /api/state discovers display is asleep AND peer is unreachable
      const st1 = await app.handle(new Request("http://localhost/api/state"));
      expect(st1.status).toBe(200);
      expect(peerFetchCalls).toBe(1);

      // Immediate /api/vcp write MUST respect peer backoff seeded by /api/state (no extra dead-peer network attempt!)
      const vcpRes = await app.handle(
        new Request("http://localhost/api/vcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "0x10", value: 65 }),
        })
      );
      expect(vcpRes.status).toBe(200);
      expect(localSetCalls).toBe(1);
      expect(peerFetchCalls).toBe(1);

      // Next /api/state (after display cache knows primary is asleep & physicalCount=0) skips redundant local status --fast
      const ddcBefore = ddcStatusCalls;
      await app.handle(new Request("http://localhost/api/state"));
      expect(ddcStatusCalls).toBe(ddcBefore);
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("returns peer_relay_unreachable_while_asleep when local DDC aborts/fails on asleep display and Peer Relay is unreachable", async () => {
    const cfg = tempCfg();
    let peerCalls = 0;

    const app = createApp({
      authDisabled: true,
      configPath: cfg,
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      logger: new SystemLogger({ filePath: "" }),
      sleepMs: async () => undefined,
      ddc: {
        async run(args) {
          if (args[0] === "wake") return { ok: true };
          return { ok: false, error: "The operation was aborted." };
        },
      },
      displayInspector: async () =>
        makeDisplay({
          name: "Display Standby",
          resolution: "Standby",
          asleep: true,
          pixelWidth: null,
          pixelHeight: null,
          physicalCount: 0,
          pbpDetected: false,
        }),
      usbInspector: async () => ({
        hubAttachedToMac: false,
        webcamDetected: false,
        monitorLanDetected: false,
        peripherals: [],
      }),
      fetchImpl: (async () => {
        peerCalls++;
        throw new Error("The operation timed out.");
      }) as unknown as typeof fetch,
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.206:3850", token: "tok" },
          }),
        })
      );

      const res = await app.handle(new Request("http://localhost/api/mode/mac", { method: "POST" }));
      expect(res.status).toBe(502);
      const body = (await res.json()) as { ok: boolean; error?: string };
      expect(body.ok).toBe(false);
      expect(body.error).toBe("peer_relay_unreachable_while_asleep");
      expect(peerCalls).toBe(1);
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("skips redundant remote stream TCP port probes (47984/47989) when no remote gateway URL is configured", async () => {
    const probedPorts: number[] = [];
    const cfg = readDefaultConfig();
    cfg.modules.remote = true;
    cfg.modules.remoteProvider = "apollo-webrtc";
    const peerHost = cfg.hosts.find((h) => h.role === "peer")!;
    peerHost.ip = "192.168.8.200";
    peerHost.peerUrl = "http://192.168.8.200:3850";

    const pctx: StatusProbeContext = {
      fetchImpl: fetch,
      now: () => Date.now(),
      runtimeMode: "hub",
      probeTcp: async (_host, port) => {
        probedPorts.push(port);
        return port === 445 ? "open" : "timeout";
      },
      getGatewayHealthUrl: () => null,
      gatewayHealthCache: null,
      setGatewayHealthCache: () => {},
    };

    const st = await probeSingleHostStatus({
      pctx,
      cfg,
      host: peerHost,
      recentSleepUntilMs: 0,
      knownRelays: new Map([["http://192.168.8.200:3850", { reachable: false, latencyMs: 600 }]]),
    });

    expect(st.powerState).toBe("online");
    expect(st.remoteReady).toBe(false);
    // Must NOT probe port 3850 (already known unreachable) or secondary port 47989 (gateway unconfigured)
    expect(probedPorts).not.toContain(3850);
    expect(probedPorts).not.toContain(47989);
  });

  it("stops zombie Deskflow and resyncs audio when Mac display sleeps and USB hub detaches from Split PBP", async () => {
    const mockKvm = makeMockKvm(true);
    const mockAudio = makeMockAudio(true);
    let display = makeDisplay({ pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true, physicalCount: 1 });
    let usbOnMac = true;
    const cfg = readDefaultConfig();

    const watcher = createPbpWatcher({
      getSplitConfig: () => ({
        ...cfg.split,
        autoWatchPbp: true,
        autoManageDeskflow: true,
        autoStartDeskflowOnSplit: true,
      }),
      getAudioConfig: () => ({ ...cfg.audio, autoManageWithMode: true, audioOnWindowsMode: true }),
      getPeerRelayConfig: () => cfg.peerRelay,
      inspectDisplay: async () => display,
      inspectUsb: async () => ({
        hubAttachedToMac: usbOnMac,
        webcamDetected: usbOnMac,
        monitorLanDetected: usbOnMac,
        peripherals: [],
      }),
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
    });

    // Tick 1: observe active PBP
    await watcher.tick();
    mockKvm.events.length = 0;
    mockAudio.events.length = 0;

    // Transient Hub<->Primary Agent offline blip must NOT stop Deskflow/Audio
    display = makeDisplay({
      name: "Primary Host Offline",
      asleep: true,
      physicalCount: 0,
      pixelWidth: null,
      pixelHeight: null,
      pbpDetected: false,
    });
    usbOnMac = false;
    await watcher.tick();
    expect(mockKvm.events).toEqual([]);

    // Actual Mac display Standby + USB hub detached to Windows MUST stop zombie Deskflow and stop (never start) audio while asleep
    display = makeDisplay({
      name: "Display Standby",
      asleep: true,
      physicalCount: 0,
      pixelWidth: null,
      pixelHeight: null,
      pbpDetected: false,
    });
    await watcher.tick();
    expect(mockKvm.events).toContain("stop");
    expect(mockAudio.events).toContain("audio:stop");
    expect(mockAudio.events).not.toContain("audio:start");
  });

  it("forwards watcherState event and clears manualOverride on manual:false in remote-primary & agent", async () => {
    const cfgPath = tempCfg();
    const store = createConfigStore(cfgPath);
    store.patch({
      primaryRelay: {
        enabled: true,
        url: "http://192.168.8.20:3850",
        token: "primary-relay-token-0123456789abcdef",
      },
    });

    const recordedWatcherBodies: Array<Record<string, unknown>> = [];
    let resolveWatcherPost!: () => void;
    const watcherPosted = new Promise<void>((resolve) => {
      resolveWatcherPost = resolve;
    });
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/kvm/watcher-state") && init?.body) {
        recordedWatcherBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        resolveWatcherPost();
      }
      return new Response(JSON.stringify({ ok: true, running: true, active: true, state: "streaming" }), { status: 200 });
    }) as typeof fetch;

    const mockKvm = makeMockKvm(false);
    const agent = createHardwareAgentApp({
      token: "agent-token-0123456789abcdef0123456789",
      kvm: mockKvm.controller,
      audio: makeMockAudio(false).controller,
      ddc: { run: async () => ({ ok: true }) },
      getPeerIp: () => "127.0.0.1",
    });

    try {
      const deps = createRemotePrimaryDeps({ getConfig: () => store.read(), fetchImpl: mockFetch });
      const cfg = store.read();

      await deps.kvm.start(cfg.split, { manual: true });
      expect(deps.kvm.getManualOverride()).toBe("on");
      await deps.kvm.start(cfg.split, { manual: false });
      expect(deps.kvm.getManualOverride()).toBeNull();

      await deps.audio.stop(cfg.audio, { manual: true });
      expect(deps.audio.getManualOverride()).toBe("off");
      await deps.audio.stop(cfg.audio, { manual: false });
      expect(deps.audio.getManualOverride()).toBeNull();

      deps.kvm.noteWatcherState("pbp-active", "PBP detected · Auto-started Deskflow");
      await watcherPosted;
      expect(recordedWatcherBodies[0]).toEqual({
        state: "pbp-active",
        event: "PBP detected · Auto-started Deskflow",
      });

      const agentRes = await agent.app.handle(
        new Request("http://127.0.0.1:3850/kvm/watcher-state", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-relay-token": "agent-token-0123456789abcdef0123456789",
          },
          body: JSON.stringify({ state: "pbp-active", event: "PBP detected" }),
        })
      );
      expect(agentRes.status).toBe(200);
      const kvmSt = await mockKvm.controller.getStatus(cfg.split);
      expect(kvmSt.watcherState).toBe("pbp-active");
      expect(kvmSt.lastEvent).toBe("PBP detected");
    } finally {
      agent.close();
      rmSync(cfgPath, { force: true });
    }
  });

  it("reuses injected DdcRunner fast lane for macOS CoreAudio commands instead of spawning a 3rd hw-bin worker", async () => {
    const calls: Array<string[]> = [];
    const mockDdc: DdcRunner = {
      async run(args) {
        calls.push([...args]);
        if (args[0] === "audio-devices") {
          return { ok: true, defaultOutput: "Scarlett 2i2 4th Gen", outputs: ["Scarlett 2i2 4th Gen"], inputs: [] };
        }
        if (args[0] === "audio-set-output") {
          return { ok: true, previous: "Mac mini Speakers", selected: args[1] };
        }
        return { ok: true };
      },
    };

    const mac = createMacosPlatformAdapter({ ddc: mockDdc, hwBin: "/nonexistent/panedeck-hw-bin" });
    const devs = await mac.inspectAudioDevices();
    expect(devs?.defaultOutput).toBe("Scarlett 2i2 4th Gen");
    const setRes = await mac.setDefaultAudioOutput("Scarlett 2i2 4th Gen");
    expect(setRes.ok).toBe(true);
    expect(calls).toEqual([["audio-devices"], ["audio-set-output", "Scarlett 2i2 4th Gen"]]);
  });

  it("hardens Windows monitor-relay.ps1 against client-abort crashes and setup-peer-relay.ps1 for Task Scheduler restarts", () => {
    const relayScript = readFileSync(join(import.meta.dir, "../../windows/monitor-relay.ps1"), "utf8");
    const setupScript = readFileSync(join(import.meta.dir, "../../windows/setup-peer-relay.ps1"), "utf8");

    // Write-Json must guard OutputStream.Write/Close against client disconnects/aborts
    const writeJsonMatch = relayScript.match(/function Write-Json[\s\S]*?\n\}/);
    expect(writeJsonMatch).not.toBeNull();
    expect(writeJsonMatch![0]).toMatch(/try\s*\{[\s\S]*OutputStream\.Write[\s\S]*\}\s*catch\s*\{/);
    expect(writeJsonMatch![0]).toContain(".Abort()");

    // GetContext() / GetContextAsync() must be guarded inside try/catch inside the listener loop
    expect(relayScript).toMatch(/while\s*\(\$listener\.IsListening\)\s*\{[\s\S]{0,200}try\s*\{[\s\S]{0,160}\$listener\.GetContext(?:Async)?\(\)/);

    // setup-peer-relay.ps1 hidden VBS must wait synchronously (0, True) and propagate exit code so Task Scheduler RestartCount works
    expect(setupScript).toContain(", 0, True");
    expect(setupScript).toContain("WScript.Quit");
  });

  it("auto-revives dead Windows Peer Relay via safe SSH task start and recovers asleep Primary mode switch", async () => {
    const cfg = tempCfg();
    let peerAlive = false;
    let reviveCalls = 0;
    const executedCmds: Array<string[]> = [];

    const agent = createHardwareAgentApp({
      token: "agent-token-0123456789abcdef0123456789",
      ddc: { run: async () => ({ ok: true }) },
      getPeerIp: () => "127.0.0.1",
      powerExec: async (cmd) => {
        executedCmds.push([...cmd]);
      },
    });

    try {
      // 1. Agent /peer/revive rejects shell injection aliases and accepts safe SSH aliases
      const badAlias = await agent.app.handle(
        new Request("http://127.0.0.1:3850/peer/revive", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-relay-token": "agent-token-0123456789abcdef0123456789",
          },
          body: JSON.stringify({ windowsSshAlias: "win;whoami" }),
        })
      );
      expect(badAlias.status).toBe(400);

      const okAlias = await agent.app.handle(
        new Request("http://127.0.0.1:3850/peer/revive", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-relay-token": "agent-token-0123456789abcdef0123456789",
          },
          body: JSON.stringify({ windowsSshAlias: "windows" }),
        })
      );
      expect(okAlias.status).toBe(200);
      expect(executedCmds.length).toBe(1);
      expect(executedCmds[0]?.[0]).toBe("ssh");
      expect(executedCmds[0]).toContain("windows");
      expect(executedCmds[0]?.some((arg) => arg.includes("PaneDeck-Peer-Relay"))).toBe(true);

      // 2. Asleep Primary POST /api/mode/mac invokes revivePeerRelay when Peer Relay is unreachable and succeeds on retry
      const app = createApp({
        authDisabled: true,
        configPath: cfg,
        kvm: makeMockKvm(false).controller,
        audio: makeMockAudio(false).controller,
        logger: new SystemLogger({ filePath: "" }),
        sleepMs: async () => undefined,
        revivePeerRelay: async () => {
          reviveCalls++;
          peerAlive = true;
          return { ok: true, via: "ssh" };
        },
        ddc: {
          async run(args) {
            if (args[0] === "wake") return { ok: true };
            return { ok: false, error: "No responsive external DDC endpoint available" };
          },
        },
        displayInspector: async () =>
          makeDisplay({
            name: "Display Standby",
            resolution: "Standby",
            asleep: true,
            pixelWidth: null,
            pixelHeight: null,
            physicalCount: 0,
            pbpDetected: false,
          }),
        usbInspector: async () => ({
          hubAttachedToMac: false,
          webcamDetected: false,
          monitorLanDetected: false,
          peripherals: [],
        }),
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          if (!peerAlive) throw new Error("The operation timed out.");
          const url = String(input);
          if (url.endsWith("/health")) {
            return new Response(JSON.stringify({ ok: true, version: "3.5.0" }), { status: 200 });
          }
          if (url.includes("/vcp") && init?.method === "POST") {
            return new Response(JSON.stringify({ ok: true, via: "windows-relay" }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true, code: 0xA5, current: 0, max: 512 }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.207:3850", token: "tok" },
          }),
        })
      );

      const res = await app.handle(new Request("http://localhost/api/mode/mac", { method: "POST" }));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; usedRelay: boolean };
      expect(body.ok).toBe(true);
      expect(body.usedRelay).toBe(true);
      expect(reviveCalls).toBe(1);
    } finally {
      agent.close();
      rmSync(cfg, { force: true });
    }
  });

  it("preserves configured monitor profile (philips-499p9h) in /api/state and /api/profiles when Primary display is in Display Standby", async () => {
    const cfg = tempCfg();
    const app = createApp({
      authDisabled: true,
      configPath: cfg,
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      logger: new SystemLogger({ filePath: "" }),
      ddc: {
        async run() {
          return { ok: false, error: "No responsive external DDC endpoint available" };
        },
      },
      displayInspector: async () =>
        makeDisplay({
          name: "Display Standby",
          resolution: "Standby",
          asleep: true,
          pixelWidth: null,
          pixelHeight: null,
          physicalCount: 0,
          edidPnp: undefined,
          edidProductCode: undefined,
          pbpDetected: false,
          aspectRatio: "16:9",
        }),
      usbInspector: async () => ({
        hubAttachedToMac: false,
        webcamDetected: false,
        monitorLanDetected: false,
        peripherals: [],
      }),
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            monitorName: "Philips Brilliance 499P9H",
            profileId: "philips-499p9h",
          }),
        })
      );

      const stRes = await app.handle(new Request("http://localhost/api/state"));
      expect(stRes.status).toBe(200);
      const st = (await stRes.json()) as {
        matchedProfile: { profile: { id: string; aspectRatio: string; pbpVcp: string } };
      };
      expect(st.matchedProfile.profile.id).toBe("philips-499p9h");
      expect(st.matchedProfile.profile.aspectRatio).toBe("32:9");
      expect(st.matchedProfile.profile.pbpVcp).toBe("0xA5");

      const profRes = await app.handle(new Request("http://localhost/api/profiles"));
      expect(profRes.status).toBe(200);
      const prof = (await profRes.json()) as {
        matched: { profile: { id: string; aspectRatio: string } };
      };
      expect(prof.matched.profile.id).toBe("philips-499p9h");
      expect(prof.matched.profile.aspectRatio).toBe("32:9");
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("ignores Display Standby and spdisplays_* placeholders in web stage-helpers so monitor bezel keeps Philips model stamp", async () => {
    const { deriveStageTelemetry, isPlaceholderDisplayName, resolveDisplayLabel } = await import(
      "../../web/src/components/stage/stage-helpers"
    );
    expect(isPlaceholderDisplayName("spdisplays_display")).toBe(true);
    expect(isPlaceholderDisplayName("Display Standby")).toBe(true);
    expect(isPlaceholderDisplayName("Generic PnP Monitor")).toBe(true);
    expect(isPlaceholderDisplayName("PHL 499P9")).toBe(false);
    expect(resolveDisplayLabel("Display Standby", "Philips Brilliance 499P9H")).toBe(
      "Philips Brilliance 499P9H"
    );
    const telemetry = deriveStageTelemetry({
      ok: true,
      timestamp: new Date().toISOString(),
      host: "hub",
      activeMode: "windows",
      matchedProfile: {
        tier: 1,
        confidence: 95,
        matchReason: "Configured profile philips-499p9h",
        profile: {
          id: "philips-499p9h",
          displayName: "Philips Brilliance 499P9H (49\" 32:9)",
          vendor: "Philips",
          aspectRatio: "32:9",
          nativeWidth: 5120,
          nativeHeight: 1440,
          pbpHalfWidth: 2560,
        },
      },
      display: {
        name: "Display Standby",
        resolution: "Standby",
        refreshHz: null,
        asleep: true,
        pixelWidth: null,
        pixelHeight: null,
        physicalCount: 0,
        mirrored: false,
        ghostExtendedRisk: false,
        pbpDetected: false,
        aspectRatio: "16:9",
      },
      usbHub: { hubAttachedToMac: false, webcamDetected: false, monitorLanDetected: false, peripherals: [] },
      kvm: null,
      audio: null,
      ddc: { ok: true, via: "windows-relay", values: { "0x60": { code: 0x60, current: 17, max: 19, type: 0 } } },
      config: {
        monitorName: "Philips Brilliance 499P9H",
        profileId: "philips-499p9h",
        modes: {
          mac: { id: "mac", label: "Mac mini", subtitle: "", inputVcp: 16 },
          windows: { id: "windows", label: "Windows PC", subtitle: "", inputVcp: 17 },
        },
        split: { layout: "mac-left" },
        inputs: [
          { id: "usbc", vcpValue: 16, hex: "0x10", portLabel: "USB-C", deviceName: "Mac mini" },
          { id: "hdmi1", vcpValue: 17, hex: "0x11", portLabel: "HDMI 1", deviceName: "Windows PC" },
        ],
      },
    } as never);
    expect(telemetry.modelStamp).toBe("Philips 499P9H");
    expect(telemetry.aspectRatio).toBe("32:9");
  });

  it("uses instant GetActiveTcpListeners with MAC inventory caching in monitor-relay.ps1 and strips stray SonoBus password quotes", () => {
    const relayScript = readFileSync(join(import.meta.dir, "../../windows/monitor-relay.ps1"), "utf8");
    const setupScript = readFileSync(join(import.meta.dir, "../../windows/setup-peer-relay.ps1"), "utf8");

    // Fast in-memory socket table check instead of 3 serial blocking TcpClient timeouts
    expect(relayScript).toContain("GetActiveTcpListeners()");
    // MAC inventory cache avoids re-enumerating NICs on every /remote/health poll
    expect(relayScript).toMatch(/cachedMacInventory/i);
    // Both scripts strip accidental inner single quotes around SonoBus -p "'secret'" password
    expect(relayScript).toContain("Normalize-SonoBusCmdPassword");
    expect(setupScript).toContain("(-p\\s+\")''([^''\"\\r\\n]+)''(\")");
  });

  it("coalesces concurrent macOS ioreg USB hub inspections into a single subprocess", async () => {
    let ioregCalls = 0;
    let releaseIoreg!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseIoreg = resolve;
    });
    const mac = createMacosPlatformAdapter({
      exec: async (cmd) => {
        if (cmd[0] === "ioreg") {
          ioregCalls++;
          await gate;
          return {
            code: 0,
            stdout: '+-o Keychron C75@1\n  "idVendor" = 0x362d\n  "idProduct" = 0x1716\n  "USB Product Name" = "Keychron C75"',
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    const pA = mac.inspectUsbHub();
    const pB = mac.inspectUsbDevices();
    releaseIoreg();
    const [a, b] = await Promise.all([pA, pB]);
    expect(a.devices?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(b.length).toBeGreaterThanOrEqual(1);
    expect(ioregCalls).toBe(1);
  });
});
