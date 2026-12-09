import { describe, expect, it } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { createAuthManager } from "../src/auth";
import { createConfigStore } from "../src/config";
import { probeSingleHostStatus, type StatusProbeContext } from "../src/hosts/status-probe";
import { SystemLogger } from "../src/logger";
import { createIpKvmProvider, createRdpVncProvider, createRemoteController } from "../src/remote";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

function cookieJarFromSetCookies(setCookies: string[]): string {
  return setCookies
    .filter((c) => !c.includes("Max-Age=0"))
    .map((c) => c.split(";")[0]!)
    .join("; ");
}

function seedHosts(cfgPath: string) {
  const store = createConfigStore(cfgPath);
  store.patch({
    securityTier: "lan",
    publicHost: "http://127.0.0.1",
    authAccess: { autoUnlockLocalhost: true, autoUnlockLan: false },
    modules: {
      pbp: true,
      kvm: true,
      kvmProvider: "deskflow",
      audio: true,
      audioProvider: "sonobus-aoo",
      peerRelay: true,
      wol: true,
      remote: true,
      remoteProvider: "apollo-webrtc",
    },
    primaryRelay: {
      enabled: true,
      url: "http://192.168.50.10:3850",
      token: "test-primary-relay-token-placeholder-0001",
    },
    peerRelay: {
      enabled: true,
      windowsUrl: "http://192.168.50.20:3850",
      token: "test-peer-relay-token-placeholder-0002",
    },
    hosts: [
      {
        id: "primary",
        label: "Primary Workstation",
        os: "macos",
        role: "primary",
        inputVcp: 16,
        peerUrl: "http://192.168.50.10:3850",
        ip: "192.168.50.10",
        wolMac: "02:42:AC:11:00:10",
      },
      {
        id: "peer",
        label: "Windows PC",
        os: "windows",
        role: "peer",
        inputVcp: 17,
        peerUrl: "http://192.168.50.20:3850",
        ip: "192.168.50.20",
        wolMac: "02:42:AC:11:00:20",
      },
    ],
  });
  return store;
}

describe("Remote Preflight Fail-Fast, Touchpad Readiness & Windows Input Relay", () => {
  it("fails fast with 503 remote_gateway_not_configured before Step-Up for authenticated video requests while preserving 401 for unauthenticated callers and allowing touchpad-only", async () => {
    const cfgPath = tempCfg();
    const prevGw = process.env.PANEDECK_REMOTE_GATEWAY_URL;
    const prevRdp = process.env.PANEDECK_RDP_SIDECAR_URL;
    delete process.env.PANEDECK_REMOTE_GATEWAY_URL;
    delete process.env.PANEDECK_RDP_SIDECAR_URL;

    const rootTmp = join(tmpdir(), `panedeck-preflight-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    seedHosts(cfgPath);
    const auth = createAuthManager({
      enabled: true,
      configDir: join(rootTmp, "config"),
      stateDir: join(rootTmp, "state"),
      publicOrigin: "http://127.0.0.1",
      tokenOverride: "test-master-token-placeholder-0123456789abcdef",
    });
    const remoteController = createRemoteController({
      enableSweepTimer: false,
    });
    const app = createApp({
      configPath: cfgPath,
      auth,
      getPeerIp: () => "127.0.0.1",
      remoteController,
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      logger: new SystemLogger({ filePath: "" }),
      ddc: { async run() { return { ok: true }; } },
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: false,
        monitorLanDetected: false,
        peripherals: [],
      }),
    });

    try {
      // 1. Unauthenticated caller MUST receive 401 (never leak gateway configuration state)
      const unauthRes = await app.handle(
        new Request("http://127.0.0.1/api/remote/sessions", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://127.0.0.1",
          },
          body: JSON.stringify({ hostId: "primary" }),
        })
      );
      expect(unauthRes.status).toBe(401);

      // 2. Establish authenticated cookie session WITHOUT Step-Up
      const unstepped = auth.issueSession({
        authMethod: "pair",
        clientIp: "127.0.0.1",
        userAgent: "Test Browser",
        secure: false,
        grantInitialStepUp: false,
      });
      const cookieHeader = cookieJarFromSetCookies(unstepped.setCookies);
      const csrfCookie = unstepped.csrfToken;
      expect(csrfCookie.length).toBeGreaterThan(8);

      // 3. Authenticated video session (apollo-webrtc) without gateway MUST fail fast with 503 BEFORE Step-Up
      const videoRes = await app.handle(
        new Request("http://127.0.0.1/api/remote/sessions", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://127.0.0.1",
            "sec-fetch-site": "same-origin",
            cookie: cookieHeader,
            "x-panedeck-csrf": csrfCookie,
          },
          body: JSON.stringify({ hostId: "primary" }),
        })
      );
      expect(videoRes.status).toBe(503);
      const videoJson = (await videoRes.json()) as { ok: boolean; error: string };
      expect(videoJson.ok).toBe(false);
      expect(videoJson.error).toBe("remote_gateway_not_configured");
      expect(remoteController.listSessions().length).toBe(0);

      // 4. Touchpad-Only requires NO video gateway -> proceeds to Step-Up (403 step_up_required, not 503)
      const tpStepUpRes = await app.handle(
        new Request("http://127.0.0.1/api/remote/sessions", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://127.0.0.1",
            "sec-fetch-site": "same-origin",
            cookie: cookieHeader,
            "x-panedeck-csrf": csrfCookie,
          },
          body: JSON.stringify({ hostId: "primary", touchpadOnly: true }),
        })
      );
      expect(tpStepUpRes.status).toBe(403);
      const tpStepUpJson = (await tpStepUpRes.json()) as { error: string };
      expect(tpStepUpJson.error).toBe("step_up_required");

      // 5. After Step-Up (via Bearer on LAN), Touchpad-Only succeeds for peer without gateway
      const tpOkRes = await app.handle(
        new Request("http://127.0.0.1/api/remote/sessions", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer test-master-token-placeholder-0123456789abcdef",
          },
          body: JSON.stringify({ hostId: "peer", touchpadOnly: true }),
        })
      );
      expect(tpOkRes.status).toBe(200);
      const tpOkJson = (await tpOkRes.json()) as { ok: boolean; provider: string; sessionId: string };
      expect(tpOkJson.ok).toBe(true);
      expect(tpOkJson.provider).toBe("touchpad-only");
      expect(tpOkJson.sessionId.length).toBeGreaterThan(8);
    } finally {
      if (prevGw !== undefined) process.env.PANEDECK_REMOTE_GATEWAY_URL = prevGw;
      if (prevRdp !== undefined) process.env.PANEDECK_RDP_SIDECAR_URL = prevRdp;
      rmSync(cfgPath, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it("tracks touchpadReady and openRemotePorts separately so RDP :3389 does not falsely mark apollo-webrtc ready", async () => {
    const cfgPath = tempCfg();
    const store = seedHosts(cfgPath);
    const cfg = store.read();
    const peerHost = cfg.hosts.find((h) => h.id === "peer")!;

    let tcpProbedPorts: number[] = [];
    const makeCtx = (gwHealthy: boolean, relayPorts: number[]): StatusProbeContext => {
      let gwCache: { ok: boolean; at: number } | null = null;
      return {
        now: () => 1_700_000_000_000,
        runtimeMode: "hub",
        getGatewayHealthUrl: () => (gwHealthy ? "http://127.0.0.1:3860" : null),
        getGatewayToken: () => "gw-tok",
        get gatewayHealthCache() {
          return gwCache;
        },
        setGatewayHealthCache(next) {
          gwCache = next;
        },
        probeTcp: async (_host, port) => {
          tcpProbedPorts.push(port);
          return relayPorts.includes(port) ? "open" : "refused";
        },
        fetchImpl: (async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith("/health") && url.includes("127.0.0.1:3860")) {
            return new Response(JSON.stringify({ ok: gwHealthy, ready: gwHealthy }), { status: 200 });
          }
          if (url.endsWith("/remote/health")) {
            return new Response(
              JSON.stringify({
                ok: true,
                capabilities: ["vcp", "kvm", "audio", "wol", "remote-health", "input"],
                inputEnabled: true,
                openRemotePorts: relayPorts,
                remoteReady: true,
                lockScreenActive: false,
              }),
              { status: 200 }
            );
          }
          return new Response("not found", { status: 404 });
        }) as unknown as typeof fetch,
      };
    };

    try {
      // Case A: Gateway unconfigured, Windows has RDP 3389 + input enabled -> remoteReady=false, touchpadReady=true
      tcpProbedPorts = [];
      const stNoGw = await probeSingleHostStatus({
        pctx: makeCtx(false, [3389]),
        cfg,
        host: peerHost,
        bypassCache: true,
        recentSleepUntilMs: 0,
      });
      expect(stNoGw.agentReachable).toBe(true);
      expect(stNoGw.remoteReady).toBe(false);
      expect(stNoGw.touchpadReady).toBe(true);
      expect(stNoGw.openRemotePorts).toEqual([3389]);

      // Case B: Gateway healthy, Windows ONLY has RDP 3389 (no 47984/47989) -> apollo-webrtc STILL remoteReady=false
      tcpProbedPorts = [];
      const stRdpOnly = await probeSingleHostStatus({
        pctx: makeCtx(true, [3389]),
        cfg,
        host: peerHost,
        bypassCache: true,
        recentSleepUntilMs: 0,
      });
      expect(stRdpOnly.remoteReady).toBe(false);
      expect(stRdpOnly.touchpadReady).toBe(true);
      expect(stRdpOnly.openRemotePorts).toEqual([3389]);

      // Case C: Gateway healthy, Windows has Apollo 47984 in openRemotePorts -> remoteReady=true immediately
      tcpProbedPorts = [];
      const stApollo = await probeSingleHostStatus({
        pctx: makeCtx(true, [3389, 47984]),
        cfg,
        host: peerHost,
        bypassCache: true,
        recentSleepUntilMs: 0,
      });
      expect(stApollo.remoteReady).toBe(true);
      expect(stApollo.touchpadReady).toBe(true);
      expect(stApollo.openRemotePorts).toEqual([3389, 47984]);
    } finally {
      rmSync(cfgPath, { force: true });
    }
  });

  it("wires opt-in -AllowInput, openRemotePorts, and non-blocking C# WebSocket SendInput into Windows peer relay scripts", () => {
    const relayScript = readFileSync(join(import.meta.dir, "../../windows/monitor-relay.ps1"), "utf8");
    const setupScript = readFileSync(join(import.meta.dir, "../../windows/setup-peer-relay.ps1"), "utf8");

    expect(relayScript).toContain("[switch]$AllowInput");
    expect(relayScript).toContain("openRemotePorts");
    expect(relayScript).toContain("inputEnabled");
    expect(relayScript).toContain("/input/stream");
    expect(relayScript).toContain("input_disabled");
    expect(relayScript).toContain("AcceptWebSocketAsync");
    expect(relayScript).toContain("SendInput");
    expect(relayScript).toContain("ReleaseAll");
    expect(setupScript).toContain("[switch]$AllowInput");
  });

  it("fails fast in ipkvm preflight when host remote stream port is blocked or invalid", () => {
    const cfgPath = tempCfg();
    const store = seedHosts(cfgPath);
    const cfg = store.read();
    const ipkvm = createIpKvmProvider({ gatewayUrl: "http://127.0.0.1:3860", gatewayToken: "tok" });
    const baseHost = cfg.hosts.find((h) => h.id === "peer")!;

    try {
      const blockedPortRes = ipkvm.preflight!(
        {
          ...baseHost,
          remote: {
            enabled: true,
            provider: "ipkvm",
            port: 5432,
            certFingerprintSha256: "a".repeat(64),
          },
        },
        cfg
      );
      expect(blockedPortRes).toEqual({
        ok: false,
        status: 400,
        error: "blocked_or_invalid_stream_port",
      });

      const validPortRes = ipkvm.preflight!(
        {
          ...baseHost,
          remote: {
            enabled: true,
            provider: "ipkvm",
            port: 443,
            certFingerprintSha256: "a".repeat(64),
          },
        },
        cfg
      );
      expect(validPortRes).toEqual({ ok: true });
    } finally {
      rmSync(cfgPath, { force: true });
    }
  });

  it("fails fast in rdp-vnc preflight when host remote stream port is blocked or invalid", () => {
    const cfgPath = tempCfg();
    const store = seedHosts(cfgPath);
    const cfg = store.read();
    const rdpVnc = createRdpVncProvider({ sidecarUrl: "http://127.0.0.1:3861", gatewayToken: "tok" });
    const baseHost = cfg.hosts.find((h) => h.id === "peer")!;

    try {
      for (const badPort of [5432, 6379, 0, 70000]) {
        const blocked = rdpVnc.preflight!(
          {
            ...baseHost,
            remote: { enabled: true, provider: "guacd-rdp-vnc", port: badPort },
          },
          cfg
        );
        expect(blocked).toEqual({
          ok: false,
          status: 400,
          error: "blocked_or_invalid_stream_port",
        });
      }

      const defaultWinRdp = rdpVnc.preflight!(
        {
          ...baseHost,
          os: "windows",
          remote: { enabled: true, provider: "guacd-rdp-vnc" },
        },
        cfg
      );
      expect(defaultWinRdp).toEqual({ ok: true });

      const explicitRdp = rdpVnc.preflight!(
        {
          ...baseHost,
          os: "windows",
          remote: { enabled: true, provider: "ironrdp-sidecar", port: 3389 },
        },
        cfg
      );
      expect(explicitRdp).toEqual({ ok: true });

      const explicitMacVnc = rdpVnc.preflight!(
        {
          ...baseHost,
          os: "macos",
          remote: { enabled: true, provider: "guacd-rdp-vnc", port: 5900 },
        },
        cfg
      );
      expect(explicitMacVnc).toEqual({ ok: true });
    } finally {
      rmSync(cfgPath, { force: true });
    }
  });
});
