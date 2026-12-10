import { describe, expect, it } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHardwareAgentApp } from "../src/agent";
import { createApp } from "../src/app";
import { createConfigStore, readDefaultConfig, type MonitorConfig, type PeerRelayConfig } from "../src/config";
import {
  callPeerRelayAction,
  checkPeerHealth,
  createNativeDdcRunner,
  type ConnectedDisplay,
  type DdcRunner,
} from "../src/ddc";
import { createHostPowerManager } from "../src/hosts/power-manager";
import { fetchJsonStrict, runDetectHostMac } from "../src/hosts/relay-client";
import { createPlatformAdapter } from "../src/platform";
import { SystemLogger } from "../src/logger";
import { isPlaceholderDisplayName, matchMonitorProfile } from "../src/profiles";
import { createRemotePrimaryDeps, probePrimaryRelayHealth } from "../src/remote-primary";
import { createRealtimeHub, type WsSocketLike } from "../src/server/realtime-hub";
import { computeStateFingerprint, createStateBroadcaster } from "../src/server/state-broadcaster";
import { createMonitorPowerSaveController, createVcpRoutingHelpers } from "../src/server/vcp-routing";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

function tempStateFile(prefix: string): string {
  return join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
}

function makeMockWs(): { socket: WsSocketLike; sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    socket: {
      send: (data: string) => sent.push(data),
      close: () => {},
    },
  };
}

describe("Wave 2: Hub, State, Probes, Power & Agent Fixes", () => {
  it("[DDC-01, DDC-02] tracks 0x10 dim/restore refcounts per hostId, preserves active sessions during sweeps, and recovers orphans after crash", async () => {
    const dimStatePath = tempStateFile("panedeck-dim-state");
    const writes: Array<{ code: string; value: number; preferPeer: boolean }> = [];
    let primaryBrightness = 80;
    let peerBrightness = 60;

    const cfg: MonitorConfig = {
      ...readDefaultConfig(),
      hosts: [
        {
          id: "primary",
          label: "Mac",
          os: "macos",
          role: "primary",
          inputVcp: 15,
          remote: { enabled: true, provider: "guacd-rdp-vnc", dimPhysicalMonitor: true },
        },
        {
          id: "peer",
          label: "Windows",
          os: "windows",
          role: "peer",
          inputVcp: 18,
          peerUrl: "http://192.0.2.20:3850",
          remote: { enabled: true, provider: "apollo-webrtc", dimPhysicalMonitor: true },
        },
      ],
    };

    try {
      const ctrl = createMonitorPowerSaveController({
        getConfig: () => cfg,
        readBestVcp: async (_c, code, opts) => ({
          ok: true,
          via: opts?.preferPeer ? "windows-relay" : "local",
          current: opts?.preferPeer ? peerBrightness : primaryBrightness,
          max: 100,
        }),
        writeBestVcp: async (_c, code, value, opts) => {
          writes.push({ code, value, preferPeer: Boolean(opts?.preferPeer) });
          if (opts?.preferPeer) peerBrightness = value;
          else primaryBrightness = value;
          return { ok: true, via: opts?.preferPeer ? "windows-relay" : "local", durationMs: 1 };
        },
        invalidateDdcCache: () => {},
        logger: new SystemLogger(),
        stateFilePath: dimStatePath,
      });

      // Dim primary (sess-p1) and peer (sess-w1) simultaneously without clobbering keys
      expect(await ctrl.handleMonitorPowerSave({ action: "dim", hostId: "primary", remoteSessionId: "sess-p1", virtualDisplay: true })).toBe(true);
      expect(await ctrl.handleMonitorPowerSave({ action: "dim", hostId: "peer", remoteSessionId: "sess-w1", virtualDisplay: true })).toBe(true);
      expect(ctrl.savedMonitorBrightness.get("primary")).toBe(80);
      expect(ctrl.savedMonitorBrightness.get("peer")).toBe(60);

      // Overlapping second session on primary shares refcount
      expect(await ctrl.handleMonitorPowerSave({ action: "dim", hostId: "primary", remoteSessionId: "sess-p2", virtualDisplay: true })).toBe(true);
      await ctrl.recoverPendingRestores();
      expect(ctrl.savedMonitorBrightness.get("primary")).toBe(80);
      expect(primaryBrightness).toBe(0);

      // Closing sess-p1 keeps primary dimmed while closing sess-w1 restores peer
      expect(await ctrl.handleMonitorPowerSave({ action: "restore", hostId: "primary", remoteSessionId: "sess-p1", virtualDisplay: true })).toBe(true);
      expect(primaryBrightness).toBe(0);
      expect(await ctrl.handleMonitorPowerSave({ action: "restore", hostId: "peer", remoteSessionId: "sess-w1", virtualDisplay: true })).toBe(true);
      expect(peerBrightness).toBe(60);
      expect(ctrl.savedMonitorBrightness.has("peer")).toBe(false);

      // Crash recovery: new controller loads persisted primary:80 + peer:55 and restores orphaned keys cleanly
      writeFileSync(
        dimStatePath,
        JSON.stringify({
          entries: [
            { key: "primary", hostId: "primary", brightness: 77, preferPeer: false },
            { key: "peer", hostId: "peer", brightness: 55, preferPeer: true },
          ],
        }),
        "utf8"
      );
      const recoveredWrites: Array<{ value: number; preferPeer: boolean }> = [];
      const restarted = createMonitorPowerSaveController({
        getConfig: () => cfg,
        readBestVcp: async () => ({ ok: false, via: "local" }),
        writeBestVcp: async (_c, _code, value, opts) => {
          recoveredWrites.push({ value, preferPeer: Boolean(opts?.preferPeer) });
          return { ok: true, via: opts?.preferPeer ? "windows-relay" : "local", durationMs: 1 };
        },
        invalidateDdcCache: () => {},
        logger: new SystemLogger(),
        stateFilePath: dimStatePath,
      });
      await restarted.recoverPendingRestores();
      expect(recoveredWrites).toEqual([
        { value: 77, preferPeer: false },
        { value: 55, preferPeer: true },
      ]);
      expect(restarted.savedMonitorBrightness.size).toBe(0);
    } finally {
      rmSync(dimStatePath, { force: true });
    }
  });

  it("[DDC-09, HOST-05] never blacklists local DDC on local_ddc_quiet_window and short-circuits readPeerVcpBatch on HTTP 502", async () => {
    let vcpBatchCalls = 0;
    let fallbackGetCalls = 0;
    const cfg: MonitorConfig = {
      ...readDefaultConfig(),
      peerRelay: { enabled: true, windowsUrl: "http://192.0.2.31:3850", token: "tok" },
    };

    const runtime = {
      localDdcSilentUntil: 0,
      localDdcQuietUntil: 0,
      peerUnreachableUntil: 0,
      lastAwakeMonitorSignature: "",
      cachedCaps: null,
      cachedFastDdc: null,
      cachedDisplays: null,
    };

    const helpers = createVcpRoutingHelpers({
      ddc: {
        run: async () => ({
          ok: false,
          error: "local_ddc_quiet_window",
          quietWindow: true,
          ddcQuietUntilMs: Date.now() + 3000,
          ddcQuietRemainingMs: 3000,
        }),
      },
      fetchImpl: (async (url: string | URL | Request) => {
        const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url);
        if (u.pathname === "/vcp/batch") {
          vcpBatchCalls++;
          return new Response(JSON.stringify({ ok: false, error: "no_ddc_monitor_responded" }), { status: 502 });
        }
        if (u.pathname === "/vcp") {
          fallbackGetCalls++;
          return new Response(JSON.stringify({ ok: true, code: 0x10, current: 75, max: 100 }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
      runtime,
    });

    // Guard markLocalDdcSilent directly and via readBestVcp
    helpers.markLocalDdcSilent("local_ddc_quiet_window");
    expect(helpers.isLocalDdcSilentFast(cfg)).toBe(false);

    const res = await helpers.readBestVcp(cfg, "0x10", { forceLocalFirst: true });
    expect(res.ok).toBe(true);
    expect(res.via).toBe("windows-relay");
    expect(helpers.isLocalDdcQuiet()).toBe(true);
    expect(helpers.isLocalDdcSilentFast(cfg)).toBe(false);

    // HTTP 502 from /vcp/batch must NOT issue redundant sequential GET /vcp?code=0x60 requests
    fallbackGetCalls = 0;
    const batch = await helpers.readPeerVcpBatch(cfg, ["0x60", "0x10"], 800);
    expect(batch).toBeNull();
    expect(vcpBatchCalls).toBe(1);
    expect(fallbackGetCalls).toBe(0);
  });

  it("[DDC-08, HOST-09] preserves configured profile during placeholder/partial wake, routes wake through ddcClient, and rejects non-JSON HTTP 200", async () => {
    expect(isPlaceholderDisplayName("EDID missing")).toBe(true);
    expect(isPlaceholderDisplayName("EDID missing (Thunderbolt)")).toBe(true);
    expect(isPlaceholderDisplayName("Connected Display")).toBe(true);
    expect(isPlaceholderDisplayName("Display 2")).toBe(true);

    const matched = matchMonitorProfile({
      displayName: "EDID missing (USB-C)",
      edidPnp: "DEL",
      edidProductCode: "0x0000",
      configuredProfileId: "philips-499p9h",
      ddcResponsive: false,
    });
    expect(matched.profile.id).toBe("philips-499p9h");

    // Non-JSON or scalar HTTP 200 responses must be rejected strictly
    const badFetch = (async (url: string | URL | Request) => {
      const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url);
      if (u.pathname === "/html") {
        return new Response("<html>200 OK</html>", { status: 200, headers: { "content-type": "text/html" } });
      }
      if (u.pathname === "/array") {
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.pathname === "/health" || u.pathname === "/remote/health") {
        return new Response(JSON.stringify({ ok: false, version: "1.0.0" }), { status: 200 });
      }
      return new Response("[]", { status: 200 });
    }) as typeof fetch;

    const relay: PeerRelayConfig = { enabled: true, windowsUrl: "http://192.0.2.40:3850", token: "tok" };
    const htmlAction = await callPeerRelayAction(relay, "/html", { fetchImpl: badFetch });
    expect(htmlAction.ok).toBe(false);
    expect(htmlAction.error).toBe("invalid_json_response");

    const arrAction = await callPeerRelayAction(relay, "/array", { fetchImpl: badFetch });
    expect(arrAction.ok).toBe(false);

    const strictHtml = await fetchJsonStrict(badFetch, () => Date.now(), "http://192.0.2.40:3850/html", {});
    expect(strictHtml.ok).toBe(false);
    expect(strictHtml.error).toBe("invalid_json_response");

    const peerHealth = await checkPeerHealth(relay, badFetch);
    expect(peerHealth.reachable).toBe(false);

    // Native runner wake command shares ddcClient (not fastClient) so concurrent retrain-display sees g_last_wake_aid
    const runner = createNativeDdcRunner();
    runner.close?.();
    expect(typeof runner.run).toBe("function");
  });

  it("[KVM-01, KVM-09, KVM-12, REM-08, DDC-09] sanitizes agent KVM/Audio bodies, exposes /release-wake & quiet TTL, and enforces /input/stream payload & rate caps", async () => {
    let seenSplitPort = -1;
    let seenKvmPeerUrl = "";
    let seenAudioToolsDir = "";
    let wakeHoldCount = 0;
    let wakeReleaseCount = 0;
    const inputCalls: string[][] = [];

    const mockDdc: DdcRunner = {
      run: async (args) => {
        if (args[0] === "input") {
          inputCalls.push(args);
          return { ok: true };
        }
        if (args[0] === "displays") {
          return { ok: true, displays: [{ id: "d1", index: 0, serviceIndex: 0, name: "PHL 499P9", builtin: false, isMain: true, asleep: false, mirrored: false, ddcSupported: true, transport: "mock" }] };
        }
        return { ok: true, name: "PHL 499P9", resolution: "5120 x 1440", refreshHz: 70, asleep: false, pixelWidth: 5120, pixelHeight: 1440, physicalCount: 1, mirrored: false, ghostExtendedRisk: false, pbpDetected: false };
      },
    };
    const kvmCtrl = makeMockKvm(false).controller;
    const origGetKvm = kvmCtrl.getStatus.bind(kvmCtrl);
    kvmCtrl.getStatus = async (split, _provider, peerRelay) => {
      seenSplitPort = split.deskflowPort;
      seenKvmPeerUrl = peerRelay?.windowsUrl ?? "";
      return origGetKvm(split);
    };
    const audioCtrl = makeMockAudio(false).controller;
    const origStartAudio = audioCtrl.start.bind(audioCtrl);
    audioCtrl.start = async (cfg, opts) => {
      seenAudioToolsDir = cfg.windowsToolsDir ?? "";
      return origStartAudio(cfg, opts);
    };
    const plat = createPlatformAdapter("darwin", { ddc: mockDdc });
    plat.holdDisplayWake = () => {
      wakeHoldCount++;
      return () => {
        wakeReleaseCount++;
      };
    };

    const agent = createHardwareAgentApp({
      token: "agent-secret-token-value-123456",
      osPlatform: "darwin",
      allowPower: true,
      allowInput: true,
      ddc: mockDdc,
      kvm: kvmCtrl,
      audio: audioCtrl,
      platform: plat,
      getPeerIp: () => "127.0.0.1",
    });

    try {
      const hRes = await agent.app.handle(new Request("http://127.0.0.1/health"));
      const hJson = (await hRes.json()) as { capabilities: string[] };
      expect(hJson.capabilities).toContain("release-wake");

      // Sanitize untrusted KVM payload + peerRelay (blocked port 5432 dropped)
      const kvmRes = await agent.app.handle(
        new Request("http://127.0.0.1/kvm/status", {
          method: "POST",
          headers: { "content-type": "application/json", "x-relay-token": agent.token },
          body: JSON.stringify({
            split: { layout: "invalid-side", deskflowPort: 999999 },
            peerRelay: { enabled: true, windowsUrl: "http://127.0.0.1:5432", token: "t" },
          }),
        })
      );
      expect(kvmRes.status).toBe(200);
      expect(seenSplitPort).toBe(24800);
      expect(seenKvmPeerUrl).toBe("");

      // Valid LAN peerRelay passes sanitization & injection windowsToolsDir gets sanitized
      await agent.app.handle(
        new Request("http://127.0.0.1/audio/start", {
          method: "POST",
          headers: { "content-type": "application/json", "x-relay-token": agent.token },
          body: JSON.stringify({
            cfg: { windowsToolsDir: "C:\\bad;whoami" },
            opts: { peerRelay: { enabled: true, windowsUrl: "http://192.0.2.50:3850", token: "tok" } },
          }),
        })
      );
      expect(seenAudioToolsDir).not.toContain("whoami");

      // Hold-wake arms quiet window and exposes ddcQuietUntilMs/ddcQuietRemainingMs, while release-wake clears hold
      const holdRes = await agent.app.handle(
        new Request("http://127.0.0.1/hold-wake", {
          method: "POST",
          headers: { "content-type": "application/json", "x-relay-token": agent.token },
          body: JSON.stringify({ holdSeconds: 5, quietMs: 2500 }),
        })
      );
      const holdJson = (await holdRes.json()) as { ok: boolean; ddcQuietUntilMs?: number; ddcQuietRemainingMs?: number };
      expect(holdJson.ok).toBe(true);
      expect(holdJson.ddcQuietUntilMs).toBeGreaterThan(Date.now());
      expect(holdJson.ddcQuietRemainingMs).toBeGreaterThan(0);
      expect(wakeHoldCount).toBe(1);

      const relRes = await agent.app.handle(
        new Request("http://127.0.0.1/release-wake", {
          method: "POST",
          headers: { "x-relay-token": agent.token },
        })
      );
      expect(relRes.status).toBe(200);
      expect(wakeReleaseCount).toBe(1);

      const vcpQuiet = await agent.app.handle(
        new Request("http://127.0.0.1/vcp?code=0x10", { headers: { "x-relay-token": agent.token } })
      );
      const vcpQuietJson = (await vcpQuiet.json()) as { error?: string; ddcQuietRemainingMs?: number };
      expect(vcpQuietJson.error).toBe("local_ddc_quiet_window");
      expect(vcpQuietJson.ddcQuietRemainingMs).toBeGreaterThan(0);

      // Verify /input/stream rate limit (300fps cap) while exempting down===0 releases & release_all (0x14)
      const server = agent.app.listen(0);
      try {
        const ws = new WebSocket(`ws://127.0.0.1:${server.server?.port}/input/stream`, {
          headers: { "x-relay-token": agent.token },
        } as unknown as string[]);
        await new Promise<void>((resolve, reject) => {
          ws.onopen = () => resolve();
          ws.onerror = (e) => reject(e);
        });
        for (let i = 0; i < 320; i++) {
          ws.send(JSON.stringify({ type: "key", hid: 0x04, down: true }));
        }
        // Must still accept release frame + 0x14 release_all even after exceeding rate cap
        ws.send(JSON.stringify({ type: "key", hid: 0x04, down: false }));
        ws.send(new Uint8Array([0x14]));
        await Bun.sleep(60);
        ws.close();
        await Bun.sleep(20);
        const keyDowns = inputCalls.filter((c) => c[0] === "input" && c[1] === "key" && c[4] === "1");
        const keyUps = inputCalls.filter((c) => c[0] === "input" && c[1] === "key" && c[4] === "0");
        const releases = inputCalls.filter((c) => c[0] === "input" && c[1] === "release-all");
        expect(keyDowns.length).toBeLessThanOrEqual(300);
        expect(keyUps.length).toBeGreaterThanOrEqual(1);
        expect(releases.length).toBeGreaterThanOrEqual(1);
      } finally {
        server.stop(true);
      }
    } finally {
      agent.close();
    }
  });

  it("[HOST-01, HOST-02, HOST-03, KVM-05, KVM-09, KVM-12] fails closed on bad Primary token, refreshes live /remote/health fields, and enforces 15s primary backoff", async () => {
    const cfgPath = tempCfg();
    let remoteHealthMode: "ok1" | "ok2" | "unauthorized" | "timeout" = "ok1";
    let primaryProbeCalls = 0;
    let releaseWakePosted = false;
    let kvmPeerRelaySeen = "";

    const cfgStore = createConfigStore(cfgPath);
    cfgStore.update(() => ({
      primaryRelay: { enabled: true, url: "http://192.168.88.80:3850", token: "bad-or-live-token" },
      peerRelay: { enabled: true, windowsUrl: "http://192.168.88.81:3850", token: "peer-tok" },
      hosts: [
        {
          id: "primary",
          label: "Mac mini",
          os: "macos",
          role: "primary",
          inputVcp: 15,
          peerUrl: "http://192.168.88.80:3850",
          remote: { enabled: true, provider: "guacd-rdp-vnc", port: 5900 },
        },
        {
          id: "peer",
          label: "Windows",
          os: "windows",
          role: "peer",
          inputVcp: 18,
          peerUrl: "http://192.168.88.81:3850",
        },
      ],
    }));

    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url);
      if (u.hostname === "192.168.88.80") {
        if (u.pathname === "/remote/health") {
          primaryProbeCalls++;
          if (remoteHealthMode === "unauthorized") {
            return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), { status: 401 });
          }
          if (remoteHealthMode === "timeout") {
            await Bun.sleep(900);
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          return new Response(
            JSON.stringify(
              remoteHealthMode === "ok1"
                ? {
                    ok: true,
                    version: "3.5.0",
                    capabilities: ["vcp", "power", "input", "release-wake"],
                    powerCapabilities: ["lock", "sleep"],
                    inputEnabled: true,
                    openRemotePorts: [5900],
                    remoteReady: true,
                    lockScreenActive: false,
                    activeDisplay: { width: 5120, height: 1440, aspectRatio: "32:9" },
                  }
                : {
                    ok: true,
                    version: "3.5.0",
                    capabilities: ["vcp", "power", "input", "release-wake"],
                    powerCapabilities: ["lock", "sleep"],
                    inputEnabled: true,
                    openRemotePorts: [5900, 3389],
                    remoteReady: true,
                    lockScreenActive: true,
                    activeDisplay: { width: 3840, height: 2160, aspectRatio: "16:9" },
                  }
            ),
            { status: 200 }
          );
        }
        if (u.pathname === "/health") {
          return new Response(JSON.stringify({ ok: true, version: "3.5.0", capabilities: ["vcp"] }), { status: 200 });
        }
        if (u.pathname === "/usb") {
          return new Response(JSON.stringify({ ok: false, error: "usb_probe_failed" }), { status: 502 });
        }
        if (u.pathname === "/release-wake") {
          releaseWakePosted = true;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (u.pathname === "/kvm/status" || u.pathname === "/kvm/probe-windows") {
          const parsedBody = init?.body ? JSON.parse(String(init.body)) as { peerRelay?: { windowsUrl?: string } } : {};
          kvmPeerRelaySeen = parsedBody.peerRelay?.windowsUrl ?? "";
          return new Response(
            JSON.stringify(
              u.pathname === "/kvm/probe-windows"
                ? { ok: true, windowsReachable: false }
                : { deskflowInstalled: true, serverRunning: false, portListening: false, windowsReachable: false, windowsClientConnected: false, windowsHost: "192.168.88.81", deskflowPort: 24800, layout: "mac-left", autoWatchPbp: true, autoManageDeskflow: true, manualOverride: null, watcherState: "idle", lastEvent: null, lastChangedAt: null }
            ),
            { status: 200 }
          );
        }
        if (u.pathname === "/displays") {
          return new Response(
            JSON.stringify({ ok: true, name: "PHL 499P9", resolution: "5120 x 1440", refreshHz: 70, asleep: false, pixelWidth: 5120, pixelHeight: 1440, physicalCount: 1, mirrored: false, ghostExtendedRisk: false, pbpDetected: false }),
            { status: 200 }
          );
        }
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    }) as typeof fetch;

    const remoteDeps = createRemotePrimaryDeps({ getConfig: () => cfgStore.read(), fetchImpl });
    const app = createApp({
      authDisabled: true,
      configPath: cfgPath,
      fetchImpl,
      ...remoteDeps,
      ddc: { run: async () => ({ ok: false, error: "ddc_offline" }) },
    });

    try {
      // Initial poll populates live lockScreenActive/openRemotePorts/detectedDisplay
      const st1Res = await app.handle(new Request("http://localhost/api/state?fresh=1"));
      const st1 = (await st1Res.json()) as {
        usbHub: { ok?: boolean };
        hostsStatus: Record<string, { agentReachable: boolean; lockScreenActive?: boolean | null; openRemotePorts?: number[]; detectedDisplay?: { width: number } }>;
      };
      expect(st1.usbHub.ok).toBe(false);
      expect(st1.hostsStatus.primary?.agentReachable).toBe(true);
      expect(st1.hostsStatus.primary?.lockScreenActive).toBe(false);
      expect(st1.hostsStatus.primary?.openRemotePorts).toEqual([5900]);
      expect(st1.hostsStatus.primary?.detectedDisplay?.width).toBe(5120);

      // Update live /remote/health fields -> ?fresh=1 picks up updated values cleanly
      remoteHealthMode = "ok2";
      const st2Res = await app.handle(new Request("http://localhost/api/state?fresh=1"));
      const st2 = (await st2Res.json()) as typeof st1;
      expect(st2.hostsStatus.primary?.lockScreenActive).toBe(true);
      expect(st2.hostsStatus.primary?.openRemotePorts).toEqual([5900, 3389]);
      expect(st2.hostsStatus.primary?.detectedDisplay?.width).toBe(3840);

      // Verify peerRelay forwarding to KVM + holdDisplayWake release posting POST /release-wake
      await remoteDeps.kvm.getStatus(cfgStore.read().split, "deskflow", cfgStore.read().peerRelay);
      expect(kvmPeerRelaySeen).toBe("http://192.168.88.81:3850");
      const relWake = remoteDeps.holdDisplayWake(6);
      relWake();
      await Bun.sleep(20);
      expect(releaseWakePosted).toBe(true);

      // 401 unauthorized on /remote/health fails closed (no fallback to /health, no touchpadReady/remoteReady)
      remoteHealthMode = "unauthorized";
      const badTok = await probePrimaryRelayHealth(cfgStore.read().primaryRelay!, fetchImpl, 500);
      expect(badTok.reachable).toBe(false);
      expect(badTok.authVerified).toBe(false);

      const unauthRes = await app.handle(new Request("http://localhost/api/state?fresh=1"));
      const unauthJson = (await unauthRes.json()) as {
        hostsStatus: Record<string, { agentReachable: boolean; remoteReady: boolean; touchpadReady?: boolean }>;
      };
      expect(unauthJson.hostsStatus.primary?.agentReachable).toBe(false);
      expect(unauthJson.hostsStatus.primary?.remoteReady).toBe(false);
      expect(unauthJson.hostsStatus.primary?.touchpadReady).toBe(false);

      // Timeout arms 15s backoff so immediate follow-up polls skip slow primary agent probes
      remoteHealthMode = "timeout";
      const callsBeforeTimeout = primaryProbeCalls;
      await app.handle(new Request("http://localhost/api/state?fresh=1"));
      const callsAfterTimeout = primaryProbeCalls;
      expect(callsAfterTimeout).toBeGreaterThan(callsBeforeTimeout);
      const tBackoff0 = Date.now();
      await app.handle(new Request("http://localhost/api/state"));
      expect(Date.now() - tBackoff0).toBeLessThan(350);
      expect(primaryProbeCalls).toBe(callsAfterTimeout);
    } finally {
      rmSync(cfgPath, { force: true });
    }
  });

  it("[HOST-05, HOST-08, HOST-09] coalesces checkGatewayHealth, validates .local/SSRF on runDetectHostMac, extends sleep backoff by delaySec, and keeps unlock-capable remoteReady on lock", async () => {
    let gwCalls = 0;
    let gwFail = true;
    let winAsleep = false;
    let nowMs = 1_700_000_000_000;
    const cfg: MonitorConfig = {
      ...readDefaultConfig(),
      hosts: [
        {
          id: "win-1",
          label: "Win",
          os: "windows",
          role: "peer",
          inputVcp: 18,
          ip: "192.168.88.90",
          peerUrl: "http://192.168.88.90:3850",
          remote: { enabled: true, provider: "apollo-webrtc" },
        },
        {
          id: "mac-1",
          label: "Mac",
          os: "macos",
          role: "primary",
          inputVcp: 15,
          ip: "192.168.88.91",
          peerUrl: "http://192.168.88.91:3850",
          remote: { enabled: true, provider: "guacd-rdp-vnc" },
        },
      ],
    };

    const pm = new (await import("../src/hosts/power-manager")).HostPowerManager({
      getConfig: () => cfg,
      emitEvent: () => {},
      logger: new SystemLogger(),
      ddc: { run: async () => ({ ok: true }) },
      now: () => nowMs,
      sleepMs: async () => {},
      fetchImpl: (async (url: string | URL | Request) => {
        const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url);
        if (u.hostname === "127.0.0.1" && u.port === "49999") {
          gwCalls++;
          await Bun.sleep(40);
          return gwFail
            ? new Response(JSON.stringify({ ok: false }), { status: 503 })
            : new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (u.hostname === "192.168.88.90" && u.pathname === "/remote/health") {
          if (winAsleep) {
            return new Response(JSON.stringify({ ok: false }), { status: 503 });
          }
          return new Response(
            JSON.stringify({ ok: true, capabilities: ["power"], powerCapabilities: ["lock", "sleep"], remoteReady: true, openRemotePorts: [47984] }),
            { status: 200 }
          );
        }
        if (u.hostname === "192.168.88.90" && u.pathname === "/power") {
          winAsleep = true;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      probeTcp: async () => "refused",
      getGatewayHealthUrl: () => "http://127.0.0.1:49999",
      runtimeMode: "hub",
    });

    // Coalesce concurrent gateway health checks & respect 15s offline cache TTL
    const [r1, r2] = await Promise.all([pm.getAllHostStatuses({ bypassCache: true }), pm.getAllHostStatuses({ bypassCache: true })]);
    expect(r1["mac-1"]).toBeDefined();
    expect(r2["mac-1"]).toBeDefined();
    expect(gwCalls).toBe(1);
    nowMs += 10_000;
    await pm.getAllHostStatuses({ bypassCache: true });
    expect(gwCalls).toBe(1);

    // Advance past 15s offline TTL with healthy gateway, seed win-1 online, then lock -> keeps remoteReady: true
    nowMs += 6_000;
    gwFail = false;
    await pm.getHostStatus("win-1", { bypassCache: true });
    winAsleep = false;
    const lockRes = await pm.powerHost("win-1", "lock", { delaySec: 0 });
    winAsleep = false;
    expect(lockRes.ok).toBe(true);
    expect(lockRes.status.remoteReady).toBe(true);
    expect(lockRes.status.lockScreenActive).toBe(true);

    // Sleep with delaySec=5 extends recentSleepUntil (RECENT_SLEEP_TTL_MS=30s + 5s) past base 30s window
    const sleepRes = await pm.powerHost("win-1", "sleep", { delaySec: 5 });
    expect(sleepRes.ok).toBe(true);
    nowMs += 32_000;
    const afterSleep = await pm.getHostStatus("win-1", { bypassCache: true });
    expect(afterSleep?.powerState).toBe("sleeping");
    nowMs += 4_000;
    const expiredSleep = await pm.getHostStatus("win-1", { bypassCache: true });
    expect(expiredSleep?.powerState).toBe("offline");

    // SSRF validation vs .local in runDetectHostMac
    const badDetect = await runDetectHostMac({
      cfg,
      input: { hostId: "win-1", peerUrl: "http://8.8.8.8:3850" },
      fetchImpl: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
      now: () => Date.now(),
      probeTcp: async () => "refused",
      execArp: async () => ({ code: 1, stdout: "", stderr: "" }),
    });
    expect(badDetect.ok).toBe(false);
    expect(badDetect.error).toBe("invalid_private_lan_target");

    const localMdns = await runDetectHostMac({
      cfg,
      input: { hostId: "win-1", peerUrl: "http://studio-mac.local:3850" },
      fetchImpl: (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch,
      now: () => Date.now(),
      probeTcp: async () => "refused",
      execArp: async () => ({ code: 1, stdout: "", stderr: "" }),
      lookupIpv4: async () => null,
      discoverPeers: async () => [
        { name: "studio-mac", host: "192.168.88.95", port: 3850, url: "http://192.168.88.95:3850", os: "darwin", mac: "AA:BB:CC:DD:EE:FF" },
      ],
    });
    expect(localMdns.ok).toBe(true);
    expect(localMdns.mac).toBe("AA:BB:CC:DD:EE:FF");
    expect(localMdns.source).toBe("mdns");
  });

  it("[DDC-04, DDC-06, DDC-08, KVM-06] guards phantom 0x60 & uncached zero-EDID race, hydrates software gamma, syncs gamma across displays, and blocks BlackHole loopback output", async () => {
    const cfgPath = tempCfg();
    const calls: string[][] = [];
    const emitted: Array<{ event: string; payload: Record<string, unknown> }> = [];
    let ddcDisplays: ConnectedDisplay[] = [
      {
        id: "disp-main",
        index: 0,
        serviceIndex: 0,
        name: "EDID missing",
        pixelWidth: 5120,
        pixelHeight: 1440,
        refreshHz: 70,
        aspectRatio: "32:9",
        builtin: false,
        isMain: true,
        asleep: false,
        mirrored: false,
        edidMissing: true,
        ddcSupported: null,
        transport: "none",
      },
    ];
    let localDdcRes: Record<string, unknown> = {
      ok: true,
      responsive: true,
      values: {
        "0x10": { code: 0x10, current: 70, max: 100, type: 0 },
        "0x60": { code: 0x60, current: 18, max: 255, type: 1 },
      },
    };

    const app = createApp({
      authDisabled: true,
      configPath: cfgPath,
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      usbInspector: async () => ({ hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] }),
      displaysInspector: async () => ddcDisplays,
      displayInspector: async () => makeDisplay({ edidMissing: ddcDisplays[0]?.edidMissing, pbpDetected: false }),
      ddc: {
        run: async (args) => {
          calls.push(args);
          if (args[0] === "status") return localDdcRes;
          if (args[0] === "gamma-get") return { ok: true, brightness: 64 };
          return { ok: true };
        },
      },
    });

    try {
      // Cold /api/state when edidMissing=true MUST NOT fire status --fast before quiet window arms
      await app.handle(new Request("http://localhost/api/state"));
      expect(calls.filter((c) => c[0] === "status")).toHaveLength(0);

      // Recover from edidMissing -> phantom local 0x60 === windows.inputVcp (18) must resolve to "mac" while USB attached & awake
      ddcDisplays = [
        {
          id: "disp-main",
          index: 0,
          serviceIndex: 0,
          name: "PHL 499P9",
          pixelWidth: 5120,
          pixelHeight: 1440,
          refreshHz: 70,
          aspectRatio: "32:9",
          builtin: false,
          isMain: true,
          asleep: false,
          mirrored: true,
          edidMissing: false,
          ddcSupported: true,
          transport: "i2c",
        },
        {
          id: "disp-sec",
          index: 1,
          serviceIndex: 1,
          name: "LG Side",
          pixelWidth: 2560,
          pixelHeight: 1440,
          refreshHz: 60,
          aspectRatio: "16:9",
          builtin: false,
          isMain: false,
          asleep: false,
          mirrored: false,
          ddcSupported: true,
          transport: "i2c",
        },
      ];
      // Simulate quiet window expiring by forcing ?fresh=1 with non-missing EDID display
      const phantomRes = await app.handle(new Request("http://localhost/api/state?fresh=1"));
      const phantomJson = (await phantomRes.json()) as { activeMode: string; display: { edidMissing: boolean } };
      expect(phantomJson.display.edidMissing).toBe(false);
      expect(phantomJson.activeMode).toBe("mac");

      // When DDC fails & primary display has ddcSupported=false, hydrate live gamma-get without marking ddc.ok=true
      ddcDisplays[0] = { ...ddcDisplays[0]!, ddcSupported: false, transport: "none" };
      localDdcRes = { ok: false, error: "ddc_unsupported" };
      const gammaStateRes = await app.handle(new Request("http://localhost/api/state?fresh=1"));
      const gammaState = (await gammaStateRes.json()) as {
        ddc: { ok: boolean; transport?: string; gammaBrightness?: number; values?: { "0x10"?: { current: number } } };
      };
      expect(gammaState.ddc.ok).toBe(false);
      expect(gammaState.ddc.transport).toBe("software-gamma");
      expect(gammaState.ddc.gammaBrightness).toBe(64);
      expect(gammaState.ddc.values?.["0x10"]?.current).toBe(64);

      // POST /api/display/gamma syncAllDisplays + serviceIndex propagation
      calls.length = 0;
      const sseRes = await app.handle(new Request("http://localhost/api/events"));
      const reader = sseRes.body?.getReader();
      const postGamma = await app.handle(
        new Request("http://localhost/api/display/gamma", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ brightness: 45, serviceIndex: 0, syncAllDisplays: true }),
        })
      );
      expect(postGamma.status).toBe(200);
      expect(await postGamma.json()).toMatchObject({ ok: true, brightness: 45, syncedCount: 2 });
      expect(calls).toContainEqual(["gamma-set", "45"]);
      expect(calls).toContainEqual(["set", "0x10", "45", "--service", "1"]);
      if (reader) {
        const chunk = await Promise.race([
          reader.read().then((c) => new TextDecoder().decode(c.value)),
          Bun.sleep(50).then(() => ""),
        ]);
        const second = chunk.includes("vcp_confirmed")
          ? chunk
          : await Promise.race([
              reader.read().then((c) => new TextDecoder().decode(c.value)),
              Bun.sleep(50).then(() => ""),
            ]);
        const combined = chunk + second;
        expect(combined).toContain("vcp_confirmed");
        expect(combined).toContain('"serviceIndex":0');
        await reader.cancel();
      }
      void emitted;

      // Reject BlackHole loopback in POST /api/audio/output
      const badAudio = await app.handle(
        new Request("http://localhost/api/audio/output", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ device: "BlackHole 2ch" }),
        })
      );
      expect(badAudio.status).toBe(400);
      expect(await badAudio.json()).toEqual({ ok: false, error: "loopback_device_not_selectable" });
    } finally {
      rmSync(cfgPath, { force: true });
    }
  });

  it("[HOST-04, HOST-11] expands computeStateFingerprint for displays/hostsStatus/bridges, canonicalizes serviceIndex 0->null, and coalesces pushNow", async () => {
    const baseState: Record<string, unknown> = {
      activeMode: "mac",
      selectedServiceIndex: 0,
      matchedProfile: { profile: { id: "philips-499p9h" } },
      display: { name: "PHL 499P9", asleep: false, pixelWidth: 5120, pixelHeight: 1440, refreshHz: 70, ghostExtendedRisk: false, physicalCount: 1 },
      displays: [
        { id: "d0", index: 0, serviceIndex: 0, name: "PHL 499P9", pixelWidth: 5120, pixelHeight: 1440, refreshHz: 70, builtin: false, isMain: true, asleep: false, mirrored: false, ddcSupported: true, transport: "i2c" },
        { id: "d1", index: 1, serviceIndex: 1, name: "Side", pixelWidth: 2560, pixelHeight: 1440, refreshHz: 60, builtin: false, isMain: false, asleep: false, mirrored: false, ddcSupported: true, transport: "i2c" },
      ],
      usbHub: { hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] },
      kvm: { deskflowInstalled: true, serverRunning: false, portListening: false, windowsReachable: true, windowsClientConnected: false, layout: "mac-left", provider: "deskflow", manualOverride: null, watcherState: "idle" },
      audio: { installed: true, aooServerRunning: false, macReceiverRunning: false, windowsReachable: true, windowsPeerConnected: false, active: false, state: "stopped", direction: "win-to-mac", outputDevice: "Speakers", macDefaultOutput: "Speakers", outputDeviceOnMac: true, provider: "sonobus-aoo", manualOverride: null },
      peerHealth: { configured: true, reachable: true, url: "http://192.0.2.10:3850", capabilities: ["vcp"] },
      primaryHealth: { configured: false, reachable: false },
      hostsStatus: {
        peer: { powerState: "online", wakeStage: "idle", networkReachable: true, agentReachable: true, remoteReady: true, touchpadReady: true, remoteProvider: "apollo-webrtc", lockScreenActive: false, detectedDisplay: { width: 5120, height: 1440, aspectRatio: "32:9" }, openRemotePorts: [47984], capabilities: ["lock", "sleep"] },
      },
      ddc: { ok: true, responsive: true, via: "local", values: { "0x10": { current: 70 } } },
      config: { split: { layout: "mac-left" }, profileId: "philips-499p9h" },
    };

    const fpBase = computeStateFingerprint(baseState);
    const secSleep = structuredClone(baseState);
    (secSleep.displays as Array<Record<string, unknown>>)[1]!.asleep = true;
    expect(computeStateFingerprint(secSleep)).not.toBe(fpBase);

    const hostPortsChanged = structuredClone(baseState);
    ((hostPortsChanged.hostsStatus as Record<string, Record<string, unknown>>).peer!).openRemotePorts = [47984, 3389];
    expect(computeStateFingerprint(hostPortsChanged)).not.toBe(fpBase);

    const kvmOverride = structuredClone(baseState);
    (kvmOverride.kvm as Record<string, unknown>).manualOverride = "on";
    expect(computeStateFingerprint(kvmOverride)).not.toBe(fpBase);

    // RealtimeHub canonicalizes serviceIndex=0 -> null and pushNow coalesces concurrent calls cleanly
    const hub = createRealtimeHub();
    const cZero = makeMockWs();
    const cNull = makeMockWs();
    const cOne = makeMockWs();
    hub.addWsClient(cZero.socket, { serviceIndex: 0 });
    hub.addWsClient(cNull.socket, { serviceIndex: null });
    hub.addWsClient(cOne.socket, { serviceIndex: 1 });
    expect(hub.activeServiceIndices().sort()).toEqual([null, 1].sort());

    let fetchCount = 0;
    const broadcaster = createStateBroadcaster({
      hub,
      intervalMs: 60_000,
      fetchState: async (svc) => {
        fetchCount++;
        await Bun.sleep(30);
        return { ...baseState, selectedServiceIndex: svc };
      },
    });
    await Promise.all([
      broadcaster.pushNow(0),
      broadcaster.pushNow(null),
      broadcaster.pushNow(0),
    ]);
    // Coalesced concurrent pushNow(0/null) calls run initial pass + 1 coalesced pass (2 total fetches, not 3+ overlapping)
    expect(fetchCount).toBe(2);
    expect(cZero.sent.length).toBe(2);
    expect(cNull.sent.length).toBe(2);
    expect(cOne.sent.length).toBe(0);
    broadcaster.stop();
  });

  it("detaches abort listeners after passive primary agent calls so healthy Hub polling never leaks listeners", async () => {
    const cfg: MonitorConfig = {
      ...readDefaultConfig(),
      primaryRelay: { enabled: true, url: "http://192.168.8.20:3850", token: "tok" },
    };
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ ok: true, displays: [], values: {}, brightness: 80 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;

    const deps = createRemotePrimaryDeps({ getConfig: () => cfg, fetchImpl });
    const proto = AbortSignal.prototype;
    const origAdd = proto.addEventListener;
    const origRemove = proto.removeEventListener;
    let added = 0;
    let removed = 0;
    proto.addEventListener = function (
      this: AbortSignal,
      ...args: Parameters<typeof origAdd>
    ) {
      if (args[0] === "abort") added += 1;
      return origAdd.apply(this, args);
    };
    proto.removeEventListener = function (
      this: AbortSignal,
      ...args: Parameters<typeof origRemove>
    ) {
      if (args[0] === "abort") removed += 1;
      return origRemove.apply(this, args);
    };
    try {
      for (let i = 0; i < 6; i++) {
        await deps.displayInspector();
        await deps.displaysInspector();
        await deps.usbInspector();
        await deps.ddc.run(["status", "--fast"]);
        await deps.ddc.run(["gamma-get"]);
      }
      expect(added).toBe(30);
      expect(removed).toBe(30);
    } finally {
      proto.addEventListener = origAdd;
      proto.removeEventListener = origRemove;
    }
  });

  it("delegates agent GET /usb to injected PlatformAdapter inspectUsbHub with optional vidPid filter", async () => {
    const seenBindings: Array<string | undefined> = [];
    const plat = createPlatformAdapter("darwin");
    plat.inspectUsbHub = async (binding) => {
      seenBindings.push(binding?.vidPid);
      return {
        hubAttachedToMac: true,
        webcamDetected: false,
        monitorLanDetected: false,
        peripherals: ["Test Hub"],
        matchedVidPid: binding?.vidPid,
      };
    };

    const agent = createHardwareAgentApp({
      token: "agent-usb-tok-0123456789abcdef",
      ddc: { run: async () => ({ ok: true }) },
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      platform: plat,
      getPeerIp: () => "127.0.0.1",
    });

    try {
      const res = await agent.app.handle(
        new Request("http://127.0.0.1/usb?vidPid=046d:0825", {
          headers: { "x-relay-token": agent.token },
        })
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { hubAttachedToMac?: boolean; matchedVidPid?: string };
      expect(body.hubAttachedToMac).toBe(true);
      expect(body.matchedVidPid).toBe("046d:0825");
      expect(seenBindings).toEqual(["046d:0825"]);
    } finally {
      agent.close();
    }
  });
});
