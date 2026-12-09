import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentInputStreamController, decodeAgentInputFrame } from "../src/agent-input";
import { createApp } from "../src/app";
import { createAuthManager, getDefaultAuthDirs } from "../src/auth";
import {
  BLOCKED_WAKE_PROBE_PORTS,
  createConfigStore,
  getDeskflowPaths,
  normalizeAllowedPeerUrl,
  resolveUserConfigDir,
  sanitizeHosts,
} from "../src/config";
import type { DdcRunner } from "../src/ddc";
import {
  createRemoteController,
  createTouchpadOnlyProvider,
  MAX_INPUT_FRAMES_PER_SEC,
  REMOTE_FRAME,
  REMOTE_RATE_LIMITS,
  REMOTE_WS_OPEN,
  validateBinaryInputFrame,
  WS_CLOSE_REMOTE_TAKEN_OVER,
  type GatewaySocketLike,
  type MonitorPowerSaveEvent,
  type RemoteProviderAdapter,
  type RemoteProviderSessionHandle,
  type RemoteSignalSocketLike,
} from "../src/remote";
import {
  deferProviderFramesUntilAuth,
  flushPendingProviderFrames,
} from "../src/remote/session-lifecycle";
import { createAppContext } from "../src/server/context";
import { createWsRoutes } from "../src/server/routes/ws";
import { createStateBroadcaster } from "../src/server/state-broadcaster";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

function cookieJarFromSetCookies(setCookies: string[]): string {
  return setCookies
    .filter((c) => !c.includes("Max-Age=0"))
    .map((c) => c.split(";")[0]!)
    .join("; ");
}

function makeTestSocket(): {
  socket: RemoteSignalSocketLike;
  sent: Array<string | Uint8Array>;
  closed: Array<{ code?: number; reason?: string }>;
} {
  const sent: Array<string | Uint8Array> = [];
  const closed: Array<{ code?: number; reason?: string }> = [];
  return {
    sent,
    closed,
    socket: {
      send: (d) => sent.push(typeof d === "string" ? d : new Uint8Array(d)),
      close: (code, reason) => closed.push({ code, reason }),
    },
  };
}

function makeTouchpadMockWs(initialReadyState = REMOTE_WS_OPEN) {
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const sent: Array<string | Uint8Array> = [];
  const ws: GatewaySocketLike = {
    readyState: initialReadyState,
    send: (d) => sent.push(d),
    close: () => {
      ws.readyState = 3;
    },
    addEventListener: (type, fn) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  };
  return { ws, sent };
}

function seedRemoteConfig(cfgPath: string, securityTier: "lan" | "tunnel" = "lan") {
  const store = createConfigStore(cfgPath);
  store.patch({
    securityTier,
    publicHost: securityTier === "tunnel" ? "https://remote.example.test" : "http://127.0.0.1",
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
    peerRelay: {
      enabled: true,
      windowsUrl: "http://192.168.8.200:3850",
      token: "peer-relay-tok-0123456789abcdef",
    },
    hosts: [
      {
        id: "primary",
        label: "Primary Mac",
        os: "macos",
        role: "primary",
        inputVcp: 15,
        ip: "192.168.8.20",
        remote: { enabled: true, provider: "apollo-webrtc", port: 47984, virtualDisplay: true, dimPhysicalMonitor: true },
      },
      {
        id: "peer",
        label: "Windows PC",
        os: "windows",
        role: "peer",
        inputVcp: 17,
        ip: "192.168.8.200",
        peerUrl: "http://192.168.8.200:3850",
        remote: { enabled: true, provider: "apollo-webrtc", port: 47984, virtualDisplay: true, dimPhysicalMonitor: true },
      },
    ],
  });
  return store;
}

describe("Wave 1 Remote, Security, SSRF & Config Fixes", () => {
  it("[DDC-01/02] invokes dim & restore hooks per session ID and invokes onRecoverPendingMonitorRestores on sweep", async () => {
    const cfgPath = tempCfg();
    const store = seedRemoteConfig(cfgPath);
    const cfg = store.read();
    const hostPeer = cfg.hosts.find((h) => h.id === "peer")!;

    const powerEvents: MonitorPowerSaveEvent[] = [];
    const activeDimIds = new Set<string>();
    let failRestore = true;
    let recoverCalls = 0;

    const adapter: RemoteProviderAdapter = {
      providers: ["apollo-webrtc"] as const,
      capabilities: () => ({
        video: true,
        audio: true,
        virtualDisplay: true,
        dualInputChannels: true,
        wssWebCodecsFallback: true,
        clipboard: true,
        sasCombo: true,
        touchpadOnly: false,
      }),
      probeHealth: async () => ({ ok: true, provider: "apollo-webrtc", ready: true }),
      openSession: async (params) => ({
        ok: true,
        handle: {
          provider: params.provider,
          transport: "webrtc-direct",
          sendSignal: async () => ({ ok: true }),
          sendBinary: async () => ({ ok: true }),
          enterGraceWindow: async () => undefined,
          resume: async () => ({ ok: true }),
          pause: async () => undefined,
          unpause: async () => undefined,
          releaseAllInput: async () => undefined,
          close: async () => undefined,
        },
      }),
    };

    const ctrl = createRemoteController({
      providers: [adapter],
      enableSweepTimer: false,
      onMonitorPowerSave: async (ev) => {
        powerEvents.push(ev);
        if (ev.action === "dim") {
          activeDimIds.add(ev.remoteSessionId);
          return true;
        }
        activeDimIds.delete(ev.remoteSessionId);
        if (activeDimIds.size > 0) return true;
        return !failRestore;
      },
      onRecoverPendingMonitorRestores: async () => {
        recoverCalls++;
      },
    });

    try {
      const s1 = await ctrl.createSession({ host: hostPeer, config: cfg, sid: "sid-1", viaBearer: false, clientIp: "192.0.2.1" });
      expect(s1.ok).toBe(true);
      if (!s1.ok) return;
      expect(ctrl.consumeTicket(s1.ticket, "sid-1").ok).toBe(true);
      const sock1 = makeTestSocket();
      expect((await ctrl.attachSignalSocket(s1.sessionId, sock1.socket, cfg)).ok).toBe(true);

      // Inject a second active session on the same hostId to verify multi-session dim refcount behavior
      const rec1 = ctrl.getSession(s1.sessionId)!;
      const s2Record = { ...rec1, remoteSessionId: "second-session-id-2222", signalSocket: null, providerHandle: null };
      // Create a second session via hostPrimary then point its hostId to "peer" would collide; instead test via second session on primary + direct restore or two sessions on peer:
      // Simulate second session on same hostId by temporarily creating on primary and setting hostId or testing both hosts
      const s2 = await ctrl.createSession({
        host: { ...hostPeer, id: "peer-2" },
        config: cfg,
        sid: "sid-2",
        viaBearer: false,
        clientIp: "192.0.2.2",
      });
      expect(s2.ok).toBe(true);
      if (!s2.ok) return;
      const rec2 = ctrl.getSession(s2.sessionId)!;
      expect(ctrl.consumeTicket(s2.ticket, "sid-2").ok).toBe(true);
      rec2.hostId = "peer"; // both active sessions now share hostId = "peer"
      const sock2 = makeTestSocket();
      expect((await ctrl.attachSignalSocket(s2.sessionId, sock2.socket, cfg)).ok).toBe(true);

      // Both sessions MUST invoke onMonitorPowerSave({ action: "dim" }) even though dimmedHosts already had "peer"
      expect(powerEvents.filter((e) => e.action === "dim").map((e) => e.remoteSessionId)).toEqual([
        s1.sessionId,
        s2.sessionId,
      ]);

      // Closing Session 1 MUST invoke restore with s1.sessionId even while s2 is still active, and MUST NOT clear dimmedHosts
      await ctrl.killSession(s1.sessionId, "user_disconnect");
      expect(powerEvents.some((e) => e.action === "restore" && e.remoteSessionId === s1.sessionId)).toBe(true);
      expect(activeDimIds.has(s2.sessionId)).toBe(true);

      // Closing Session 2 fails restore once (restored=false -> hostId retained in dimmedHosts), then sweep retries + calls onRecoverPendingMonitorRestores
      await ctrl.killSession(s2.sessionId, "user_disconnect");
      expect(powerEvents.some((e) => e.action === "restore" && e.remoteSessionId === s2.sessionId)).toBe(true);

      failRestore = false;
      const beforeSweep = recoverCalls;
      await ctrl.sweepExpired();
      expect(recoverCalls).toBe(beforeSweep + 1);
      expect(powerEvents.some((e) => e.action === "restore" && e.remoteSessionId === "sweep_restore_retry")).toBe(true);

      void s2Record;
    } finally {
      await ctrl.close();
      rmSync(cfgPath, { force: true });
    }
  });

  it("[REM-08/06] serializes attachSignalSocket, closes superseded handles without clobbering pendingProviderFlushes, rate-limits ice_restart & handles activity_keepalive", async () => {
    const cfgPath = tempCfg();
    const cfg = seedRemoteConfig(cfgPath).read();
    const hostPeer = cfg.hosts.find((h) => h.id === "peer")!;

    let fakeNow = 1_700_000_000_000;
    let releaseFirstOpen!: () => void;
    const firstOpenGate = new Promise<void>((r) => {
      releaseFirstOpen = r;
    });
    let openCount = 0;
    const closedHandles: Array<{ idx: number; reason: string }> = [];
    const openCallbacks: Array<{ idx: number; onSignalMessage: (m: Record<string, unknown>) => void }> = [];

    const raceAdapter: RemoteProviderAdapter = {
      providers: ["apollo-webrtc"] as const,
      capabilities: () => ({
        video: true,
        audio: true,
        virtualDisplay: true,
        dualInputChannels: true,
        wssWebCodecsFallback: true,
        clipboard: true,
        sasCombo: true,
        touchpadOnly: false,
      }),
      probeHealth: async () => ({ ok: true, provider: "apollo-webrtc", ready: true }),
      openSession: async (params) => {
        const idx = ++openCount;
        openCallbacks.push({ idx, onSignalMessage: params.onSignalMessage });
        if (idx === 1) await firstOpenGate;
        // Emit a pre-auth signal message right when handle #2 opens
        if (idx === 2) {
          params.onSignalMessage({ type: "offer", sdp: "from-winner" });
        }
        const handle: RemoteProviderSessionHandle = {
          provider: params.provider,
          transport: "webrtc-direct",
          sendSignal: async () => ({ ok: true }),
          sendBinary: async () => ({ ok: true }),
          enterGraceWindow: async () => undefined,
          resume: async () => ({ ok: true }),
          pause: async () => undefined,
          unpause: async () => undefined,
          releaseAllInput: async () => undefined,
          close: async (reason) => {
            closedHandles.push({ idx, reason });
          },
        };
        return { ok: true, handle };
      },
    };

    const ctrl = createRemoteController({
      providers: [raceAdapter],
      nowMs: () => fakeNow,
      turnSecret: "test-turn-secret-0123456789abcdef01",
      turnUrls: ["turn:turn.example.test:3478?transport=udp"],
      enableSweepTimer: false,
    });

    try {
      const created = await ctrl.createSession({
        host: hostPeer,
        config: cfg,
        sid: "sid-race",
        viaBearer: false,
        clientIp: "192.0.2.10",
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const sock1 = makeTestSocket();
      const sock2 = makeTestSocket();
      deferProviderFramesUntilAuth(created.sessionId, sock1.socket);
      const p1 = ctrl.attachSignalSocket(created.sessionId, sock1.socket, cfg);
      await Promise.resolve();
      deferProviderFramesUntilAuth(created.sessionId, sock2.socket);
      const p2 = ctrl.attachSignalSocket(created.sessionId, sock2.socket, cfg);

      releaseFirstOpen();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toEqual({ ok: false, error: "signal_replaced" });
      expect(r2.ok).toBe(true);
      expect(closedHandles).toEqual([{ idx: 1, reason: "signal_replaced" }]);
      expect(sock1.closed.some((c) => c.code === WS_CLOSE_REMOTE_TAKEN_OVER)).toBe(true);

      // Flushing winning socket delivers its queued pre-auth offer cleanly
      flushPendingProviderFrames(created.sessionId, sock2.socket);
      expect(sock2.sent.some((m) => typeof m === "string" && m.includes("from-winner"))).toBe(true);

      // activity_keepalive refreshes rec.lastActivityAtMs
      const rec = ctrl.getSession(created.sessionId)!;
      fakeNow += 50_000;
      const keepRes = await ctrl.handleSignalMessage(created.sessionId, { type: "activity_keepalive" });
      expect(keepRes.ok).toBe(true);
      expect(rec.lastActivityAtMs).toBe(fakeNow);

      // WS ice_restart is rate-limited after REMOTE_RATE_LIMITS.iceRestartSession.limit
      for (let i = 0; i < REMOTE_RATE_LIMITS.iceRestartSession.limit; i++) {
        const okRes = await ctrl.handleSignalMessage(created.sessionId, { type: "ice_restart" });
        expect(okRes.ok).toBe(true);
      }
      const blockedRestart = await ctrl.handleSignalMessage(created.sessionId, { type: "ice_restart" });
      expect(blockedRestart.ok).toBe(false);
      expect(blockedRestart.error).toBe("rate_limited");
    } finally {
      await ctrl.close();
      rmSync(cfgPath, { force: true });
    }
  });

  it("[REM-10] suppresses late callbacks from superseded handles and closes failed resume handles cleanly", async () => {
    const cfgPath = tempCfg();
    const cfg = seedRemoteConfig(cfgPath).read();
    const hostPeer = cfg.hosts.find((h) => h.id === "peer")!;

    let releaseFirstOpen!: () => void;
    const firstOpenGate = new Promise<void>((r) => {
      releaseFirstOpen = r;
    });
    let openCount = 0;
    let failSecondResume = true;
    const closedHandles: Array<{ idx: number; reason: string }> = [];
    const callbacksByIdx = new Map<
      number,
      {
        onSignalMessage: (m: Record<string, unknown>) => void;
        onTransportChanged?: (t: "webrtc-direct" | "webrtc-turn" | "wss-webcodecs") => void;
        onClosed?: (reason: string) => void;
      }
    >();

    const raceAdapter: RemoteProviderAdapter = {
      providers: ["apollo-webrtc"] as const,
      capabilities: () => ({
        video: true,
        audio: true,
        virtualDisplay: true,
        dualInputChannels: true,
        wssWebCodecsFallback: true,
        clipboard: true,
        sasCombo: true,
        touchpadOnly: false,
      }),
      probeHealth: async () => ({ ok: true, provider: "apollo-webrtc", ready: true }),
      openSession: async (params) => {
        const idx = ++openCount;
        callbacksByIdx.set(idx, {
          onSignalMessage: params.onSignalMessage,
          onTransportChanged: params.onTransportChanged,
          onClosed: params.onClosed,
        });
        if (idx === 1) await firstOpenGate;
        const handle: RemoteProviderSessionHandle = {
          provider: params.provider,
          transport: "webrtc-direct",
          sendSignal: async () => ({ ok: true }),
          sendBinary: async () => ({ ok: true }),
          enterGraceWindow: async () => undefined,
          resume: async () => {
            if (idx === 2 && failSecondResume) {
              failSecondResume = false;
              return { ok: false, error: "temporary_gateway_error" };
            }
            return { ok: true };
          },
          pause: async () => undefined,
          unpause: async () => undefined,
          releaseAllInput: async () => undefined,
          close: async (reason) => {
            closedHandles.push({ idx, reason });
            // Simulate upstream gateway WS firing close/stale events inside or right after handle.close()
            callbacksByIdx.get(idx)?.onSignalMessage({ type: "offer", sdp: `stale-from-${idx}` });
            callbacksByIdx.get(idx)?.onTransportChanged?.("wss-webcodecs");
            callbacksByIdx.get(idx)?.onClosed?.("gateway_ws_closed");
          },
        };
        return { ok: true, handle };
      },
    };

    const ctrl = createRemoteController({
      providers: [raceAdapter],
      turnSecret: "test-turn-secret-0123456789abcdef01",
      turnUrls: ["turn:turn.example.test:3478?transport=udp"],
      enableSweepTimer: false,
    });

    try {
      const created = await ctrl.createSession({
        host: hostPeer,
        config: cfg,
        sid: "sid-race2",
        viaBearer: false,
        clientIp: "192.0.2.10",
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      // 1. Superseded attach: handle #1 closes and fires onClosed/stale callbacks; sock2 session must stay alive
      const sock1 = makeTestSocket();
      const sock2 = makeTestSocket();
      const p1 = ctrl.attachSignalSocket(created.sessionId, sock1.socket, cfg);
      await Promise.resolve();
      const p2 = ctrl.attachSignalSocket(created.sessionId, sock2.socket, cfg);
      releaseFirstOpen();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toEqual({ ok: false, error: "signal_replaced" });
      expect(r2.ok).toBe(true);
      expect(closedHandles).toContainEqual({ idx: 1, reason: "signal_replaced" });

      const activeRec = ctrl.getSession(created.sessionId);
      expect(activeRec?.state).toBe("active");
      expect(activeRec?.transport).toBe("webrtc-direct");
      expect(sock2.sent.some((m) => typeof m === "string" && m.includes("provider_closed"))).toBe(false);
      expect(sock2.sent.some((m) => typeof m === "string" && m.includes("stale-from-1"))).toBe(false);

      // 2. Non-closed resume failure closes handle #2 and late handle #2 onClosed cannot kill re-attached session #3
      const resumeRes = await ctrl.resumeSession({
        remoteSessionId: created.sessionId,
        sid: "sid-race2",
        viaBearer: false,
        clientIp: "192.0.2.10",
      });
      expect(resumeRes.ok).toBe(true);
      expect(closedHandles).toContainEqual({ idx: 2, reason: "resume_failed" });
      expect(ctrl.getSession(created.sessionId)?.providerHandle).toBeNull();
      expect(ctrl.getSession(created.sessionId)?.state).not.toBe("closed");

      const sock3 = makeTestSocket();
      const r3 = await ctrl.attachSignalSocket(created.sessionId, sock3.socket, cfg);
      expect(r3.ok).toBe(true);
      callbacksByIdx.get(2)?.onClosed?.("late_ws_drop_from_handle_2");
      expect(ctrl.getSession(created.sessionId)?.state).toBe("active");
      expect(sock3.sent.some((m) => typeof m === "string" && m.includes("provider_closed"))).toBe(false);
    } finally {
      await ctrl.close();
      rmSync(cfgPath, { force: true });
    }
  });

  it("[REM-04/08] tracks held set in touchpad.ts, exempts down=0 from rate limit, validates 0x30, and hardens agent-input.ts", async () => {
    // 1. validateBinaryInputFrame accepts 1-byte 0x30 and rejects oversized 0x30
    expect(validateBinaryInputFrame(new Uint8Array([REMOTE_FRAME.TELEMETRY_PING]))).toEqual({
      ok: true,
      opcode: REMOTE_FRAME.TELEMETRY_PING,
    });
    expect(validateBinaryInputFrame(new Uint8Array([REMOTE_FRAME.TELEMETRY_PING, 0]))).toEqual({
      ok: false,
      opcode: REMOTE_FRAME.TELEMETRY_PING,
      error: "invalid_telemetry_ping_len",
    });

    // 2. Touchpad held tracking & release exemption
    const mockWs = makeTouchpadMockWs();
    let now = 10_000;
    const tp = createTouchpadOnlyProvider({
      wsFactory: () => mockWs.ws,
      nowMs: () => now,
      deadmanMs: 40,
    });
    const opened = await tp.openSession({
      remoteSessionId: "tp-1",
      host: {
        id: "peer",
        label: "Peer",
        os: "windows",
        role: "peer",
        inputVcp: 17,
        peerUrl: "http://192.168.8.200:3850",
      },
      remoteConfig: { enabled: true, provider: "touchpad-only" },
      provider: "touchpad-only",
      config: {
        ...createConfigStore(tempCfg()).read(),
        peerRelay: { enabled: true, windowsUrl: "http://192.168.8.200:3850", token: "tok-123" },
      },
      iceServers: [],
      onSignalMessage: () => undefined,
      onBinaryMessage: () => undefined,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    // Press btn=1, then release btn=1 -> deadman MUST NOT emit RELEASE_ALL after 60ms
    await opened.handle.sendBinary(new Uint8Array([REMOTE_FRAME.MOUSE_BTN, 1, 1, 0, 0]));
    await opened.handle.sendBinary(new Uint8Array([REMOTE_FRAME.MOUSE_BTN, 1, 0, 0, 0]));
    await Bun.sleep(70);
    const releaseFramesAfterUp = mockWs.sent.filter(
      (f) => f instanceof Uint8Array && f.byteLength === 1 && f[0] === REMOTE_FRAME.RELEASE_ALL
    );
    expect(releaseFramesAfterUp.length).toBe(0);

    // Flood MAX_INPUT_FRAMES_PER_SEC mouse-rel frames, then down=0 release MUST STILL succeed
    await opened.handle.sendBinary(new Uint8Array([REMOTE_FRAME.MOUSE_BTN, 1, 1, 0, 0]));
    const moveFrame = new Uint8Array(9);
    moveFrame[0] = REMOTE_FRAME.MOUSE_REL;
    for (let i = 0; i < MAX_INPUT_FRAMES_PER_SEC; i++) {
      await opened.handle.sendBinary(moveFrame);
    }
    const overMove = await opened.handle.sendBinary(moveFrame);
    expect(overMove).toEqual({ ok: false, error: "input_rate_limited" });
    const releaseBypass = await opened.handle.sendBinary(new Uint8Array([REMOTE_FRAME.MOUSE_BTN, 1, 0, 0, 0]));
    expect(releaseBypass.ok).toBe(true);

    // 0x30 ping passes through touchpad handle after rate window advances
    now += 1_000;
    expect((await opened.handle.sendBinary(new Uint8Array([REMOTE_FRAME.TELEMETRY_PING]))).ok).toBe(true);
    await opened.handle.close("done");

    // 3. agent-input.ts strict JSON validation + deadman preservation on invalid frame + shutdown release-all
    expect(decodeAgentInputFrame({ type: "key", hid: 4, mods: "bad", down: true })).toBeNull();
    expect(decodeAgentInputFrame({ type: "key", hid: 4, mods: 300, down: true })).toBeNull();
    expect(decodeAgentInputFrame({ type: "key", hid: 4, mods: 0, down: "0" })).toBeNull();
    expect(decodeAgentInputFrame({ type: "mouse_btn", button: 1, mods: "bad", down: true })).toBeNull();
    expect(decodeAgentInputFrame({ type: "mouse_btn", button: 1, mods: 0, down: "0" })).toBeNull();
    expect(decodeAgentInputFrame(new Uint8Array([0x30, 0x01]))).toBeNull();
    expect(decodeAgentInputFrame(new Uint8Array([0x30]))).toEqual([["input", "ping"]]);

    const calls: string[][] = [];
    const ctrl = createAgentInputStreamController({
      run: async (args) => {
        calls.push(args);
        return { ok: true };
      },
    } as DdcRunner);
    const key = {};
    ctrl.open(key, () => undefined);
    await ctrl.message(key, new Uint8Array([REMOTE_FRAME.KEY, 4, 0, 1, 0, 0, 0]));
    // Invalid frame must NOT clear the armed deadman; shutdown while key is held emits release-all
    await ctrl.message(key, { type: "key", hid: 4, mods: "bad", down: false });
    ctrl.shutdown();
    expect(calls).toContainEqual(["input", "release-all"]);
  });

  it("[REM-05] enforces tunnel bearer checks, ?lock=1 Step-Up, preflight before Step-Up, and LAN bearer resume", async () => {
    const cfgPath = tempCfg();
    const rootTmp = mkdtempSync(join(tmpdir(), "panedeck-rem05-"));
    seedRemoteConfig(cfgPath, "lan");

    const auth = createAuthManager({
      enabled: true,
      configDir: join(rootTmp, "config"),
      stateDir: join(rootTmp, "state"),
      publicOrigin: "http://127.0.0.1",
      trustedProxies: ["127.0.0.1"],
    });
    const mockProv: RemoteProviderAdapter = {
      providers: ["apollo-webrtc", "touchpad-only"] as const,
      capabilities: () => ({
        video: true,
        audio: true,
        virtualDisplay: true,
        dualInputChannels: true,
        wssWebCodecsFallback: true,
        clipboard: true,
        sasCombo: true,
        touchpadOnly: false,
      }),
      probeHealth: async () => ({ ok: true, provider: "apollo-webrtc", ready: true }),
      openSession: async (params) => ({
        ok: true,
        handle: {
          provider: params.provider,
          transport: "webrtc-direct",
          sendSignal: async () => ({ ok: true }),
          sendBinary: async () => ({ ok: true }),
          enterGraceWindow: async () => undefined,
          resume: async () => ({ ok: true }),
          pause: async () => undefined,
          unpause: async () => undefined,
          releaseAllInput: async () => undefined,
          close: async () => undefined,
        },
      }),
    };
    const remoteController = createRemoteController({
      providers: [mockProv],
      enableSweepTimer: false,
    });
    const lockedHosts: string[] = [];
    const app = createApp({
      auth,
      remoteController,
      configPath: cfgPath,
      getPeerIp: () => "127.0.0.1",
      ddc: { run: async () => ({ ok: true }) },
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({ hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] }),
    });
    // Override powerHost hook on routes? Verify ?lock=1 blocks BEFORE killing session when unstepped
    void lockedHosts;

    try {
      const token = auth.getToken();
      // 1. LAN Bearer can create + resume session!
      const createRes = await app.handle(
        new Request("http://127.0.0.1/api/remote/sessions", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ hostId: "peer" }),
        })
      );
      expect(createRes.status).toBe(200);
      const created = (await createRes.json()) as { sessionId: string; ticket: string };
      expect(remoteController.consumeTicket(created.ticket, "bearer").ok).toBe(true);
      await remoteController.attachSignalSocket(created.sessionId, makeTestSocket().socket, createConfigStore(cfgPath).read());

      const resumeRes = await app.handle(
        new Request(`http://127.0.0.1/api/remote/sessions/${created.sessionId}/resume`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        })
      );
      expect(resumeRes.status).toBe(200);

      // 2. Unstepped cookie session calling DELETE ?lock=1 MUST get 403 STEP_UP_REQUIRED and session stays alive!
      const unstepped = auth.issueSession({
        authMethod: "pair",
        clientIp: "192.0.2.5",
        userAgent: "Phone",
        secure: false,
        grantInitialStepUp: false,
      });
      const unstepJar = cookieJarFromSetCookies(unstepped.setCookies);
      const lockBlocked = await app.handle(
        new Request(`http://127.0.0.1/api/remote/sessions/${created.sessionId}?lock=1`, {
          method: "DELETE",
          headers: { cookie: unstepJar, "x-panedeck-csrf": unstepped.csrfToken, origin: "http://127.0.0.1" },
        })
      );
      expect(lockBlocked.status).toBe(403);
      expect(((await lockBlocked.json()) as { code?: string }).code).toBe("STEP_UP_REQUIRED");
      expect(remoteController.getSession(created.sessionId)).toBeDefined();

      // 3. Switch to tunnel tier -> Bearer is blocked on GET /sessions, DELETE /:id, POST /kill-all, POST /:id/resume
      createConfigStore(cfgPath).patch({ securityTier: "tunnel", publicHost: "https://remote.example.test" });
      for (const req of [
        new Request("https://remote.example.test/api/remote/sessions", {
          headers: { authorization: `Bearer ${token}` },
        }),
        new Request(`https://remote.example.test/api/remote/sessions/${created.sessionId}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${token}` },
        }),
        new Request("https://remote.example.test/api/remote/sessions/kill-all", {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        }),
        new Request(`https://remote.example.test/api/remote/sessions/${created.sessionId}/resume`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        }),
      ]) {
        const res = await app.handle(req);
        expect(res.status).toBe(403);
        expect(((await res.json()) as { error?: string }).error).toBe("bearer_blocked_in_tunnel");
      }

      // Stepped-up cookie session succeeds on DELETE ?lock=1
      const stepped = auth.issueSession({
        authMethod: "passkey",
        clientIp: "192.0.2.6",
        userAgent: "Admin",
        secure: true,
        grantInitialStepUp: true,
      });
      const stepJar = cookieJarFromSetCookies(stepped.setCookies);
      const lockOk = await app.handle(
        new Request(`https://remote.example.test/api/remote/sessions/${created.sessionId}?lock=1`, {
          method: "DELETE",
          headers: {
            cookie: stepJar,
            "x-panedeck-csrf": stepped.csrfToken,
            origin: "https://remote.example.test",
            "x-forwarded-proto": "https",
          },
        })
      );
      expect(lockOk.status).toBe(200);
      expect(remoteController.getSession(created.sessionId)).toBeUndefined();
    } finally {
      await remoteController.close();
      auth.close();
      rmSync(cfgPath, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it("[HOST-07/10/12, KVM-11] blocks loopback & admin ports in normalizeAllowedPeerUrl, preserves valid host ip/peerUrl, validates publicHost, syncs peer IP & resolves OS Deskflow paths", () => {
    // 1. Loopback & blocked ports rejected; private LAN + RFC5737 test-nets in test mode preserved
    expect(normalizeAllowedPeerUrl("http://localhost:3850")).toBeNull();
    expect(normalizeAllowedPeerUrl("http://127.0.0.1:3850")).toBeNull();
    expect(normalizeAllowedPeerUrl("http://127.0.1.9:3850")).toBeNull();
    expect(normalizeAllowedPeerUrl("http://[::1]:3850")).toBeNull();
    expect(normalizeAllowedPeerUrl("http://localhost.local:3850")).toBeNull();
    for (const port of BLOCKED_WAKE_PROBE_PORTS) {
      expect(normalizeAllowedPeerUrl(`http://192.168.1.50:${port}`)).toBeNull();
    }
    expect(normalizeAllowedPeerUrl("http://192.168.1.50:3850")).toBe("http://192.168.1.50:3850");
    expect(normalizeAllowedPeerUrl("http://192.0.2.200:3850")).toBe("http://192.0.2.200:3850");

    // 2. sanitizeHosts preserves existing valid host.ip & host.peerUrl when invalid values are supplied
    const existing = [
      {
        id: "peer",
        label: "Windows",
        os: "windows" as const,
        role: "peer" as const,
        inputVcp: 17,
        ip: "192.168.8.200",
        peerUrl: "http://192.168.8.200:3850",
      },
    ];
    const preserved = sanitizeHosts(
      [
        {
          id: "peer",
          label: "Windows",
          os: "windows",
          role: "peer",
          inputVcp: 17,
          ip: "127.0.0.1",
          peerUrl: "https://evil.example.com",
        },
      ],
      existing
    );
    expect(preserved[0]?.ip).toBe("192.168.8.200");
    expect(preserved[0]?.peerUrl).toBe("http://192.168.8.200:3850");

    // Explicit empty string still clears intentionally
    const cleared = sanitizeHosts(
      [{ id: "peer", label: "Windows", os: "windows", role: "peer", inputVcp: 17, ip: "", peerUrl: "" }],
      existing
    );
    expect(cleared[0]?.ip).toBeUndefined();
    expect(cleared[0]?.peerUrl).toBeUndefined();

    // 3. patchMonitorConfig validates publicHost & syncs host[id="peer"].ip when peerRelay.windowsUrl changes alongside hosts[] edits
    const cfgPath = tempCfg();
    try {
      const store = seedRemoteConfig(cfgPath);
      const badPub = store.patch({ publicHost: "javascript:alert(1)" });
      expect(badPub.publicHost).toBe("http://127.0.0.1");

      const cur = store.read();
      const synced = store.patch({
        peerRelay: { enabled: true, windowsUrl: "http://192.168.8.205:3850" },
        split: { ...cur.split, windowsHost: "192.168.8.200" },
        hosts: cur.hosts.map((h) => (h.id === "peer" ? { ...h, label: "Renamed PC" } : h)),
      });
      const peerAfter = synced.hosts.find((h) => h.id === "peer")!;
      expect(peerAfter.label).toBe("Renamed PC");
      expect(peerAfter.peerUrl).toBe("http://192.168.8.205:3850");
      expect(peerAfter.ip).toBe("192.168.8.205");
    } finally {
      rmSync(cfgPath, { force: true });
    }

    // 4. getDeskflowPaths resolves OS-appropriate config dir on Linux and Windows
    expect(getDeskflowPaths({ XDG_CONFIG_HOME: "/tmp/xdg-df" }, "linux", "/home/u").dir).toBe(
      "/tmp/xdg-df/Deskflow"
    );
    expect(getDeskflowPaths({ APPDATA: "C:\\ProgramData\\panedeck-test\\Roaming" }, "win32", "C:\\ProgramData\\panedeck-test").dir).toBe(
      join("C:\\ProgramData\\panedeck-test\\Roaming", "Deskflow")
    );
  });

  it("[CLI-12, HOST-11/12] aligns getDefaultAuthDirs with XDG_CONFIG_HOME, returns 429 on final step-up/token failure, and canonicalizes WS service=0 & isSessionActive", async () => {
    // 1. getDefaultAuthDirs() honors XDG_CONFIG_HOME matching resolveUserConfigDir()
    const prevXdg = process.env.XDG_CONFIG_HOME;
    const prevCfgDir = process.env.PANEDECK_CONFIG_DIR;
    delete process.env.PANEDECK_CONFIG_DIR;
    process.env.XDG_CONFIG_HOME = "/tmp/panedeck-xdg-test";
    try {
      expect(getDefaultAuthDirs().configDir).toBe(resolveUserConfigDir());
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      if (prevCfgDir !== undefined) process.env.PANEDECK_CONFIG_DIR = prevCfgDir;
    }

    // 2. handleStepUpToken returns 429 + Retry-After on threshold failure, and WS canonicalizes ?service=0 -> null + checks isSessionActive
    const cfgPath = tempCfg();
    const rootTmp = mkdtempSync(join(tmpdir(), "panedeck-host12-"));
    const auth = createAuthManager({
      enabled: true,
      configDir: join(rootTmp, "config"),
      stateDir: join(rootTmp, "state"),
      publicOrigin: "http://127.0.0.1",
      trustedProxies: ["127.0.0.1"],
    });
    let listSessionsCalls = 0;
    const origListSessions = auth.listSessions.bind(auth);
    auth.listSessions = ((...args: Parameters<typeof auth.listSessions>) => {
      listSessionsCalls++;
      return origListSessions(...args);
    }) as typeof auth.listSessions;

    const app = createApp({
      auth,
      configPath: cfgPath,
      getPeerIp: () => "127.0.0.1",
      ddc: { run: async () => ({ ok: true }) },
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({ hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] }),
    });

    const ctxWs = createAppContext({
      auth,
      configPath: cfgPath,
      getPeerIp: () => "127.0.0.1",
      ddc: { run: async () => ({ ok: true }) },
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({ hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] }),
    });
    const broadcaster = createStateBroadcaster({
      hub: ctxWs.realtimeHub,
      fetchState: async () => ({ ok: true }),
    });
    const wsApp = createWsRoutes(ctxWs, broadcaster);

    app.listen({ hostname: "127.0.0.1", port: 0 });
    wsApp.listen({ hostname: "127.0.0.1", port: 0 });
    const baseHttp = `http://127.0.0.1:${app.server!.port}`;
    const wsHttp = `http://127.0.0.1:${wsApp.server!.port}`;
    const baseWs = `ws://127.0.0.1:${wsApp.server!.port}`;
    try {
      const issued = auth.issueSession({
        authMethod: "pair",
        clientIp: "198.51.100.88",
        userAgent: "TestBrowser",
        secure: false,
        grantInitialStepUp: false,
      });
      const jar = cookieJarFromSetCookies(issued.setCookies);

      // Threshold failure on step-up/token returns 429 + Retry-After
      for (let i = 0; i < 10; i++) {
        const res = await fetch(`${baseHttp}/api/auth/step-up/token`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: jar,
            "x-panedeck-csrf": issued.csrfToken,
            origin: baseHttp,
            "x-forwarded-for": "198.51.100.88",
          },
          body: JSON.stringify({ token: "wrong-master-token" }),
        });
        if (i < 9) {
          expect(res.status).toBe(401);
        } else {
          expect(res.status).toBe(429);
          expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
        }
      }

      // WS ?service=0 canonicalizes to null alongside default WS (no duplicate [null, 0] polling)
      const ws1 = new WebSocket(`${baseWs}/api/ws`, { headers: { Cookie: jar, Origin: wsHttp } } as unknown as string[]);
      const ws2 = new WebSocket(`${baseWs}/api/ws?service=0`, { headers: { Cookie: jar, Origin: wsHttp } } as unknown as string[]);
      const ws2Connected = new Promise<number | null>((resolve, reject) => {
        ws2.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as { type: string; payload: { serviceIndex?: number | null } };
          if (msg.type === "connected") resolve(msg.payload.serviceIndex ?? null);
        };
        ws2.onerror = (e) => reject(e);
      });
      await Promise.all([
        new Promise<void>((resolve, reject) => {
          ws1.onopen = () => resolve();
          ws1.onerror = (e) => reject(e);
        }),
        new Promise<void>((resolve, reject) => {
          ws2.onopen = () => resolve();
          ws2.onerror = (e) => reject(e);
        }),
      ]);
      expect(await ws2Connected).toBeNull();
      expect(ctxWs.realtimeHub.activeServiceIndices()).toEqual([null]);

      // Ping uses isSessionActive (zero listSessions calls), and revoking closes WS (4401)
      listSessionsCalls = 0;
      const pongPromise = new Promise<void>((resolve) => {
        ws1.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as { type: string };
          if (msg.type === "pong") resolve();
        };
      });
      ws1.send(JSON.stringify({ type: "ping", ts: 1 }));
      await pongPromise;
      expect(listSessionsCalls).toBe(0);

      auth.revokeSession(issued.session.sid);
      const closedPromise = new Promise<{ code: number }>((resolve) => {
        ws1.onclose = (ev) => resolve({ code: ev.code });
      });
      ws1.send(JSON.stringify({ type: "ping", ts: 2 }));
      const closedEv = await closedPromise;
      expect(closedEv.code).toBe(4401);
      ws2.close();
    } finally {
      broadcaster.stop();
      await wsApp.stop();
      await app.stop();
      await ctxWs.remoteController.close();
      auth.close();
      rmSync(cfgPath, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });
});
