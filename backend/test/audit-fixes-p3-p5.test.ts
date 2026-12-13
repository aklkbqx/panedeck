import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHardwareAgentApp } from "../src/agent";
import { createAgentInputStreamController } from "../src/agent-input";
import { createApp } from "../src/app";
import { createAuthManager } from "../src/auth";
import { createConfigStore, defaultSplitConfig } from "../src/config";
import { sanitizeHosts, synthesizeHostsFromLegacy } from "../src/config-sanitize";
import { syncHostsAndModes } from "../src/config-sync";
import type { DdcRunner } from "../src/ddc";
import { createRemoteGatewayApp } from "../src/gateway/server";
import { GatewaySessionBridge, type GatewaySocketTransport } from "../src/gateway/session-bridge";
import { createRdpVncProvider } from "../src/remote/providers/rdp-vnc";
import { createSecurityPolicyHelpers } from "../src/server/security-policy";
import { makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

function makeKeyDownBinary(hid: number, down: 0 | 1): Uint8Array {
  const buf = new Uint8Array(7);
  buf[0] = 0x11;
  buf[1] = hid & 0xff;
  buf[2] = (hid >> 8) & 0xff;
  buf[3] = down;
  return buf;
}

describe("P3-P5 Audit Fixes Regression Suite", () => {
  it("sweeps orphan unattached gateway sessions after idle TTL", async () => {
    let now = 1_000_000;
    const gw = createRemoteGatewayApp({
      token: "test-gw-token-0123456789abcdef",
      maxSessions: 1,
      idleSessionTtlMs: 100,
      idleSweepIntervalMs: 30_000,
      nowMs: () => now,
      allowLocalCapture: false,
      getPeerIp: () => "127.0.0.1",
    });
    try {
      const res1 = await gw.app.handle(
        new Request("http://127.0.0.1/internal/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Gateway-Token": gw.token,
          },
          body: JSON.stringify({
            remoteSessionId: "sess-idle-01",
            provider: "apollo-webrtc",
            targetHost: "192.168.10.20",
          }),
        })
      );
      expect(res1.status).toBe(200);
      expect(gw.activeSessionCount).toBe(1);

      const busyRes = await gw.app.handle(
        new Request("http://127.0.0.1/internal/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Gateway-Token": gw.token,
          },
          body: JSON.stringify({
            remoteSessionId: "sess-idle-02",
            provider: "apollo-webrtc",
            targetHost: "192.168.10.20",
          }),
        })
      );
      expect(busyRes.status).toBe(429);

      now += 250;
      const res2 = await gw.app.handle(
        new Request("http://127.0.0.1/internal/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Gateway-Token": gw.token,
          },
          body: JSON.stringify({
            remoteSessionId: "sess-idle-02",
            provider: "apollo-webrtc",
            targetHost: "192.168.10.20",
          }),
        })
      );
      expect(res2.status).toBe(200);
      expect(gw.activeSessionCount).toBe(1);
    } finally {
      gw.close();
    }
  });

  it("emits upstream_video_ended on mid-stream EOF, cancels body on abort race, and normalizes fetch errors", async () => {
    const eofJson: Array<Record<string, unknown>> = [];
    let resolveEof!: () => void;
    const eofReceived = new Promise<void>((r) => {
      resolveEof = r;
    });
    const eofBridge = new GatewaySessionBridge(
      {
        remoteSessionId: "sess-eof",
        provider: "sunshine-webrtc",
        targetHost: "192.168.10.20",
        agentUrl: "http://192.168.10.20:3850",
        agentToken: "tok",
      },
      {
        fetchImpl: (async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array([0, 0, 0, 1, 0x09, 0x10]));
                controller.close();
              },
            }),
            { status: 200 }
          )) as unknown as typeof fetch,
      }
    );
    const sock: GatewaySocketTransport = {
      sendJson: (m) => {
        eofJson.push(m);
        if (m.type === "error") resolveEof();
      },
      sendBinary: () => undefined,
    };
    eofBridge.attachSocket(sock);
    await eofReceived;
    expect(eofJson.some((m) => m.type === "error" && m.error === "upstream_video_ended")).toBe(true);
    eofBridge.close();

    let resolveCanceled!: () => void;
    const canceledDone = new Promise<void>((r) => {
      resolveCanceled = r;
    });
    let resolveFetch!: (res: Response) => void;
    const pendingFetch = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
    const abortBridge = new GatewaySessionBridge(
      {
        remoteSessionId: "sess-abort",
        provider: "sunshine-webrtc",
        targetHost: "192.168.10.20",
        agentUrl: "http://192.168.10.20:3850",
      },
      { fetchImpl: (() => pendingFetch) as unknown as typeof fetch }
    );
    abortBridge.attachSocket({ sendJson: () => undefined, sendBinary: () => undefined });
    abortBridge.close();
    const fakeBody = {
      cancel: async () => {
        resolveCanceled();
      },
      getReader: () => {
        throw new Error("should not read after close");
      },
    } as unknown as ReadableStream<Uint8Array>;
    resolveFetch({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: fakeBody,
    } as Response);
    await canceledDone;

    const errJson: Array<Record<string, unknown>> = [];
    let resolveErr!: () => void;
    const errReceived = new Promise<void>((r) => {
      resolveErr = r;
    });
    const errBridge = new GatewaySessionBridge(
      {
        remoteSessionId: "sess-err",
        provider: "sunshine-webrtc",
        targetHost: "192.168.10.20",
        agentUrl: "http://192.168.10.20:3850",
      },
      {
        fetchImpl: (async () => {
          throw new Error("connect ECONNREFUSED 10.99.88.77:3850");
        }) as unknown as typeof fetch,
      }
    );
    errBridge.attachSocket({
      sendJson: (m) => {
        errJson.push(m);
        if (m.type === "error") resolveErr();
      },
      sendBinary: () => undefined,
    });
    await errReceived;
    expect(errJson.some((m) => m.type === "error" && m.error === "connection_refused")).toBe(true);
    expect(JSON.stringify(errJson)).not.toContain("10.99.88.77");
    errBridge.close();
  });

  it("derives vnc protocol and port 5900 for macOS guacd-rdp-vnc targets", async () => {
    const store = createConfigStore(tempCfg());
    const cfg = store.read();
    const macHost = {
      ...cfg.hosts.find((h) => h.role === "primary")!,
      os: "macos" as const,
      ip: "192.168.10.30",
      remote: {
        provider: "guacd-rdp-vnc" as const,
        enabled: true,
      },
    };
    let postedBody: Record<string, unknown> | null = null;
    const fakeWs = {
      readyState: 1,
      send: () => undefined,
      close: () => undefined,
      addEventListener: (type: string, cb: (ev: unknown) => void) => {
        if (type === "open") queueMicrotask(() => cb({}));
      },
      removeEventListener: () => undefined,
    };
    const adapter = createRdpVncProvider({
      sidecarUrl: "http://127.0.0.1:45123",
      gatewayToken: "test-gw-tok-0123456789",
      wsFactory: () => fakeWs,
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        if (init?.body && typeof init.body === "string") {
          postedBody = JSON.parse(init.body) as Record<string, unknown>;
        }
        return new Response(JSON.stringify({ ok: true, wsPath: "/internal/rdp/sessions/s1/signal" }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const res = await adapter.openSession({
      remoteSessionId: "s1",
      host: macHost,
      config: cfg,
      provider: "guacd-rdp-vnc",
      remoteConfig: macHost.remote,
      iceServers: [],
      onSignalMessage: () => undefined,
      onBinaryMessage: () => undefined,
    });
    expect(res.ok).toBe(true);
    expect(postedBody).toMatchObject({ protocol: "vnc", port: 5900, targetHost: "192.168.10.30" });
    if (res.ok) await res.handle.close("done");
  });

  it("rate-limits bad agent auth attempts (429), coalesces /status, and invalidates cache on POST /vcp", async () => {
    const statusCalls: string[][] = [];
    const mockDdc: DdcRunner = {
      run: async (args) => {
        statusCalls.push(args);
        if (args[0] === "status") return { ok: true, responsive: true, values: { "0x10": 75 } };
        return { ok: true };
      },
    };
    let callerIp = "10.0.0.44";
    const agent = createHardwareAgentApp({
      token: "test-agent-token-0123456789abcdef",
      ddc: mockDdc,
      getPeerIp: () => callerIp,
      platform: {
        ...makeMockKvm().controller,
        platform: "darwin",
        displayName: "macOS",
        detectKvmBinary: () => null,
        inspectUsbHub: async () => ({ connected: false, vidPid: "", devices: [] }),
        inspectUsbDevices: async () => [],
        readDisplayPowerState: async () => ({ asleep: false }),
        holdDisplayWake: () => () => undefined,
        runKvmStart: async () => ({ ok: true }),
        runKvmStop: async () => ({ ok: true }),
        runAudioStart: async () => ({ ok: true }),
        runAudioStop: async () => ({ ok: true }),
      } as never,
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
    });
    try {
      for (let i = 0; i < 19; i += 1) {
        const res = await agent.app.handle(
          new Request("http://127.0.0.1/status", { headers: { "X-Relay-Token": "wrong-token" } })
        );
        expect(res.status).toBe(401);
      }
      const limitedRes = await agent.app.handle(
        new Request("http://127.0.0.1/status", { headers: { "X-Relay-Token": "wrong-token" } })
      );
      expect(limitedRes.status).toBe(429);

      callerIp = "10.0.0.45";
      const [s1, s2] = await Promise.all([
        agent.app.handle(new Request("http://127.0.0.1/status", { headers: { "X-Relay-Token": agent.token } })),
        agent.app.handle(new Request("http://127.0.0.1/status", { headers: { "X-Relay-Token": agent.token } })),
      ]);
      expect(s1.status).toBe(200);
      expect(s2.status).toBe(200);
      expect(statusCalls.filter((c) => c[0] === "status").length).toBe(1);

      const vcpRes = await agent.app.handle(
        new Request("http://127.0.0.1/vcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Relay-Token": agent.token },
          body: JSON.stringify({ code: "0x10", value: 60 }),
        })
      );
      expect(vcpRes.status).toBe(200);
      await agent.app.handle(new Request("http://127.0.0.1/status", { headers: { "X-Relay-Token": agent.token } }));
      expect(statusCalls.filter((c) => c[0] === "status").length).toBe(2);
    } finally {
      agent.close();
    }
  });

  it("drains cleanly when agent-input queue evicts held keys under backpressure", async () => {
    const executed: string[][] = [];
    let releaseFirst!: () => void;
    const firstBarrier = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let resolveReleaseAll!: () => void;
    const releaseAllSeen = new Promise<void>((r) => {
      resolveReleaseAll = r;
    });
    let first = true;
    const ddc: DdcRunner = {
      run: async (args) => {
        if (first) {
          first = false;
          await firstBarrier;
        }
        executed.push(args);
        if (args[0] === "input" && args[1] === "release-all") resolveReleaseAll();
        return { ok: true };
      },
    };
    const inputCtrl = createAgentInputStreamController(ddc, { deadmanMs: 500 });
    const wsKey = {};
    inputCtrl.open(wsKey, () => undefined);
    const sends: Promise<void>[] = [];
    sends.push(inputCtrl.message(wsKey, makeKeyDownBinary(0x04, 1)));
    for (let i = 0; i < 70; i += 1) {
      void inputCtrl.message(wsKey, makeKeyDownBinary(0x05 + (i % 20), 1));
    }
    releaseFirst();
    await Promise.all(sends);
    inputCtrl.closeSocket(wsKey);
    await releaseAllSeen;
    expect(executed.at(-1)).toEqual(["input", "release-all"]);
    inputCtrl.shutdown();
  });

  it("enforces same-host and Vite :8190 origin matching in localhost and lan security tiers", () => {
    const dir = join(tmpdir(), `panedeck-cors-tier-${Date.now()}`);
    const auth = createAuthManager({ enabled: false, configDir: dir, stateDir: dir });
    try {
      const store = createConfigStore(join(dir, "config.json"));
      store.patch({ securityTier: "localhost", publicHost: "http://127.0.0.1:3190" });
      const sec = createSecurityPolicyHelpers({ auth, store, port: 3190, runtimeMode: "hub" });

      expect(sec.isAllowedOrigin("http://127.0.0.1:3190", "127.0.0.1:3190")).toBe(true);
      expect(sec.isAllowedOrigin("http://localhost:8190", "localhost:3190")).toBe(true);
      expect(sec.isAllowedOrigin("http://192.168.1.50:3190", "192.168.1.50:3190")).toBe(false);
      expect(sec.isAllowedOrigin("http://127.0.0.1:9999", "127.0.0.1:3190")).toBe(false);

      store.patch({ securityTier: "lan" });
      expect(sec.isAllowedOrigin("http://192.168.1.50:3190", "192.168.1.50:3190")).toBe(true);
      expect(sec.isAllowedOrigin("http://192.168.1.50:8190", "192.168.1.50:3190")).toBe(true);
      expect(sec.isAllowedOrigin("http://192.168.1.99:8190", "192.168.1.50:3190")).toBe(false);
    } finally {
      auth.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid PUT /api/config fields with 400, preserves empty URL clear, and matches hosts by role", async () => {
    const cfgPath = tempCfg();
    const app = createApp({
      ddc: { run: async () => ({ ok: true }) },
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
      authDisabled: true,
      configPath: cfgPath,
    });
    const badRes = await app.handle(
      new Request("http://127.0.0.1:3190/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:3190" },
        body: JSON.stringify({
          peerRelay: { enabled: true, windowsUrl: "http://127.0.0.1:3850" },
          primaryRelay: { enabled: true, url: "http://8.8.8.8:3850" },
          split: { windowsHost: "127.0.0.1" },
          audio: { windowsHost: "1.1.1.1" },
          hosts: [{ id: "h1", label: "Mac", ip: "127.0.0.1", wolMac: "02:00:00:00:00:00", peerUrl: "http://127.0.0.1:3850" }],
        }),
      })
    );
    expect(badRes.status).toBe(400);
    const badJson = (await badRes.json()) as { error: string; fields: string[] };
    expect(badJson.error).toBe("invalid_config_fields");
    expect(badJson.fields).toEqual([
      "peerRelay.windowsUrl",
      "primaryRelay.url",
      "split.windowsHost",
      "audio.windowsHost",
      "hosts[0].peerUrl",
      "hosts[0].ip",
      "hosts[0].wolMac",
    ]);

    const seedRes = await app.handle(
      new Request("http://127.0.0.1:3190/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:3190" },
        body: JSON.stringify({
          peerRelay: { enabled: false, windowsUrl: "http://192.168.10.20:3850" },
          primaryRelay: { enabled: false, url: "http://192.168.10.30:3850" },
        }),
      })
    );
    expect(seedRes.status).toBe(200);

    const clearRes = await app.handle(
      new Request("http://127.0.0.1:3190/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:3190" },
        body: JSON.stringify({
          peerRelay: { enabled: false, windowsUrl: "" },
          primaryRelay: { enabled: false, url: "" },
        }),
      })
    );
    expect(clearRes.status).toBe(200);
    const cleared = (await clearRes.json()) as { config: { peerRelay: { windowsUrl: string }; primaryRelay: { url: string } } };
    expect(cleared.config.peerRelay.windowsUrl).toBe("");
    expect(cleared.config.primaryRelay.url).toBe("");

    const store = createConfigStore(tempCfg());
    const baseCfg = store.read();
    const customHosts = sanitizeHosts(
      [
        { id: "workstation-a", label: "Primary Mac", os: "macos", role: "primary", inputVcp: 0x0f },
        { id: "gaming-rig", label: "Gaming PC", os: "windows", role: "peer", inputVcp: 0x10 },
      ],
      baseCfg.hosts
    );
    const synced = syncHostsAndModes(
      {
        peerRelay: { enabled: true, windowsUrl: "http://192.168.10.55:3850", token: "" },
        primaryRelay: { enabled: true, url: "http://192.168.10.66:3850", token: "" },
      },
      { ...baseCfg, hosts: customHosts },
      { enabled: true, windowsUrl: "http://192.168.10.55:3850", token: "" },
      { enabled: true, url: "http://192.168.10.66:3850", token: "" },
      defaultSplitConfig(),
      { vidPid: "" }
    );
    expect(synced.nextHosts.find((h) => h.id === "workstation-a")?.peerUrl).toBe("http://192.168.10.66:3850");
    expect(synced.nextHosts.find((h) => h.id === "gaming-rig")?.peerUrl).toBe("http://192.168.10.55:3850");

    const synth = synthesizeHostsFromLegacy({
      mac: { ...baseCfg.modes.mac, label: "Mac mini" },
      windows: baseCfg.modes.windows,
      peerRelay: { enabled: true, windowsUrl: "http://192.168.10.55:3850", token: "" },
      primaryRelay: { enabled: true, url: "http://192.168.10.66:3850", token: "" },
      usbHubBinding: { vidPid: "" },
    });
    expect(synth[0]?.peerUrl).toBe("http://192.168.10.66:3850");
  });
});
