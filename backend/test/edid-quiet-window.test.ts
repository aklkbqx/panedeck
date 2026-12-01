import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHardwareAgentApp } from "../src/agent";
import { createApp } from "../src/app";
import { createConfigStore } from "../src/config";
import type { DdcRunner, DisplaySummary, UsbHubStatus } from "../src/ddc";
import { SystemLogger } from "../src/logger";
import type { PlatformAdapter } from "../src/platform";
import { createRemotePrimaryDeps } from "../src/remote-primary";

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeHealthyDisplay(): DisplaySummary {
  return {
    name: "Philips Brilliance 499P9H",
    resolution: "5120 × 1440",
    refreshHz: 70,
    asleep: false,
    pixelWidth: 5120,
    pixelHeight: 1440,
    physicalCount: 1,
    edidMissing: false,
    mirrored: false,
    ghostExtendedRisk: false,
    pbpDetected: false,
    edidPnp: "PHL",
    aspectRatio: "32:9",
  };
}

function makeAsleepDisplay(): DisplaySummary {
  return {
    name: "Display Standby",
    resolution: "Standby",
    refreshHz: null,
    asleep: true,
    pixelWidth: null,
    pixelHeight: null,
    physicalCount: 0,
    edidMissing: false,
    mirrored: false,
    ghostExtendedRisk: false,
    pbpDetected: false,
    aspectRatio: "16:9",
  };
}

function makeZeroEdidDisplay(): DisplaySummary {
  return {
    name: "EDID Missing (Fallback)",
    resolution: "800 × 600",
    refreshHz: 60,
    asleep: false,
    pixelWidth: 800,
    pixelHeight: 600,
    physicalCount: 0,
    edidMissing: true,
    mirrored: false,
    ghostExtendedRisk: false,
    pbpDetected: false,
    aspectRatio: "16:10",
  };
}

const USB_ON_MAC: UsbHubStatus = {
  hubAttachedToMac: true,
  webcamDetected: true,
  monitorLanDetected: true,
  peripherals: ["Keychron C75 HE 8K", "Scarlett 2i2 4th Gen"],
};

describe("Apple Silicon USB-C EDID Protection, Quiet Window & Self-Healing Re-Train", () => {
  test("switches input via peer relay BEFORE waking Mac mini and shields local DP AUX from /api/state polling during quiet window", async () => {
    const dir = createTempDir("panedeck-edid-quiet-");
    const cfgPath = join(dir, "config.json");
    try {
      const store = createConfigStore(cfgPath);
      store.patch({
        modes: {
          ...store.read().modes,
          mac: { ...store.read().modes.mac, inputVcp: 16 },
          windows: { ...store.read().modes.windows, inputVcp: 17 },
        },
        peerRelay: {
          enabled: true,
          windowsUrl: "http://192.168.8.200:3850",
          token: "win-secret-token-1234567890123456",
        },
        modules: {
          ...store.read().modules,
          kvm: false,
          audio: false,
        },
      });

      const timeline: string[] = [];
      let currentDisplay = makeAsleepDisplay();

      const mockDdc: DdcRunner = {
        async run(args) {
          timeline.push(`local:${args.join(" ")}`);
          if (args[0] === "wake") return { ok: true };
          if (args[0] === "status") return { ok: true, values: { "0x60": { code: 0x60, current: 16, max: 255, type: 0 } } };
          return { ok: true };
        },
      };

      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const path = new URL(url).pathname;
        if (path === "/health") {
          return new Response(JSON.stringify({ ok: true, version: "3.5.0", capabilities: ["vcp", "vcp-batch"] }));
        }
        if (path === "/vcp" && init?.method === "POST") {
          const b = JSON.parse(String(init.body ?? "{}")) as { code: string; value: number };
          timeline.push(`peer:set:${b.code}=${b.value}`);
          return new Response(JSON.stringify({ ok: true }));
        }
        if (path === "/vcp") {
          return new Response(JSON.stringify({ ok: true, code: 0x60, current: 17, max: 255 }));
        }
        if (path === "/vcp/batch") {
          timeline.push("peer:vcp-batch");
          return new Response(
            JSON.stringify({
              ok: true,
              values: {
                "0x60": { code: 0x60, current: 16, max: 255 },
                "0x10": { code: 0x10, current: 80, max: 100 },
              },
            })
          );
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }) as typeof fetch;

      const app = createApp({
        configPath: cfgPath,
        authDisabled: true,
        ddc: mockDdc,
        fetchImpl: mockFetch,
        displayInspector: async () => currentDisplay,
        usbInspector: async () => USB_ON_MAC,
        holdDisplayWake: (secs) => {
          timeline.push(`hold-wake:${secs ?? 14}`);
          return () => undefined;
        },
        logger: new SystemLogger({ filePath: "" }),
        sleepMs: async () => undefined,
      });

      // Phase 1 fast mode switch (sync=0)
      const res = await app.handle(new Request("http://127.0.0.1:3190/api/mode/mac", { method: "POST" }));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; usedRelay: boolean };
      expect(body.ok).toBe(true);
      expect(body.usedRelay).toBe(true);

      // CRITICAL: Peer input switch 0x60=16 MUST happen BEFORE local wake!
      const peerSwitchIdx = timeline.indexOf("peer:set:0x60=16");
      const firstWakeIdx = timeline.indexOf("local:wake");
      expect(peerSwitchIdx).toBeGreaterThanOrEqual(0);
      expect(firstWakeIdx).toBeGreaterThan(peerSwitchIdx);

      // Immediately polling /api/state during quiet window MUST NOT touch local DDC status/get!
      const stRes = await app.handle(new Request("http://127.0.0.1:3190/api/state?full=1"));
      expect(stRes.status).toBe(200);
      const st = (await stRes.json()) as { ok: boolean; ddc: { via: string } };
      expect(st.ok).toBe(true);
      expect(st.ddc.via).toBe("windows-relay");
      expect(timeline.filter((e) => e.startsWith("local:status") || e.startsWith("local:get"))).toEqual([]);

      // Let display wake cleanly
      currentDisplay = makeHealthyDisplay();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("auto-detects zero-EDID 800x600 fallback in Mac Phase 2 and self-heals via retrain-display", async () => {
    const dir = createTempDir("panedeck-edid-retrain-");
    const cfgPath = join(dir, "config.json");
    try {
      const store = createConfigStore(cfgPath);
      store.patch({
        modes: {
          ...store.read().modes,
          mac: { ...store.read().modes.mac, inputVcp: 16 },
          windows: { ...store.read().modes.windows, inputVcp: 17 },
        },
        peerRelay: {
          enabled: true,
          windowsUrl: "http://192.168.8.200:3850",
          token: "win-secret-token-1234567890123456",
        },
        modules: {
          ...store.read().modules,
          kvm: false,
          audio: false,
        },
      });

      let retrained = false;
      let displayCalls = 0;
      const localCalls: string[] = [];

      const mockDdc: DdcRunner = {
        async run(args) {
          localCalls.push(args.join(" "));
          if (args[0] === "retrain-display") {
            retrained = true;
            return { ok: true, retrained: true, sleepMs: 2400 };
          }
          return { ok: true };
        },
      };

      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        if (path === "/health") {
          return new Response(JSON.stringify({ ok: true, version: "3.5.0", capabilities: ["vcp"] }));
        }
        if (path === "/vcp" && init?.method === "POST") {
          return new Response(JSON.stringify({ ok: true }));
        }
        if (path === "/vcp") {
          return new Response(JSON.stringify({ ok: true, code: 0x60, current: 17, max: 255 }));
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }) as typeof fetch;

      const app = createApp({
        configPath: cfgPath,
        authDisabled: true,
        ddc: mockDdc,
        fetchImpl: mockFetch,
        displayInspector: async () => {
          displayCalls++;
          // First call (Phase 1): asleep; Phase 2 sees zero-EDID 800x600 until retrain-display runs!
          if (displayCalls === 1) return makeAsleepDisplay();
          return retrained ? makeHealthyDisplay() : makeZeroEdidDisplay();
        },
        usbInspector: async () => USB_ON_MAC,
        holdDisplayWake: () => () => undefined,
        logger: new SystemLogger({ filePath: "" }),
        sleepMs: async () => undefined,
      });

      const res = await app.handle(
        new Request("http://127.0.0.1:3190/api/mode/mac?sync=1", { method: "POST" })
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean };
      expect(body.ok).toBe(true);
      expect(retrained).toBe(true);
      expect(localCalls.filter((c) => c === "retrain-display").length).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("POST /api/display/retrain falls back to silent peer DPMS soft bounce (0xD6) if retrain-display leaves zero-EDID", async () => {
    const dir = createTempDir("panedeck-edid-dpms-");
    const cfgPath = join(dir, "config.json");
    try {
      const store = createConfigStore(cfgPath);
      store.patch({
        modes: {
          ...store.read().modes,
          mac: { ...store.read().modes.mac, inputVcp: 16 },
          windows: { ...store.read().modes.windows, inputVcp: 17 },
        },
        peerRelay: {
          enabled: true,
          windowsUrl: "http://192.168.8.200:3850",
          token: "win-secret-token-1234567890123456",
        },
      });

      let dpmsOnSent = false;
      const peerWrites: string[] = [];
      const mockDdc: DdcRunner = {
        async run(args) {
          if (args[0] === "retrain-display") return { ok: true, retrained: true };
          if (args[0] === "wake") return { ok: true };
          return { ok: true };
        },
      };
      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        if (path === "/vcp" && init?.method === "POST") {
          const b = JSON.parse(String(init.body ?? "{}")) as { code: string; value: number };
          peerWrites.push(`${b.code}=${b.value}`);
          if (b.code.toUpperCase() === "0XD6" && b.value === 1) dpmsOnSent = true;
          return new Response(JSON.stringify({ ok: true }));
        }
        return new Response(JSON.stringify({ ok: true }));
      }) as typeof fetch;

      const app = createApp({
        configPath: cfgPath,
        authDisabled: true,
        ddc: mockDdc,
        fetchImpl: mockFetch,
        displayInspector: async () => (dpmsOnSent ? makeHealthyDisplay() : makeZeroEdidDisplay()),
        usbInspector: async () => USB_ON_MAC,
        holdDisplayWake: () => () => undefined,
        logger: new SystemLogger({ filePath: "" }),
        sleepMs: async () => undefined,
      });

      const res = await app.handle(
        new Request("http://127.0.0.1:3190/api/display/retrain", { method: "POST" })
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; recovered: boolean; dpmsBounced: boolean; display: DisplaySummary };
      expect(body.ok).toBe(true);
      expect(body.recovered).toBe(true);
      expect(body.dpmsBounced).toBe(true);
      expect(body.display.pixelWidth).toBe(5120);
      expect(peerWrites).toEqual(["0xD6=4", "0xD6=1", "0x60=16"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Hardware Node Agent enforces quiet window on /status & /vcp after /hold-wake and /retrain-display, and remote-primary wires both", async () => {
    const ddcCalls: string[][] = [];
    const wakeHolds: number[] = [];
    const mockDdc: DdcRunner = {
      async run(args) {
        ddcCalls.push(args);
        if (args[0] === "retrain-display") return { ok: true, retrained: true, sleepMs: 2000 };
        if (args[0] === "status") return { ok: true, values: {} };
        return { ok: true };
      },
    };
    const mockPlatform = {
      platform: "darwin",
      displayName: "macOS",
      holdDisplayWake(secs = 14) {
        wakeHolds.push(secs);
        return () => undefined;
      },
      inspectUsbDevices: async () => [],
      inspectUsbHub: async () => USB_ON_MAC,
      inspectAudioDevices: async () => null,
      setDefaultAudioOutput: async () => ({ ok: true }),
      detectKvmBinary: () => null,
      getKvmServiceStatus: async () => ({ installed: false, running: false, manager: "none" as const }),
      startKvmService: async () => ({ ok: true }),
      stopKvmService: async () => ({ ok: true }),
    } satisfies PlatformAdapter;

    const token = "agent-quiet-token-1234567890123456";
    const { app, close } = createHardwareAgentApp({
      token,
      ddc: mockDdc,
      platform: mockPlatform,
      getPeerIp: () => "192.168.8.5",
    });

    try {
      const headers = { "Content-Type": "application/json", "X-Relay-Token": token };
      const holdRes = await app.handle(
        new Request("http://192.168.8.20:3850/hold-wake", {
          method: "POST",
          headers,
          body: JSON.stringify({ seconds: 16, quietMs: 5000 }),
        })
      );
      expect(holdRes.status).toBe(200);
      expect(wakeHolds).toEqual([16]);

      // Status & VCP read MUST be blocked during agent quiet window without touching ddc.run!
      const stRes = await app.handle(new Request("http://192.168.8.20:3850/status", { headers }));
      const st = (await stRes.json()) as { ok: boolean; error: string; quietWindow: boolean };
      expect(st.ok).toBe(false);
      expect(st.error).toBe("local_ddc_quiet_window");
      expect(st.quietWindow).toBe(true);
      expect(ddcCalls.length).toBe(0);

      // Remote-primary wiring test against the live in-process agent
      const rpDir = createTempDir("panedeck-rp-");
      try {
        const store = createConfigStore(join(rpDir, "config.json"));
        store.patch({ primaryRelay: { enabled: true, url: "http://192.168.8.20:3850", token } });
        const remoteDeps = createRemotePrimaryDeps({
          getConfig: () => store.read(),
          fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) =>
            app.handle(new Request(String(input), init))) as typeof fetch,
        });

        const retrain = await remoteDeps.ddc!.run(["retrain-display", "--sleep-ms", "2000"]);
        expect(retrain.ok).toBe(true);
        expect(retrain.retrained).toBe(true);
        expect(ddcCalls).toEqual([["retrain-display", "--sleep-ms", "2000"]]);
        expect(wakeHolds).toEqual([16, 12]);
      } finally {
        rmSync(rpDir, { recursive: true, force: true });
      }
    } finally {
      close();
    }
  });

  test("Hardware Node Agent /display infers edidMissing from zero-vendor display fallback on legacy native binaries", async () => {
    const token = "agent-legacy-token-1234567890123456";
    const mockDdc: DdcRunner = {
      async run(args) {
        if (args[0] === "display") {
          return { ok: true, asleep: true, physicalCount: 0, mirrored: false, ghostExtendedRisk: false };
        }
        if (args[0] === "displays") {
          return {
            ok: true,
            displays: [
              {
                id: "cg-2",
                index: 0,
                serviceIndex: 0,
                name: "External Display 1",
                vendorHex: "0",
                modelHex: "0x0000",
                edidPnp: "",
                pixelWidth: 800,
                pixelHeight: 600,
                refreshHz: 60,
                aspectRatio: "16:10",
                builtin: false,
                isMain: true,
                asleep: false,
                mirrored: false,
                ddcSupported: false,
                transport: "software-gamma",
              },
            ],
          };
        }
        return { ok: true };
      },
    };
    const { app, close } = createHardwareAgentApp({
      token,
      ddc: mockDdc,
      getPeerIp: () => "192.168.8.5",
    });
    try {
      const res = await app.handle(
        new Request("http://192.168.8.20:3850/display", {
          headers: { "X-Relay-Token": token },
        })
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as DisplaySummary;
      expect(body.edidMissing).toBe(true);
      expect(body.pixelWidth).toBe(800);
      expect(body.pixelHeight).toBe(600);
    } finally {
      close();
    }
  });
});
