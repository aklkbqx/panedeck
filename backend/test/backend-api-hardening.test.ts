import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { createAudioController } from "../src/audio";
import { matchesAudioDevice } from "../src/audio-helpers";
import { createAuthManager } from "../src/auth";
import { resolveRpContext } from "../src/auth-net";
import {
  createConfigStore,
  defaultAudioConfig,
  defaultSplitConfig,
  type AudioShareConfig,
  type SplitModeConfig,
} from "../src/config";
import { sanitizeMode, sanitizeSplit } from "../src/config-sanitize";
import { createKvmController } from "../src/kvm";
import { SystemLogger } from "../src/logger";
import { isMonitorGenStale, monitorKeyFor, nextMonitorGen } from "../src/server/mode/concurrency";
import { createRealtimeHub, MAX_SSE_BACKPRESSURE_STRIKES } from "../src/server/realtime-hub";
import { createStateBroadcaster } from "../src/server/state-broadcaster";
import { createMonitorPowerSaveController } from "../src/server/vcp-routing";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

function cookieJar(setCookies: string[]): string {
  return setCookies
    .filter((c) => !c.includes("Max-Age=0"))
    .map((c) => c.split(";")[0]!)
    .join("; ");
}

describe("Backend API Audit Hardening Regressions", () => {
  it("resolves HTTPS reverse-proxy rpID over default loopback publicHost, prevents tunnel self-lockout, and enforces Step-Up + token rotation semantics", async () => {
    const reqHttps = new Request("http://127.0.0.1:3190/api/auth/passkey/register/options", {
      headers: { host: "rig.aklkbqx.com", "x-forwarded-proto": "https" },
    });
    const rp = resolveRpContext(reqHttps, "http://127.0.0.1:3190", true);
    expect(rp.rpID).toBe("rig.aklkbqx.com");
    expect(rp.expectedOrigins).toContain("https://rig.aklkbqx.com");

    const dir = mkdtempSync(join(tmpdir(), "panedeck-auth-hard-"));
    const cfg = tempCfg();
    const auth = createAuthManager({
      enabled: true,
      configDir: dir,
      stateDir: dir,
      tokenOverride: "env-master-token-override-secret-1234567890",
      trustedProxies: ["127.0.0.1"],
    });
    let peerIp = "127.0.0.1";
    const app = createApp({
      auth,
      port: 3190,
      configPath: cfg,
      getPeerIp: () => peerIp,
      ddc: { run: async () => ({ ok: true }) },
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({ hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] }),
    });

    try {
      const admin = auth.issueSession({
        authMethod: "token",
        clientIp: "127.0.0.1",
        userAgent: "AdminBrowser",
        secure: false,
        grantInitialStepUp: true,
      });
      const stolenTokenSession = auth.issueSession({
        authMethod: "token",
        clientIp: "198.51.100.20",
        userAgent: "StolenTokenSession",
        secure: false,
      });
      const adminJar = cookieJar(admin.setCookies);

      // Tunnel tier allows both publicHost HTTPS origin and direct loopback same-host origin (no self-lockout)
      const setTunnelRes = await app.handle(
        new Request("http://127.0.0.1:3190/api/config", {
          method: "PUT",
          headers: {
            host: "127.0.0.1:3190",
            origin: "http://127.0.0.1:3190",
            cookie: adminJar,
            "x-panedeck-csrf": admin.csrfToken,
            "content-type": "application/json",
          },
          body: JSON.stringify({ securityTier: "tunnel", publicHost: "https://rig.aklkbqx.com" }),
        })
      );
      expect(setTunnelRes.status).toBe(200);

      // Direct loopback mutation still works in tunnel tier, while cross-origin is rejected
      const loopbackPost = await app.handle(
        new Request("http://127.0.0.1:3190/api/vcp", {
          method: "POST",
          headers: {
            host: "127.0.0.1:3190",
            origin: "http://127.0.0.1:3190",
            cookie: adminJar,
            "x-panedeck-csrf": admin.csrfToken,
            "content-type": "application/json",
          },
          body: JSON.stringify({ code: "0x10", value: 65 }),
        })
      );
      expect(loopbackPost.status).toBe(200);

      const evilPost = await app.handle(
        new Request("https://rig.aklkbqx.com/api/vcp", {
          method: "POST",
          headers: {
            host: "rig.aklkbqx.com",
            "x-forwarded-proto": "https",
            origin: "https://evil.example.com",
            cookie: adminJar,
            "x-panedeck-csrf": admin.csrfToken,
            "content-type": "application/json",
          },
          body: JSON.stringify({ code: "0x10", value: 65 }),
        })
      );
      expect(evilPost.status).toBe(403);

      // Changing audio.windowsSshAlias requires Step-Up; non-stepped session gets 403
      const nonStep = auth.issueSession({
        authMethod: "pair",
        clientIp: "127.0.0.1",
        userAgent: "NoStep",
        secure: false,
        grantInitialStepUp: false,
      });
      const sshBlocked = await app.handle(
        new Request("http://127.0.0.1:3190/api/config", {
          method: "PUT",
          headers: {
            host: "127.0.0.1:3190",
            origin: "http://127.0.0.1:3190",
            cookie: cookieJar(nonStep.setCookies),
            "x-panedeck-csrf": nonStep.csrfToken,
            "content-type": "application/json",
          },
          body: JSON.stringify({ audio: { windowsSshAlias: "evil-box" } }),
        })
      );
      expect(sshBlocked.status).toBe(403);

      // Sending back unchanged redacted hosts with a non-sensitive edit must NOT false-trigger Step-Up
      const cfgGet = (await (
        await app.handle(
          new Request("http://127.0.0.1:3190/api/config", {
            headers: { host: "127.0.0.1:3190", cookie: cookieJar(nonStep.setCookies) },
          })
        )
      ).json()) as { config: { hosts: unknown[] } };
      const benignSave = await app.handle(
        new Request("http://127.0.0.1:3190/api/config", {
          method: "PUT",
          headers: {
            host: "127.0.0.1:3190",
            origin: "http://127.0.0.1:3190",
            cookie: cookieJar(nonStep.setCookies),
            "x-panedeck-csrf": nonStep.csrfToken,
            "content-type": "application/json",
          },
          body: JSON.stringify({ monitorName: "My Studio Monitor", hosts: cfgGet.config.hosts }),
        })
      );
      expect(benignSave.status).toBe(200);

      // Raw Response /api/logs/export carries strict base security headers
      const exportRes = await app.handle(
        new Request("http://127.0.0.1:3190/api/logs/export", {
          headers: { host: "127.0.0.1:3190", cookie: adminJar },
        })
      );
      expect(exportRes.status).toBe(200);
      expect(exportRes.headers.get("x-frame-options")).toBe("DENY");
      expect(exportRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(exportRes.headers.get("content-security-policy")).toBeTruthy();

      // Token rotation revokes OTHER token sessions, keeps caller alive, and reports envOverrideWarning
      const rotRes = await app.handle(
        new Request("http://127.0.0.1:3190/api/auth/token/rotate", {
          method: "POST",
          headers: {
            host: "127.0.0.1:3190",
            origin: "http://127.0.0.1:3190",
            cookie: adminJar,
            "x-panedeck-csrf": admin.csrfToken,
          },
        })
      );
      expect(rotRes.status).toBe(200);
      const rotJson = (await rotRes.json()) as { revokedTokenSessions: number; envOverrideWarning?: boolean };
      expect(rotJson.revokedTokenSessions).toBe(1);
      expect(rotJson.envOverrideWarning).toBe(true);
      expect(auth.isSessionActive(stolenTokenSession.session.sid)).toBe(false);
      expect(auth.isSessionActive(admin.session.sid)).toBe(true);

      // Passkey login/options is rate-limited per IP (21st call returns 429)
      peerIp = "198.51.100.77";
      let hit429 = false;
      for (let i = 0; i < 25; i++) {
        const optRes = await app.handle(
          new Request("http://127.0.0.1:3190/api/auth/passkey/login/options", {
            method: "POST",
            headers: { host: "127.0.0.1:3190", origin: "http://127.0.0.1:3190" },
          })
        );
        if (optRes.status === 429) {
          hit429 = true;
          break;
        }
      }
      expect(hit429).toBe(true);
    } finally {
      auth.close();
      rmSync(dir, { recursive: true, force: true });
      rmSync(cfg, { force: true });
    }
  });

  it("persists monitor 0x10 dim state, aborts dim on unreadable 0x10, refcounts overlapping sessions, retries failed restore, and recovers after crash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "panedeck-dim-"));
    const stateFile = join(dir, "monitor-dim-state.json");
    const store = createConfigStore(join(dir, "config.json"));
    store.update((cur) => ({
      hosts: cur.hosts.map((h) =>
        h.id === "primary"
          ? { ...h, remote: { enabled: true, provider: "apollo-webrtc", dimPhysicalMonitor: true } }
          : h
      ),
    }));
    const writes: Array<{ code: string; value: number }> = [];
    let readOk = false;
    let currentBrightness = 78;
    let writeOk = true;

    const logger = new SystemLogger({ filePath: "" });
    const ctrl = createMonitorPowerSaveController({
      getConfig: () => store.read(),
      stateFilePath: stateFile,
      invalidateDdcCache: () => {},
      logger,
      readBestVcp: async () =>
        readOk ? { ok: true, via: "local" as const, current: currentBrightness } : { ok: false, via: "local" as const },
      writeBestVcp: async (_cfg, code, value) => {
        writes.push({ code, value });
        return { ok: writeOk, via: "local" as const, durationMs: 1 };
      },
    });

    try {
      // 0. Non-virtualDisplay dim is skipped and returns false (never pollutes RemoteController.dimmedHosts)
      expect(
        await ctrl.handleMonitorPowerSave({ action: "dim", hostId: "primary", remoteSessionId: "s0", virtualDisplay: false })
      ).toBe(false);
      // 1. Unreadable 0x10 aborts dim rather than defaulting to 70 and returns false
      expect(
        await ctrl.handleMonitorPowerSave({ action: "dim", hostId: "primary", remoteSessionId: "s1", virtualDisplay: true })
      ).toBe(false);
      expect(writes).toEqual([]);
      expect(ctrl.savedMonitorBrightness.size).toBe(0);

      // 1b. Failed 0x10=0 write cleans up state and returns false
      readOk = true;
      writeOk = false;
      expect(
        await ctrl.handleMonitorPowerSave({ action: "dim", hostId: "primary", remoteSessionId: "s1", virtualDisplay: true })
      ).toBe(false);
      expect(ctrl.savedMonitorBrightness.size).toBe(0);
      expect(existsSync(stateFile)).toBe(false);
      writes.length = 0;

      // 2. Readable 0x10 dims to 0, persists state file, and returns true
      writeOk = true;
      expect(
        await ctrl.handleMonitorPowerSave({ action: "dim", hostId: "primary", remoteSessionId: "s1", virtualDisplay: true })
      ).toBe(true);
      expect(writes).toEqual([{ code: "0x10", value: 0 }]);
      expect(existsSync(stateFile)).toBe(true);

      // 3. Second overlapping session increments refcount without re-writing 0x10 and returns true
      expect(
        await ctrl.handleMonitorPowerSave({ action: "dim", hostId: "primary", remoteSessionId: "s2", virtualDisplay: true })
      ).toBe(true);
      expect(writes).toHaveLength(1);

      // First restore decrements refcount only (stays dimmed for session 2) and returns true
      expect(
        await ctrl.handleMonitorPowerSave({ action: "restore", hostId: "primary", remoteSessionId: "s1", virtualDisplay: true })
      ).toBe(true);
      expect(writes).toHaveLength(1);

      // 4. Failed final restore returns false so RemoteController retains dimmedHosts entry for retry
      writeOk = false;
      expect(
        await ctrl.handleMonitorPowerSave({ action: "restore", hostId: "primary", remoteSessionId: "s2", virtualDisplay: true })
      ).toBe(false);
      expect(writes).toHaveLength(2);
      expect(existsSync(stateFile)).toBe(true);

      // 4b. Retry on same controller returns true once DDC succeeds, and no-op restore returns true
      writeOk = true;
      expect(
        await ctrl.handleMonitorPowerSave({ action: "restore", hostId: "primary", remoteSessionId: "s2", virtualDisplay: true })
      ).toBe(true);
      expect(existsSync(stateFile)).toBe(false);
      expect(
        await ctrl.handleMonitorPowerSave({ action: "restore", hostId: "primary", remoteSessionId: "s2", virtualDisplay: true })
      ).toBe(true);

      // 5. Re-dim then simulate process crash & restart: fresh controller recovers persisted 78 and removes state file
      expect(
        await ctrl.handleMonitorPowerSave({ action: "dim", hostId: "primary", remoteSessionId: "s3", virtualDisplay: true })
      ).toBe(true);
      expect(existsSync(stateFile)).toBe(true);
      const recoveredWrites: Array<{ code: string; value: number }> = [];
      const restartedCtrl = createMonitorPowerSaveController({
        getConfig: () => store.read(),
        stateFilePath: stateFile,
        invalidateDdcCache: () => {},
        logger,
        readBestVcp: async () => ({ ok: true, via: "local" as const, current: 0 }),
        writeBestVcp: async (_cfg, code, value) => {
          recoveredWrites.push({ code, value });
          return { ok: true, via: "local" as const, durationMs: 1 };
        },
      });
      await restartedCtrl.recoverPendingRestores();
      expect(recoveredWrites).toEqual([{ code: "0x10", value: 78 }]);
      expect(existsSync(stateFile)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves partial sanitizeMode/sanitizeSplit fields, avoids host clobbering, and recovers corrupt config JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "panedeck-cfg-hard-"));
    const cfgPath = join(dir, "config.json");
    try {
      const store = createConfigStore(cfgPath);
      const base = store.read();

      // Partial sanitizeMode preserves existing optional values; explicit null clears
      const withVals = sanitizeMode(
        { inputVcp: 15, brightness: 80, usbVcp: "0xE7", usbValue: 2, usbBounceInputVcp: 16 },
        base.modes.mac
      );
      const partialMode = sanitizeMode({ label: "Studio Mac" }, withVals);
      expect(partialMode.brightness).toBe(80);
      expect(partialMode.usbVcp).toBe("0xE7");
      expect(partialMode.usbValue).toBe(2);
      expect(partialMode.usbBounceInputVcp).toBe(16);
      const clearedMode = sanitizeMode({ brightness: null, usbVcp: "", usbValue: null }, partialMode);
      expect(clearedMode.brightness).toBeNull();
      expect(clearedMode.usbVcp).toBe("");
      expect(clearedMode.usbValue).toBeNull();

      // Partial sanitizeSplit preserves paired VCP & custom subtitle
      const customSplit = sanitizeSplit(
        { subtitle: "My Custom PBP", pbpOnVcp: "0xE9", pbpOnValue: 2 },
        base.split
      );
      const partialSplit = sanitizeSplit({ pbpOnValue: 3 }, customSplit);
      expect(partialSplit.pbpOnVcp).toBe("0xE9");
      expect(partialSplit.pbpOnValue).toBe(3);
      expect(partialSplit.subtitle).toBe("My Custom PBP");

      // Hosts edits are NOT clobbered when unchanged modes are sent alongside
      const updated = store.patch({
        modes: base.modes,
        hosts: base.hosts.map((h) => (h.id === "peer" ? { ...h, label: "Gaming Rig", inputVcp: 18 } : h)),
      });
      expect(updated.hosts.find((h) => h.id === "peer")?.label).toBe("Gaming Rig");
      expect(updated.modes.windows.label).toBe("Gaming Rig");
      expect(updated.modes.windows.inputVcp).toBe(18);

      // Corrupt JSON is backed up and replaced cleanly with default config
      writeFileSync(cfgPath, "{ broken json !!!", "utf8");
      const freshStore = createConfigStore(cfgPath);
      const recovered = freshStore.read();
      expect(recovered.schemaVersion).toBe(2);
      expect(readdirSync(dir).some((f) => f.startsWith("config.json.corrupt-"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("negative-caches failed local DDC, coalesces ?service=0, exposes GET /api/display/gamma, relay-annotated /api/displays, and /api/peers/discover?timeoutMs", async () => {
    const cfg = tempCfg();
    let ddcStatusCalls = 0;
    let discoverTimeoutSeen = 0;
    const gammaArgsSeen: string[][] = [];

    const app = createApp({
      authDisabled: true,
      configPath: cfg,
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      ddc: {
        run: async (args) => {
          if (args[0] === "status") {
            ddcStatusCalls++;
            return { ok: false, error: "No responsive external DDC endpoint" };
          }
          if (args[0] === "gamma-get") {
            gammaArgsSeen.push(args);
            if (args.includes("broken-disp")) return { ok: false, error: "display_not_found" };
            return { ok: true, brightness: 82 };
          }
          return { ok: true };
        },
      },
      displayInspector: async () => makeDisplay(),
      displaysInspector: async () => [
        {
          id: "ext-0",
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
          mirrored: false,
          ddcSupported: false,
          transport: "none",
        },
      ],
      usbInspector: async () => ({ hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] }),
      peerDiscoverer: async (timeoutMs) => {
        discoverTimeoutSeen = timeoutMs ?? 0;
        return [];
      },
      fetchImpl: (async (url: string | URL | Request) => {
        const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url);
        if (u.pathname === "/health") {
          return new Response(JSON.stringify({ ok: true, version: "1.0.0", capabilities: ["vcp"] }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }) as typeof fetch,
    });

    try {
      // Negative cache prevents re-probing failed local DDC on back-to-back /api/state and ?service=0
      await app.handle(new Request("http://localhost/api/state"));
      await app.handle(new Request("http://localhost/api/state?service=0"));
      expect(ddcStatusCalls).toBe(1);

      // GET /api/display/gamma succeeds with transport:"software-gamma" and returns 502 on error
      const gOk = await app.handle(new Request("http://localhost/api/display/gamma?display=ext-0"));
      expect(gOk.status).toBe(200);
      expect(await gOk.json()).toMatchObject({ ok: true, brightness: 82, transport: "software-gamma" });
      expect(gammaArgsSeen).toEqual([["gamma-get", "--display", "ext-0"]]);

      const gErr = await app.handle(new Request("http://localhost/api/display/gamma?display=broken-disp"));
      expect(gErr.status).toBe(502);

      // GET /api/displays annotates windows-relay support when Peer Relay is configured & reachable
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ peerRelay: { enabled: true, windowsUrl: "http://192.0.2.210:3850", token: "tok" } }),
        })
      );
      const dispsJson = (await (await app.handle(new Request("http://localhost/api/displays"))).json()) as {
        displays: Array<{ ddcSupported: boolean; transport: string }>;
      };
      expect(dispsJson.displays[0]?.ddcSupported).toBe(true);
      expect(dispsJson.displays[0]?.transport).toBe("windows-relay");

      // GET /api/peers/discover clamps timeoutMs to 200..5000
      await app.handle(new Request("http://localhost/api/peers/discover?timeoutMs=99999"));
      expect(discoverTimeoutSeen).toBe(5000);
      await app.handle(new Request("http://localhost/api/peers/discover?timeoutMs=50"));
      expect(discoverTimeoutSeen).toBe(200);
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("evicts stalled SSE clients, recovers broadcaster errors, scopes per-monitor gens, guards autoManageDeskflow=false, and pre-validates /api/macro", async () => {
    // 1. SSE backpressure eviction
    const hub = createRealtimeHub();
    let closedCalled = false;
    const stalledCtrl = {
      desiredSize: 0,
      enqueue: () => {},
      close: () => {
        closedCalled = true;
      },
    } as unknown as ReadableStreamDefaultController<Uint8Array>;
    hub.addSseClient(stalledCtrl);
    for (let i = 0; i < MAX_SSE_BACKPRESSURE_STRIKES; i++) {
      hub.emit("vcp_confirmed", { code: "0x10", value: i });
    }
    expect(closedCalled).toBe(true);
    expect(hub.sseClients.size).toBe(0);

    // 2. StateBroadcaster handles fetchState throw cleanly without unhandled rejection
    const sent: string[] = [];
    hub.addWsClient({ send: (d) => sent.push(d), close: () => {} }, { serviceIndex: null });
    let shouldThrow = true;
    const broadcaster = createStateBroadcaster({
      hub,
      fetchState: async () => {
        if (shouldThrow) throw new Error("transient_hw_error");
        return { activeMode: "mac" };
      },
    });
    await broadcaster.tick(true);
    expect(sent).toHaveLength(0);
    shouldThrow = false;
    await broadcaster.tick(true);
    expect(sent).toHaveLength(1);
    broadcaster.stop();

    // 3. Per-monitor concurrency key & generation isolation
    expect(monitorKeyFor(undefined)).toBe("svc:0");
    expect(monitorKeyFor(0)).toBe("svc:0");
    expect(monitorKeyFor(1)).toBe("svc:1");
    const fakeRuntime = { transitionGen: 0 } as Parameters<typeof nextMonitorGen>[0];
    const g0 = nextMonitorGen(fakeRuntime, "svc:0");
    const g1 = nextMonitorGen(fakeRuntime, "svc:1");
    expect(isMonitorGenStale(fakeRuntime, "svc:0", g0)).toBe(false);
    expect(isMonitorGenStale(fakeRuntime, "svc:1", g1)).toBe(false);
    const g0Next = nextMonitorGen(fakeRuntime, "svc:0");
    expect(isMonitorGenStale(fakeRuntime, "svc:0", g0)).toBe(true);
    expect(isMonitorGenStale(fakeRuntime, "svc:0", g0Next)).toBe(false);
    expect(isMonitorGenStale(fakeRuntime, "svc:1", g1)).toBe(false);

    // 4. Split Phase 2 with autoManageDeskflow=false leaves manually running Deskflow untouched & /api/macro pre-validates
    const cfg = tempCfg();
    const mockKvm = makeMockKvm(true);
    const ddcWrites: string[][] = [];
    const app = createApp({
      authDisabled: true,
      configPath: cfg,
      kvm: mockKvm.controller,
      audio: makeMockAudio(false).controller,
      sleepMs: async () => {},
      ddc: {
        run: async (args) => {
          if (args[0] === "set") ddcWrites.push(args);
          return { ok: true, current: 15 };
        },
      },
      displayInspector: async () => makeDisplay({ pbpDetected: true }),
      usbInspector: async () => ({ hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] }),
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ split: { autoManageDeskflow: false, autoStartDeskflowOnSplit: false } }),
        })
      );
      const splitRes = await app.handle(new Request("http://localhost/api/mode/split?sync=1", { method: "POST" }));
      expect(splitRes.status).toBe(200);
      expect(mockKvm.events.filter((e) => e.startsWith("stop"))).toEqual([]);

      // /api/macro rejects a batch containing dangerous VCP 0x04 BEFORE writing earlier valid steps
      ddcWrites.length = 0;
      const macroRes = await app.handle(
        new Request("http://localhost/api/macro", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            actions: [
              { vcp: "0x10", value: 50 },
              { vcp: "0x04", value: 1 },
            ],
          }),
        })
      );
      expect(macroRes.status).toBe(400);
      expect(ddcWrites).toEqual([]);
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("dispatches KVM & Audio Peer Relay without SSH port 22, restores Mac audio from loopback on failed mac-to-win start, and tightens matchesAudioDevice", async () => {
    expect(matchesAudioDevice(["USB"], "USB Audio DAC")).toBe(false);
    expect(matchesAudioDevice(["Studio USB Audio DAC"], "USB Audio DAC")).toBe(true);
    expect(matchesAudioDevice(["BlackHole 2ch"], "BlackHole 2ch")).toBe(true);

    const peerRelay = { enabled: true, windowsUrl: "http://192.0.2.88:3850", token: "tok" };
    const relayPaths: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      relayPaths.push(new URL(String(input)).pathname);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    // KVM dispatches /kvm/start via Peer Relay even when windowsHost is empty & TCP 22/445 probeHost is false
    const kvmDir = mkdtempSync(join(tmpdir(), "panedeck-kvm-nosh-"));
    try {
      const splitCfg: SplitModeConfig = { ...defaultSplitConfig(), windowsHost: "" };
      let kvmListening = false;
      const kvm = createKvmController({
        paths: {
          dir: kvmDir,
          settingsFile: join(kvmDir, "Deskflow.conf"),
          layoutFile: join(kvmDir, "deskflow-server.conf"),
          plistPath: join(kvmDir, "org.deskflow.server.plist"),
        },
        binPath: "/fake/deskflow-core",
        exists: () => true,
        probeHost: async () => false,
        sleepMs: async () => {},
        fetchImpl: fakeFetch,
        exec: async (cmd) => {
          if (cmd[0] === "launchctl" && cmd[1] === "kickstart") kvmListening = true;
          if (cmd[0] === "netstat" && cmd[3] === "tcp") {
            return { code: 0, stdout: kvmListening ? "tcp4 0 0 *.24800 *.* LISTEN" : "", stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      });
      const kRes = await kvm.start(splitCfg, { manual: true, peerRelay });
      expect(kRes.ok).toBe(true);
      expect(kRes.windowsVia).toBe("windows-relay");
      expect(relayPaths).toContain("/kvm/start");
    } finally {
      rmSync(kvmDir, { recursive: true, force: true });
    }

    // Audio dispatches /audio/start via Peer Relay with probeHost=false, AND restores Mac output if mac-to-win start fails
    let macDefault = "Built-in Speakers";
    const audioCfg: AudioShareConfig = { ...defaultAudioConfig(), windowsHost: "", outputDevice: "External DAC" };
    const audio = createAudioController({
      exists: () => true,
      probeHost: async () => false,
      sleepMs: async () => {},
      fetchImpl: fakeFetch,
      inspectMacAudio: async () => ({
        defaultOutput: macDefault,
        outputs: ["Built-in Speakers", "BlackHole 2ch"],
        inputs: ["BlackHole 2ch"],
      }),
      setMacOutput: async (dev) => {
        macDefault = dev;
        return { ok: true, selected: dev };
      },
      writeTextFile: () => {},
      readTextFile: () => null,
      exec: async () => ({ code: 0, stdout: "", stderr: "" }), // Never binds ports -> startup fails
    });
    const aRes = await audio.start(audioCfg, { manual: true, direction: "mac-to-win", peerRelay });
    expect(aRes.ok).toBe(false);
    expect(aRes.windowsVia).toBe("windows-relay");
    expect(relayPaths).toContain("/audio/start");
    expect(macDefault).toBe("Built-in Speakers");
  });
});
