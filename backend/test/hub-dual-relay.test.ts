import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHardwareAgentApp } from "../src/agent";
import { createApp } from "../src/app";
import { createConfigStore } from "../src/config";
import type { DdcRunner } from "../src/ddc";
import { SystemLogger } from "../src/logger";
import { createRemotePrimaryDeps } from "../src/remote-primary";

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("Hardware Node Agent (LAN-only, X-Relay-Token & Factory-Reset Guard)", () => {
  test("blocks non-LAN IPs, requires X-Relay-Token on control routes, and blocks factory-reset VCP 0x04", async () => {
    let clientIp = "203.0.113.50";
    const ddcCalls: string[][] = [];
    const mockDdc: DdcRunner = {
      async run(args) {
        ddcCalls.push(args);
        if (args[0] === "get") return { ok: true, code: 0x60, current: 16, max: 255 };
        if (args[0] === "set") return { ok: true, code: args[1], written: Number(args[2]) };
        return { ok: true };
      },
    };
    const { app } = createHardwareAgentApp({
      token: "agent-secret-token-1234567890123456",
      ddc: mockDdc,
      getPeerIp: () => clientIp,
    });

    // Public IP blocked even on /health
    const pubRes = await app.handle(new Request("http://192.168.8.20:3850/health"));
    expect(pubRes.status).toBe(403);

    // Private LAN IP allowed on /health without token
    clientIp = "192.168.8.5";
    const healthRes = await app.handle(new Request("http://192.168.8.20:3850/health"));
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { ok: boolean; service: string; capabilities: string[] };
    expect(health.ok).toBe(true);
    expect(health.service).toBe("panedeck-node-agent");
    expect(health.capabilities).toContain("kvm");
    expect(health.capabilities).toContain("audio");

    // Missing token rejected
    const unauthRes = await app.handle(new Request("http://192.168.8.20:3850/vcp?code=0x60"));
    expect(unauthRes.status).toBe(401);

    // Factory-reset VCP 0x04 blocked with 403
    const resetRes = await app.handle(
      new Request("http://192.168.8.20:3850/vcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Relay-Token": "agent-secret-token-1234567890123456",
        },
        body: JSON.stringify({ code: "0x04", value: 1 }),
      })
    );
    expect(resetRes.status).toBe(403);
    expect(ddcCalls.length).toBe(0);

    // Valid VCP write succeeds
    const okRes = await app.handle(
      new Request("http://192.168.8.20:3850/vcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Relay-Token": "agent-secret-token-1234567890123456",
        },
        body: JSON.stringify({ code: "0x60", value: 16 }),
      })
    );
    expect(okRes.status).toBe(200);
    expect(ddcCalls).toEqual([["set", "0x60", "16"]]);
  });
});

describe("Hub Mode Dual-Relay Failover & False-Positive Asleep DDC Guard", () => {
  test("Hub stays online when Primary Relay is offline and switches display via Windows Peer Relay", async () => {
    const dir = createTempDir("panedeck-hub-failover-");
    const cfgPath = join(dir, "config.json");
    try {
      const store = createConfigStore(cfgPath);
      store.patch({
        primaryRelay: { enabled: true, url: "http://192.168.8.20:3850", token: "mac-tok-123456789012345678901234" },
        peerRelay: { enabled: true, windowsUrl: "http://192.168.8.200:3850", token: "win-tok-123456789012345678901234" },
      });

      const peerCalls: string[] = [];
      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("http://192.168.8.20:3850")) {
          throw new Error("ECONNREFUSED");
        }
        if (url.startsWith("http://192.168.8.200:3850")) {
          peerCalls.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
          if (url.endsWith("/health")) {
            return new Response(JSON.stringify({ ok: true, version: "3.5.0", capabilities: ["vcp", "vcp-batch"] }), { status: 200 });
          }
          if (url.includes("/vcp/batch")) {
            return new Response(
              JSON.stringify({ ok: true, values: { "0x60": { code: 0x60, current: 17, max: 255 }, "0x10": { code: 0x10, current: 70, max: 100 } } }),
              { status: 200 }
            );
          }
          if (url.includes("/vcp") && init?.method === "POST") {
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          if (url.includes("/vcp?")) {
            return new Response(JSON.stringify({ ok: true, code: 0x60, current: 17, max: 255 }), { status: 200 });
          }
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }) as typeof fetch;

      const remoteDeps = createRemotePrimaryDeps({ getConfig: () => store.read(), fetchImpl: mockFetch });
      const app = createApp({
        configPath: cfgPath,
        authDisabled: true,
        fetchImpl: mockFetch,
        logger: new SystemLogger({ filePath: "" }),
        sleepMs: async () => undefined,
        ...remoteDeps,
      });

      const stRes = await app.handle(new Request("http://127.0.0.1:3190/api/state"));
      expect(stRes.status).toBe(200);
      const st = (await stRes.json()) as {
        ok: boolean;
        runtimeMode: string;
        primaryHealth: { configured: boolean; reachable: boolean };
        peerHealth: { configured: boolean; reachable: boolean };
        ddc: { ok: boolean; via: string };
        config: { primaryRelay: { enabled: boolean; url: string; hasToken: boolean; token?: string } };
      };
      expect(st.ok).toBe(true);
      expect(st.runtimeMode).toBe("hub");
      expect(st.primaryHealth.configured).toBe(true);
      expect(st.primaryHealth.reachable).toBe(false);
      expect(st.peerHealth.reachable).toBe(true);
      expect(st.ddc.ok).toBe(true);
      expect(st.ddc.via).toBe("windows-relay");
      expect(st.config.primaryRelay.hasToken).toBe(true);
      expect(st.config.primaryRelay.token).toBeUndefined();

      const swRes = await app.handle(new Request("http://127.0.0.1:3190/api/mode/mac", { method: "POST" }));
      expect(swRes.status).toBe(200);
      const sw = (await swRes.json()) as { ok: boolean; usedRelay: boolean };
      expect(sw.ok).toBe(true);
      expect(sw.usedRelay).toBe(true);
      expect(peerCalls).toContain("POST /vcp");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects false-positive local DDC ok=true when display is asleep and Peer Relay times out", async () => {
    const dir = createTempDir("panedeck-asleep-guard-");
    const cfgPath = join(dir, "config.json");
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
        throw new Error("The operation timed out.");
      }) as unknown as typeof fetch;

      const app = createApp({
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
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
