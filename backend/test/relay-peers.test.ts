import { describe, expect, it } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { createAudioController } from "../src/audio";
import {
  defaultAudioConfig,
  defaultSplitConfig,
  type AudioShareConfig,
  type SplitModeConfig,
} from "../src/config";
import { type ConnectedDisplay, type DisplaySummary } from "../src/ddc";
import { createKvmController } from "../src/kvm";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

describe("PaneDeck Peer Relay, mDNS Discovery & Wake-on-LAN", () => {
  it("uses Windows Peer Relay HTTP for KVM/Audio with X-Relay-Token and falls back to SSH on Relay error", async () => {
    const peerIp = "192.0.2.60";
    const peerRelay = {
      enabled: true,
      windowsUrl: `http://${peerIp}:3850`,
      token: "relay-secret-token-256bit",
    };

    const relayRequests: Array<{ url: string; token: string | null; method: string }> = [];
    let relayShouldFail = false;
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      relayRequests.push({
        url,
        token: headers.get("x-relay-token"),
        method: init?.method ?? "GET",
      });
      if (relayShouldFail) {
        return new Response(JSON.stringify({ ok: false, error: "relay_busy" }), { status: 503 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const audioCmds: string[][] = [];
    const audioCfg: AudioShareConfig = { ...defaultAudioConfig(), windowsHost: peerIp };
    let audioRunning = false;
    const audioCtrl = createAudioController({
      exists: () => true,
      probeHost: async () => true,
      sleepMs: async () => {},
      fetchImpl: fakeFetch,
      exec: async (cmd) => {
        audioCmds.push(cmd);
        if (cmd[0] === "launchctl" && (cmd[1] === "bootstrap" || cmd[1] === "kickstart")) {
          audioRunning = true;
        }
        if (cmd[0] === "launchctl" && cmd[1] === "bootout") {
          audioRunning = false;
        }
        if (cmd[0] === "netstat" && cmd[3] === "tcp") {
          return {
            code: 0,
            stdout: audioRunning
              ? `tcp4 0 0 *.${audioCfg.serverPort} *.* LISTEN\ntcp4 0 0 192.0.2.1.${audioCfg.serverPort} ${peerIp}.50123 ESTABLISHED`
              : "Active Internet connections",
            stderr: "",
          };
        }
        if (cmd[0] === "netstat" && cmd[3] === "udp") {
          return {
            code: 0,
            stdout: audioRunning ? `udp4 0 0 *.${audioCfg.macUdpPort} *.*` : "Active Internet connections",
            stderr: "",
          };
        }
        if (cmd[0] === "pgrep") {
          return { code: audioRunning ? 0 : 1, stdout: audioRunning ? "101" : "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    // Audio start via Relay HTTP -> ZERO ssh calls, X-Relay-Token sent
    const aStart = await audioCtrl.start(audioCfg, { manual: true, peerRelay });
    expect(aStart.ok).toBe(true);
    expect(aStart.windowsVia).toBe("windows-relay");
    expect(aStart.relayError).toBeUndefined();
    expect(audioCmds.some((c) => c[0] === "ssh")).toBe(false);
    expect(relayRequests.at(-1)).toEqual({
      url: `http://${peerIp}:3850/audio/start`,
      token: "relay-secret-token-256bit",
      method: "POST",
    });

    // Audio stop when Relay returns 503 -> automatic SSH fallback + relayError populated
    relayShouldFail = true;
    audioCmds.length = 0;
    const aStop = await audioCtrl.stop(audioCfg, { manual: true, peerRelay });
    expect(aStop.ok).toBe(true);
    expect(aStop.windowsVia).toBe("ssh");
    expect(aStop.relayError).toBe("relay_busy");
    expect(audioCmds.some((c) => c[0] === "ssh")).toBe(true);

    // KVM start & stop via Relay HTTP -> ZERO ssh calls, fallback on Relay error
    const kvmDir = join(
      tmpdir(),
      `panedeck-kvm-relay-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    mkdirSync(kvmDir, { recursive: true });
    const kvmPaths = {
      dir: kvmDir,
      settingsFile: join(kvmDir, "Deskflow.conf"),
      layoutFile: join(kvmDir, "deskflow-server.conf"),
      plistPath: join(kvmDir, "org.deskflow.server.plist"),
    };
    const splitCfg: SplitModeConfig = {
      ...defaultSplitConfig(),
      windowsHost: peerIp,
      macScreenName: "primary-host",
      windowsScreenName: "peer-host",
    };
    const kvmCmds: string[][] = [];
    let kvmRunning = false;
    const kvmCtrl = createKvmController({
      paths: kvmPaths,
      binPath: "/fake/deskflow-core",
      exists: () => true,
      probeHost: async () => true,
      sleepMs: async () => {},
      fetchImpl: fakeFetch,
      exec: async (cmd) => {
        kvmCmds.push(cmd);
        if (cmd[0] === "launchctl" && (cmd[1] === "bootstrap" || cmd[1] === "kickstart")) {
          kvmRunning = true;
        }
        if (cmd[0] === "launchctl" && cmd[1] === "bootout") {
          kvmRunning = false;
        }
        if (cmd[0] === "launchctl" && cmd[1] === "print") {
          return { code: kvmRunning ? 0 : 1, stdout: kvmRunning ? "state = running" : "", stderr: "" };
        }
        if (cmd[0] === "netstat" && cmd[3] === "tcp") {
          return {
            code: 0,
            stdout: kvmRunning
              ? `tcp4 0 0 *.${splitCfg.deskflowPort} *.* LISTEN\ntcp4 0 0 192.0.2.1.${splitCfg.deskflowPort} ${peerIp}.51234 ESTABLISHED`
              : "Active Internet connections",
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    relayShouldFail = false;
    const kStart = await kvmCtrl.start(splitCfg, { manual: true, peerRelay });
    expect(kStart.ok).toBe(true);
    expect(kStart.windowsVia).toBe("windows-relay");
    expect(kStart.relayError).toBeUndefined();
    expect(kvmCmds.some((c) => c[0] === "ssh")).toBe(false);
    expect(relayRequests.at(-1)).toEqual({
      url: `http://${peerIp}:3850/kvm/start`,
      token: "relay-secret-token-256bit",
      method: "POST",
    });

    relayShouldFail = true;
    kvmCmds.length = 0;
    const kStop = await kvmCtrl.stop(splitCfg, { manual: true, peerRelay });
    expect(kStop.ok).toBe(true);
    expect(kStop.windowsVia).toBe("ssh");
    expect(kStop.relayError).toBe("relay_busy");
    expect(kvmCmds.some((c) => c[0] === "ssh")).toBe(true);

    rmSync(kvmDir, { recursive: true, force: true });
  });

  it("caches silent local DDC with auto-adaptive Peer-First routing, uses /vcp/batch (with 404 fallback), resets on peer error or monitor change, and hardens Split PBP USB/DAC/KVM", async () => {
    const cfg = tempCfg();
    const ddcCalls: string[][] = [];
    const relayUrls: string[] = [];
    const peerPosts: Array<{ code: string; value: number }> = [];
    const splitEvents: string[] = [];
    let batchStatus = 200;
    let peerFail = false;
    let monitorName = "PHL 499P9";
    let edidPnp = "PHL";
    let pbpDetected = false;
    let splitUsbPolls = 0;
    let usbOnMac = true;
    let dacRestoredForSplit = false;

    const mockKvm = makeMockKvm(false);
    const baseAudio = makeMockAudio(false);

    const app = createApp({
      ddc: {
        run: async (args) => {
          ddcCalls.push(args);
          if (args[0] === "wake" || args[0] === "mirror") return { ok: true };
          return { ok: false, error: "No responsive external DDC endpoint available" };
        },
      },
      kvm: {
        ...mockKvm.controller,
        start: async (split, opts) => {
          splitEvents.push("kvm:start");
          return mockKvm.controller.start(split, opts);
        },
      },
      audio: {
        ...baseAudio.controller,
        ensureMacOutput: async (audioCfg) => {
          splitEvents.push("audio:ensureMacOutput");
          dacRestoredForSplit = true;
          return { ok: true, selected: audioCfg.outputDevice };
        },
        start: async (audioCfg, startOpts) => {
          splitEvents.push(`audio:start:${dacRestoredForSplit ? "after-dac" : "before-dac"}`);
          return baseAudio.controller.start(audioCfg, startOpts);
        },
      },
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
      displayInspector: async () =>
        makeDisplay({
          name: monitorName,
          edidPnp,
          asleep: false,
          physicalCount: 1,
          pbpDetected,
          pixelWidth: pbpDetected ? 2560 : 5120,
          resolution: pbpDetected ? "2560 × 1440" : "5120 × 1440",
        }),
      usbInspector: async () => {
        if (!usbOnMac) {
          splitUsbPolls++;
          if (splitUsbPolls >= 12) usbOnMac = true;
        }
        return {
          hubAttachedToMac: usbOnMac,
          webcamDetected: usbOnMac,
          monitorLanDetected: usbOnMac,
          peripherals: usbOnMac ? ["USB Keyboard", "Studio USB Audio DAC"] : [],
        };
      },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = new URL(String(url));
        relayUrls.push(`${init?.method ?? "GET"} ${u.pathname}${u.search}`);
        if (peerFail && !u.pathname.endsWith("/health")) {
          return new Response(JSON.stringify({ ok: false, error: "relay_timeout" }), { status: 502 });
        }
        if (u.pathname === "/health") {
          return new Response(
            JSON.stringify({
              ok: !peerFail,
              version: "3.3.0",
              capabilities: ["vcp", "vcp-batch", "kvm", "audio"],
            }),
            { status: peerFail ? 503 : 200 }
          );
        }
        if (u.pathname === "/vcp/batch") {
          if (batchStatus === 404) {
            return new Response(JSON.stringify({ ok: false, error: "not_found" }), { status: 404 });
          }
          return new Response(
            JSON.stringify({
              ok: true,
              count: 8,
              values: {
                "0x60": { ok: true, code: 0x60, current: 16, max: 19 },
                "0x10": { ok: true, code: 0x10, current: 65, max: 100 },
                "0x12": { ok: true, code: 0x12, current: 50, max: 100 },
                "0x62": { ok: true, code: 0x62, current: 40, max: 100 },
                "0x14": { ok: true, code: 0x14, current: 5, max: 11 },
                "0xDC": { ok: true, code: 0xdc, current: 2, max: 9 },
                "0x8D": { ok: true, code: 0x8d, current: 2, max: 2 },
                "0xA5": { ok: true, code: 0xa5, current: pbpDetected ? 256 : 0, max: 512 },
              },
            }),
            { status: 200 }
          );
        }
        if (u.pathname === "/vcp" && (!init?.method || init.method === "GET")) {
          const code = u.searchParams.get("code") ?? "";
          const map: Record<string, number> = {
            "0x60": 16,
            "0x10": 65,
            "0x12": 50,
            "0x62": 40,
            "0x14": 5,
            "0xDC": 2,
            "0x8D": 2,
            "0xA5": pbpDetected ? 256 : 0,
          };
          const val = map[code];
          return typeof val === "number"
            ? new Response(JSON.stringify({ ok: true, code: Number.parseInt(code, 16), current: val, max: 100 }), {
                status: 200,
              })
            : new Response(JSON.stringify({ ok: false, error: "unsupported" }), { status: 502 });
        }
        if (u.pathname === "/vcp" && init?.body) {
          const parsed = JSON.parse(String(init.body)) as { code: string; value: number };
          peerPosts.push(parsed);
          if (parsed.code === "0xA5") pbpDetected = parsed.value === 512;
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
          modes: { mac: { inputVcp: 16, usbBounceInputVcp: null } },
          split: { autoStartDeskflowOnSplit: true },
          audio: { outputDevice: "Studio USB Audio DAC" },
          peerRelay: { enabled: true, windowsUrl: "http://192.0.2.200:3850", token: "tok" },
        }),
      })
    );

    // 1. First /api/state hits local DDC once, learns silent, hydrates via /vcp/batch (including 0x14/0xDC/0x8D), and clears ddc.error
    const s1Res = await app.handle(new Request("http://localhost/api/state"));
    expect(s1Res.status).toBe(200);
    const s1 = (await s1Res.json()) as {
      ddc: { ok: boolean; via?: string; error?: string; values?: Record<string, { current: number }> };
    };
    expect(s1.ddc.ok).toBe(true);
    expect(s1.ddc.via).toBe("windows-relay");
    expect(s1.ddc.error).toBeUndefined();
    expect(s1.ddc.values?.["0x14"]?.current).toBe(5);
    expect(s1.ddc.values?.["0xDC"]?.current).toBe(2);
    expect(s1.ddc.values?.["0x8D"]?.current).toBe(2);
    expect(relayUrls.some((r) => r.startsWith("GET /vcp/batch"))).toBe(true);
    expect(ddcCalls.filter((c) => c[0] === "status").length).toBe(1);

    // 2. Subsequent POST /api/vcp, POST /api/mode/windows, and uncached GET /api/state MUST skip dead local DDC!
    ddcCalls.length = 0;
    const vcpPost = await app.handle(
      new Request("http://localhost/api/vcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "0x10", value: 74 }),
      })
    );
    expect(vcpPost.status).toBe(200);
    const winSwitch = await app.handle(
      new Request("http://localhost/api/mode/windows?sync=1", { method: "POST" })
    );
    expect(winSwitch.status).toBe(200);
    // Test 404 fallback on /vcp/batch -> sequential /vcp?code=... still populates /api/state while skipping local DDC!
    batchStatus = 404;
    const s2Res = await app.handle(new Request("http://localhost/api/state"));
    expect(s2Res.status).toBe(200);
    const s2 = (await s2Res.json()) as {
      ddc: { ok: boolean; via?: string; values?: Record<string, { current: number }> };
    };
    expect(s2.ddc.ok).toBe(true);
    expect(s2.ddc.via).toBe("windows-relay");
    expect(s2.ddc.values?.["0x8D"]?.current).toBe(2);
    expect(ddcCalls.some((c) => c[0] === "status" || c[0] === "get" || c[0] === "set")).toBe(false);

    // 3. Peer failure resets silent cache and retries local DDC
    batchStatus = 200;
    peerFail = true;
    ddcCalls.length = 0;
    const vcpFailRes = await app.handle(
      new Request("http://localhost/api/vcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "0x10", value: 70 }),
      })
    );
    expect(vcpFailRes.status).toBe(502);
    expect(ddcCalls.some((c) => c[0] === "set")).toBe(true);

    // Restore Peer Relay & re-warm silent cache, then change awake monitor identity -> /api/state?fresh=0 re-probes local DDC
    peerFail = false;
    await app.handle(new Request("http://localhost/api/state")); // warms silent cache again
    ddcCalls.length = 0;
    monitorName = "DELL U4025QW";
    edidPnp = "DEL";
    await app.handle(new Request("http://localhost/api/vcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "0x10", value: 65 }) })); // invalidates cachedFastDdc
    await app.handle(new Request("http://localhost/api/state"));
    expect(ddcCalls.some((c) => c[0] === "status")).toBe(true);

    // 4. Split PBP from Windows with 12-poll delayed USB re-attach, autoStartDeskflowOnSplit=true, and ensureMacOutput before audio.start
    usbOnMac = false;
    splitUsbPolls = 0;
    splitEvents.length = 0;
    dacRestoredForSplit = false;
    const splitRes = await app.handle(
      new Request("http://localhost/api/mode/split?sync=1", { method: "POST" })
    );
    expect(splitRes.status).toBe(200);
    const splitJson = (await splitRes.json()) as {
      ok: boolean;
      hubAttachedToMac: boolean;
      deskflowRunning: boolean;
      audioState: string;
    };
    expect(splitJson.ok).toBe(true);
    expect(splitJson.hubAttachedToMac).toBe(true);
    expect(splitJson.deskflowRunning).toBe(true);
    expect(splitJson.audioState).toBe("streaming");
    expect(splitEvents).toContain("kvm:start");
    expect(splitEvents).toContain("audio:ensureMacOutput");
    expect(splitEvents).toContain("audio:start:after-dac");

    // 5. SonoBus Mac Sender XML uses 256-sample buffer and adaptive jitter buffer (defnetauto="1", defnetbuf="0.016")
    const senderFiles = new Map<string, string>();
    const macSenderAudio = createAudioController({
      exists: () => true,
      probeHost: async () => true,
      sleepMs: async () => {},
      inspectMacAudio: async () => ({
        defaultOutput: "Built-in Speakers",
        outputs: ["Built-in Speakers", "BlackHole 2ch"],
        inputs: ["BlackHole 2ch"],
      }),
      setMacOutput: async (d) => ({ ok: true, selected: d }),
      writeTextFile: (p, c) => {
        senderFiles.set(p, c);
      },
      readTextFile: (p) => senderFiles.get(p) ?? null,
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    await macSenderAudio.start(
      { ...defaultAudioConfig(), windowsHost: "192.0.2.88", outputDevice: "Studio USB Audio DAC" },
      { direction: "mac-to-win" }
    );
    const senderXml = [...senderFiles.values()].find((v) => v.includes("<DEVICESETUP")) ?? "";
    expect(senderXml).toContain('audioDeviceBufferSize="256"');
    expect(senderXml).toContain('id=&quot;defnetauto&quot; value=&quot;1&quot;');
    expect(senderXml).toContain('id=&quot;defnetbuf&quot; value=&quot;0.016&quot;');

    rmSync(cfg, { force: true });
  });

  it("discovers mDNS LAN peers and pairs private-LAN URLs while rejecting SSRF URLs", async () => {
    const cfg = tempCfg();
    const { controller } = makeMockKvm();
    const mockAudio = makeMockAudio();
    const app = createApp({
      ddc: { run: async () => ({ ok: true }) },
      displayInspector: async () => makeDisplay(),
      peerDiscoverer: async () => [
        {
          name: "Windows-Workstation",
          host: "192.168.50.30",
          port: 3850,
          url: "http://192.168.50.30:3850",
          os: "windows",
        },
      ],
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ ok: true, service: "panedeck-peer-relay", version: "3.4.0" }),
          { status: 200, headers: { "content-type": "application/json" } }
        )) as unknown as typeof fetch,
      kvm: controller,
      audio: mockAudio.controller,
      authDisabled: true,
      configPath: cfg,
    });

    try {
      const discRes = await app.handle(new Request("http://localhost/api/peers/discover"));
      expect(discRes.status).toBe(200);
      const discJson = (await discRes.json()) as {
        ok: boolean;
        peers: Array<{ name: string; url: string }>;
      };
      expect(discJson.ok).toBe(true);
      expect(discJson.peers[0]?.url).toBe("http://192.168.50.30:3850");

      const ssrfPair = await app.handle(
        new Request("http://localhost/api/peers/pair", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: "http://169.254.169.254/latest", token: "abc" }),
        })
      );
      expect(ssrfPair.status).toBe(400);

      const okPair = await app.handle(
        new Request("http://localhost/api/peers/pair", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: "http://192.168.50.30:3850", token: "tok-123" }),
        })
      );
      expect(okPair.status).toBe(200);
      const okJson = (await okPair.json()) as {
        ok: boolean;
        peerHealth: { reachable: boolean; version?: string };
        config: { peerRelay: { enabled: boolean; windowsUrl: string; hasToken: boolean } };
      };
      expect(okJson.peerHealth.reachable).toBe(true);
      expect(okJson.config.peerRelay.enabled).toBe(true);
      expect(okJson.config.peerRelay.hasToken).toBe(true);
    } finally {
      rmSync(cfg, { force: true });
    }
  });
});

describe("Regression fixes: Relay serviceIndex=0 fallback, PBP swap USB/audio sync, and Mac mode wake", () => {
  it("falls back to Peer Relay for serviceIndex=0 and GET ?service=0 while keeping serviceIndex=1 local-only", async () => {
    const cfg = tempCfg();
    const { controller } = makeMockKvm();
    const mockAudio = makeMockAudio();
    const localCalls: string[][] = [];
    const peerCalls: Array<{ method: string; path: string; body?: unknown }> = [];

    const app = createApp({
      ddc: {
        run: async (args: string[]) => {
          localCalls.push(args);
          if (args.includes("1")) {
            if (args[0] === "get") {
              return { ok: false, error: "No responsive external DDC endpoint available" };
            }
            return { ok: false, error: "No responsive external DDC endpoint available" };
          }
          return { ok: false, error: "No responsive external DDC endpoint available" };
        },
      },
      displayInspector: async () => makeDisplay(),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        peerCalls.push({ method: init?.method ?? "GET", path: `${u.pathname}${u.search}`, body });
        if (u.pathname === "/vcp" && (init?.method ?? "GET") === "GET") {
          return new Response(JSON.stringify({ ok: true, code: 0x60, current: 17, max: 19 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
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
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.200:3850", token: "tok" },
          }),
        })
      );

      // 1. GET /api/vcp/0x60?service=0 falls back to Peer Relay; ?service=1 remains strictly local (502)
      const get0 = await app.handle(new Request("http://localhost/api/vcp/0x60?service=0"));
      expect(get0.status).toBe(200);
      const get0Json = (await get0.json()) as { ok: boolean; via?: string; current?: number };
      expect(get0Json.ok).toBe(true);
      expect(get0Json.via).toBe("windows-relay");
      expect(get0Json.current).toBe(17);

      peerCalls.length = 0;
      const get1 = await app.handle(new Request("http://localhost/api/vcp/0x60?service=1"));
      expect(get1.status).toBe(502);
      expect(peerCalls.length).toBe(0);

      // 2. Reset silent cache via peerRelay URL toggle so POST /api/vcp with serviceIndex=0 tests fallback + learning
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.201:3850", token: "tok" },
          }),
        })
      );
      localCalls.length = 0;
      peerCalls.length = 0;

      const vcp0 = await app.handle(
        new Request("http://localhost/api/vcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "0x60", value: 16, serviceIndex: 0 }),
        })
      );
      expect(vcp0.status).toBe(200);
      const vcp0Json = (await vcp0.json()) as { ok: boolean; via?: string };
      expect(vcp0Json.ok).toBe(true);
      expect(vcp0Json.via).toBe("windows-relay");
      expect(localCalls.some((a) => a[0] === "set" && a.includes("--service") && a.includes("0"))).toBe(
        true
      );
      expect(peerCalls.some((p) => p.method === "POST" && p.path === "/vcp")).toBe(true);

      // Because local endpoint was dead, Peer-First silent cache was learned even from 0x60:
      // subsequent POST /api/macro with serviceIndex=0 skips dead local DDC and routes straight via Peer Relay.
      localCalls.length = 0;
      peerCalls.length = 0;
      const macro0 = await app.handle(
        new Request("http://localhost/api/macro", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            serviceIndex: 0,
            actions: [
              { vcp: "0x10", value: 80 },
              { vcp: "0x12", value: 55 },
            ],
          }),
        })
      );
      expect(macro0.status).toBe(200);
      const macro0Json = (await macro0.json()) as {
        ok: boolean;
        results: Array<{ ok: boolean; via?: string }>;
      };
      expect(macro0Json.ok).toBe(true);
      expect(macro0Json.results.every((r) => r.via === "windows-relay")).toBe(true);
      expect(localCalls.some((a) => a[0] === "set")).toBe(false);

      // serviceIndex=1 remains strictly local-only and never leaks into Peer Relay
      peerCalls.length = 0;
      const vcp1 = await app.handle(
        new Request("http://localhost/api/vcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "0x10", value: 50, serviceIndex: 1 }),
        })
      );
      expect(vcp1.status).toBe(502);
      expect(peerCalls.length).toBe(0);
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("enriches primary display transport via windows-relay and resolves dynamicPbp before activeMode", async () => {
    const cfg = tempCfg();
    const { controller } = makeMockKvm();
    const mockAudio = makeMockAudio();
    const baseDisplays: ConnectedDisplay[] = [
      {
        id: "del-0",
        index: 0,
        serviceIndex: 0,
        name: "DELL U4025QW",
        vendorHex: "10ac",
        modelHex: "0x4238",
        edidPnp: "DEL",
        pixelWidth: 2560,
        pixelHeight: 2160,
        refreshHz: 60,
        aspectRatio: "16:10",
        builtin: false,
        isMain: true,
        asleep: false,
        mirrored: false,
        ddcSupported: false,
        transport: "software-gamma",
      },
      {
        id: "builtin-1",
        index: 1,
        serviceIndex: null,
        name: "Built-in Display",
        vendorHex: "0610",
        edidPnp: "APP",
        pixelWidth: 3024,
        pixelHeight: 1964,
        refreshHz: 120,
        aspectRatio: "16:10",
        builtin: true,
        isMain: false,
        asleep: false,
        mirrored: false,
        ddcSupported: false,
        transport: "software-gamma",
      },
    ];

    const app = createApp({
      ddc: {
        run: async (args: string[]) => {
          if (args[0] === "status") {
            return { ok: false, error: "No responsive external DDC endpoint available" };
          }
          return { ok: true };
        },
      },
      displaysInspector: async () => baseDisplays.map((d) => ({ ...d })),
      fetchImpl: (async (url: string | URL | Request) => {
        const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url);
        if (u.pathname === "/health") {
          return new Response(JSON.stringify({ ok: true, capabilities: ["vcp", "vcp-batch"] }), {
            status: 200,
          });
        }
        if (u.pathname === "/vcp/batch") {
          return new Response(
            JSON.stringify({
              ok: true,
              values: {
                "0x60": { code: 0x60, current: 27, max: 255 },
                "0x10": { code: 0x10, current: 70, max: 100 },
              },
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      kvm: controller,
      audio: mockAudio.controller,
      authDisabled: true,
      configPath: cfg,
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.200:3850", token: "tok" },
          }),
        })
      );

      const stRes = await app.handle(new Request("http://localhost/api/state"));
      expect(stRes.status).toBe(200);
      const stJson = (await stRes.json()) as {
        activeMode: string | null;
        matchedProfile: { profile: { id: string } };
        display: DisplaySummary;
        displays: ConnectedDisplay[];
        ddc: { ok: boolean; via?: string };
      };
      expect(stJson.ddc.ok).toBe(true);
      expect(stJson.ddc.via).toBe("windows-relay");
      expect(stJson.matchedProfile.profile.id).toBe("dell-u4025qw");
      expect(stJson.display.pbpDetected).toBe(true);
      // dynamicPbp for 2560x2160 resolves BEFORE activeMode calculation
      expect(stJson.activeMode).toBe("split");
      expect(stJson.displays[0]?.ddcSupported).toBe(true);
      expect(stJson.displays[0]?.transport).toBe("windows-relay");
      expect(stJson.displays[1]?.ddcSupported).toBe(false);
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("routes /api/windows/wake through native panedeck-hw wol and fails cleanly when wolMac is unset", async () => {
    const cfg = tempCfg();
    const ddcCalls: string[][] = [];
    const realKvm = createKvmController({ exec: async () => ({ code: 1, stdout: "", stderr: "" }) });
    const app = createApp({
      ddc: {
        run: async (args) => {
          ddcCalls.push(args);
          return { ok: true, via: "panedeck-hw-wol" };
        },
      },
      kvm: realKvm,
      audio: makeMockAudio().controller,
      authDisabled: true,
      configPath: cfg,
    });

    try {
      const noMacRes = await app.handle(
        new Request("http://localhost/api/windows/wake", { method: "POST" })
      );
      expect(noMacRes.status).toBe(502);
      const noMacJson = (await noMacRes.json()) as { ok: boolean; error?: string };
      expect(noMacJson.error).toBe("missing_wol_mac");

      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            hosts: [
              { id: "primary", label: "Workstation", os: "macos", role: "primary", inputVcp: 15 },
              {
                id: "peer",
                label: "Peer Box",
                os: "windows",
                role: "peer",
                inputVcp: 17,
                wolMac: "aa:bb:cc:dd:ee:ff",
              },
            ],
          }),
        })
      );

      const okRes = await app.handle(
        new Request("http://localhost/api/windows/wake", { method: "POST" })
      );
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as { ok: boolean; via: string };
      expect(okJson.ok).toBe(true);
      expect(okJson.via).toBe("panedeck-hw-wol");
      expect(ddcCalls).toContainEqual(["wol", "AA:BB:CC:DD:EE:FF"]);
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("falls back to Peer Relay when local USB-C DDC is degraded (phantom lone 0x60 without 0x10)", async () => {
    const cfg = tempCfg();
    const app = createApp({
      ddc: {
        run: async (args) => {
          if (args[0] === "status") {
            // Simulates Apple Silicon USB-C degraded DDC returning only stale 0x60=17 while 0x10/0x12/0xA5 fail
            return {
              ok: true,
              serviceIndex: 0,
              responsive: true,
              values: { "0x60": { code: 0x60, current: 17, max: 19, type: 0 } },
            };
          }
          return { ok: true };
        },
      },
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
      authDisabled: true,
      configPath: cfg,
      displayInspector: async () => makeDisplay({ name: "PHL 499P9", asleep: false }),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: true,
        monitorLanDetected: true,
        peripherals: ["Keychron"],
      }),
      fetchImpl: (async (url: string | URL) => {
        const u = String(url);
        if (u.endsWith("/health")) {
          return new Response(JSON.stringify({ ok: true, version: "3.3.0" }), { status: 200 });
        }
        if (u.includes("/vcp/batch")) {
          return new Response(
            JSON.stringify({
              ok: true,
              values: {
                "0x60": { code: 0x60, current: 16, max: 19 },
                "0x10": { code: 0x10, current: 100, max: 100 },
                "0x12": { code: 0x12, current: 55, max: 100 },
                "0xA5": { code: 0xa5, current: 0, max: 512 },
              },
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }) as typeof fetch,
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            modes: {
              mac: { inputVcp: 16 },
              windows: { inputVcp: 17 },
            },
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.200:3850", token: "tok" },
          }),
        })
      );

      const res = await app.handle(new Request("http://localhost/api/state"));
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        activeMode: string;
        ddc: { via: string; values: Record<string, { current: number }> };
      };
      expect(json.ddc.via).toBe("windows-relay");
      expect(json.ddc.values["0x60"]?.current).toBe(16);
      expect(json.ddc.values["0x10"]?.current).toBe(100);
      expect(json.activeMode).toBe("mac");
    } finally {
      rmSync(cfg, { force: true });
    }
  });
});
