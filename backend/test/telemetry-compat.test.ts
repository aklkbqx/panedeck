import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { createConfigStore, type HostNode } from "../src/config";
import { probeAgentRemoteHealth } from "../src/hosts/relay-client";
import { probeSingleHostStatus, type StatusProbeContext } from "../src/hosts/status-probe";
import { HW_WORKER_BIN } from "../src/platform/hw-client";
import { createMacosPlatformAdapter, parseMacUsbHubOutput } from "../src/platform/macos";
import { createWindowsPlatformAdapter } from "../src/platform/windows";
import { tempCfg } from "./helpers";

function makeProbeContext(fetchImpl: typeof fetch): StatusProbeContext {
  let gatewayHealthCache: { ok: boolean; at: number } | null = null;
  return {
    fetchImpl,
    now: () => 1_750_000_000_000,
    runtimeMode: "hub",
    probeTcp: async () => "open",
    getGatewayHealthUrl: () => null,
    get gatewayHealthCache() {
      return gatewayHealthCache;
    },
    setGatewayHealthCache: (next) => {
      gatewayHealthCache = next;
    },
  };
}

describe("Telemetry compatibility regressions (legacy /health power caps & macOS USB LAN)", () => {
  it("strips power capabilities when legacy /remote/health falls back to /health without 'power' and preserves them when 'power' is advertised", async () => {
    const cfgPath = tempCfg();
    const store = createConfigStore(cfgPath);
    const host: HostNode = {
      id: "peer",
      label: "Windows Rig",
      os: "windows",
      role: "peer",
      inputVcp: 17,
      ip: "192.168.8.200",
      peerUrl: "http://192.168.8.200:3850",
      wolMac: "AA:BB:CC:DD:EE:02",
      powerCapabilities: ["wol", "lock", "sleep", "reboot", "shutdown"],
      remote: { enabled: true, provider: "apollo-webrtc", port: 47984 },
    };
    store.patch({
      peerRelay: { enabled: true, windowsUrl: "http://192.168.8.200:3850", token: "tok-0123456789abcdef" },
      hosts: [host],
    });
    const cfg = store.read();

    try {
      // 1. Legacy agent: /remote/health -> 404, /health -> capabilities without "power"
      const legacyNoPowerFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/remote/health")) {
          return new Response(JSON.stringify({ ok: false, error: "not_found" }), { status: 404 });
        }
        if (url.endsWith("/health")) {
          return new Response(JSON.stringify({ ok: true, capabilities: ["vcp", "wol"] }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }) as typeof fetch;

      const probedNoPower = await probeAgentRemoteHealth(
        legacyNoPowerFetch,
        () => 1_750_000_000_000,
        "http://192.168.8.200:3850",
        "tok-0123456789abcdef"
      );
      expect(probedNoPower.ok).toBe(true);
      expect(probedNoPower.capabilities).toEqual(["vcp", "wol"]);
      expect(probedNoPower.powerCapabilities).toEqual([]);

      const statusNoPower = await probeSingleHostStatus({
        pctx: makeProbeContext(legacyNoPowerFetch),
        cfg,
        host,
        recentSleepUntilMs: 0,
      });
      expect(statusNoPower.agentReachable).toBe(true);
      expect(statusNoPower.capabilities).toContain("wol");
      expect(statusNoPower.capabilities).toContain("remote");
      for (const action of ["lock", "sleep", "reboot", "shutdown"] as const) {
        expect(statusNoPower.capabilities).not.toContain(action);
      }

      // 2. Legacy agent: /remote/health -> 501, /health -> capabilities WITH "power"
      const legacyWithPowerFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/remote/health")) {
          return new Response(JSON.stringify({ ok: false, error: "not_implemented" }), { status: 501 });
        }
        if (url.endsWith("/health")) {
          return new Response(JSON.stringify({ ok: true, capabilities: ["vcp", "power", "wol"] }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }) as typeof fetch;

      const probedWithPower = await probeAgentRemoteHealth(
        legacyWithPowerFetch,
        () => 1_750_000_000_000,
        "http://192.168.8.200:3850",
        "tok-0123456789abcdef"
      );
      expect(probedWithPower.ok).toBe(true);
      expect(probedWithPower.powerCapabilities).toBeUndefined();

      const statusWithPower = await probeSingleHostStatus({
        pctx: makeProbeContext(legacyWithPowerFetch),
        cfg,
        host,
        recentSleepUntilMs: 0,
      });
      for (const action of ["wol", "lock", "sleep", "reboot", "shutdown", "remote"] as const) {
        expect(statusWithPower.capabilities).toContain(action);
      }

      // 3. /remote/health omitting powerCapabilities while advertising capabilities without "power"
      const partialRemoteHealthFetch = (async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/remote/health")) {
          return new Response(JSON.stringify({ ok: true, capabilities: ["vcp"] }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }) as typeof fetch;
      const probedPartial = await probeAgentRemoteHealth(
        partialRemoteHealthFetch,
        () => 1_750_000_000_000,
        "http://192.168.8.200:3850",
        "tok-0123456789abcdef"
      );
      expect(probedPartial.ok).toBe(true);
      expect(probedPartial.powerCapabilities).toEqual([]);
    } finally {
      rmSync(cfgPath, { force: true });
    }
  });

  it("detects ASIX AX88179B and monitor USB Gigabit Ethernet adapters on macOS without false positives on normal peripherals", async () => {
    const ax88179Ioreg = [
      "+-o Root@0  <class IORegistryEntry>",
      "  +-o AppleUSBXHCI Root Hub Simulation@00000000",
      "    +-o USB3.2 Hub@01100000  <class IOUSBHostDevice>",
      '        "idVendor" = 0x0bda',
      '        "idProduct" = 0x5411',
      '        "bDeviceClass" = 9',
      "      +-o AX88179B@01140000  <class IOUSBHostDevice>",
      '          "idVendor" = 0x0b95',
      '          "idProduct" = 0x1790',
      '          "USB Vendor Name" = "ASIX"',
      "      +-o Scarlett 2i2 USB@01150000  <class IOUSBHostDevice>",
      '          "idVendor" = 0x1235',
      '          "idProduct" = 0x8210',
    ].join("\n");

    const parsedAx = parseMacUsbHubOutput(ax88179Ioreg);
    expect(parsedAx.monitorLanDetected).toBe(true);
    expect(parsedAx.hubAttachedToMac).toBe(true);
    expect(parsedAx.peripherals).toContain("AX88179B");
    expect(parsedAx.peripherals).toContain("Scarlett 2i2 USB");

    // End-to-end through createMacosPlatformAdapter
    const adapter = createMacosPlatformAdapter({
      exec: async (cmd) =>
        cmd[0] === "ioreg"
          ? { code: 0, stdout: ax88179Ioreg, stderr: "" }
          : { code: 0, stdout: "", stderr: "" },
      hwBin: null,
    });
    const inspected = await adapter.inspectUsbHub();
    expect(inspected.monitorLanDetected).toBe(true);
    expect(inspected.hubAttachedToMac).toBe(true);

    // Realtek / standard USB LAN variants
    for (const sampleLine of [
      "    +-o USB 10/100/1000 LAN@01140000",
      "    +-o USB 10_100_1000 LAN@01140000",
      "    +-o RTL8153@01140000",
      '        "USB Product Name" = "Realtek USB Gigabit Ethernet"',
      "    +-o USB-C Ethernet Adapter@01140000",
    ]) {
      const res = parseMacUsbHubOutput(`+-o Root@0\n${sampleLine}`);
      expect(res.monitorLanDetected).toBe(true);
    }

    // Normal non-LAN peripherals (including Realtek USB Hub, audio interface, keyboard, webcam) MUST NOT trigger monitorLanDetected
    const nonLanIoreg = [
      "+-o Root@0",
      "  +-o AppleUSBXHCI Root Hub Simulation@00000000",
      "    +-o USB3.2 Hub@01100000",
      '        "idVendor" = 0x0bda',
      '        "idProduct" = 0x5411',
      '        "USB Vendor Name" = "Realtek"',
      '        "bDeviceClass" = 9',
      "      +-o Scarlett 2i2 USB@01110000",
      "      +-o Keychron Q1@01120000",
      "      +-o 4K WebCam@01130000",
      "      +-o USB Receiver@01140000",
    ].join("\n");
    const parsedNonLan = parseMacUsbHubOutput(nonLanIoreg);
    expect(parsedNonLan.monitorLanDetected).toBe(false);
    expect(parsedNonLan.peripherals).toContain("Scarlett 2i2 USB");
    expect(parsedNonLan.peripherals).toContain("Keychron Q1");
  });

  it("resolves default hwBin in macos.ts and windows.ts via HW_WORKER_BIN (not ../../native) for bundled dist/index.js", async () => {
    const prevEnv = process.env.PANEDECK_HW_BIN;
    delete process.env.PANEDECK_HW_BIN;
    try {
      const macChecked: string[] = [];
      const macExecBins: string[] = [];
      const macAdapter = createMacosPlatformAdapter({
        exists: (p) => {
          macChecked.push(p);
          return p === HW_WORKER_BIN;
        },
        exec: async (cmd) => {
          macExecBins.push(cmd[0] ?? "");
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, defaultOutput: "Speakers", outputs: ["Speakers"], inputs: [] }),
            stderr: "",
          };
        },
      });
      const macAudio = await macAdapter.inspectAudioDevices();
      expect(macAudio?.defaultOutput).toBe("Speakers");
      expect(macChecked).toEqual([HW_WORKER_BIN]);
      expect(macExecBins).toEqual([HW_WORKER_BIN]);

      const winChecked: string[] = [];
      createWindowsPlatformAdapter({
        exists: (p) => {
          winChecked.push(p);
          return p === HW_WORKER_BIN;
        },
        exec: async () => ({ code: 0, stdout: "", stderr: "" }),
      });
      expect(winChecked).toEqual([HW_WORKER_BIN]);
    } finally {
      if (prevEnv !== undefined) {
        process.env.PANEDECK_HW_BIN = prevEnv;
      } else {
        delete process.env.PANEDECK_HW_BIN;
      }
    }
  });
});
