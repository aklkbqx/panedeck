import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { createApp } from "../src/app";
import { computePbpDetected, decodeEdidPnpFromHex, type ConnectedDisplay, type DisplaySummary } from "../src/ddc";
import { loadCommunityProfiles, matchMonitorProfile, parseMccsCapabilities } from "../src/profiles";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

describe("PaneDeck EDID Profiles, Multi-Monitor, Inspector & Platform", () => {
  it("unconditionally blocks factory-reset VCP codes on /vcp and /macro even with allowDangerous", async () => {
    const cfg = tempCfg();
    const calls: string[][] = [];
    const { controller } = makeMockKvm();
    const app = createApp({
      ddc: {
        run: async (args) => {
          calls.push(args);
          return { ok: true };
        },
      },
      kvm: controller,
      audio: makeMockAudio().controller,
      authDisabled: true,
      configPath: cfg,
    });

    const blocked = await app.handle(
      new Request("http://localhost/api/vcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "0x04", value: 1 }),
      })
    );
    expect(blocked.status).toBe(400);

    const stillBlocked = await app.handle(
      new Request("http://localhost/api/vcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "0x04", value: 1, allowDangerous: true }),
      })
    );
    expect(stillBlocked.status).toBe(400);

    const macroBlocked = await app.handle(
      new Request("http://localhost/api/macro", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ actions: [{ vcp: "0xB0", value: 1 }], allowDangerous: true }),
      })
    );
    expect(macroBlocked.status).toBe(400);
    expect(calls.length).toBe(0);

    rmSync(cfg, { force: true });
  });

  it("loads CC0-1.0 community profiles, runs safe read-only VCP diff, exports YAML, and streams SSE events", async () => {
    const cfg = tempCfg();
    const profiles = loadCommunityProfiles();
    expect(profiles.length).toBeGreaterThanOrEqual(5);
    expect(profiles.some((p) => p.id === "philips-499p9h")).toBe(true);

    const matched = matchMonitorProfile({
      displayName: "PHL 499P9",
      edidPnp: "PHL",
      profiles,
    });
    expect(matched.tier).toBe(1);
    expect(matched.profile.id).toBe("philips-499p9h");

    const parsedCaps = parseMccsCapabilities(
      "(prot(monitor)type(lcd)model(TestPanel)vcp(04 10 12 60(0F 11 12) A5 B0)mccs_ver(2.2))"
    );
    expect(parsedCaps.model).toBe("TestPanel");
    expect(parsedCaps.vcpCodes).toContain("0x10");
    expect(parsedCaps.vcpCodes).toContain("0xA5");
    expect(parsedCaps.vcpCodes).not.toContain("0x04");
    expect(parsedCaps.vcpCodes).not.toContain("0xB0");
    expect(parsedCaps.inputValues).toEqual([0x0f, 0x11, 0x12]);

    const { controller } = makeMockKvm();
    const app = createApp({
      ddc: {
        run: async (args) => {
          if (args[0] === "safe-snapshot") {
            return {
              ok: true,
              values: {
                "0x10": { current: 72, max: 100 },
                "0x60": { current: 15, max: 255 },
                "0xA5": { current: 0, max: 65535 },
              },
            };
          }
          return { ok: true, responsive: true, values: { "0x10": { code: 16, current: 72, max: 100, type: 0 } } };
        },
      },
      kvm: controller,
      audio: makeMockAudio().controller,
      authDisabled: true,
      configPath: cfg,
      displayInspector: async () => makeDisplay(),
    });

    const profRes = await app.handle(new Request("http://localhost/api/profiles"));
    expect(profRes.status).toBe(200);
    const profJson = (await profRes.json()) as {
      ok: boolean;
      matched: { profile: { id: string } };
      hardBlocklist: string[];
    };
    expect(profJson.ok).toBe(true);
    expect(profJson.matched.profile.id).toBe("philips-499p9h");
    expect(profJson.hardBlocklist).toContain("0x04");

    const snapRes = await app.handle(
      new Request("http://localhost/api/inspector/snapshot", { method: "POST" })
    );
    expect(snapRes.status).toBe(200);
    const snapJson = (await snapRes.json()) as {
      ok: boolean;
      readOnly: boolean;
      values: Record<string, { current: number }>;
    };
    expect(snapJson.readOnly).toBe(true);
    expect(snapJson.values["0xA5"]?.current).toBe(0);

    const diffRes = await app.handle(
      new Request("http://localhost/api/inspector/diff", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          displayName: "Philips Brilliance 499P9H",
          edidPnp: "PHL",
          aspectRatio: "32:9",
          before: snapJson.values,
          after: { ...snapJson.values, "0xA5": { current: 512 }, "0x04": { current: 1 } },
        }),
      })
    );
    expect(diffRes.status).toBe(200);
    const diffJson = (await diffRes.json()) as {
      diffs: Array<{ code: string; before: number | null; after: number | null }>;
      yaml: string;
    };
    expect(diffJson.diffs).toEqual([{ code: "0xA5", before: 0, after: 512 }]);
    expect(diffJson.yaml).toContain("license: CC0-1.0");
    expect(diffJson.yaml).toContain("pbpVcp: 0xA5");

    // Verify SSE /api/events sends connected frame + live vcp_confirmed frame
    const abortCtrl = new AbortController();
    const sseRes = await app.handle(
      new Request("http://localhost/api/events", { signal: abortCtrl.signal })
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    const firstText = new TextDecoder().decode(firstChunk.value);
    expect(firstText).toContain("event: connected");

    await app.handle(
      new Request("http://localhost/api/vcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "0x10", value: 64 }),
      })
    );
    const secondChunk = await reader.read();
    const secondText = new TextDecoder().decode(secondChunk.value);
    expect(secondText).toContain("event: vcp_confirmed");
    expect(secondText).toContain('"value":64');
    abortCtrl.abort();
    await reader.cancel();

    rmSync(cfg, { force: true });
  });

  it("mathematically decodes VESA EDID 1.4 3-letter PNP vendor IDs", () => {
    expect(decodeEdidPnpFromHex("0x410c")).toBe("PHL");
    expect(decodeEdidPnpFromHex("0x10ac")).toBe("DEL");
    expect(decodeEdidPnpFromHex("0x4c2d")).toBe("SAM");
    expect(decodeEdidPnpFromHex("0x1e6d")).toBe("GSM");
    expect(decodeEdidPnpFromHex("0x0610")).toBe("APP");
    expect(decodeEdidPnpFromHex("0x0000")).toBeUndefined();
    expect(decodeEdidPnpFromHex("zzzz")).toBeUndefined();
    expect(decodeEdidPnpFromHex(undefined)).toBeUndefined();
  });

  it("detects PBP half-width dynamically across super-ultrawide & 5K2K monitor profiles", () => {
    const philips = { nativeWidth: 5120, nativeHeight: 1440, pbpHalfWidth: 2560, pbpVcp: "0xA5" };
    expect(computePbpDetected({ asleep: false, pixelWidth: 2560, pixelHeight: 1440 }, philips)).toBe(true);
    expect(computePbpDetected({ asleep: false, pixelWidth: 5120, pixelHeight: 1440 }, philips)).toBe(false);
    expect(computePbpDetected({ asleep: true, pixelWidth: 2560, pixelHeight: 1440 }, philips)).toBe(false);

    const dell5k2k = { nativeWidth: 5120, nativeHeight: 2160, pbpHalfWidth: 2560, pbpVcp: "0xE9" };
    expect(computePbpDetected({ asleep: false, pixelWidth: 2560, pixelHeight: 2160 }, dell5k2k)).toBe(true);

    const samsung7k = { nativeWidth: 7680, nativeHeight: 2160, pbpHalfWidth: 3840, pbpVcp: "0xE9" };
    expect(computePbpDetected({ asleep: false, pixelWidth: 3840, pixelHeight: 2160 }, samsung7k)).toBe(true);

    const standard16x9 = { nativeWidth: 3840, nativeHeight: 2160, pbpVcp: "", pbpHalfWidth: null };
    expect(computePbpDetected({ asleep: false, pixelWidth: 3840, pixelHeight: 2160 }, standard16x9)).toBe(false);
    expect(computePbpDetected({ asleep: false, pixelWidth: 1920, pixelHeight: 1080 }, { nativeWidth: 3840, nativeHeight: 2160, pbpVcp: "", pbpHalfWidth: 1920 })).toBe(false);

    expect(computePbpDetected({ asleep: false, pixelWidth: 2560, pixelHeight: 1440 })).toBe(false);
    expect(computePbpDetected({ asleep: false, pixelWidth: 3840, pixelHeight: 2160 })).toBe(false);
  });

  it("matches EDID product codes at Tier 1 even when OS reports a generic name", () => {
    const res = matchMonitorProfile({
      displayName: "External Display",
      edidPnp: "PHL",
      edidProductCode: "0xC16F",
    });
    expect(res.tier).toBe(1);
    expect(res.profile.id).toBe("philips-499p9h");
    expect(res.profile.pbpHalfWidth).toBe(2560);
  });

  it("exposes GET /api/displays, /api/state?service=N, syncAllDisplays, and POST /api/display/gamma", async () => {
    const cfg = tempCfg();
    const { controller } = makeMockKvm();
    const mockAudio = makeMockAudio();
    const calls: string[][] = [];

    const mockDisplays: ConnectedDisplay[] = [
      {
        id: "phl-0",
        index: 0,
        serviceIndex: 0,
        name: "PHL 499P9",
        vendorHex: "0x410c",
        modelHex: "0xc16f",
        edidPnp: "PHL",
        pixelWidth: 5120,
        pixelHeight: 1440,
        refreshHz: 70,
        aspectRatio: "32:9",
        builtin: false,
        isMain: true,
        asleep: false,
        mirrored: false,
        ddcSupported: true,
        transport: "sim",
      },
      {
        id: "del-1",
        index: 1,
        serviceIndex: 1,
        name: "DELL U2723QE",
        vendorHex: "0x10ac",
        modelHex: "0xa123",
        edidPnp: "DEL",
        pixelWidth: 3840,
        pixelHeight: 2160,
        refreshHz: 60,
        aspectRatio: "16:9",
        builtin: false,
        isMain: false,
        asleep: false,
        mirrored: false,
        ddcSupported: true,
        transport: "sim",
      },
      {
        id: "builtin-2",
        index: 2,
        serviceIndex: 2,
        name: "Color LCD",
        vendorHex: "0x0610",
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
          calls.push(args);
          if (args[0] === "status") {
            return {
              ok: true,
              responsive: true,
              serviceIndex: args.includes("1") ? 1 : 0,
              values: {
                "0x10": { code: 16, current: args.includes("1") ? 45 : 70, max: 100, type: 0 },
              },
            };
          }
          if (args[0] === "set") {
            return { ok: true, written: Number(args[2] ?? 0) };
          }
          if (args[0] === "gamma-set") {
            return { ok: true, brightness: Number(args[1] ?? 50), transport: "software-gamma" };
          }
          return { ok: true };
        },
      },
      displayInspector: async () => makeDisplay(),
      displaysInspector: async () => mockDisplays,
      kvm: controller,
      audio: mockAudio.controller,
      authDisabled: true,
      configPath: cfg,
    });

    try {
      const dispsRes = await app.handle(new Request("http://localhost/api/displays"));
      expect(dispsRes.status).toBe(200);
      const dispsJson = (await dispsRes.json()) as { ok: boolean; displays: ConnectedDisplay[] };
      expect(dispsJson.ok).toBe(true);
      expect(dispsJson.displays.length).toBe(3);

      const stateSvc1Res = await app.handle(new Request("http://localhost/api/state?service=1&full=1"));
      expect(stateSvc1Res.status).toBe(200);
      const stateSvc1 = (await stateSvc1Res.json()) as {
        selectedServiceIndex: number | null;
        display: DisplaySummary;
        displays: ConnectedDisplay[];
      };
      expect(stateSvc1.selectedServiceIndex).toBe(1);
      expect(stateSvc1.display.name).toBe("DELL U2723QE");
      expect(stateSvc1.display.pixelWidth).toBe(3840);
      expect(stateSvc1.displays.length).toBe(3);
      expect(calls.some((a) => a[0] === "status" && a.includes("--service") && a.includes("1"))).toBe(
        true
      );

      calls.length = 0;
      const syncVcpRes = await app.handle(
        new Request("http://localhost/api/vcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            code: "0x10",
            value: 65,
            serviceIndex: 0,
            syncAllDisplays: true,
          }),
        })
      );
      expect(syncVcpRes.status).toBe(200);
      const syncVcpJson = (await syncVcpRes.json()) as { ok: boolean; syncedCount?: number };
      expect(syncVcpJson.ok).toBe(true);
      expect(syncVcpJson.syncedCount).toBe(3);
      expect(calls.some((a) => a[0] === "set" && a.includes("0") && a.includes("65"))).toBe(true);
      expect(calls.some((a) => a[0] === "set" && a.includes("1") && a.includes("65"))).toBe(true);
      expect(calls.some((a) => a[0] === "gamma-set" && a.includes("65") && a.includes("builtin-2"))).toBe(
        true
      );

      calls.length = 0;
      const gammaRes = await app.handle(
        new Request("http://localhost/api/display/gamma", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ brightness: 45, displayId: "builtin-2" }),
        })
      );
      expect(gammaRes.status).toBe(200);
      const gammaJson = (await gammaRes.json()) as { ok: boolean; brightness: number };
      expect(gammaJson.ok).toBe(true);
      expect(gammaJson.brightness).toBe(45);
      expect(calls.some((a) => a[0] === "gamma-set" && a[1] === "45" && a[3] === "builtin-2")).toBe(
        true
      );
    } finally {
      rmSync(cfg, { force: true });
    }
  });
  it("exposes /api/platform, /api/usb/devices, /api/usb/learn, /api/audio/devices & /api/audio/output", async () => {
    const cfg = tempCfg();
    const { controller } = makeMockKvm();
    const mockAudio = makeMockAudio();
    let currentOutput = "Monitor Speakers";

    const mockPlatform = {
      platform: "linux" as const,
      displayName: "Linux",
      inspectUsbDevices: async () => [
        { vidPid: "2109:2817", name: "Monitor USB3 Hub", isHub: true },
        { vidPid: "046d:c52b", name: "Wireless Receiver" },
      ],
      inspectUsbHub: async (binding?: { vidPid?: string }) => ({
        hubAttachedToMac: binding?.vidPid === "2109:2817",
        webcamDetected: false,
        monitorLanDetected: false,
        peripherals: ["Wireless Receiver"],
        matchedVidPid: binding?.vidPid === "2109:2817" ? "2109:2817" : undefined,
      }),
      holdDisplayWake: () => () => {},
      inspectAudioDevices: async () => ({
        defaultOutput: currentOutput,
        outputs: ["Monitor Speakers", "Desk DAC"],
        inputs: ["USB Mic"],
      }),
      setDefaultAudioOutput: async (name: string) => {
        const previous = currentOutput;
        currentOutput = name;
        return { ok: true, previous, selected: name };
      },
      detectKvmBinary: (p: string) => (p === "input-leap" ? "/usr/bin/input-leaps" : null),
      getKvmServiceStatus: async () => ({ installed: true, running: false, manager: "systemd" as const }),
      startKvmService: async () => ({ ok: true }),
      stopKvmService: async () => ({ ok: true }),
    };

    const app = createApp({
      ddc: { run: async () => ({ ok: true }) },
      displayInspector: async () => makeDisplay(),
      platformAdapter: mockPlatform,
      kvm: controller,
      audio: mockAudio.controller,
      authDisabled: true,
      configPath: cfg,
    });

    try {
      const platRes = await app.handle(new Request("http://localhost/api/platform"));
      expect(platRes.status).toBe(200);
      const platJson = (await platRes.json()) as {
        ok: boolean;
        platform: string;
        kvmProviders: { deskflow: boolean; inputLeap: boolean };
      };
      expect(platJson.platform).toBe("linux");
      expect(platJson.kvmProviders.inputLeap).toBe(true);

      const usbRes = await app.handle(new Request("http://localhost/api/usb/devices"));
      expect(usbRes.status).toBe(200);
      const usbJson = (await usbRes.json()) as { ok: boolean; devices: Array<{ vidPid: string }> };
      expect(usbJson.devices.some((d) => d.vidPid === "2109:2817")).toBe(true);

      const badLearn = await app.handle(
        new Request("http://localhost/api/usb/learn", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ vidPid: "not-valid" }),
        })
      );
      expect(badLearn.status).toBe(400);

      const bindLearn = await app.handle(
        new Request("http://localhost/api/usb/learn", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ vidPid: "2109:2817", label: "Monitor Hub" }),
        })
      );
      expect(bindLearn.status).toBe(200);
      const bindJson = (await bindLearn.json()) as {
        ok: boolean;
        usbHubBinding: { vidPid: string };
        usbHub: { hubAttachedToMac: boolean };
      };
      expect(bindJson.usbHubBinding.vidPid).toBe("2109:2817");
      expect(bindJson.usbHub.hubAttachedToMac).toBe(true);

      const clearLearn = await app.handle(
        new Request("http://localhost/api/usb/learn", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ clear: true }),
        })
      );
      expect(clearLearn.status).toBe(200);

      const audioDevsRes = await app.handle(new Request("http://localhost/api/audio/devices"));
      expect(audioDevsRes.status).toBe(200);
      const audioDevs = (await audioDevsRes.json()) as { outputs: string[]; defaultOutput: string };
      expect(audioDevs.outputs).toContain("Desk DAC");

      const switchAudioRes = await app.handle(
        new Request("http://localhost/api/audio/output", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ device: "Desk DAC", persist: true }),
        })
      );
      expect(switchAudioRes.status).toBe(200);
      const switchAudio = (await switchAudioRes.json()) as { ok: boolean; selected: string };
      expect(switchAudio.selected).toBe("Desk DAC");
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("respects opt-in modules flags during /api/mode/split (skips disabled KVM & SonoBus when native-os)", async () => {
    const cfg = tempCfg();
    const mockKvm = makeMockKvm();
    const mockAudio = makeMockAudio();
    const app = createApp({
      ddc: {
        run: async () => ({ ok: true }),
      },
      displayInspector: async () => makeDisplay({ pbpDetected: true, pixelWidth: 2560 }),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: true,
        monitorLanDetected: true,
        peripherals: [],
      }),
      kvm: mockKvm.controller,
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
            modules: {
              pbp: true,
              kvm: false,
              kvmProvider: "hardware-usb",
              audio: true,
              audioProvider: "native-os",
              peerRelay: false,
            },
          }),
        })
      );

      mockKvm.events.length = 0;
      mockAudio.events.length = 0;

      const splitRes = await app.handle(
        new Request("http://localhost/api/mode/split?sync=1", {
          method: "POST",
        })
      );
      expect(splitRes.status).toBe(200);
      expect(mockKvm.events.length).toBe(0);
      expect(mockAudio.events.includes("audio:start")).toBe(false);
    } finally {
      rmSync(cfg, { force: true });
    }
  });
});
