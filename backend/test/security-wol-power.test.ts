import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHardwareAgentApp } from "../src/agent";
import { createApp } from "../src/app";
import { createAuthManager } from "../src/auth";
import {
  createConfigStore,
  normalizeAllowedWolRelayUrl,
  sanitizeBroadcastIp,
  sanitizeMacAddress,
} from "../src/config";
import { normalizeAllowedHostRelayUrl } from "../src/config-sanitize-hosts";
import type { DdcRunner } from "../src/ddc";
import { buildOsPowerCommand, parseNetworkSetupHardwarePorts, preflightOsPowerCommand } from "../src/hosts/network-probes";
import { createHostPowerManager } from "../src/hosts/power-manager";
import { resolveHostRelayEndpoint } from "../src/hosts/relay-client";
import { normalizeRelayTransportError } from "../src/hosts/relay-error-normalize";
import { SystemLogger } from "../src/logger";
import { REMOTE_FRAME } from "../src/remote";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

function cookieJarFromSetCookies(setCookies: string[]): string {
  return setCookies
    .filter((c) => !c.includes("Max-Age=0"))
    .map((c) => c.split(";")[0]!)
    .join("; ");
}

async function waitWithin<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  const signal = AbortSignal.timeout(ms);
  return await Promise.race([
    p,
    new Promise<never>((_, reject) => {
      signal.addEventListener(
        "abort",
        () => reject(new Error(`timed_out_waiting_for_${label}_after_${ms}ms`)),
        { once: true }
      );
    }),
  ]);
}

function seedHosts(cfgPath: string, securityTier: "lan" | "tunnel" = "lan") {
  const store = createConfigStore(cfgPath);
  store.patch({
    securityTier,
    publicHost: securityTier === "tunnel" ? "https://deck.example.test" : "http://127.0.0.1",
    peerRelay: { enabled: true, windowsUrl: "http://192.168.8.200:3850", token: "win-relay-token-0123456789abcdef" },
    hosts: [
      {
        id: "primary",
        label: "Mac Studio",
        os: "macos",
        role: "primary",
        inputVcp: 15,
        ip: "192.168.8.20",
        wolMac: "AA:BB:CC:DD:EE:01",
        broadcastIp: "192.168.8.255",
        powerCapabilities: ["wol", "lock", "sleep", "reboot", "shutdown"],
        remote: { enabled: true, provider: "sunshine-webrtc", port: 47984 },
      },
      {
        id: "peer",
        label: "Windows Rig",
        os: "windows",
        role: "peer",
        inputVcp: 17,
        ip: "192.168.8.200",
        peerUrl: "http://192.168.8.200:3850",
        wolMac: "AA:BB:CC:DD:EE:02",
        broadcastIp: "192.168.8.255",
        powerCapabilities: ["wol", "lock", "sleep", "reboot", "shutdown"],
        remote: { enabled: true, provider: "apollo-webrtc", port: 47984 },
      },
    ],
  });
  return store;
}

describe("WoL, Multi-Host Power Security, Wake-and-Wait FSM & Agent Hardening", () => {
  it("sanitizes MAC and broadcast IP strictly (rejecting zero/broadcast/multicast MAC & non-RFC1918 broadcasts)", () => {
    expect(sanitizeMacAddress("aa-bb-cc-dd-ee-02")).toBe("AA:BB:CC:DD:EE:02");
    expect(sanitizeMacAddress("00:00:00:00:00:00")).toBe("");
    expect(sanitizeMacAddress("02:00:00:00:00:00")).toBe("");
    expect(sanitizeMacAddress("FF:FF:FF:FF:FF:FF")).toBe("");
    expect(sanitizeMacAddress("01:00:5E:00:00:01")).toBe(""); // multicast LSB=1
    expect(sanitizeMacAddress("33:33:00:00:00:01")).toBe(""); // IPv6 multicast LSB=1
    expect(sanitizeMacAddress("not-a-mac")).toBe("");

    const parsedPorts = parseNetworkSetupHardwarePorts([
      "Hardware Port: Ethernet",
      "Device: en0",
      "Ethernet Address: 1c:f6:4c:3f:6c:c4",
      "",
      "Hardware Port: Thunderbolt Bridge",
      "Device: bridge0",
      "Ethernet Address: 02:00:00:00:00:00",
    ].join("\n"));
    expect(parsedPorts.get("en0")).toBe("1C:F6:4C:3F:6C:C4");
    expect(parsedPorts.has("bridge0")).toBe(false);

    expect(
      normalizeRelayTransportError(
        new Error('Unable to connect. Is the computer able to access the url? Was there a typo in the url or port?'),
        "peer_unreachable"
      )
    ).toBe("peer_unreachable");
    expect(normalizeRelayTransportError(new Error("EHOSTUNREACH: Unable to connect"), "peer_unreachable")).toBe(
      "host_unreachable"
    );
    expect(normalizeRelayTransportError(new DOMException("The operation timed out", "TimeoutError"), "peer_unreachable")).toBe(
      "relay_timeout"
    );

    expect(sanitizeBroadcastIp("255.255.255.255")).toBe("255.255.255.255");
    expect(sanitizeBroadcastIp("192.168.8.255")).toBe("192.168.8.255");
    expect(sanitizeBroadcastIp("10.0.0.255")).toBe("10.0.0.255");
    expect(sanitizeBroadcastIp("172.16.0.255")).toBe("172.16.0.255");
    expect(sanitizeBroadcastIp("100.64.0.255")).toBe(""); // RFC6598 disallowed for L2 WoL
    expect(sanitizeBroadcastIp("127.0.0.1")).toBe("");
    expect(sanitizeBroadcastIp("169.254.169.254")).toBe("");
    expect(sanitizeBroadcastIp("224.0.0.1")).toBe("");
    expect(sanitizeBroadcastIp("8.8.8.8")).toBe("");
    expect(sanitizeBroadcastIp("192.168.8.255:9")).toBe("");
    expect(sanitizeBroadcastIp("router.local")).toBe("");
  });

  it("enforces Step-Up on PUT /api/config hosts[]/remote mutations and POST /api/hosts/:id/power matrix", async () => {
    const cfgPath = tempCfg();
    const rootTmp = join(tmpdir(), `panedeck-power-sec-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const store = seedHosts(cfgPath, "tunnel");

    const auth = createAuthManager({
      enabled: true,
      configDir: join(rootTmp, "config"),
      stateDir: join(rootTmp, "state"),
      publicOrigin: "https://deck.example.test",
      trustedProxies: ["127.0.0.1"],
    });

    const dispatchedPower: Array<{ url: string; action: string }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/power")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { action: string };
        dispatchedPower.push({ url, action: body.action });
        return new Response(JSON.stringify({ ok: true, action: body.action, scheduled: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const app = createApp({
      ddc: { run: async () => ({ ok: true }) },
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
      auth,
      fetchImpl: mockFetch,
      getPeerIp: () => "127.0.0.1",
      configPath: cfgPath,
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({ hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] }),
    });

    try {
      const unstepped = auth.issueSession({
        authMethod: "pair",
        clientIp: "198.51.100.20",
        userAgent: "Mobile",
        secure: true,
        grantInitialStepUp: false,
      });
      const stepped = auth.issueSession({
        authMethod: "passkey",
        clientIp: "198.51.100.20",
        userAgent: "Mobile",
        secure: true,
        grantInitialStepUp: true,
      });

      const mkHeaders = (sess: typeof unstepped) => ({
        host: "deck.example.test",
        origin: "https://deck.example.test",
        "sec-fetch-site": "same-origin",
        "x-forwarded-proto": "https",
        "content-type": "application/json",
        cookie: cookieJarFromSetCookies(sess.setCookies),
        "x-panedeck-csrf": sess.csrfToken,
      });

      // 1. PUT /api/config mutating hosts[] requires Step-Up
      const curHosts = store.read().hosts;
      const cfgNoStep = await app.handle(
        new Request("https://deck.example.test/api/config", {
          method: "PUT",
          headers: mkHeaders(unstepped),
          body: JSON.stringify({
            hosts: curHosts.map((h) => (h.id === "peer" ? { ...h, wolMac: "AA:BB:CC:DD:EE:99" } : h)),
          }),
        })
      );
      expect(cfgNoStep.status).toBe(403);
      expect(((await cfgNoStep.json()) as { code?: string; reason?: string }).code).toBe("STEP_UP_REQUIRED");

      // Stepped-Up PUT /api/config succeeds and audits config_hosts_update
      const cfgStepped = await app.handle(
        new Request("https://deck.example.test/api/config", {
          method: "PUT",
          headers: mkHeaders(stepped),
          body: JSON.stringify({
            hosts: curHosts.map((h) => (h.id === "peer" ? { ...h, wolMac: "AA:BB:CC:DD:EE:99" } : h)),
          }),
        })
      );
      expect(cfgStepped.status).toBe(200);
      expect(auth.audit.recent(20).some((e) => e.kind === "config_hosts_update" && e.ok)).toBe(true);

      // 2. Power matrix in securityTier === "tunnel":
      // - lock: NO Step-Up required -> 200
      const lockRes = await app.handle(
        new Request("https://deck.example.test/api/hosts/peer/power", {
          method: "POST",
          headers: mkHeaders(unstepped),
          body: JSON.stringify({ action: "lock" }),
        })
      );
      expect(lockRes.status).toBe(200);

      // - sleep in tunnel: Step-Up required -> 403
      const sleepNoStep = await app.handle(
        new Request("https://deck.example.test/api/hosts/peer/power", {
          method: "POST",
          headers: mkHeaders(unstepped),
          body: JSON.stringify({ action: "sleep" }),
        })
      );
      expect(sleepNoStep.status).toBe(403);
      expect(((await sleepNoStep.json()) as { code?: string; reason?: string }).reason).toBe("power_sleep");

      // - reboot/shutdown without Step-Up -> 403
      for (const action of ["reboot", "shutdown"] as const) {
        const r = await app.handle(
          new Request("https://deck.example.test/api/hosts/peer/power", {
            method: "POST",
            headers: mkHeaders(unstepped),
            body: JSON.stringify({ action, confirm: true }),
          })
        );
        expect(r.status).toBe(403);
        const body = (await r.json()) as { code?: string; reason?: string; targetLabel?: string };
        expect(body.code).toBe("STEP_UP_REQUIRED");
        expect(body.reason).toBe(`power_${action}`);
        expect(body.targetLabel).toBe("Windows Rig");
      }

      // - reboot/shutdown WITH Step-Up but WITHOUT confirm: true -> 400 confirm_required
      const noConfirm = await app.handle(
        new Request("https://deck.example.test/api/hosts/peer/power", {
          method: "POST",
          headers: mkHeaders(stepped),
          body: JSON.stringify({ action: "shutdown" }),
        })
      );
      expect(noConfirm.status).toBe(400);
      expect(((await noConfirm.json()) as { error?: string }).error).toBe("confirm_required");

      // - shutdown WITH Step-Up + confirm: true -> 200 & audited
      const okShutdown = await app.handle(
        new Request("https://deck.example.test/api/hosts/peer/power", {
          method: "POST",
          headers: mkHeaders(stepped),
          body: JSON.stringify({ action: "shutdown", confirm: true, delaySec: 2 }),
        })
      );
      expect(okShutdown.status).toBe(200);
      expect(dispatchedPower.some((p) => p.action === "shutdown")).toBe(true);
      expect(auth.audit.recent(20).some((e) => e.kind === "host_power_shutdown" && e.ok)).toBe(true);

      // - sleep in securityTier === "lan" works WITHOUT Step-Up
      store.patch({ securityTier: "lan", publicHost: "http://127.0.0.1" });
      const unsteppedLan = auth.issueSession({
        authMethod: "pair",
        clientIp: "192.168.8.50",
        userAgent: "LanPhone",
        secure: false,
        grantInitialStepUp: false,
      });
      const sleepLan = await app.handle(
        new Request("http://127.0.0.1/api/hosts/peer/power", {
          method: "POST",
          headers: {
            host: "127.0.0.1",
            origin: "http://127.0.0.1",
            "content-type": "application/json",
            cookie: cookieJarFromSetCookies(unsteppedLan.setCookies),
            "x-panedeck-csrf": unsteppedLan.csrfToken,
          },
          body: JSON.stringify({ action: "sleep" }),
        })
      );
      expect(sleepLan.status).toBe(200);

      // - Raw MAC in POST /api/hosts/:id/wake body MUST be rejected (400 raw_mac_not_allowed)
      const rawMacWake = await app.handle(
        new Request("http://127.0.0.1/api/hosts/peer/wake", {
          method: "POST",
          headers: {
            host: "127.0.0.1",
            origin: "http://127.0.0.1",
            "content-type": "application/json",
            cookie: cookieJarFromSetCookies(unsteppedLan.setCookies),
            "x-panedeck-csrf": unsteppedLan.csrfToken,
          },
          body: JSON.stringify({ mac: "DE:AD:BE:EF:00:01" }),
        })
      );
      expect(rawMacWake.status).toBe(400);
      expect(((await rawMacWake.json()) as { error?: string }).error).toBe("raw_mac_not_allowed");

      // - Per-host power rate limiting (shutdown limit: 2/5m -> 3rd gets 429)
      const steppedLan = auth.issueSession({
        authMethod: "passkey",
        clientIp: "192.168.8.50",
        userAgent: "LanPhoneStepped",
        secure: false,
        grantInitialStepUp: true,
      });
      const okShutdown2 = await app.handle(
        new Request("http://127.0.0.1/api/hosts/peer/power", {
          method: "POST",
          headers: {
            host: "127.0.0.1",
            origin: "http://127.0.0.1",
            "content-type": "application/json",
            cookie: cookieJarFromSetCookies(steppedLan.setCookies),
            "x-panedeck-csrf": steppedLan.csrfToken,
          },
          body: JSON.stringify({ action: "shutdown", confirm: true }),
        })
      );
      expect(okShutdown2.status).toBe(200);
      const rlShutdown3 = await app.handle(
        new Request("http://127.0.0.1/api/hosts/peer/power", {
          method: "POST",
          headers: {
            host: "127.0.0.1",
            origin: "http://127.0.0.1",
            "content-type": "application/json",
            cookie: cookieJarFromSetCookies(steppedLan.setCookies),
            "x-panedeck-csrf": steppedLan.csrfToken,
          },
          body: JSON.stringify({ action: "shutdown", confirm: true }),
        })
      );
      expect(rlShutdown3.status).toBe(429);
    } finally {
      rmSync(cfgPath, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it("executes Wake-and-Wait FSM (sending_magic -> probing_network -> ECONNREFUSED -> agent_ready -> remote_ready), single-flight dedup, cancel, rate limit & recovery hints", async () => {
    const cfgPath = tempCfg();
    const store = seedHosts(cfgPath, "lan");
    let fakeNow = 1_700_100_000_000;
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    let wolCalls = 0;
    let pollRound = 0;
    let resolveFirstWakeEntered!: () => void;
    const firstWakeEntered = new Promise<void>((res) => {
      resolveFirstWakeEntered = res;
    });
    let releaseFirstWake!: () => void;
    const firstWakeHold = new Promise<void>((res) => {
      releaseFirstWake = res;
    });
    let heldOnce = false;

    const pm = createHostPowerManager({
      getConfig: () => store.read(),
      emitEvent: (type, payload) => events.push({ type, payload }),
      logger: new SystemLogger({ filePath: "" }),
      runtimeMode: "hub",
      isContainerIsolated: () => false,
      now: () => fakeNow,
      sleepMs: async (ms) => {
        fakeNow += ms;
        if (ms >= 1000) pollRound++;
        if (!heldOnce) {
          heldOnce = true;
          resolveFirstWakeEntered();
          await firstWakeHold;
        }
      },
      sendUdpWol: async (_mac, targets) => {
        wolCalls++;
        return { ok: true, targets: targets.length ? targets : ["255.255.255.255"] };
      },
      probeTcp: async (_host, port) => {
        if (pollRound === 0) return "timeout";
        if (pollRound === 1) return "refused"; // ECONNREFUSED => stackAlive
        if (pollRound === 2) return port === 3850 ? "open" : "refused";
        return port === 3850 || port === 47984 ? "open" : "refused";
      },
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "http://127.0.0.1:3860/health") {
          return new Response(JSON.stringify({ ok: true, ready: true }), { status: 200 });
        }
        if (url.endsWith("/remote/health")) {
          if (pollRound < 2) throw new Error("ECONNREFUSED");
          return new Response(
            JSON.stringify({
              ok: true,
              capabilities: ["vcp", "power"],
              remoteReady: pollRound >= 3,
              lockScreenActive: true,
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ ok: false }), { status: 503 });
      }) as typeof fetch,
      getGatewayHealthUrl: () => "http://127.0.0.1:3860",
      getGatewayToken: () => "test-gw-token-0123456789abcdef",
    });

    try {
      // Concurrent wakes join the same single-flight wakeId via deterministic barrier
      const w1Promise = pm.wakeHost("peer", { wait: true, awaitRemote: true, clientIp: "192.168.8.50" });
      await waitWithin(firstWakeEntered, 1500, "first_wake_entered");
      const w2Promise = pm.wakeHost("peer", { wait: true, awaitRemote: true, clientIp: "192.168.8.50" });
      releaseFirstWake();
      const [w1, w2] = await Promise.all([w1Promise, w2Promise]);

      expect(w1.ok).toBe(true);
      expect(w2.ok).toBe(true);
      expect(w1.wakeId).toBe(w2.wakeId);
      expect(w2.joinedExisting).toBe(true);
      expect(wolCalls).toBe(1);
      expect(w1.status.wakeStage).toBe("remote_ready");
      expect(w1.status.networkReachable).toBe(true);
      expect(w1.status.agentReachable).toBe(true);
      expect(w1.status.remoteReady).toBe(true);

      const stages = events
        .filter((e) => e.type === "host_wake_progress")
        .map((e) => String(e.payload.stage));
      expect(stages).toContain("sending_magic");
      expect(stages).toContain("probing_network");
      expect(stages).toContain("agent_ready");
      expect(stages).toContain("remote_ready");

      // Cancel in-flight wake cleanly via deterministic cancellable gate
      pollRound = 0;
      const cancelWaitResolvers: Array<() => void> = [];
      const pmCancel = createHostPowerManager({
        getConfig: () => store.read(),
        emitEvent: () => undefined,
        logger: new SystemLogger({ filePath: "" }),
        runtimeMode: "hub",
        isContainerIsolated: () => false,
        sleepMs: () =>
          new Promise<void>((res) => {
            cancelWaitResolvers.push(res);
          }),
        sendUdpWol: async () => ({ ok: true, targets: ["192.168.8.255"] }),
        probeTcp: async () => "timeout",
        fetchImpl: (async () => {
          throw new Error("EHOSTUNREACH");
        }) as unknown as typeof fetch,
        getGatewayHealthUrl: () => null,
      });
      const started = await pmCancel.wakeHost("peer", { wait: false, clientIp: "192.168.8.51" });
      expect(started.ok).toBe(true);
      expect(pmCancel.cancelWake("peer")).toEqual({ ok: true, cancelled: true });
      pmCancel.shutdown();
      for (const resolveWait of cancelWaitResolvers) resolveWait();

      // Timeout recovery hints (macOS offline -> macos_shutdown_not_wakeable)
      let macClock = 1_700_200_000_000;
      const pmTimeout = createHostPowerManager({
        getConfig: () => store.read(),
        emitEvent: () => undefined,
        logger: new SystemLogger({ filePath: "" }),
        runtimeMode: "hub",
        isContainerIsolated: () => false,
        now: () => macClock,
        sleepMs: async (ms) => {
          macClock += ms;
        },
        sendUdpWol: async () => ({ ok: true, targets: ["192.168.8.255"] }),
        probeTcp: async () => "timeout",
        fetchImpl: (async () => {
          throw new Error("ETIMEDOUT");
        }) as unknown as typeof fetch,
        getGatewayHealthUrl: () => null,
      });
      const macFail = await pmTimeout.wakeHost("primary", { wait: true, timeoutMs: 15_000, clientIp: "192.168.8.52" });
      expect(macFail.ok).toBe(false);
      expect(macFail.error).toBe("network_timeout");
      expect(macFail.status.wakeRecoveryHint).toBe("macos_shutdown_not_wakeable");

      // Rate limit (>6 wakes per host in 5m -> 429)
      for (let i = 0; i < 5; i++) {
        await pmTimeout.wakeHost("primary", { wait: true, timeoutMs: 15_000, clientIp: "192.168.8.52" });
      }
      const rl7 = await pmTimeout.wakeHost("primary", { wait: false, clientIp: "192.168.8.52" });
      expect(rl7.ok).toBe(false);
      expect(rl7.rateLimited).toBe(true);
      pmTimeout.shutdown();
    } finally {
      pm.shutdown();
      rmSync(cfgPath, { force: true });
    }
  });

  it("hardens agent.ts: minimal unauth /health vs X-Relay-Token /remote/health, --allow-power, --allow-input binary protocol & deadman", async () => {
    const token = "agent-hardened-token-0123456789abcdef";
    const ddcCalls: string[][] = [];
    const powerCalls: string[][] = [];
    const ddcWaiters: Array<{ pred: (args: string[]) => boolean; resolve: () => void }> = [];
    const waitForDdc = (pred: (args: string[]) => boolean, label: string) => {
      if (ddcCalls.some(pred)) return Promise.resolve();
      return waitWithin(
        new Promise<void>((resolve) => {
          ddcWaiters.push({ pred, resolve });
        }),
        2000,
        label
      );
    };
    const mockDdc: DdcRunner = {
      async run(args) {
        ddcCalls.push(args);
        for (let i = ddcWaiters.length - 1; i >= 0; i--) {
          const w = ddcWaiters[i]!;
          if (w.pred(args)) {
            ddcWaiters.splice(i, 1);
            w.resolve();
          }
        }
        return { ok: true };
      },
    };

    // 1. Default opt-out agent (allowPower=false, allowInput=false)
    const lockedAgent = createHardwareAgentApp({
      token,
      ddc: mockDdc,
      allowPower: false,
      allowInput: false,
      getPeerIp: () => "192.168.8.10",
    });

    // Unauthenticated GET /health MUST stay minimal (NO lockScreenActive, NO macAddresses, NO remoteReady)
    const healthRes = await lockedAgent.app.handle(new Request("http://192.168.8.20:3850/health"));
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as Record<string, unknown>;
    expect(healthJson.ok).toBe(true);
    expect(healthJson.lockScreenActive).toBeUndefined();
    expect(healthJson.macAddresses).toBeUndefined();
    expect(healthJson.remoteReady).toBeUndefined();
    expect(healthJson.powerCapabilities).toBeUndefined();

    // GET /remote/health requires X-Relay-Token
    const remoteHealthUnauth = await lockedAgent.app.handle(new Request("http://192.168.8.20:3850/remote/health"));
    expect(remoteHealthUnauth.status).toBe(401);

    const remoteHealthAuth = await lockedAgent.app.handle(
      new Request("http://192.168.8.20:3850/remote/health", {
        headers: { "x-relay-token": token },
      })
    );
    expect(remoteHealthAuth.status).toBe(200);
    const rhJson = (await remoteHealthAuth.json()) as Record<string, unknown>;
    expect(Array.isArray(rhJson.macAddresses)).toBe(true);
    expect(Array.isArray(rhJson.powerCapabilities)).toBe(true);
    expect(typeof rhJson.remoteReady).toBe("boolean");

    // POST /power disabled by default -> 403 power_disabled
    const powerDenied = await lockedAgent.app.handle(
      new Request("http://192.168.8.20:3850/power", {
        method: "POST",
        headers: { "content-type": "application/json", "x-relay-token": token },
        body: JSON.stringify({ action: "lock" }),
      })
    );
    expect(powerDenied.status).toBe(403);
    expect(((await powerDenied.json()) as { error?: string }).error).toBe("power_disabled");

    // POST /wol rejects multicast MAC and non-RFC1918 broadcast
    const badWolMac = await lockedAgent.app.handle(
      new Request("http://192.168.8.20:3850/wol", {
        method: "POST",
        headers: { "content-type": "application/json", "x-relay-token": token },
        body: JSON.stringify({ mac: "01:00:5E:00:00:01" }),
      })
    );
    expect(badWolMac.status).toBe(400);

    const badWolBcast = await lockedAgent.app.handle(
      new Request("http://192.168.8.20:3850/wol", {
        method: "POST",
        headers: { "content-type": "application/json", "x-relay-token": token },
        body: JSON.stringify({ mac: "AA:BB:CC:DD:EE:02", broadcast: "8.8.8.8" }),
      })
    );
    expect(badWolBcast.status).toBe(400);

    // WS /input/stream disabled by default -> 403 input_disabled on WebSocket upgrade
    lockedAgent.app.listen({ hostname: "127.0.0.1", port: 0 });
    try {
      const lockedPort = lockedAgent.app.server!.port;
      const inputDenied = await fetch(`http://127.0.0.1:${lockedPort}/input/stream`, {
        headers: {
          "x-relay-token": token,
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      });
      expect(inputDenied.status).toBe(403);
      expect(((await inputDenied.json()) as { error?: string }).error).toBe("input_disabled");
    } finally {
      lockedAgent.close();
      await lockedAgent.app.stop();
    }

    // 2. Opt-in agent (allowPower=true, allowInput=true) verifying wire protocol + HID/UTF-8 bounds + preemption + release-all
    let resolvePowerExec!: () => void;
    const powerExecuted = new Promise<void>((resolve) => {
      resolvePowerExec = resolve;
    });
    const openAgent = createHardwareAgentApp({
      token,
      ddc: mockDdc,
      allowPower: true,
      allowInput: true,
      // Pin a non-Linux platform so WS /input/stream and powerExec stay deterministic across macOS & Linux runners.
      // macOS native lock-screen and Linux 501 suppression are tested in wave-hw-agent-fixes.test.ts.
      osPlatform: "win32",
      powerExec: (cmd) => {
        powerCalls.push(cmd);
        resolvePowerExec();
      },
      getPeerIp: () => "127.0.0.1",
    });

    openAgent.app.listen({ hostname: "127.0.0.1", port: 0 });
    const port = openAgent.app.server!.port;
    const baseHttp = `http://127.0.0.1:${port}`;
    const baseWs = `ws://127.0.0.1:${port}`;

    try {
      const powerOk = await fetch(`${baseHttp}/power`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-relay-token": token },
        body: JSON.stringify({ action: "lock", delaySec: 0 }),
      });
      expect(powerOk.status).toBe(200);
      await waitWithin(powerExecuted, 1500, "power_exec");
      expect(powerCalls.length).toBe(1);

      // Connect WS /input/stream and verify exact little-endian protocol offsets (#9)
      const ws1 = new WebSocket(`${baseWs}/input/stream`, {
        headers: { "X-Relay-Token": token },
      } as unknown as string[]);
      let ws1Closed = false;
      let resolveWs1Closed!: () => void;
      const ws1ClosedPromise = new Promise<void>((resolve) => {
        resolveWs1Closed = resolve;
      });
      await waitWithin(
        new Promise<void>((resolve, reject) => {
          ws1.onopen = () => resolve();
          ws1.onerror = (e) => reject(e);
          ws1.onclose = () => {
            ws1Closed = true;
            resolveWs1Closed();
          };
        }),
        2000,
        "ws1_open"
      );

      // 0x01 mouse_rel (9B): [0x01][seq=42][dx=12][dy=-8][flags=0]
      const mouseRel = new ArrayBuffer(9);
      const dvRel = new DataView(mouseRel);
      dvRel.setUint8(0, REMOTE_FRAME.MOUSE_REL);
      dvRel.setUint16(1, 42, true);
      dvRel.setInt16(3, 12, true);
      dvRel.setInt16(5, -8, true);
      dvRel.setUint16(7, 0, true);
      ws1.send(mouseRel);

      // 0x11 key (7B): [0x11][hid=0x04][down=1][repeat=0][mods=0x02]
      const keyOk = new ArrayBuffer(7);
      const dvKey = new DataView(keyOk);
      dvKey.setUint8(0, REMOTE_FRAME.KEY);
      dvKey.setUint16(1, 0x04, true);
      dvKey.setUint8(3, 1);
      dvKey.setUint8(4, 0);
      dvKey.setUint16(5, 0x02, true);
      ws1.send(keyOk);

      // Out-of-range HID (0x0200 > 0xE7) MUST be dropped
      const keyBad = new ArrayBuffer(7);
      const dvKeyBad = new DataView(keyBad);
      dvKeyBad.setUint8(0, REMOTE_FRAME.KEY);
      dvKeyBad.setUint16(1, 0x0200, true);
      dvKeyBad.setUint8(3, 1);
      ws1.send(keyBad);

      // 0x12 text_utf8 with forbidden NUL control char MUST be dropped
      const badText = new Uint8Array([REMOTE_FRAME.TEXT_UTF8, 3, 0, 0x61, 0x00, 0x62]);
      ws1.send(badText);

      // Valid 0x12 text_utf8 ("Hi") MUST be accepted (acts as ordered frame barrier)
      const okText = new Uint8Array([REMOTE_FRAME.TEXT_UTF8, 2, 0, 0x48, 0x69]);
      const hiReceived = waitForDdc((a) => a[1] === "text-utf8" && a[2] === "Hi", "ddc_text_utf8_hi");
      ws1.send(okText);

      await hiReceived;
      expect(ddcCalls).toContainEqual(["input", "mouse-rel", "12", "-8"]);
      expect(ddcCalls).toContainEqual(["input", "key", "4", "2", "1"]);
      expect(ddcCalls.some((c) => c[1] === "key" && c[2] === "512")).toBe(false);
      expect(ddcCalls).toContainEqual(["input", "text-utf8", "Hi"]);
      expect(ddcCalls.some((c) => c[1] === "text-utf8" && c[2]?.includes("\0"))).toBe(false);

      // Second /input/stream preempts ws1 and fires release-all
      const releaseAllSeen = waitForDdc((a) => a[1] === "release-all", "ddc_release_all");
      const ws2 = new WebSocket(`${baseWs}/input/stream`, {
        headers: { "X-Relay-Token": token },
      } as unknown as string[]);
      let resolveWs2Closed!: () => void;
      const ws2ClosedPromise = new Promise<void>((resolve) => {
        resolveWs2Closed = resolve;
      });
      await waitWithin(
        new Promise<void>((resolve, reject) => {
          ws2.onopen = () => resolve();
          ws2.onerror = (e) => reject(e);
          ws2.onclose = () => resolveWs2Closed();
        }),
        2000,
        "ws2_open"
      );
      await Promise.all([waitWithin(ws1ClosedPromise, 2000, "ws1_preempted"), releaseAllSeen]);
      expect(ws1Closed).toBe(true);
      expect(ddcCalls).toContainEqual(["input", "release-all"]);
      ws2.close();
      await waitWithin(ws2ClosedPromise, 2000, "ws2_closed");
    } finally {
      openAgent.close();
      await openAgent.app.stop();
    }
  });

  it("hardens WoL FSM, gateway fail-closed readiness, OS power commands, relay SSRF/tokens, and detect-mac override Step-Up", async () => {
    const cfgPath = tempCfg();
    const store = seedHosts(cfgPath, "lan");
    try {
      // 1. Fail-closed checkGatewayHealth: unset gatewayUrl => remoteReady MUST be false
      const gwHeadersSeen: Array<string | null> = [];
      const pmNoGw = createHostPowerManager({
        getConfig: () => store.read(),
        emitEvent: () => undefined,
        logger: new SystemLogger({ filePath: "" }),
        runtimeMode: "hub",
        probeTcp: async () => "open",
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith("/remote/health")) {
            return new Response(JSON.stringify({ ok: true, remoteReady: true, capabilities: ["vcp", "power"] }), { status: 200 });
          }
          if (url.endsWith("/health")) {
            const h = new Headers(init?.headers);
            gwHeadersSeen.push(h.get("x-gateway-token"));
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: false }), { status: 503 });
        }) as typeof fetch,
        getGatewayHealthUrl: () => null,
      });
      const stNoGw = await pmNoGw.getHostStatus("peer", { bypassCache: true });
      expect(stNoGw?.agentReachable).toBe(true);
      expect(stNoGw?.remoteReady).toBe(false);
      pmNoGw.shutdown();

      // With loopback gateway configured, X-Gateway-Token is sent and remoteReady becomes true
      const pmWithGw = createHostPowerManager({
        getConfig: () => store.read(),
        emitEvent: () => undefined,
        logger: new SystemLogger({ filePath: "" }),
        runtimeMode: "hub",
        probeTcp: async () => "open",
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith("/remote/health")) {
            return new Response(JSON.stringify({ ok: true, remoteReady: true }), { status: 200 });
          }
          if (url === "http://127.0.0.1:3860/health") {
            const h = new Headers(init?.headers);
            gwHeadersSeen.push(h.get("x-gateway-token"));
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: false }), { status: 503 });
        }) as typeof fetch,
        getGatewayHealthUrl: () => "http://127.0.0.1:3860",
        getGatewayToken: () => "gw-secret-token-abcdef0123456789",
      });
      const stWithGw = await pmWithGw.getHostStatus("peer", { bypassCache: true });
      expect(stWithGw?.remoteReady).toBe(true);
      expect(gwHeadersSeen).toContain("gw-secret-token-abcdef0123456789");
      pmWithGw.shutdown();

      // 2. Concurrent wakeHost while dispatchWolChain is still pending MUST dedup (1 WoL burst, same wakeId)
      let wolCalls = 0;
      let releaseWol!: () => void;
      const wolGate = new Promise<void>((res) => {
        releaseWol = res;
      });
      let raceNow = 1_700_300_000_000;
      const pmRace = createHostPowerManager({
        getConfig: () => store.read(),
        emitEvent: () => undefined,
        logger: new SystemLogger({ filePath: "" }),
        runtimeMode: "hub",
        isContainerIsolated: () => false,
        now: () => raceNow,
        sleepMs: async (ms) => {
          raceNow += ms;
        },
        sendUdpWol: async () => {
          wolCalls++;
          await wolGate;
          return { ok: true, targets: ["192.168.8.255"] };
        },
        probeTcp: async () => "open",
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith("/remote/health")) {
            return new Response(JSON.stringify({ ok: true, remoteReady: true }), { status: 200 });
          }
          if (url === "http://127.0.0.1:3860/health") {
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: false }), { status: 503 });
        }) as typeof fetch,
        getGatewayHealthUrl: () => "http://127.0.0.1:3860",
        getGatewayToken: () => "gw-tok",
      });
      const p1 = pmRace.wakeHost("peer", { wait: true, awaitRemote: true, clientIp: "192.168.8.60" });
      const p2 = pmRace.wakeHost("peer", { wait: true, awaitRemote: true, clientIp: "192.168.8.60" });
      releaseWol();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(wolCalls).toBe(1);
      expect(r1.wakeId).toBe(r2.wakeId);
      expect(r2.joinedExisting).toBe(true);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      pmRace.shutdown();

      // 3. False-success fix: networkSeen (powerState:"online") + agent_timeout MUST return ok:false
      let toNow = 1_700_400_000_000;
      const progressEvents: Array<{ stage: string; prevStage: string }> = [];
      const pmAgentTimeout = createHostPowerManager({
        getConfig: () => store.read(),
        emitEvent: (type, payload) => {
          if (type === "host_wake_progress") {
            progressEvents.push({ stage: String(payload.stage), prevStage: String(payload.prevStage) });
          }
        },
        logger: new SystemLogger({ filePath: "" }),
        runtimeMode: "hub",
        isContainerIsolated: () => false,
        now: () => toNow,
        sleepMs: async (ms) => {
          toNow += ms;
        },
        sendUdpWol: async () => ({ ok: true, targets: ["192.168.8.255"] }),
        probeTcp: async () => "refused", // stackAlive => networkSeen = true, agent never comes up
        fetchImpl: (async () => {
          throw new Error("ECONNREFUSED");
        }) as unknown as typeof fetch,
        getGatewayHealthUrl: () => "http://127.0.0.1:3860",
      });
      const timedOut = await pmAgentTimeout.wakeHost("peer", { wait: true, timeoutMs: 15_000, clientIp: "192.168.8.61" });
      expect(timedOut.ok).toBe(false);
      expect(timedOut.error).toBe("agent_timeout");
      expect(timedOut.status.wakeStage).toBe("failed");
      expect(timedOut.status.powerState).toBe("online");
      // Verify prevStage accuracy: sending_magic -> probing_network -> failed (not lagging!)
      const failedEv = progressEvents.find((e) => e.stage === "failed");
      expect(failedEv?.prevStage).toBe("probing_network");
      pmAgentTimeout.shutdown();

      // 4. Cancelled wake does NOT clobber subsequent sleep state in statusCache
      let resolveCancelSleepEntered!: () => void;
      const cancelSleepEntered = new Promise<void>((res) => {
        resolveCancelSleepEntered = res;
      });
      const pmCancelSafe = createHostPowerManager({
        getConfig: () => store.read(),
        emitEvent: () => undefined,
        logger: new SystemLogger({ filePath: "" }),
        runtimeMode: "hub",
        isContainerIsolated: () => false,
        sleepMs: () => {
          resolveCancelSleepEntered();
          return new Promise<void>(() => undefined);
        },
        sendUdpWol: async () => ({ ok: true, targets: ["192.168.8.255"] }),
        probeTcp: async () => "timeout",
        fetchImpl: (async (input: RequestInfo | URL) => {
          if (String(input).endsWith("/power")) {
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          throw new Error("EHOSTUNREACH");
        }) as typeof fetch,
        getGatewayHealthUrl: () => null,
      });
      const waking = await pmCancelSafe.wakeHost("peer", { wait: false, clientIp: "192.168.8.62" });
      expect(waking.ok).toBe(true);
      await waitWithin(cancelSleepEntered, 1500, "cancel_sleep_entered");
      const slept = await pmCancelSafe.powerHost("peer", "sleep", { delaySec: 0 });
      expect(slept.ok).toBe(true);
      await Promise.resolve();
      await Promise.resolve();
      const cachedAfterSleep = await pmCancelSafe.getHostStatus("peer");
      expect(cachedAfterSleep?.powerState).toBe("sleeping");
      expect(cachedAfterSleep?.wakeStage).toBe("idle");
      pmCancelSafe.shutdown();

      // 5. modules.wol === false blocks wakeHost with wol_module_disabled
      const curCfg = store.read();
      store.patch({ modules: { ...curCfg.modules, wol: false } });
      const pmNoWol = createHostPowerManager({
        getConfig: () => store.read(),
        emitEvent: () => undefined,
        logger: new SystemLogger({ filePath: "" }),
        runtimeMode: "hub",
      });
      const wolBlocked = await pmNoWol.wakeHost("peer", { clientIp: "192.168.8.63" });
      expect(wolBlocked.ok).toBe(false);
      expect(wolBlocked.error).toBe("wol_module_disabled");
      pmNoWol.shutdown();
      store.patch({ modules: { ...curCfg.modules, wol: true } });

      // 6. OS Power command builders & local primary power guard
      const macLock = buildOsPowerCommand("lock", "darwin", 1);
      expect(macLock).not.toBeNull();
      if (process.platform === "darwin") {
        expect(preflightOsPowerCommand(macLock!).ok).toBe(true);
      } else {
        expect(preflightOsPowerCommand(macLock!).ok).toBe(false);
      }
      expect(preflightOsPowerCommand([process.execPath]).ok).toBe(true);
      expect(preflightOsPowerCommand(["/nonexistent/panedeck-power-bin"])).toEqual({
        ok: false,
        error: "power_binary_missing:/nonexistent/panedeck-power-bin",
      });
      expect(preflightOsPowerCommand([])).toEqual({ ok: false, error: "empty_power_command" });
      expect(buildOsPowerCommand("reboot", "darwin", 1, { isRoot: false })).toEqual([
        "/usr/bin/osascript",
        "-e",
        'tell application "System Events" to restart',
      ]);
      expect(buildOsPowerCommand("shutdown", "darwin", 1, { isRoot: true })).toEqual([
        "/sbin/shutdown",
        "-h",
        "now",
      ]);
      const winSleep = buildOsPowerCommand("sleep", "win32", 1);
      expect(winSleep?.[0]).toBe("powershell.exe");
      expect(winSleep?.join(" ")).toContain("SetSuspendState($false,$false,$false)");
      expect(buildOsPowerCommand("reboot", "win32", 5)).toEqual(["shutdown.exe", "/r", "/t", "0"]);
      expect(buildOsPowerCommand("reboot", "win32", 5, { embedDelay: true })).toEqual([
        "shutdown.exe",
        "/r",
        "/t",
        "5",
      ]);

      const localExecCalls: string[][] = [];
      const pmLocalBlocked = createHostPowerManager({
        getConfig: () => store.read(),
        emitEvent: () => undefined,
        logger: new SystemLogger({ filePath: "" }),
        runtimeMode: "local",
        allowLocalPower: false,
        localPowerExec: (cmd) => {
          localExecCalls.push(cmd);
        },
      });
      const localDenied = await pmLocalBlocked.powerHost("primary", "lock", { delaySec: 0 });
      expect(localDenied.ok).toBe(false);
      expect(localDenied.httpStatus).toBe(403);
      expect(localDenied.error).toBe("local_power_disabled");
      pmLocalBlocked.shutdown();

      let resolveLocalExec!: () => void;
      const localExecDone = new Promise<void>((res) => {
        resolveLocalExec = res;
      });
      const pmLocalOk = createHostPowerManager({
        getConfig: () => store.read(),
        emitEvent: () => undefined,
        logger: new SystemLogger({ filePath: "" }),
        runtimeMode: "local",
        allowLocalPower: true,
        localPowerExec: (cmd) => {
          localExecCalls.push(cmd);
          resolveLocalExec();
        },
      });
      const localAllowed = await pmLocalOk.powerHost("primary", "lock", { delaySec: 0 });
      expect(localAllowed.ok).toBe(true);
      await waitWithin(localExecDone, 1500, "local_power_exec");
      expect(localExecCalls.length).toBe(1);
      pmLocalOk.shutdown();

      // 7. Host/WoL relay URL blocked ports & cross-origin token isolation
      expect(normalizeAllowedHostRelayUrl("http://127.0.0.1:3850")).toBeNull();
      expect(normalizeAllowedHostRelayUrl("http://192.168.8.20:3190")).toBeNull();
      expect(normalizeAllowedHostRelayUrl("http://192.168.8.20:6379")).toBeNull();
      expect(normalizeAllowedWolRelayUrl("http://192.168.8.20:2375")).toBeNull();
      expect(normalizeAllowedHostRelayUrl("http://192.168.8.20:3850")).toBe("http://192.168.8.20:3850");

      const cfgForToken = store.read();
      const customPeer = {
        ...cfgForToken.hosts.find((h) => h.id === "peer")!,
        id: "rogue-peer",
        peerUrl: "http://192.168.8.222:3850",
      };
      const ep = resolveHostRelayEndpoint(cfgForToken, customPeer);
      expect(ep.url).toBe("http://192.168.8.222:3850");
      expect(ep.token).toBe(""); // MUST NOT leak peerRelay.token to different origin

      // 8. POST /api/hosts/detect-mac overriding saved host IP MUST require Step-Up
      const rootTmp = join(tmpdir(), `panedeck-detect-override-${Date.now()}-${Math.random().toString(16).slice(2)}`);
      const auth = createAuthManager({
        enabled: true,
        configDir: join(rootTmp, "config"),
        stateDir: join(rootTmp, "state"),
        publicOrigin: "http://127.0.0.1",
        trustedProxies: ["127.0.0.1"],
      });
      const app = createApp({
        ddc: { run: async () => ({ ok: true }) },
        kvm: makeMockKvm().controller,
        audio: makeMockAudio().controller,
        auth,
        configPath: cfgPath,
        displayInspector: async () => makeDisplay(),
        usbInspector: async () => ({ hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] }),
      });
      try {
        const unstepped = auth.issueSession({
          authMethod: "pair",
          clientIp: "127.0.0.1",
          userAgent: "Browser",
          secure: false,
          grantInitialStepUp: false,
        });
        const overrideRes = await app.handle(
          new Request("http://127.0.0.1/api/hosts/detect-mac", {
            method: "POST",
            headers: {
              host: "127.0.0.1",
              origin: "http://127.0.0.1",
              "content-type": "application/json",
              cookie: cookieJarFromSetCookies(unstepped.setCookies),
              "x-panedeck-csrf": unstepped.csrfToken,
            },
            body: JSON.stringify({ hostId: "peer", host: "192.168.8.222" }),
          })
        );
        expect(overrideRes.status).toBe(403);
        expect(((await overrideRes.json()) as { code?: string }).code).toBe("STEP_UP_REQUIRED");
      } finally {
        rmSync(rootTmp, { recursive: true, force: true });
      }
    } finally {
      rmSync(cfgPath, { force: true });
    }
  });
});
