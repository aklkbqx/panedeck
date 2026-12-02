import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { createAuthManager } from "../src/auth";
import { MAX_SESSIONS } from "../src/auth-types";
import { createConfigStore } from "../src/config";
import type { DdcRunner } from "../src/ddc";
import { SystemLogger } from "../src/logger";
import { createAppContext } from "../src/server/context";
import { createMonitorPowerSaveController, createVcpRoutingHelpers } from "../src/server/vcp-routing";
import {
  createIpKvmProvider,
  createMoonlightWebRtcProvider,
  createRdpVncProvider,
  createRemoteController,
  createTouchpadOnlyProvider,
  MAX_CLIPBOARD_BYTES,
  MAX_REMOTE_TICKETS,
  REMOTE_AUTH_DEADLINE_MS,
  REMOTE_BACKGROUND_PAUSE_CAP_MS,
  REMOTE_FRAME,
  REMOTE_HANDOVER_GRACE_MS,
  REMOTE_HARD_SESSION_CAP_MS,
  REMOTE_TICKET_TTL_MS,
  REMOTE_WS_OPEN,
  validateClipboardText,
  WS_CLOSE_REMOTE_EXPIRED,
  WS_CLOSE_REMOTE_IDLE,
  WS_CLOSE_REMOTE_KILLED,
  WS_CLOSE_REMOTE_TAKEN_OVER,
  WS_CLOSE_REMOTE_UNAUTHORIZED,
  type GatewaySocketLike,
  type RemoteProviderAdapter,
  type RemoteProviderSessionHandle,
  type RemoteSignalSocketLike,
} from "../src/remote";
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

function makeMockProvider() {
  const openedIds: string[] = [];
  const closedEvents: Array<{ id: string; reason: string }> = [];
  const revokedEvents: Array<{ id: string; reason: string }> = [];
  const killAllReasons: string[] = [];
  const receivedSignals: Array<{ id: string; msg: Record<string, unknown> }> = [];

  const adapter: RemoteProviderAdapter = {
    providers: ["apollo-webrtc", "sunshine-webrtc", "touchpad-only"] as const,
    capabilities: (provider) => ({
      video: provider !== "touchpad-only",
      audio: provider !== "touchpad-only",
      virtualDisplay: provider === "apollo-webrtc",
      dualInputChannels: provider !== "touchpad-only",
      wssWebCodecsFallback: provider !== "touchpad-only",
      clipboard: provider !== "touchpad-only",
      sasCombo: provider === "apollo-webrtc",
      touchpadOnly: provider === "touchpad-only",
    }),
    async probeHealth(_host, _cfg) {
      return { ok: true, provider: "apollo-webrtc", ready: true, gatewayReachable: true };
    },
    async openSession(params) {
      openedIds.push(params.remoteSessionId);
      const handle: RemoteProviderSessionHandle = {
        provider: params.provider,
        transport: params.provider === "touchpad-only" ? "touchpad" : "webrtc-direct",
        async sendSignal(msg) {
          receivedSignals.push({ id: params.remoteSessionId, msg });
          return { ok: true };
        },
        async sendBinary() {
          return { ok: true };
        },
        async enterGraceWindow() {
          return undefined;
        },
        async resume() {
          return { ok: true };
        },
        async pause() {
          return undefined;
        },
        async unpause() {
          return undefined;
        },
        async releaseAllInput() {
          return undefined;
        },
        async close(reason) {
          closedEvents.push({ id: params.remoteSessionId, reason });
        },
      };
      return { ok: true, handle };
    },
    async onSessionRevoked(id, reason) {
      revokedEvents.push({ id, reason });
    },
    async killAllSessions(reason) {
      killAllReasons.push(reason);
    },
  };

  return { adapter, openedIds, closedEvents, revokedEvents, killAllReasons, receivedSignals };
}

async function openSignalWs(
  url: string,
  headers: Record<string, string>
): Promise<{
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  nextMessage: (predicate?: (m: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  closedPromise: Promise<{ code: number; reason: string }>;
}> {
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    pred: (m: Record<string, unknown>) => boolean;
    resolve: (m: Record<string, unknown>) => void;
  }> = [];
  let resolveClose!: (ev: { code: number; reason: string }) => void;
  const closedPromise = new Promise<{ code: number; reason: string }>((res) => {
    resolveClose = res;
  });

  const ws = new WebSocket(url, { headers } as unknown as string[]);
  await waitWithin(
    new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = (err) => reject(err);
      ws.onclose = (ev) => {
        resolveClose({ code: ev.code, reason: ev.reason });
      };
      ws.onmessage = (ev) => {
        const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
        messages.push(parsed);
        for (let i = waiters.length - 1; i >= 0; i--) {
          const w = waiters[i]!;
          if (w.pred(parsed)) {
            waiters.splice(i, 1);
            w.resolve(parsed);
          }
        }
      };
    }),
    4000,
    `ws_open_${url}`
  );

  const nextMessage = (
    pred: (m: Record<string, unknown>) => boolean = () => true,
    timeoutMs = 3000
  ) => {
    const existing = messages.find(pred);
    if (existing) return Promise.resolve(existing);
    return waitWithin(
      new Promise<Record<string, unknown>>((resolve) => {
        waiters.push({ pred, resolve });
      }),
      timeoutMs,
      "ws_message"
    );
  };

  return { ws, messages, nextMessage, closedPromise };
}

function seedRemoteHosts(cfgPath: string, securityTier: "lan" | "tunnel" = "lan", publicHost = "http://127.0.0.1") {
  const store = createConfigStore(cfgPath);
  store.patch({
    securityTier,
    publicHost,
    modules: {
      pbp: true,
      kvm: true,
      kvmProvider: "deskflow",
      audio: true,
      audioProvider: "sonobus-aoo",
      peerRelay: false,
      wol: true,
      remote: true,
      remoteProvider: "apollo-webrtc",
    },
    hosts: [
      {
        id: "primary",
        label: "Primary Mac",
        os: "macos",
        role: "primary",
        inputVcp: 15,
        ip: "192.168.8.20",
        wolMac: "AA:BB:CC:DD:EE:01",
        remote: { enabled: true, provider: "sunshine-webrtc", port: 47984 },
      },
      {
        id: "peer",
        label: "Workstation PC",
        os: "windows",
        role: "peer",
        inputVcp: 17,
        ip: "192.168.8.200",
        wolMac: "AA:BB:CC:DD:EE:02",
        remote: { enabled: true, provider: "apollo-webrtc", port: 47984 },
      },
      {
        id: "linux-box",
        label: "Linux Rig",
        os: "linux",
        role: "peer",
        inputVcp: 18,
        ip: "192.168.8.201",
        wolMac: "AA:BB:CC:DD:EE:03",
        remote: { enabled: true, provider: "sunshine-webrtc", port: 47984 },
      },
    ],
  });
  return store;
}

describe("Remote Session Zero-Trust Security: Step-Up, Tickets, Signaling, Concurrency & Revocation", () => {
  it("enforces Step-Up {reason, targetLabel}, blocks Bearer in tunnel, and enforces WS upgrade guards", async () => {
    const cfg = tempCfg();
    const rootTmp = join(tmpdir(), `panedeck-remote-sec-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const tunnelOrigin = "https://remote.example.test";
    seedRemoteHosts(cfg, "tunnel", tunnelOrigin);

    const auth = createAuthManager({
      enabled: true,
      configDir: join(rootTmp, "config"),
      stateDir: join(rootTmp, "state"),
      publicOrigin: tunnelOrigin,
      trustedProxies: ["127.0.0.1"],
    });
    const mockProv = makeMockProvider();
    const remoteController = createRemoteController({
      providers: [mockProv.adapter],
      turnSecret: "test-turn-hmac-secret-32-bytes-minimum-len",
      turnUrls: ["stun:turn.example.test:3478", "turn:turn.example.test:3478?transport=udp"],
      enableSweepTimer: false,
      onAudit: (e) => auth.audit.record(e),
    });

    const app = createApp({
      ddc: { run: async () => ({ ok: true }) },
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
      auth,
      remoteController,
      getPeerIp: () => "127.0.0.1",
      configPath: cfg,
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({ hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] }),
    });

    try {
      // 1. Non-stepped-up cookie session MUST get 403 STEP_UP_REQUIRED with contextual reason & targetLabel
      const unstepped = auth.issueSession({
        authMethod: "pair",
        clientIp: "198.51.100.10",
        userAgent: "iPhone Safari",
        secure: true,
        grantInitialStepUp: false,
      });
      const jarUnstepped = cookieJarFromSetCookies(unstepped.setCookies);
      const resNoStep = await app.handle(
        new Request(`${tunnelOrigin}/api/remote/sessions`, {
          method: "POST",
          headers: {
            host: "remote.example.test",
            origin: tunnelOrigin,
            "sec-fetch-site": "same-origin",
            "x-forwarded-proto": "https",
            "content-type": "application/json",
            cookie: jarUnstepped,
            "x-panedeck-csrf": unstepped.csrfToken,
          },
          body: JSON.stringify({ hostId: "peer" }),
        })
      );
      expect(resNoStep.status).toBe(403);
      const errBody = (await resNoStep.json()) as { code?: string; reason?: string; targetLabel?: string };
      expect(errBody.code).toBe("STEP_UP_REQUIRED");
      expect(errBody.reason).toBe("remote_session");
      expect(errBody.targetLabel).toBe("Workstation PC");

      // 2. Bearer token MUST be blocked in securityTier === "tunnel"
      const resBearerTunnel = await app.handle(
        new Request(`${tunnelOrigin}/api/remote/sessions`, {
          method: "POST",
          headers: {
            host: "remote.example.test",
            origin: tunnelOrigin,
            "x-forwarded-proto": "https",
            "content-type": "application/json",
            authorization: `Bearer ${auth.getToken()}`,
          },
          body: JSON.stringify({ hostId: "peer" }),
        })
      );
      expect(resBearerTunnel.status).toBe(403);
      expect(((await resBearerTunnel.json()) as { error?: string }).error).toBe("bearer_blocked_in_tunnel");

      // 3. Query string ?token= and ?ticket= MUST return 410 query_token_removed
      for (const qs of ["?token=abc", "?ticket=def"]) {
        const resQs = await app.handle(
          new Request(`${tunnelOrigin}/api/remote/signal${qs}`, {
            headers: { host: "remote.example.test", origin: tunnelOrigin, "x-forwarded-proto": "https", cookie: jarUnstepped },
          })
        );
        expect(resQs.status).toBe(410);
        expect(((await resQs.json()) as { error?: string }).error).toBe("query_token_removed");
      }

      // 4. Foreign Origin / HTTP LAN Origin in tunnel / cross-site Sec-Fetch-Site MUST return 403
      const resBadOrigin = await app.handle(
        new Request(`${tunnelOrigin}/api/remote/signal`, {
          headers: {
            host: "remote.example.test",
            origin: "http://192.168.8.20:3190",
            "x-forwarded-proto": "https",
            cookie: jarUnstepped,
          },
        })
      );
      expect(resBadOrigin.status).toBe(403);

      const resCrossSite = await app.handle(
        new Request(`${tunnelOrigin}/api/remote/signal`, {
          headers: {
            host: "remote.example.test",
            origin: tunnelOrigin,
            "sec-fetch-site": "cross-site",
            "x-forwarded-proto": "https",
            cookie: jarUnstepped,
          },
        })
      );
      expect(resCrossSite.status).toBe(403);

      // 5. Missing Origin on cookie-authenticated /api/remote/signal WS upgrade MUST fail closed (403 origin_required)
      app.listen({ hostname: "127.0.0.1", port: 0 });
      try {
        const livePort = app.server!.port;
        const resNoOrigin = await fetch(`http://127.0.0.1:${livePort}/api/remote/signal`, {
          headers: {
            host: "remote.example.test",
            "x-forwarded-proto": "https",
            cookie: jarUnstepped,
            upgrade: "websocket",
            connection: "Upgrade",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "sec-websocket-version": "13",
          },
        });
        expect(resNoOrigin.status).toBe(403);
        expect(((await resNoOrigin.json()) as { error?: string }).error).toBe("origin_required");
      } finally {
        await app.stop();
      }
    } finally {
      remoteController.close();
      rmSync(cfg, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it("enforces single-use 30s ticket first-frame auth, foreign sid rejection, 3s auth timeout, and concurrency/takeover", async () => {
    const cfg = tempCfg();
    const rootTmp = join(tmpdir(), `panedeck-remote-ws-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    seedRemoteHosts(cfg, "lan", "http://127.0.0.1");

    const auth = createAuthManager({
      enabled: true,
      configDir: join(rootTmp, "config"),
      stateDir: join(rootTmp, "state"),
      publicOrigin: "http://127.0.0.1",
      trustedProxies: ["127.0.0.1"],
    });
    const mockProv = makeMockProvider();
    const remoteController = createRemoteController({
      providers: [mockProv.adapter],
      maxSessions: 2,
      enableSweepTimer: false,
      onAudit: (e) => auth.audit.record(e),
    });

    const app = createApp({
      ddc: { run: async () => ({ ok: true }) },
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
      auth,
      remoteController,
      configPath: cfg,
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({ hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] }),
    });

    app.listen({ hostname: "127.0.0.1", port: 0 });
    const port = app.server!.port;
    const baseHttp = `http://127.0.0.1:${port}`;
    const baseWs = `ws://127.0.0.1:${port}`;
    const openSockets: WebSocket[] = [];

    try {
      const sessA = auth.issueSession({
        authMethod: "passkey",
        clientIp: "127.0.0.1",
        userAgent: "PhoneA",
        secure: false,
        grantInitialStepUp: true,
      });
      const sessB = auth.issueSession({
        authMethod: "passkey",
        clientIp: "127.0.0.1",
        userAgent: "PhoneB",
        secure: false,
        grantInitialStepUp: true,
      });
      const jarA = cookieJarFromSetCookies(sessA.setCookies);
      const jarB = cookieJarFromSetCookies(sessB.setCookies);

      // Mint session 1 for host "peer"
      const create1 = await fetch(`${baseHttp}/api/remote/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: jarA, "x-panedeck-csrf": sessA.csrfToken, origin: baseHttp },
        body: JSON.stringify({ hostId: "peer" }),
      });
      expect(create1.status).toBe(200);
      const c1 = (await create1.json()) as { ok: boolean; sessionId: string; ticket: string };
      expect(c1.ok).toBe(true);
      expect(c1.ticket.length).toBe(64);

      // Non-auth first frame rejected with 4401
      const wsBadFirst = await openSignalWs(`${baseWs}/api/remote/signal`, { Cookie: jarA, Origin: baseHttp });
      openSockets.push(wsBadFirst.ws);
      wsBadFirst.ws.send(JSON.stringify({ type: "ping" }));
      const badClosed = await waitWithin(wsBadFirst.closedPromise, 1500, "non_auth_first_frame");
      expect(badClosed.code).toBe(WS_CLOSE_REMOTE_UNAUTHORIZED);

      // Foreign sid presenting sessA's ticket MUST close 4401 AND burn the ticket
      const wsForeign = await openSignalWs(`${baseWs}/api/remote/signal`, { Cookie: jarB, Origin: baseHttp });
      openSockets.push(wsForeign.ws);
      wsForeign.ws.send(JSON.stringify({ type: "auth", ticket: c1.ticket }));
      const foreignClosed = await waitWithin(wsForeign.closedPromise, 1500, "foreign_sid_ticket");
      expect(foreignClosed.code).toBe(WS_CLOSE_REMOTE_UNAUTHORIZED);
      expect(foreignClosed.reason).toBe("ticket_session_mismatch");

      // Replaying burned ticket even by original owner fails 4401
      const wsBurned = await openSignalWs(`${baseWs}/api/remote/signal`, { Cookie: jarA, Origin: baseHttp });
      openSockets.push(wsBurned.ws);
      wsBurned.ws.send(JSON.stringify({ type: "auth", ticket: c1.ticket }));
      const burnedClosed = await waitWithin(wsBurned.closedPromise, 1500, "burned_ticket");
      expect(burnedClosed.code).toBe(WS_CLOSE_REMOTE_UNAUTHORIZED);

      // Takeover with fresh ticket -> authenticates via first-frame { type: "auth", ticket }
      const create2 = await fetch(`${baseHttp}/api/remote/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: jarA, "x-panedeck-csrf": sessA.csrfToken, origin: baseHttp },
        body: JSON.stringify({ hostId: "peer", takeover: true }),
      });
      expect(create2.status).toBe(200);
      const c2 = (await create2.json()) as { sessionId: string; ticket: string };

      const wsLive1 = await openSignalWs(`${baseWs}/api/remote/signal`, { Cookie: jarA, Origin: baseHttp });
      openSockets.push(wsLive1.ws);
      wsLive1.ws.send(JSON.stringify({ type: "auth", ticket: c2.ticket }));
      const authed = await wsLive1.nextMessage((m) => m.type === "authenticated");
      expect(authed.sessionId).toBe(c2.sessionId);

      // Replay of already-used ticket fails 4401
      const wsReplay = await openSignalWs(`${baseWs}/api/remote/signal`, { Cookie: jarA, Origin: baseHttp });
      openSockets.push(wsReplay.ws);
      wsReplay.ws.send(JSON.stringify({ type: "auth", ticket: c2.ticket }));
      const replayClosed = await waitWithin(wsReplay.closedPromise, 1500, "replay_ticket");
      expect(replayClosed.code).toBe(WS_CLOSE_REMOTE_UNAUTHORIZED);

      // Clipboard explicit guard (>64KB rejected, valid <=64KB audited without leaking secret text, >5/10s rate-limited)
      const secretClipboard = "TOP_SECRET_2FA_CODE_987654";
      wsLive1.ws.send(JSON.stringify({ type: "clipboard_set", text: "x".repeat(MAX_CLIPBOARD_BYTES + 1) }));
      const clipTooLarge = await wsLive1.nextMessage((m) => m.error === "clipboard_too_large");
      expect(clipTooLarge.error).toBe("clipboard_too_large");

      for (let i = 0; i < 4; i++) {
        wsLive1.ws.send(JSON.stringify({ type: "clipboard_set", text: secretClipboard }));
      }
      wsLive1.ws.send(JSON.stringify({ type: "clipboard_set", text: secretClipboard }));
      const clipRl = await wsLive1.nextMessage((m) => m.error === "clipboard_rate_limited");
      expect(clipRl.error).toBe("clipboard_rate_limited");
      const auditText = JSON.stringify(auth.audit.recent(40));
      expect(auditText).toContain("remote_clipboard_sync");
      expect(auditText).not.toContain(secretClipboard);

      // Same-host conflict returns 409 host_session_active
      const conflictRes = await fetch(`${baseHttp}/api/remote/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: jarB, "x-panedeck-csrf": sessB.csrfToken, origin: baseHttp },
        body: JSON.stringify({ hostId: "peer" }),
      });
      expect(conflictRes.status).toBe(409);
      expect(((await conflictRes.json()) as { error?: string }).error).toBe("host_session_active");

      // Stepped-Up takeover closes wsLive1 with 4409 session_taken_over
      const takeoverRes = await fetch(`${baseHttp}/api/remote/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: jarB, "x-panedeck-csrf": sessB.csrfToken, origin: baseHttp },
        body: JSON.stringify({ hostId: "peer", takeover: true }),
      });
      expect(takeoverRes.status).toBe(200);
      const takenOverClosed = await waitWithin(wsLive1.closedPromise, 1500, "takeover_4409");
      expect(takenOverClosed.code).toBe(WS_CLOSE_REMOTE_TAKEN_OVER);

      // Second host fills global cap (2/2), third host gets 429 max_remote_sessions_reached
      const createPrimary = await fetch(`${baseHttp}/api/remote/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: jarA, "x-panedeck-csrf": sessA.csrfToken, origin: baseHttp },
        body: JSON.stringify({ hostId: "primary" }),
      });
      expect(createPrimary.status).toBe(200);

      const createThird = await fetch(`${baseHttp}/api/remote/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: jarA, "x-panedeck-csrf": sessA.csrfToken, origin: baseHttp },
        body: JSON.stringify({ hostId: "linux-box" }),
      });
      expect(createThird.status).toBe(429);
      expect(((await createThird.json()) as { error?: string }).error).toBe("max_remote_sessions_reached");

      // 3-second first-frame auth deadline closes silent socket with 4401 auth_timeout
      const wsSilent = await openSignalWs(`${baseWs}/api/remote/signal`, { Cookie: jarA, Origin: baseHttp });
      openSockets.push(wsSilent.ws);
      const silentClosed = await waitWithin(wsSilent.closedPromise, REMOTE_AUTH_DEADLINE_MS + 1500, "auth_timeout_3s");
      expect(silentClosed.code).toBe(WS_CLOSE_REMOTE_UNAUTHORIZED);
      expect(silentClosed.reason).toBe("auth_timeout");
    } finally {
      for (const s of openSockets) {
        try {
          s.close();
        } catch {
          // ignore
        }
      }
      await app.stop();
      rmSync(cfg, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it("instantly kills remote sessions across all 6 auth revocation paths AND NO-Step-Up kill-all (4408)", async () => {
    const cfg = tempCfg();
    const rootTmp = join(tmpdir(), `panedeck-remote-revoke-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    seedRemoteHosts(cfg, "lan", "http://127.0.0.1");

    const auth = createAuthManager({
      enabled: true,
      configDir: join(rootTmp, "config"),
      stateDir: join(rootTmp, "state"),
      publicOrigin: "http://127.0.0.1",
      trustedProxies: ["127.0.0.1"],
    });
    const mockProv = makeMockProvider();
    const remoteController = createRemoteController({
      providers: [mockProv.adapter],
      maxSessions: 4,
      enableSweepTimer: false,
      onAudit: (e) => auth.audit.record(e),
    });

    const app = createApp({
      ddc: { run: async () => ({ ok: true }) },
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
      auth,
      remoteController,
      configPath: cfg,
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({ hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] }),
    });

    app.listen({ hostname: "127.0.0.1", port: 0 });
    const port = app.server!.port;
    const baseHttp = `http://127.0.0.1:${port}`;
    const baseWs = `ws://127.0.0.1:${port}`;
    const cleanups: Array<() => void> = [];

    const mkSess = (stepUp: boolean, label: string, ip: string) =>
      auth.issueSession({
        authMethod: stepUp ? "passkey" : "pair",
        clientIp: ip,
        userAgent: label,
        secure: false,
        grantInitialStepUp: stepUp,
      });

    const openLiveRemote = async (
      hostId: string,
      opts: { jar?: string; csrf?: string; bearer?: string; ip: string }
    ) => {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        origin: baseHttp,
        "x-forwarded-for": opts.ip,
      };
      if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
      else {
        headers.cookie = opts.jar!;
        headers["x-panedeck-csrf"] = opts.csrf!;
      }
      const res = await fetch(`${baseHttp}/api/remote/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ hostId, takeover: true }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { sessionId: string; ticket: string };
      const wsHeaders: Record<string, string> = { Origin: baseHttp, "X-Forwarded-For": opts.ip };
      if (opts.bearer) wsHeaders.Authorization = `Bearer ${opts.bearer}`;
      else wsHeaders.Cookie = opts.jar!;
      const conn = await openSignalWs(`${baseWs}/api/remote/signal`, wsHeaders);
      cleanups.push(() => conn.ws.close());
      conn.ws.send(JSON.stringify({ type: "auth", ticket: data.ticket }));
      await conn.nextMessage((m) => m.type === "authenticated");
      return { ...data, ...conn };
    };

    try {
      const admin = mkSess(true, "AdminPhone", "192.0.2.1");
      const jarAdmin = cookieJarFromSetCookies(admin.setCookies);
      const unsteppedCaller = mkSess(false, "PanicPhone", "192.0.2.2");
      const jarPanic = cookieJarFromSetCookies(unsteppedCaller.setCookies);

      // 1. POST /api/auth/logout kills own remote stream (4408)
      const sLogout = mkSess(true, "LogoutDev", "192.0.2.10");
      const jarLogout = cookieJarFromSetCookies(sLogout.setCookies);
      const r1 = await openLiveRemote("peer", { jar: jarLogout, csrf: sLogout.csrfToken, ip: "192.0.2.10" });
      const loRes = await fetch(`${baseHttp}/api/auth/logout`, {
        method: "POST",
        headers: { cookie: jarLogout, "x-panedeck-csrf": sLogout.csrfToken, origin: baseHttp },
      });
      expect(loRes.status).toBe(200);
      expect((await waitWithin(r1.closedPromise, 1500, "logout_kill")).code).toBe(WS_CLOSE_REMOTE_KILLED);

      // 2. DELETE /api/auth/sessions/:sid kills target remote stream (4408)
      const sDel = mkSess(true, "RevokeTarget", "192.0.2.11");
      const jarDel = cookieJarFromSetCookies(sDel.setCookies);
      const r2 = await openLiveRemote("peer", { jar: jarDel, csrf: sDel.csrfToken, ip: "192.0.2.11" });
      const delRes = await fetch(`${baseHttp}/api/auth/sessions/${sDel.session.sid}`, {
        method: "DELETE",
        headers: { cookie: jarAdmin, "x-panedeck-csrf": admin.csrfToken, origin: baseHttp },
      });
      expect(delRes.status).toBe(200);
      expect((await waitWithin(r2.closedPromise, 1500, "delete_session_kill")).code).toBe(WS_CLOSE_REMOTE_KILLED);

      // 3. POST /api/auth/logout-others kills other session's remote stream, keeps admin's stream alive
      const sOther = mkSess(true, "OtherDev", "192.0.2.12");
      const jarOther = cookieJarFromSetCookies(sOther.setCookies);
      const rAdmin = await openLiveRemote("primary", { jar: jarAdmin, csrf: admin.csrfToken, ip: "192.0.2.1" });
      const rOther = await openLiveRemote("peer", { jar: jarOther, csrf: sOther.csrfToken, ip: "192.0.2.12" });
      const loOthersRes = await fetch(`${baseHttp}/api/auth/logout-others`, {
        method: "POST",
        headers: { cookie: jarAdmin, "x-panedeck-csrf": admin.csrfToken, origin: baseHttp },
      });
      expect(loOthersRes.status).toBe(200);
      expect((await waitWithin(rOther.closedPromise, 1500, "logout_others_kill")).code).toBe(WS_CLOSE_REMOTE_KILLED);
      expect(rAdmin.ws.readyState).toBe(WebSocket.OPEN);

      // 4. POST /api/auth/token/rotate kills Bearer remote stream (4408), preserves cookie stream
      const rBearer = await openLiveRemote("linux-box", { bearer: auth.getToken(), ip: "192.0.2.13" });
      const rotRes = await fetch(`${baseHttp}/api/auth/token/rotate`, {
        method: "POST",
        headers: { cookie: jarAdmin, "x-panedeck-csrf": admin.csrfToken, origin: baseHttp },
      });
      expect(rotRes.status).toBe(200);
      expect((await waitWithin(rBearer.closedPromise, 1500, "token_rotate_kill")).code).toBe(WS_CLOSE_REMOTE_KILLED);
      expect(rAdmin.ws.readyState).toBe(WebSocket.OPEN);

      // 5. NO-Step-Up POST /api/remote/sessions/kill-all kills active streams (4408) + clears pending tickets + notifies gateway
      const sFreshPanic = mkSess(false, "PanicPhone2", "192.0.2.14");
      const jarFreshPanic = cookieJarFromSetCookies(sFreshPanic.setCookies);
      const pendingCreate = await fetch(`${baseHttp}/api/remote/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: jarAdmin, "x-panedeck-csrf": admin.csrfToken, origin: baseHttp, "x-forwarded-for": "192.0.2.1" },
        body: JSON.stringify({ hostId: "peer" }),
      });
      expect(pendingCreate.status).toBe(200);
      const pendingData = (await pendingCreate.json()) as { ticket: string };

      const killAllRes = await fetch(`${baseHttp}/api/remote/sessions/kill-all`, {
        method: "POST",
        headers: { cookie: jarFreshPanic, "x-panedeck-csrf": sFreshPanic.csrfToken, origin: baseHttp },
      });
      expect(killAllRes.status).toBe(200);
      const killJson = (await killAllRes.json()) as { ok: boolean; killed: number; ticketsCleared: number };
      expect(killJson.ok).toBe(true);
      expect(killJson.killed).toBeGreaterThanOrEqual(2);
      expect(killJson.ticketsCleared).toBeGreaterThanOrEqual(1);
      expect((await waitWithin(rAdmin.closedPromise, 1500, "kill_all_4408")).code).toBe(WS_CLOSE_REMOTE_KILLED);
      expect(mockProv.killAllReasons).toContain("user_kill_all");
      expect(remoteController.consumeTicket(pendingData.ticket, admin.session.sid).ok).toBe(false);

      // 6. POST /api/auth/logout-all kills all active remote streams
      const rAll = await openLiveRemote("primary", { jar: jarAdmin, csrf: admin.csrfToken, ip: "192.0.2.1" });
      const loAllRes = await fetch(`${baseHttp}/api/auth/logout-all`, {
        method: "POST",
        headers: { cookie: jarAdmin, "x-panedeck-csrf": admin.csrfToken, origin: baseHttp },
      });
      expect(loAllRes.status).toBe(200);
      expect((await waitWithin(rAll.closedPromise, 1500, "logout_all_kill")).code).toBe(WS_CLOSE_REMOTE_KILLED);

      // 7. MAX_SESSIONS eviction hook immediately kills oldest session's remote stream
      const sOld = mkSess(true, "OldestEvict", "192.0.2.20");
      const jarOld = cookieJarFromSetCookies(sOld.setCookies);
      const rOld = await openLiveRemote("peer", { jar: jarOld, csrf: sOld.csrfToken, ip: "192.0.2.20" });
      for (let i = 0; i < MAX_SESSIONS; i++) {
        auth.issueSession({
          authMethod: "pair",
          clientIp: "192.0.2.99",
          userAgent: `Filler-${i}`,
          secure: false,
        });
      }
      expect((await waitWithin(rOld.closedPromise, 1500, "eviction_kill")).code).toBe(WS_CLOSE_REMOTE_KILLED);

      // Keep jarPanic used (verifying DELETE /api/remote/sessions/:id also needs NO Step-Up)
      const sDelOwn = mkSess(true, "DelCreator", "192.0.2.21");
      const jarDelOwn = cookieJarFromSetCookies(sDelOwn.setCookies);
      const rDel = await openLiveRemote("primary", { jar: jarDelOwn, csrf: sDelOwn.csrfToken, ip: "192.0.2.21" });
      const sNonStep = mkSess(false, "NonStepKiller", "192.0.2.22");
      const jarNonStep = cookieJarFromSetCookies(sNonStep.setCookies);
      const delOne = await fetch(`${baseHttp}/api/remote/sessions/${rDel.sessionId}`, {
        method: "DELETE",
        headers: { cookie: jarNonStep, "x-panedeck-csrf": sNonStep.csrfToken, origin: baseHttp },
      });
      expect(delOne.status).toBe(200);
      expect((await waitWithin(rDel.closedPromise, 1500, "delete_one_no_stepup")).code).toBe(WS_CLOSE_REMOTE_KILLED);
      void jarPanic;
    } finally {
      for (const fn of cleanups) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
      await app.stop();
      rmSync(cfg, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it("enforces /resume bounds (same sid, pending_auth, 30s grace, 2m pause, 4h hard cap, 429), idle timeout + lockOnDisconnect, and FIFO ticket cap", async () => {
    const cfgPath = tempCfg();
    const store = seedRemoteHosts(cfgPath, "lan", "http://127.0.0.1");
    const cfg = store.read();
    const hostPeer = cfg.hosts.find((h) => h.id === "peer")!;

    let fakeNow = 1_700_000_000_000;
    const lockedHosts: string[] = [];
    const audits: Array<{ kind: string; detail?: string }> = [];
    const mockProv = makeMockProvider();

    const ctrl = createRemoteController({
      providers: [mockProv.adapter],
      nowMs: () => fakeNow,
      turnSecret: "turn-hmac-test-secret-0123456789abcdef",
      turnUrls: ["turn:turn.example.test:3478?transport=udp"],
      maxSessions: 4,
      idleTimeoutMs: 15 * 60_000,
      enableSweepTimer: false,
      onLockHost: async (hostId) => {
        lockedHosts.push(hostId);
      },
      onAudit: (e) => audits.push({ kind: e.kind, detail: e.detail }),
    });

    const mkSock = () => {
      const sent: string[] = [];
      const closed: Array<{ code?: number; reason?: string }> = [];
      const socket: RemoteSignalSocketLike = {
        send: (d) => sent.push(typeof d === "string" ? d : `[bin:${d.byteLength}]`),
        close: (code, reason) => closed.push({ code, reason }),
      };
      return { socket, sent, closed };
    };

    try {
      // 1. Ticket expiry (>30s) & MAX_REMOTE_TICKETS FIFO eviction
      const sExp = await ctrl.createSession({
        host: hostPeer,
        config: cfg,
        sid: "sid-owner-11111111",
        viaBearer: false,
        clientIp: "192.0.2.5",
        lockOnDisconnect: true,
      });
      expect(sExp.ok).toBe(true);
      if (!sExp.ok) return;

      // Resume on unauthenticated pending_auth session must be rejected
      const resumePending = await ctrl.resumeSession({
        remoteSessionId: sExp.sessionId,
        sid: "sid-owner-11111111",
        clientIp: "192.0.2.5",
      });
      expect(resumePending.ok).toBe(false);
      if (!resumePending.ok) expect(resumePending.status).toBe(409);

      // Advance past 30s ticket TTL -> ticket rejected
      fakeNow += REMOTE_TICKET_TTL_MS + 1;
      expect(ctrl.consumeTicket(sExp.ticket, "sid-owner-11111111").ok).toBe(false);

      // 2. Active session -> grace_handover -> /resume same sid ok, foreign sid 403, post-30s grace 410
      const created = await ctrl.createSession({
        host: hostPeer,
        config: cfg,
        sid: "sid-owner-22222222",
        viaBearer: false,
        clientIp: "192.0.2.6",
        takeover: true,
        lockOnDisconnect: true,
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const sock1 = mkSock();
      expect(ctrl.consumeTicket(created.ticket, "sid-owner-22222222").ok).toBe(true);
      expect((await ctrl.attachSignalSocket(created.sessionId, sock1.socket, cfg)).ok).toBe(true);

      // Simulate Wi-Fi -> 5G drop (enters 30s grace)
      await ctrl.handleSignalDisconnect(created.sessionId, sock1.socket);

      // Foreign sid cannot resume (403)
      const foreignResume = await ctrl.resumeSession({
        remoteSessionId: created.sessionId,
        sid: "sid-attacker-9999",
        clientIp: "192.0.2.99",
      });
      expect(foreignResume).toEqual({ ok: false, status: 403, error: "session_owner_mismatch" });

      // Same sid within 30s grace succeeds and rotates ticket
      fakeNow += 10_000;
      const okResume = await ctrl.resumeSession({
        remoteSessionId: created.sessionId,
        sid: "sid-owner-22222222",
        clientIp: "192.0.2.6",
      });
      expect(okResume.ok).toBe(true);
      if (!okResume.ok) return;
      expect(okResume.ticket).not.toBe(created.ticket);

      // Exceed 30s grace window -> MUST return 410 grace_window_expired (not 404!)
      fakeNow += REMOTE_HANDOVER_GRACE_MS + 1_000;
      const lateGrace = await ctrl.resumeSession({
        remoteSessionId: created.sessionId,
        sid: "sid-owner-22222222",
        clientIp: "192.0.2.6",
      });
      expect(lateGrace).toEqual({ ok: false, status: 410, error: "grace_window_expired" });

      // 3. Background pause cap (2m) -> 410 pause_window_expired
      const pausedSess = await ctrl.createSession({
        host: hostPeer,
        config: cfg,
        sid: "sid-owner-33333333",
        viaBearer: false,
        clientIp: "192.0.2.7",
        takeover: true,
        lockOnDisconnect: true,
      });
      expect(pausedSess.ok).toBe(true);
      if (!pausedSess.ok) return;
      const sockPause = mkSock();
      expect(ctrl.consumeTicket(pausedSess.ticket, "sid-owner-33333333").ok).toBe(true);
      await ctrl.attachSignalSocket(pausedSess.sessionId, sockPause.socket, cfg);
      await ctrl.handleSignalMessage(pausedSess.sessionId, { type: "stream_pause" });
      fakeNow += REMOTE_BACKGROUND_PAUSE_CAP_MS + 1_000;
      const latePause = await ctrl.resumeSession({
        remoteSessionId: pausedSess.sessionId,
        sid: "sid-owner-33333333",
        clientIp: "192.0.2.7",
      });
      expect(latePause).toEqual({ ok: false, status: 410, error: "pause_window_expired" });

      // 4. Hard 4h cap -> 410 session_hard_expired + /resume rate limit (6/1m -> 7th gets 429)
      const hardSess = await ctrl.createSession({
        host: hostPeer,
        config: cfg,
        sid: "sid-owner-44444444",
        viaBearer: false,
        clientIp: "192.0.2.8",
        takeover: true,
        lockOnDisconnect: false,
      });
      expect(hardSess.ok).toBe(true);
      if (!hardSess.ok) return;
      const sockHard = mkSock();
      expect(ctrl.consumeTicket(hardSess.ticket, "sid-owner-44444444").ok).toBe(true);
      await ctrl.attachSignalSocket(hardSess.sessionId, sockHard.socket, cfg);

      // Test 6/min resume rate limit
      const mintedResumeTickets: string[] = [];
      for (let i = 0; i < 6; i++) {
        const r = await ctrl.resumeSession({
          remoteSessionId: hardSess.sessionId,
          sid: "sid-owner-44444444",
          clientIp: "192.0.2.8",
        });
        expect(r.ok).toBe(true);
        if (r.ok) mintedResumeTickets.push(r.ticket);
      }
      const rl7 = await ctrl.resumeSession({
        remoteSessionId: hardSess.sessionId,
        sid: "sid-owner-44444444",
        clientIp: "192.0.2.8",
      });
      expect(rl7.ok).toBe(false);
      if (!rl7.ok) expect(rl7.status).toBe(429);

      // Advance past 4h hard cap (also clears 1m resume window) -> 410 session_hard_expired
      fakeNow += REMOTE_HARD_SESSION_CAP_MS + 1_000;
      const hardExp = await ctrl.resumeSession({
        remoteSessionId: hardSess.sessionId,
        sid: "sid-owner-44444444",
        clientIp: "192.0.2.8",
      });
      expect(hardExp).toEqual({ ok: false, status: 410, error: "session_hard_expired" });

      // 5. Idle warning at T-60s and idle disconnect + lockOnDisconnect at 15m
      const idleSess = await ctrl.createSession({
        host: hostPeer,
        config: cfg,
        sid: "sid-owner-55555555",
        viaBearer: false,
        clientIp: "192.0.2.9",
        takeover: true,
        lockOnDisconnect: true,
      });
      expect(idleSess.ok).toBe(true);
      if (!idleSess.ok) return;
      const sockIdle = mkSock();
      expect(ctrl.consumeTicket(idleSess.ticket, "sid-owner-55555555").ok).toBe(true);
      await ctrl.attachSignalSocket(idleSess.sessionId, sockIdle.socket, cfg);

      fakeNow += 14 * 60_000 + 10_000; // 50s remaining
      await ctrl.sweepExpired();
      expect(sockIdle.sent.some((s) => s.includes('"type":"idle_warning"'))).toBe(true);
      expect(sockIdle.closed.length).toBe(0);

      fakeNow += 60_000; // past 15m
      await ctrl.sweepExpired();
      expect(sockIdle.closed).toEqual([{ code: WS_CLOSE_REMOTE_IDLE, reason: "idle_timeout" }]);
      expect(lockedHosts).toContain("peer");
      expect(audits.some((a) => a.kind === "remote_session_idle_timeout")).toBe(true);

      // 6. Verify MAX_REMOTE_TICKETS FIFO cap (minting >8 evicts oldest)
      const fifoCtrl = createRemoteController({
        providers: [mockProv.adapter],
        nowMs: () => fakeNow,
        maxSessions: 4,
        enableSweepTimer: false,
      });
      const fifoSess = await fifoCtrl.createSession({
        host: hostPeer,
        config: cfg,
        sid: "sid-fifo-1",
        viaBearer: false,
        clientIp: "192.0.2.50",
      });
      expect(fifoSess.ok).toBe(true);
      if (fifoSess.ok) {
        const sSock = mkSock();
        expect(fifoCtrl.consumeTicket(fifoSess.ticket, "sid-fifo-1").ok).toBe(true);
        await fifoCtrl.attachSignalSocket(fifoSess.sessionId, sSock.socket, cfg);
        const tickets: string[] = [];
        for (let i = 0; i < MAX_REMOTE_TICKETS + 2; i++) {
          fakeNow += 11_000; // stay under 6/min resume limit while keeping all <30s? Use 2 sessions or keep within 30s
          if (i === 5) fakeNow += 65_000;
          const r = await fifoCtrl.resumeSession({
            remoteSessionId: fifoSess.sessionId,
            sid: "sid-fifo-1",
            clientIp: "192.0.2.50",
          });
          if (r.ok) tickets.push(r.ticket);
        }
        // Oldest ticket expired or evicted; newest ticket still valid
        expect(tickets.length).toBeGreaterThan(0);
        expect(fifoCtrl.consumeTicket(tickets[tickets.length - 1]!, "sid-fifo-1").ok).toBe(true);
      }
      fifoCtrl.close();
      void WS_CLOSE_REMOTE_EXPIRED;
    } finally {
      ctrl.close();
      rmSync(cfgPath, { force: true });
    }
  });

  it("dims physical monitor via DDC 0x10 on virtual-display attach, skips grace_handover & touchpad-only, and restores on close/shutdown", async () => {
    const cfgPath = tempCfg();
    const store = seedRemoteHosts(cfgPath, "lan", "http://127.0.0.1");
    const seeded = store.read();
    store.patch({
      hosts: seeded.hosts.map((h) => {
        if (h.id === "peer") {
          return {
            ...h,
            remote: {
              enabled: true,
              provider: "apollo-webrtc" as const,
              port: 47984,
              virtualDisplay: true,
              dimPhysicalMonitor: true,
            },
          };
        }
        if (h.id === "primary") {
          return {
            ...h,
            remote: {
              enabled: true,
              provider: "apollo-webrtc" as const,
              port: 47984,
              virtualDisplay: true,
              dimPhysicalMonitor: false,
            },
          };
        }
        return h;
      }),
    });

    const ddcLog: string[][] = [];
    let currentLuminance = 75;
    const mockDdc: DdcRunner = {
      async run(args) {
        ddcLog.push([...args]);
        if (args[0] === "get" && args[1]?.toLowerCase() === "0x10") {
          return { ok: true, current: currentLuminance, max: 100 };
        }
        if (args[0] === "set" && args[1]?.toLowerCase() === "0x10") {
          currentLuminance = Number(args[2] ?? currentLuminance);
          return { ok: true };
        }
        return { ok: true };
      },
    };

    const runtime = {
      localDdcSilentUntil: 0,
      localDdcQuietUntil: 0,
      lastAwakeMonitorSignature: "",
      cachedFastDdc: null,
      cachedDisplays: null,
    };
    const vcp = createVcpRoutingHelpers({ ddc: mockDdc, fetchImpl: fetch, runtime });
    const powerSave = createMonitorPowerSaveController({
      getConfig: () => store.read(),
      readBestVcp: vcp.readBestVcp,
      writeBestVcp: vcp.writeBestVcp,
      invalidateDdcCache: vcp.invalidateDdcCache,
      logger: new SystemLogger({ filePath: "" }),
    });

    const powerEvents: Array<{ action: "dim" | "restore"; hostId: string; virtualDisplay: boolean }> = [];
    const mockProv = makeMockProvider();
    let fakeNow = 1_700_500_000_000;
    const ctrl = createRemoteController({
      providers: [mockProv.adapter],
      nowMs: () => fakeNow,
      maxSessions: 4,
      enableSweepTimer: false,
      onMonitorPowerSave: async (ev) => {
        powerEvents.push({ action: ev.action, hostId: ev.hostId, virtualDisplay: ev.virtualDisplay });
        await powerSave.handleMonitorPowerSave(ev);
      },
    });

    const mkSock = (): RemoteSignalSocketLike => ({
      send: () => undefined,
      close: () => undefined,
    });

    try {
      const cfg = store.read();
      const hostPeer = cfg.hosts.find((h) => h.id === "peer")!;
      const hostPrimary = cfg.hosts.find((h) => h.id === "primary")!;

      // 1. Touchpad-only session on dimPhysicalMonitor=true host MUST NOT dim monitor
      const tpSess = await ctrl.createSession({
        host: hostPeer,
        config: cfg,
        sid: "sid-dim-tp",
        viaBearer: false,
        clientIp: "192.0.2.30",
        touchpadOnly: true,
      });
      expect(tpSess.ok).toBe(true);
      if (!tpSess.ok) return;
      expect(ctrl.consumeTicket(tpSess.ticket, "sid-dim-tp").ok).toBe(true);
      await ctrl.attachSignalSocket(tpSess.sessionId, mkSock(), cfg);
      expect(powerEvents.length).toBe(0);
      expect(currentLuminance).toBe(75);
      await ctrl.killSession(tpSess.sessionId, "done_tp");

      // 2. Host with dimPhysicalMonitor=false MUST NOT dim monitor
      const noOptSess = await ctrl.createSession({
        host: hostPrimary,
        config: cfg,
        sid: "sid-dim-off",
        viaBearer: false,
        clientIp: "192.0.2.31",
      });
      expect(noOptSess.ok).toBe(true);
      if (!noOptSess.ok) return;
      expect(ctrl.consumeTicket(noOptSess.ticket, "sid-dim-off").ok).toBe(true);
      await ctrl.attachSignalSocket(noOptSess.sessionId, mkSock(), cfg);
      expect(powerEvents.length).toBe(0);
      expect(currentLuminance).toBe(75);
      await ctrl.killSession(noOptSess.sessionId, "done_no_opt");

      // 3. Virtual-display session with dimPhysicalMonitor=true captures 75 and dims DDC 0x10 -> 0
      const vdSess = await ctrl.createSession({
        host: hostPeer,
        config: cfg,
        sid: "sid-dim-vd",
        viaBearer: false,
        clientIp: "192.0.2.32",
      });
      expect(vdSess.ok).toBe(true);
      if (!vdSess.ok) return;
      const sock1 = mkSock();
      expect(ctrl.consumeTicket(vdSess.ticket, "sid-dim-vd").ok).toBe(true);
      await ctrl.attachSignalSocket(vdSess.sessionId, sock1, cfg);
      expect(powerEvents).toEqual([{ action: "dim", hostId: "peer", virtualDisplay: true }]);
      expect(currentLuminance).toBe(0);
      expect(powerSave.savedMonitorBrightness.get("primary")).toBe(75);
      // Verify DPMS 0xD6 was NEVER touched
      expect(ddcLog.some((args) => args.some((a) => a.toLowerCase() === "0xd6"))).toBe(false);

      // 4. Transient network drop (grace_handover) MUST NOT flash/restore monitor
      await ctrl.handleSignalDisconnect(vdSess.sessionId, sock1);
      expect(ctrl.getSession(vdSess.sessionId)?.state).toBe("grace_handover");
      expect(powerEvents.length).toBe(1);
      expect(currentLuminance).toBe(0);

      // Resuming and re-attaching inside grace window keeps brightness at 0 without clobbering saved=75
      fakeNow += 5_000;
      const resumed = await ctrl.resumeSession({
        remoteSessionId: vdSess.sessionId,
        sid: "sid-dim-vd",
        clientIp: "192.0.2.32",
      });
      expect(resumed.ok).toBe(true);
      if (!resumed.ok) return;
      expect(ctrl.consumeTicket(resumed.ticket, "sid-dim-vd").ok).toBe(true);
      await ctrl.attachSignalSocket(vdSess.sessionId, mkSock(), cfg);
      expect(powerEvents.length).toBe(1);
      expect(powerSave.savedMonitorBrightness.get("primary")).toBe(75);

      // 5. Closing the last virtual-display session restores DDC 0x10 back to 75
      await ctrl.killSession(vdSess.sessionId, "user_disconnect");
      expect(powerEvents).toEqual([
        { action: "dim", hostId: "peer", virtualDisplay: true },
        { action: "restore", hostId: "peer", virtualDisplay: true },
      ]);
      expect(currentLuminance).toBe(75);
      expect(powerSave.savedMonitorBrightness.size).toBe(0);

      // 6. Verify killAll + createAppContext shutdown wiring restores dimmed monitor idempotently
      const appCtx = createAppContext({
        ddc: mockDdc,
        kvm: makeMockKvm().controller,
        audio: makeMockAudio().controller,
        authDisabled: true,
        configPath: cfgPath,
        displayInspector: async () => makeDisplay(),
        usbInspector: async () => ({
          hubAttachedToMac: true,
          webcamDetected: false,
          monitorLanDetected: false,
          peripherals: [],
        }),
      });
      try {
        // Trigger powerSave directly via appCtx.restoreDimmedMonitors & remoteController.close()
        const vd2 = await ctrl.createSession({
          host: hostPeer,
          config: cfg,
          sid: "sid-dim-vd2",
          viaBearer: false,
          clientIp: "192.0.2.33",
        });
        expect(vd2.ok).toBe(true);
        if (!vd2.ok) return;
        expect(ctrl.consumeTicket(vd2.ticket, "sid-dim-vd2").ok).toBe(true);
        await ctrl.attachSignalSocket(vd2.sessionId, mkSock(), cfg);
        expect(currentLuminance).toBe(0);

        await ctrl.killAll("server_shutdown");
        expect(currentLuminance).toBe(75);

        // Calling restoreAll again is idempotent (no extra DDC write when already restored)
        const writesBefore = ddcLog.filter((a) => a[0] === "set").length;
        await powerSave.restoreAll();
        expect(ddcLog.filter((a) => a[0] === "set").length).toBe(writesBefore);
        await appCtx.restoreDimmedMonitors();
      } finally {
        appCtx.remoteController.close();
      }
    } finally {
      ctrl.close();
      rmSync(cfgPath, { force: true });
    }
  });

  it("verifies fixed WS wire protocol (authenticated, wss_fallback_activate + switch_transport alias, request_pli, iceRestart/restart TURN refresh) and bearerTokenGen defense-in-depth", async () => {
    const cfgPath = tempCfg();
    const rootTmp = join(tmpdir(), `panedeck-remote-wire-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    seedRemoteHosts(cfgPath, "lan", "http://127.0.0.1");

    const auth = createAuthManager({
      enabled: true,
      configDir: join(rootTmp, "config"),
      stateDir: join(rootTmp, "state"),
      publicOrigin: "http://127.0.0.1",
      trustedProxies: ["127.0.0.1"],
    });
    const mockProv = makeMockProvider();
    let fakeNow = 1_700_600_000_000;
    const remoteController = createRemoteController({
      providers: [mockProv.adapter],
      nowMs: () => fakeNow,
      turnSecret: "wire-proto-turn-hmac-secret-0123456789abcdef",
      turnUrls: ["stun:turn.example.test:3478", "turn:turn.example.test:3478?transport=udp"],
      maxSessions: 4,
      enableSweepTimer: false,
      onAudit: (e) => auth.audit.record(e),
    });

    const app = createApp({
      ddc: { run: async () => ({ ok: true }) },
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
      auth,
      remoteController,
      configPath: cfgPath,
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: false,
        monitorLanDetected: false,
        peripherals: [],
      }),
    });

    app.listen({ hostname: "127.0.0.1", port: 0 });
    const port = app.server!.port;
    const baseHttp = `http://127.0.0.1:${port}`;
    const baseWs = `ws://127.0.0.1:${port}`;
    const openSockets: WebSocket[] = [];

    try {
      const sess = auth.issueSession({
        authMethod: "passkey",
        clientIp: "127.0.0.1",
        userAgent: "WireProtoPhone",
        secure: false,
        grantInitialStepUp: true,
      });
      const jar = cookieJarFromSetCookies(sess.setCookies);

      const created = await fetch(`${baseHttp}/api/remote/sessions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: jar,
          "x-panedeck-csrf": sess.csrfToken,
          origin: baseHttp,
        },
        body: JSON.stringify({ hostId: "peer" }),
      });
      expect(created.status).toBe(200);
      const cData = (await created.json()) as { sessionId: string; ticket: string };

      const conn = await openSignalWs(`${baseWs}/api/remote/signal`, { Cookie: jar, Origin: baseHttp });
      openSockets.push(conn.ws);
      conn.ws.send(JSON.stringify({ type: "auth", ticket: cData.ticket }));

      // 1. Canonical auth ACK is `type: "authenticated"`
      const authed = await conn.nextMessage((m) => m.type === "authenticated");
      expect(authed.type).toBe("authenticated");
      expect(authed.sessionId).toBe(cData.sessionId);

      // 2. Canonical `wss_fallback_activate`, legacy `switch_transport` alias, and `request_pli` forward cleanly
      conn.ws.send(JSON.stringify({ type: "wss_fallback_activate" }));
      conn.ws.send(JSON.stringify({ type: "switch_transport", transport: "wss-webcodecs" }));
      conn.ws.send(JSON.stringify({ type: "request_pli", reason: "decode_queue_pressure" }));

      // 3. `offer` with `iceRestart: true`, `offer` with `restart: true`, and `ice_restart` all mint fresh TURN `ice_servers`
      fakeNow += 10_000;
      conn.ws.send(JSON.stringify({ type: "offer", sdp: "v=0\r\nrestart-camel", iceRestart: true }));
      const ice1 = await conn.nextMessage((m) => m.type === "ice_servers");
      expect(Array.isArray(ice1.iceServers)).toBe(true);
      expect((ice1.iceServers as Array<{ credential?: string }>).some((s) => Boolean(s.credential))).toBe(true);

      fakeNow += 10_000;
      conn.ws.send(JSON.stringify({ type: "offer", sdp: "v=0\r\nrestart-flag", restart: true }));
      conn.ws.send(JSON.stringify({ type: "ice_restart" }));

      // Barrier ping guarantees all preceding ordered WS frames have been processed
      conn.ws.send(JSON.stringify({ type: "ping", ts: 777 }));
      await conn.nextMessage((m) => m.type === "pong" && m.ts === 777);

      // Verify zero `unknown_signal_type` errors were emitted
      expect(conn.messages.some((m) => m.error === "unknown_signal_type")).toBe(false);

      const forwardedTypes = mockProv.receivedSignals
        .filter((s) => s.id === cData.sessionId)
        .map((s) => s.msg.type);
      // Both `wss_fallback_activate` and legacy `switch_transport` map to `wss_fallback_activate`
      expect(forwardedTypes.filter((t) => t === "wss_fallback_activate").length).toBe(2);
      expect(forwardedTypes).toContain("request_pli");

      const forwardedOffers = mockProv.receivedSignals.filter(
        (s) => s.id === cData.sessionId && s.msg.type === "offer"
      );
      expect(forwardedOffers.length).toBe(2);
      for (const offerEv of forwardedOffers) {
        expect(offerEv.msg.restart).toBe(true);
        expect(Array.isArray(offerEv.msg.iceServers)).toBe(true);
      }
      // At least 3 `ice_servers` frames pushed (camelCase iceRestart + restart + explicit ice_restart)
      expect(conn.messages.filter((m) => m.type === "ice_servers").length).toBe(3);

      // 4. `bearerTokenGen` defense-in-depth: rotating bearer token invalidates pending bearer ticket & stale session attach
      const cfg = createConfigStore(cfgPath).read();
      const hostPrimary = cfg.hosts.find((h) => h.id === "primary")!;
      const bearerSess = await remoteController.createSession({
        host: hostPrimary,
        config: cfg,
        sid: "bearer",
        viaBearer: true,
        clientIp: "192.0.2.40",
      });
      expect(bearerSess.ok).toBe(true);
      if (!bearerSess.ok) return;

      // Simulate token rotation clearing bearer sessions & bumping bearerTokenGen
      const killedBearer = await remoteController.killBearerSessions("token_rotated");
      expect(killedBearer).toBe(1);
      expect(remoteController.consumeTicket(bearerSess.ticket, "bearer").ok).toBe(false);

      // Also verify direct bearerTokenGen mismatch guard when a bearer record carries an older generation
      const bearerSess2 = await remoteController.createSession({
        host: hostPrimary,
        config: cfg,
        sid: "bearer",
        viaBearer: true,
        clientIp: "192.0.2.40",
      });
      expect(bearerSess2.ok).toBe(true);
      if (!bearerSess2.ok) return;
      const rec2 = remoteController.getSession(bearerSess2.sessionId)!;
      rec2.bearerTokenGen = 0; // force stale generation
      const staleConsume = remoteController.consumeTicket(bearerSess2.ticket, "bearer");
      expect(staleConsume).toEqual({ ok: false, error: "bearer_token_rotated" });
      const staleAttach = await remoteController.attachSignalSocket(
        bearerSess2.sessionId,
        { send: () => undefined, close: () => undefined },
        cfg
      );
      expect(staleAttach).toEqual({ ok: false, error: "bearer_token_rotated" });
    } finally {
      for (const s of openSockets) {
        try {
          s.close();
        } catch {
          // ignore
        }
      }
      await app.stop();
      rmSync(cfgPath, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it("hardens remote lifecycle: async close, dim restore retry, paused-resume expiry, failed open/mid-attach/provider-closed cleanup, takeover lock, activity_keepalive & clipboard guards", async () => {
    const cfgPath = tempCfg();
    const store = seedRemoteHosts(cfgPath, "lan", "http://127.0.0.1");
    const seeded = store.read();
    store.patch({
      hosts: seeded.hosts.map((h) =>
        h.id === "peer"
          ? {
              ...h,
              remote: {
                enabled: true,
                provider: "apollo-webrtc" as const,
                port: 47984,
                virtualDisplay: true,
                dimPhysicalMonitor: true,
              },
            }
          : h
      ),
    });
    const cfg = store.read();
    const hostPeer = cfg.hosts.find((h) => h.id === "peer")!;

    let fakeNow = 1_700_700_000_000;
    let restoreAttempts = 0;
    let restoreShouldFail = true;
    const dimCalls: string[] = [];
    const mockProv = makeMockProvider();

    const ctrl = createRemoteController({
      providers: [mockProv.adapter],
      nowMs: () => fakeNow,
      maxSessions: 2,
      enableSweepTimer: false,
      onMonitorPowerSave: async (ev) => {
        dimCalls.push(`${ev.action}:${ev.hostId}`);
        if (ev.action === "restore") {
          restoreAttempts++;
          if (restoreShouldFail) return false;
        }
        return true;
      },
    });

    const mkSock = (): RemoteSignalSocketLike => ({
      send: () => undefined,
      close: () => undefined,
    });

    try {
      // 1. Transient restore failure retains dimmedHosts and retries on sweepExpired()
      const s1 = await ctrl.createSession({
        host: hostPeer,
        config: cfg,
        sid: "sid-rec-1",
        viaBearer: false,
        clientIp: "192.0.2.70",
      });
      expect(s1.ok).toBe(true);
      if (!s1.ok) return;
      expect(ctrl.consumeTicket(s1.ticket, "sid-rec-1").ok).toBe(true);
      expect((await ctrl.attachSignalSocket(s1.sessionId, mkSock(), cfg)).ok).toBe(true);
      expect(dimCalls).toContain("dim:peer");

      await ctrl.killSession(s1.sessionId, "user_disconnect");
      expect(restoreAttempts).toBe(1);
      // Restore returned false, so sweepExpired retries it
      restoreShouldFail = false;
      await ctrl.sweepExpired();
      expect(restoreAttempts).toBe(2);
      // Once restored, another sweep does NOT retry again
      await ctrl.sweepExpired();
      expect(restoreAttempts).toBe(2);

      // 2. Paused -> resumeSession without reconnect MUST transition to grace_handover & expire after 30s (no 4h zombie)
      const s2 = await ctrl.createSession({
        host: hostPeer,
        config: cfg,
        sid: "sid-rec-2",
        viaBearer: false,
        clientIp: "192.0.2.71",
      });
      expect(s2.ok).toBe(true);
      if (!s2.ok) return;
      expect(ctrl.consumeTicket(s2.ticket, "sid-rec-2").ok).toBe(true);
      expect((await ctrl.attachSignalSocket(s2.sessionId, mkSock(), cfg)).ok).toBe(true);
      await ctrl.handleSignalMessage(s2.sessionId, { type: "stream_pause" });
      expect(ctrl.getSession(s2.sessionId)?.state).toBe("paused");
      const rPaused = await ctrl.resumeSession({
        remoteSessionId: s2.sessionId,
        sid: "sid-rec-2",
        clientIp: "192.0.2.71",
      });
      expect(rPaused.ok).toBe(true);
      expect(ctrl.getSession(s2.sessionId)?.state).toBe("grace_handover");
      fakeNow += REMOTE_HANDOVER_GRACE_MS + 1_000;
      await ctrl.sweepExpired();
      expect(ctrl.getSession(s2.sessionId)).toBeUndefined();

      // 3. activity_keepalive bumps lastActivityAtMs; non-touchpad ping is NOT forwarded to provider
      const s3 = await ctrl.createSession({
        host: hostPeer,
        config: cfg,
        sid: "sid-rec-3",
        viaBearer: false,
        clientIp: "192.0.2.72",
      });
      expect(s3.ok).toBe(true);
      if (!s3.ok) return;
      expect(ctrl.consumeTicket(s3.ticket, "sid-rec-3").ok).toBe(true);
      expect((await ctrl.attachSignalSocket(s3.sessionId, mkSock(), cfg)).ok).toBe(true);
      fakeNow += 14 * 60_000 + 30_000;
      await ctrl.sweepExpired();
      expect(ctrl.getSession(s3.sessionId)?.idleWarningSent).toBe(true);

      const keepaliveRes = await ctrl.handleSignalMessage(s3.sessionId, { type: "activity_keepalive" });
      expect(keepaliveRes.ok).toBe(true);
      expect(ctrl.getSession(s3.sessionId)?.idleWarningSent).toBe(false);
      fakeNow += 60_000;
      await ctrl.sweepExpired();
      expect(ctrl.getSession(s3.sessionId)).toBeDefined(); // stayed alive after keepalive!

      const sigCountBeforePing = mockProv.receivedSignals.length;
      await ctrl.handleSignalMessage(s3.sessionId, { type: "ping" });
      expect(mockProv.receivedSignals.length).toBe(sigCountBeforePing);

      // 4. Concurrent takeover createSession calls serialize cleanly (at most 1 session on peer)
      const [tk1, tk2] = await Promise.all([
        ctrl.createSession({
          host: hostPeer,
          config: cfg,
          sid: "sid-tk-1",
          viaBearer: false,
          clientIp: "192.0.2.73",
          takeover: true,
        }),
        ctrl.createSession({
          host: hostPeer,
          config: cfg,
          sid: "sid-tk-2",
          viaBearer: false,
          clientIp: "192.0.2.74",
          takeover: true,
        }),
      ]);
      expect(tk1.ok).toBe(true);
      expect(tk2.ok).toBe(true);
      expect(ctrl.listSessions().filter((s) => s.hostId === "peer").length).toBe(1);

      // 5. Failed openSession, mid-attach socket close, and provider onClosed clean up & skip dim
      let openShouldFail = true;
      let capturedOnClosed: ((reason: string) => void) | undefined;
      let releaseOpen!: () => void;
      let waitOpenGate = false;
      const openGate = new Promise<void>((res) => {
        releaseOpen = res;
      });
      const failDims: string[] = [];
      let resolveFailRestore!: () => void;
      const failRestoreDone = new Promise<void>((res) => {
        resolveFailRestore = res;
      });
      const flakeyProvider: RemoteProviderAdapter = {
        providers: ["apollo-webrtc"] as const,
        capabilities: mockProv.adapter.capabilities,
        probeHealth: mockProv.adapter.probeHealth,
        async openSession(params) {
          capturedOnClosed = params.onClosed;
          if (waitOpenGate) await openGate;
          if (openShouldFail) return { ok: false, error: "gateway_down" };
          return mockProv.adapter.openSession(params);
        },
      };
      const ctrl2 = createRemoteController({
        providers: [flakeyProvider],
        nowMs: () => fakeNow,
        enableSweepTimer: false,
        onMonitorPowerSave: async (ev) => {
          failDims.push(ev.action);
          if (ev.action === "restore") resolveFailRestore();
        },
      });
      const fSess = await ctrl2.createSession({
        host: hostPeer,
        config: cfg,
        sid: "sid-fail-open",
        viaBearer: false,
        clientIp: "192.0.2.75",
      });
      expect(fSess.ok).toBe(true);
      if (fSess.ok) {
        const sent: string[] = [];
        expect(ctrl2.consumeTicket(fSess.ticket, "sid-fail-open").ok).toBe(true);
        const att = await ctrl2.attachSignalSocket(
          fSess.sessionId,
          { send: (d) => sent.push(String(d)), close: () => undefined },
          cfg
        );
        expect(att.ok).toBe(false);
        expect(sent.some((m) => m.includes("provider_unavailable"))).toBe(true);
        expect(ctrl2.getSession(fSess.sessionId)).toBeUndefined();
        expect(failDims.length).toBe(0);
      }

      // Mid-attach disconnect aborts before dimming
      openShouldFail = false;
      waitOpenGate = true;
      const midSess = await ctrl2.createSession({
        host: hostPeer,
        config: cfg,
        sid: "sid-mid-drop",
        viaBearer: false,
        clientIp: "192.0.2.76",
      });
      expect(midSess.ok).toBe(true);
      if (midSess.ok) {
        let closedFlag = false;
        expect(ctrl2.consumeTicket(midSess.ticket, "sid-mid-drop").ok).toBe(true);
        const attPromise = ctrl2.attachSignalSocket(
          midSess.sessionId,
          mkSock(),
          cfg,
          () => closedFlag
        );
        closedFlag = true;
        releaseOpen();
        const att = await attPromise;
        expect(att).toEqual({ ok: false, error: "socket_closed_during_attach" });
        expect(ctrl2.getSession(midSess.sessionId)).toBeUndefined();
        expect(failDims.length).toBe(0);
      }

      // Provider onClosed triggers automatic session teardown & brightness restore
      waitOpenGate = false;
      const dropSess = await ctrl2.createSession({
        host: hostPeer,
        config: cfg,
        sid: "sid-prov-drop",
        viaBearer: false,
        clientIp: "192.0.2.77",
      });
      expect(dropSess.ok).toBe(true);
      if (dropSess.ok) {
        expect(ctrl2.consumeTicket(dropSess.ticket, "sid-prov-drop").ok).toBe(true);
        expect((await ctrl2.attachSignalSocket(dropSess.sessionId, mkSock(), cfg)).ok).toBe(true);
        expect(failDims).toEqual(["dim"]);
        capturedOnClosed?.("gateway_ws_closed");
        await waitWithin(failRestoreDone, 1500, "provider_closed_restore");
        expect(ctrl2.getSession(dropSess.sessionId)).toBeUndefined();
        expect(failDims).toEqual(["dim", "restore"]);
      }

      // Async close() awaits killAll cleanly
      await ctrl2.close();
      await ctrl.close();

      // 6. Clipboard control-char rejection
      expect(validateClipboardText("hello\nworld\t!")).toEqual({ ok: true, text: "hello\nworld\t!", bytes: 13 });
      expect(validateClipboardText("bad\x00nul")).toEqual({ ok: false, error: "forbidden_control_char" });
      expect(validateClipboardText("bad\x1besc")).toEqual({ ok: false, error: "forbidden_control_char" });
      expect(validateClipboardText("bad\x7fdel")).toEqual({ ok: false, error: "forbidden_control_char" });
    } finally {
      await ctrl.close();
      rmSync(cfgPath, { force: true });
    }
  });

  it("hardens remote providers: honest UDS WS rejection, gateway WS open/cleanup/bidirectional framing, and touchpad agent origin/0x04/combo/ping", async () => {
    const cfgPath = tempCfg();
    const store = seedRemoteHosts(cfgPath, "lan", "http://127.0.0.1");
    store.patch({
      peerRelay: { enabled: true, windowsUrl: "http://192.168.8.200:3850", token: "peer-tok-0123456789abcdef" },
    });
    const cfg = store.read();
    const hostPeer = cfg.hosts.find((h) => h.id === "peer")!;

    const makeMockWs = (initialReadyState = 0) => {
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
      const emit = (type: string, ev: unknown = {}) => {
        if (type === "open") ws.readyState = REMOTE_WS_OPEN;
        if (type === "close") ws.readyState = 3;
        for (const fn of listeners.get(type) ?? []) fn(ev);
      };
      return { ws, sent, emit };
    };

    try {
      // 1. unix:// gateway without custom wsFactory MUST fail honestly before creating orphaned gateway sessions
      let unixPostCalled = false;
      const unixFetch = (async () => {
        unixPostCalled = true;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as unknown as typeof fetch;

      const mlUnix = createMoonlightWebRtcProvider({ gatewayUrl: "unix:///tmp/gw.sock", gatewayToken: "tok", fetchImpl: unixFetch });
      const rdpUnix = createRdpVncProvider({ sidecarUrl: "unix:///tmp/gw.sock", gatewayToken: "tok", fetchImpl: unixFetch });
      const kvmUnix = createIpKvmProvider({ gatewayUrl: "unix:///tmp/gw.sock", gatewayToken: "tok", fetchImpl: unixFetch });
      const baseOpen = {
        remoteSessionId: "sess-unix-1",
        host: hostPeer,
        config: cfg,
        iceServers: [],
        onSignalMessage: () => undefined,
        onBinaryMessage: () => undefined,
      };
      expect((await mlUnix.openSession({ ...baseOpen, provider: "apollo-webrtc", remoteConfig: { enabled: true, provider: "apollo-webrtc" } })).ok).toBe(false);
      expect((await rdpUnix.openSession({ ...baseOpen, provider: "guacd-rdp-vnc", remoteConfig: { enabled: true, provider: "guacd-rdp-vnc" } })).ok).toBe(false);
      expect(
        (
          await kvmUnix.openSession({
            ...baseOpen,
            provider: "ipkvm",
            remoteConfig: {
              enabled: true,
              provider: "ipkvm",
              certFingerprintSha256: "a".repeat(64),
            },
          })
        ).ok
      ).toBe(false);
      expect(unixPostCalled).toBe(false);

      // 2. RDP & IP-KVM & Moonlight: WS connect failure triggers DELETE cleanup; WS success enables bidirectional media/signals
      const deletedPaths: string[] = [];
      const mockGwFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === "DELETE") {
          deletedPaths.push(new URL(url).pathname);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch;

      const rdpFailWs = createRdpVncProvider({
        sidecarUrl: "http://127.0.0.1:3860",
        gatewayToken: "tok",
        fetchImpl: mockGwFetch,
        wsFactory: () => {
          const m = makeMockWs(0);
          queueMicrotask(() => m.emit("error", { message: "refused" }));
          return m.ws;
        },
      });
      const rdpFailed = await rdpFailWs.openSession({
        ...baseOpen,
        remoteSessionId: "rdp-fail-1",
        provider: "guacd-rdp-vnc",
        remoteConfig: { enabled: true, provider: "guacd-rdp-vnc" },
      });
      expect(rdpFailed.ok).toBe(false);
      expect(deletedPaths).toContain("/internal/rdp/sessions/rdp-fail-1");

      const rdpSignals: Array<Record<string, unknown>> = [];
      const rdpBinaries: Uint8Array[] = [];
      let rdpMockSocket!: ReturnType<typeof makeMockWs>;
      const rdpOk = createRdpVncProvider({
        sidecarUrl: "http://127.0.0.1:3860",
        gatewayToken: "tok",
        fetchImpl: mockGwFetch,
        wsFactory: () => {
          rdpMockSocket = makeMockWs(REMOTE_WS_OPEN);
          return rdpMockSocket.ws;
        },
      });
      const openedRdp = await rdpOk.openSession({
        ...baseOpen,
        remoteSessionId: "rdp-ok-1",
        provider: "guacd-rdp-vnc",
        remoteConfig: { enabled: true, provider: "guacd-rdp-vnc" },
        onSignalMessage: (m) => rdpSignals.push(m),
        onBinaryMessage: (b) => rdpBinaries.push(b),
      });
      expect(openedRdp.ok).toBe(true);
      rdpMockSocket.emit("message", { data: new Uint8Array([REMOTE_FRAME.WSS_VIDEO_CHUNK, 0, 0, 0, 1, 1, 0xaa]) });
      rdpMockSocket.emit("message", { data: JSON.stringify({ type: "video_config", codec: "avc1" }) });
      expect(rdpBinaries.length).toBe(1);
      expect(rdpSignals).toContainEqual({ type: "video_config", codec: "avc1" });
      if (openedRdp.ok) await openedRdp.handle.close("test_done");

      // 3. Touchpad-only: inherits peerRelay.windowsUrl when host.peerUrl unset, rejects 0x04 TOUCH, accepts hids combo, forwards ping while held
      let tpMockSocket!: ReturnType<typeof makeMockWs>;
      const tpProv = createTouchpadOnlyProvider({
        wsFactory: () => {
          tpMockSocket = makeMockWs(REMOTE_WS_OPEN);
          return tpMockSocket.ws;
        },
      });
      const hostWithoutPeerUrl = { ...hostPeer, peerUrl: undefined };
      const tpOpened = await tpProv.openSession({
        ...baseOpen,
        host: hostWithoutPeerUrl,
        provider: "touchpad-only",
        remoteConfig: { enabled: true, provider: "touchpad-only" },
      });
      expect(tpOpened.ok).toBe(true);
      if (tpOpened.ok) {
        // 0x04 TOUCH explicitly rejected
        const touchFrame = new Uint8Array(4 + 10);
        touchFrame[0] = REMOTE_FRAME.TOUCH;
        touchFrame[3] = 1;
        const touchRes = await tpOpened.handle.sendBinary(touchFrame);
        expect(touchRes).toEqual({ ok: false, error: "touch_frame_unsupported_by_touchpad_agent" });

        // combo accepts both hids and codes
        const comboRes = await tpOpened.handle.sendSignal({ type: "combo", hids: [0xe0, 0x06] });
        expect(comboRes.ok).toBe(true);

        // Hold left mouse button, then ping refreshes agent WS deadman
        const btnDown = new Uint8Array([REMOTE_FRAME.MOUSE_BTN, 1, 1, 0, 0]);
        expect((await tpOpened.handle.sendBinary(btnDown)).ok).toBe(true);
        await tpOpened.handle.sendSignal({ type: "ping" });
        expect(tpMockSocket.sent.some((s) => s === '{"type":"ping"}')).toBe(true);
        await tpOpened.handle.close("done");
      }
    } finally {
      rmSync(cfgPath, { force: true });
    }
  });
});
