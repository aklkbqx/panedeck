import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHardwareAgentApp } from "../src/agent";
import { createApp } from "../src/app";
import { createConfigStore, readDefaultConfig, type MonitorConfig } from "../src/config";
import type { DdcRunner } from "../src/ddc";
import { SystemLogger } from "../src/logger";
import { createRemotePrimaryDeps } from "../src/remote-primary";
import { createVcpRoutingHelpers, PEER_UNREACHABLE_BACKOFF_MS, type VcpRoutingRuntime } from "../src/server/vcp-routing";

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeRuntime(): VcpRoutingRuntime {
  return {
    localDdcSilentUntil: 0,
    localDdcQuietUntil: 0,
    peerUnreachableUntil: 0,
    lastAwakeMonitorSignature: "",
    cachedFastDdc: null,
    cachedDisplays: null,
  };
}

function makePeerConfig(overrides?: Partial<MonitorConfig["peerRelay"]>): MonitorConfig {
  return {
    ...readDefaultConfig(),
    peerRelay: {
      enabled: true,
      windowsUrl: "http://192.168.8.200:3850",
      token: "win-tok-123456789012345678901234",
      ...overrides,
    },
  };
}

describe("Hardware Agent quiet window bypassQuiet & GET /gamma", () => {
  test("POST /vcp respects quiet window by default, allows bypassQuiet:true, and still blocks factory-reset codes", async () => {
    const dir = createTempDir("panedeck-agent-quiet-vcp-");
    const tokenPath = join(dir, "agent-token.json");
    const ddcCalls: string[][] = [];
    const mockDdc: DdcRunner = {
      async run(args) {
        ddcCalls.push(args);
        if (args[0] === "set") return { ok: true, code: args[1], written: Number(args[2]) };
        return { ok: true, responsive: true, current: 16, max: 100 };
      },
    };
    try {
      const token = "agent-tok-123456789012345678901234";
      const { app } = createHardwareAgentApp({
        tokenFilePath: tokenPath,
        token,
        ddc: mockDdc,
        getPeerIp: () => "192.168.8.10",
      });
      const headers = {
        "X-Relay-Token": token,
        "Content-Type": "application/json",
      };

      const holdRes = await app.handle(
        new Request("http://127.0.0.1:3850/hold-wake", {
          method: "POST",
          headers,
          body: JSON.stringify({ seconds: 16, quietMs: 5500 }),
        })
      );
      expect(holdRes.status).toBe(200);

      // Passive probes stay blocked during quiet window
      const statusRes = await app.handle(new Request("http://127.0.0.1:3850/status", { headers }));
      const statusBody = (await statusRes.json()) as { ok: boolean; error?: string; quietWindow?: boolean };
      expect(statusBody.ok).toBe(false);
      expect(statusBody.error).toBe("local_ddc_quiet_window");
      expect(statusBody.quietWindow).toBe(true);

      const getVcpRes = await app.handle(new Request("http://127.0.0.1:3850/vcp?code=0x60", { headers }));
      const getVcpBody = (await getVcpRes.json()) as { ok: boolean; error?: string; quietWindow?: boolean };
      expect(getVcpBody.ok).toBe(false);
      expect(getVcpBody.error).toBe("local_ddc_quiet_window");

      // Untagged POST /vcp stays blocked during quiet window
      const blockedWriteRes = await app.handle(
        new Request("http://127.0.0.1:3850/vcp", {
          method: "POST",
          headers,
          body: JSON.stringify({ code: "0x10", value: 40 }),
        })
      );
      const blockedWrite = (await blockedWriteRes.json()) as { ok: boolean; error?: string; quietWindow?: boolean };
      expect(blockedWrite.ok).toBe(false);
      expect(blockedWrite.error).toBe("local_ddc_quiet_window");
      expect(blockedWrite.quietWindow).toBe(true);
      expect(ddcCalls).toHaveLength(0);

      // Explicit POST /vcp with bypassQuiet:true succeeds during quiet window
      const bypassWriteRes = await app.handle(
        new Request("http://127.0.0.1:3850/vcp", {
          method: "POST",
          headers,
          body: JSON.stringify({ code: "0x60", value: 16, bypassQuiet: true }),
        })
      );
      expect(bypassWriteRes.status).toBe(200);
      const bypassWrite = (await bypassWriteRes.json()) as { ok: boolean; code?: string; written?: number };
      expect(bypassWrite.ok).toBe(true);
      expect(bypassWrite.written).toBe(16);
      expect(ddcCalls).toEqual([["set", "0x60", "16"]]);

      // Dangerous factory-reset VCP remains blocked even with bypassQuiet:true
      const resetRes = await app.handle(
        new Request("http://127.0.0.1:3850/vcp", {
          method: "POST",
          headers,
          body: JSON.stringify({ code: "0x04", value: 1, bypassQuiet: true }),
        })
      );
      expect(resetRes.status).toBe(403);
      const resetBody = (await resetRes.json()) as { ok: boolean; error?: string };
      expect(resetBody.ok).toBe(false);
      expect(resetBody.error).toBe("blocked_factory_reset_vcp");
      expect(ddcCalls).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("GET /gamma returns software gamma brightness (with and without ?display) and works via createRemotePrimaryDeps", async () => {
    const dir = createTempDir("panedeck-agent-gamma-");
    const tokenPath = join(dir, "agent-token.json");
    const ddcCalls: string[][] = [];
    const mockDdc: DdcRunner = {
      async run(args) {
        ddcCalls.push(args);
        if (args[0] === "gamma-get") {
          const dispIdx = args.indexOf("--display");
          const displayId = dispIdx >= 0 ? args[dispIdx + 1] : "default";
          return { ok: true, brightness: 72, displayId };
        }
        return { ok: true };
      },
    };
    try {
      const token = "agent-gamma-tok-12345678901234567890";
      const { app: agentApp } = createHardwareAgentApp({
        tokenFilePath: tokenPath,
        token,
        ddc: mockDdc,
        getPeerIp: () => "192.168.8.10",
      });
      const headers = { "X-Relay-Token": token, "Content-Type": "application/json" };

      // Arm quiet window first to verify GET /gamma is unaffected (software gamma does not touch DDC I2C)
      await agentApp.handle(
        new Request("http://127.0.0.1:3850/hold-wake", {
          method: "POST",
          headers,
          body: JSON.stringify({ seconds: 14, quietMs: 5500 }),
        })
      );

      const resDefault = await agentApp.handle(new Request("http://127.0.0.1:3850/gamma", { headers }));
      expect(resDefault.status).toBe(200);
      expect(await resDefault.json()).toEqual({ ok: true, brightness: 72, displayId: "default" });

      const resDisp = await agentApp.handle(new Request("http://127.0.0.1:3850/gamma?display=disp-42", { headers }));
      expect(resDisp.status).toBe(200);
      expect(await resDisp.json()).toEqual({ ok: true, brightness: 72, displayId: "disp-42" });

      const remoteDeps = createRemotePrimaryDeps({
        getConfig: () => ({
          ...readDefaultConfig(),
          primaryRelay: { enabled: true, url: "http://192.168.8.20:3850", token },
        }),
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          const u = new URL(rawUrl);
          return agentApp.handle(
            new Request(`http://127.0.0.1:3850${u.pathname}${u.search}`, {
              method: init?.method ?? "GET",
              headers: init?.headers,
              body: init?.body,
            })
          );
        }) as unknown as typeof fetch,
      });

      const remoteDefault = await remoteDeps.ddc.run(["gamma-get"]);
      expect(remoteDefault).toEqual({ ok: true, brightness: 72, displayId: "default" });

      const remoteDisp = await remoteDeps.ddc.run(["gamma-get", "--display", "disp-99"]);
      expect(remoteDisp).toEqual({ ok: true, brightness: 72, displayId: "disp-99" });

      // Also verify createRemotePrimaryDeps set passes bypassQuiet:true (succeeds during quiet window)
      // while --respect-quiet omits bypassQuiet (stays blocked by quiet window)
      const setRes = await remoteDeps.ddc.run(["set", "0x60", "16"]);
      expect(setRes.ok).toBe(true);
      const quietSetRes = await remoteDeps.ddc.run(["set", "0x10", "50", "--respect-quiet"]);
      expect(quietSetRes.ok).toBe(false);
      expect(quietSetRes.error).toBe("local_ddc_quiet_window");

      expect(ddcCalls).toEqual([
        ["gamma-get"],
        ["gamma-get", "--display", "disp-42"],
        ["gamma-get"],
        ["gamma-get", "--display", "disp-99"],
        ["set", "0x60", "16"],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Peer Relay unreachable backoff & Hub -> Agent mode switch", () => {
  test("transport failure (status===0) arms 4s backoff, skips repeated hops, while peerOnly/config change/markPeerAlive bypass or clear it", async () => {
    const runtime = makeRuntime();
    let peerFetchCalls = 0;
    let peerMode: "timeout" | "http500" | "ok" = "timeout";
    const localCalls: string[][] = [];

    const mockDdc: DdcRunner = {
      async run(args) {
        localCalls.push(args);
        if (args[0] === "set") return { ok: true, code: args[1], written: Number(args[2]) };
        return { ok: false, error: "No responsive external DDC endpoint available" };
      },
    };

    const fetchImpl = (async () => {
      peerFetchCalls += 1;
      if (peerMode === "timeout") throw new Error("The operation timed out.");
      if (peerMode === "http500") {
        return new Response(JSON.stringify({ ok: false, error: "ddc_busy" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, code: 0x60, current: 16, max: 255 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const helpers = createVcpRoutingHelpers({ ddc: mockDdc, fetchImpl, runtime });
    const cfg = makePeerConfig();
    expect(helpers.isPeerRelayFastAvailable(cfg)).toBe(true);

    // 1. First readPeerVcp fails with transport error (status===0) -> arms backoff
    const r1 = await helpers.readPeerVcp(cfg, "0xA5", 500);
    expect(r1).toBeNull();
    expect(peerFetchCalls).toBe(1);
    expect(helpers.isPeerRelayFastAvailable(cfg)).toBe(false);
    expect((runtime.peerUnreachableUntil ?? 0) - Date.now()).toBeGreaterThan(PEER_UNREACHABLE_BACKOFF_MS - 1500);

    // 2. Subsequent readPeerVcp, readPeerVcpBatch, readBestVcp, and non-peerOnly writeBestVcp skip dead Peer
    expect(await helpers.readPeerVcp(cfg, "0x60", 500)).toBeNull();
    expect(await helpers.readPeerVcpBatch(cfg, ["0x60", "0x10"], 500)).toBeNull();
    await helpers.readBestVcp(cfg, "0x60", { preferPeer: true, timeoutMs: 500 });
    const w1 = await helpers.writeBestVcp(cfg, "0x60", 16, { preferPeer: true });
    expect(w1.ok).toBe(true);
    expect(w1.via).toBe("local");
    expect(w1.peerError).toContain("relay_timeout");
    expect(w1.peerDurationMs).toBe(0);
    expect(peerFetchCalls).toBe(1); // zero extra peer network calls!

    // 3. Explicit peerOnly:true STILL attempts Peer Relay during backoff, and clears backoff when Peer recovers
    peerMode = "ok";
    const wPeerOnly = await helpers.writeBestVcp(cfg, "0xD6", 1, { peerOnly: true });
    expect(wPeerOnly.ok).toBe(true);
    expect(wPeerOnly.via).toBe("windows-relay");
    expect(peerFetchCalls).toBe(2);
    expect(helpers.isPeerRelayFastAvailable(cfg)).toBe(true);

    // 4. HTTP 500 (status > 0) does NOT arm transport unreachable backoff
    peerMode = "http500";
    const rHttpErr = await helpers.readPeerVcp(cfg, "0x60", 500);
    expect(rHttpErr).toBeNull();
    expect(peerFetchCalls).toBe(3);
    expect(helpers.isPeerRelayFastAvailable(cfg)).toBe(true);

    // 5. Re-arm transport backoff, then verify config URL change resets it immediately
    peerMode = "timeout";
    await helpers.readPeerVcp(cfg, "0x60", 500);
    expect(helpers.isPeerRelayFastAvailable(cfg)).toBe(false);
    const updatedCfg = makePeerConfig({ windowsUrl: "http://192.168.8.201:3850" });
    expect(helpers.isPeerRelayFastAvailable(updatedCfg)).toBe(true);

    // 6. markPeerAlive() resets backoff explicitly
    await helpers.readPeerVcp(updatedCfg, "0x60", 500);
    expect(helpers.isPeerRelayFastAvailable(updatedCfg)).toBe(false);
    helpers.markPeerAlive();
    expect(helpers.isPeerRelayFastAvailable(updatedCfg)).toBe(true);

    // 7. Transient HTTP 502 no_ddc_monitor_responded during HPD retries once without arming backoff
    let hpdAttempts = 0;
    const hpdHelpers = createVcpRoutingHelpers({
      ddc: mockDdc,
      runtime: { ...runtime, peerUnreachableUntil: 0 },
      waitMs: async () => {},
      fetchImpl: (async () => {
        hpdAttempts += 1;
        if (hpdAttempts === 1) {
          return new Response(JSON.stringify({ ok: false, error: "no_ddc_monitor_responded" }), {
            status: 502,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true, code: 0xa5, current: 512, written: 512 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });
    const wHpd = await hpdHelpers.writeBestVcp(updatedCfg, "0xA5", 512, { preferPeer: true, peerOnly: true });
    expect(wHpd.ok).toBe(true);
    expect(wHpd.via).toBe("windows-relay");
    expect(hpdAttempts).toBe(2);
    expect(hpdHelpers.isPeerRelayFastAvailable(updatedCfg)).toBe(true);
  });

  test("Hub POST /api/mode/mac against asleep Primary Agent + unreachable Peer Relay switches without self-block and hits Peer at most once", async () => {
    const dir = createTempDir("panedeck-hub-agent-e2e-");
    const cfgPath = join(dir, "config.json");
    const tokenPath = join(dir, "agent-token.json");
    const primaryToken = "primary-tok-123456789012345678901234";
    const peerToken = "win-peer-tok-123456789012345678901234";

    let displayAwake = false;
    let peerCalls = 0;
    const agentRequests: Array<{ method: string; path: string; body?: unknown }> = [];
    const agentDdcCalls: string[][] = [];

    const agentDdc: DdcRunner = {
      async run(args) {
        agentDdcCalls.push(args);
        if (args[0] === "set" && args[1]?.toLowerCase() === "0x60") {
          displayAwake = true;
          return { ok: true, code: args[1], written: Number(args[2]) };
        }
        if (args[0] === "wake") return { ok: true };
        return { ok: false, error: "No responsive external DDC endpoint available" };
      },
    };

    try {
      const store = createConfigStore(cfgPath);
      store.patch({
        primaryRelay: { enabled: true, url: "http://192.168.8.20:3850", token: primaryToken },
        peerRelay: { enabled: true, windowsUrl: "http://192.168.8.200:3850", token: peerToken },
      });

      const { app: agentApp } = createHardwareAgentApp({
        tokenFilePath: tokenPath,
        token: primaryToken,
        ddc: agentDdc,
        getPeerIp: () => "192.168.8.10",
      });

      const pendingHoldWakes: Promise<void>[] = [];
      const routedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const u = new URL(rawUrl);
        if (u.hostname === "192.168.8.200") {
          peerCalls += 1;
          throw new Error("Connection refused");
        }
        if (u.hostname === "192.168.8.20") {
          const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
          agentRequests.push({ method: init?.method ?? "GET", path: u.pathname, body: parsedBody });
          return agentApp.handle(
            new Request(`http://127.0.0.1:3850${u.pathname}${u.search}`, {
              method: init?.method ?? "GET",
              headers: init?.headers,
              body: init?.body,
            })
          );
        }
        throw new Error(`Unexpected fetch URL: ${rawUrl}`);
      }) as unknown as typeof fetch;

      const remotePrimary = createRemotePrimaryDeps({
        getConfig: () => store.read(),
        fetchImpl: routedFetch,
      });

      // Wrap holdDisplayWake so we deterministically wait for /hold-wake to arm Agent's quiet window
      // BEFORE the subsequent POST /vcp runs (reproducing the exact live race!).
      const wrappedHoldWake = (seconds = 14) => {
        const p = Promise.resolve(
          routedFetch("http://192.168.8.20:3850/hold-wake", {
            method: "POST",
            headers: {
              "X-Relay-Token": primaryToken,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ seconds, quietMs: 5500 }),
          })
        ).then(() => undefined);
        pendingHoldWakes.push(p);
        return () => undefined;
      };

      const app = createApp({
        port: 3190,
        configPath: cfgPath,
        authDisabled: true,
        runtimeMode: "hub",
        ddc: {
          async run(args) {
            await Promise.all(pendingHoldWakes.splice(0));
            return remotePrimary.ddc.run(args);
          },
        },
        holdDisplayWake: wrappedHoldWake,
        fetchImpl: routedFetch,
        logger: new SystemLogger({ filePath: "" }),
        sleepMs: async () => undefined,
        displayInspector: async () => ({
          name: "External Display 1",
          resolution: displayAwake ? "3840 × 1600" : "640 × 480",
          refreshHz: 60,
          asleep: !displayAwake,
          pixelWidth: displayAwake ? 3840 : 640,
          pixelHeight: displayAwake ? 1600 : 480,
          physicalCount: 1,
          mirrored: false,
          ghostExtendedRisk: false,
          pbpDetected: false,
        }),
        usbInspector: async () => ({
          hubAttachedToMac: displayAwake,
          webcamDetected: false,
          monitorLanDetected: false,
          peripherals: [],
        }),
      });

      const res = await app.handle(new Request("http://127.0.0.1:3190/api/mode/mac", { method: "POST" }));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; error?: string };
      expect(body.ok).toBe(true);

      // Dead Peer Relay must be attempted AT MOST ONCE across the entire mode switch
      expect(peerCalls).toBe(1);

      // Agent received /hold-wake AND still executed POST /vcp for 0x60 via bypassQuiet:true
      expect(agentRequests.some((r) => r.method === "POST" && r.path === "/hold-wake")).toBe(true);
      const vcpWrite = agentRequests.find((r) => r.method === "POST" && r.path === "/vcp");
      expect(vcpWrite).toBeDefined();
      expect((vcpWrite?.body as { bypassQuiet?: boolean } | undefined)?.bypassQuiet).toBe(true);
      expect(agentDdcCalls.some((a) => a[0] === "set" && a[1]?.toLowerCase() === "0x60")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("asleep local fallback guard still returns peer_relay_unreachable_while_asleep while hitting dead Peer at most once", async () => {
    const dir = createTempDir("panedeck-asleep-once-");
    const cfgPath = join(dir, "config.json");
    let peerCalls = 0;
    try {
      const store = createConfigStore(cfgPath);
      store.patch({
        peerRelay: { enabled: true, windowsUrl: "http://192.168.8.200:3850", token: "win-tok-123456789012345678901234" },
      });

      const mockDdc: DdcRunner = {
        async run(args) {
          if (args[0] === "set") return { ok: true, code: args[1], written: Number(args[2]) };
          if (args[0] === "wake") return { ok: true };
          return { ok: false, error: "No responsive external DDC endpoint available" };
        },
      };
      const failingFetch = (async () => {
        peerCalls += 1;
        throw new Error("The operation timed out.");
      }) as unknown as typeof fetch;

      const app = createApp({
        port: 3190,
        configPath: cfgPath,
        authDisabled: true,
        ddc: mockDdc,
        fetchImpl: failingFetch,
        logger: new SystemLogger({ filePath: "" }),
        sleepMs: async () => undefined,
        displayInspector: async () => ({
          name: "External Display 1",
          resolution: "640 × 480",
          refreshHz: 60,
          asleep: true,
          pixelWidth: 640,
          pixelHeight: 480,
          physicalCount: 1,
          mirrored: false,
          ghostExtendedRisk: false,
          pbpDetected: false,
        }),
        usbInspector: async () => ({
          hubAttachedToMac: false,
          webcamDetected: false,
          monitorLanDetected: false,
          peripherals: [],
        }),
      });

      const res = await app.handle(new Request("http://127.0.0.1:3190/api/mode/mac", { method: "POST" }));
      expect(res.status).toBe(502);
      const body = (await res.json()) as { ok: boolean; error?: string };
      expect(body.ok).toBe(false);
      expect(body.error).toBe("peer_relay_unreachable_while_asleep");
      expect(peerCalls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
