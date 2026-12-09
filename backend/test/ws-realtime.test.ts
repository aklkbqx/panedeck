import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWsUrl, nextBackoffMs, subscribeRealtime, type RealtimeStatus } from "../../web/src/lib/realtime-client";
import { createApp } from "../src/app";
import { createAuthManager } from "../src/auth";
import { createRealtimeHub, type WsSocketLike } from "../src/server/realtime-hub";
import { computeStateFingerprint, createStateBroadcaster } from "../src/server/state-broadcaster";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

function makeMockWs(): { socket: WsSocketLike; sent: string[]; closed: Array<{ code?: number }> } {
  const sent: string[] = [];
  const closed: Array<{ code?: number }> = [];
  return {
    sent,
    closed,
    socket: {
      send: (data: string) => sent.push(data),
      close: (code?: number) => closed.push({ code }),
    },
  };
}

describe("RealtimeHub & StateBroadcaster", () => {
  it("fans out events to WS and SSE clients with monotonic seq and enforces WS client cap", () => {
    const counts: number[] = [];
    const hub = createRealtimeHub({
      maxWsClients: 2,
      onClientCountChange: (n) => counts.push(n),
    });

    const ws1 = makeMockWs();
    const ws2 = makeMockWs();
    const ws3 = makeMockWs();
    expect(hub.addWsClient(ws1.socket, { serviceIndex: null })).toBe(true);
    expect(hub.addWsClient(ws2.socket, { serviceIndex: 0 })).toBe(true);
    expect(hub.addWsClient(ws3.socket, { serviceIndex: 1 })).toBe(false);

    hub.emit("vcp_confirmed", { code: "0x10", value: 75 });
    expect(ws1.sent.length).toBe(1);
    const frame = JSON.parse(ws1.sent[0]!) as {
      type: string;
      seq: number;
      payload: { value: number };
    };
    expect(frame.type).toBe("vcp_confirmed");
    expect(frame.seq).toBe(1);
    expect(frame.payload.value).toBe(75);

    hub.removeWsClient(ws1.socket);
    hub.removeWsClient(ws2.socket);
    expect(hub.totalClients()).toBe(0);
    expect(counts).toEqual([1, 2, 1, 0]);
  });

  it("broadcasts state_snapshot only on fingerprint change and stops polling when idle", async () => {
    const hub = createRealtimeHub();
    const ws = makeMockWs();
    let brightness = 70;
    let fetches = 0;

    const broadcaster = createStateBroadcaster({
      hub,
      intervalMs: 25,
      fetchState: async () => {
        fetches++;
        return {
          activeMode: "mac",
          display: { asleep: false, pbpDetected: false, pixelWidth: 5120 },
          usbHub: { hubAttachedToMac: true },
          kvm: { serverRunning: false, windowsClientConnected: false },
          audio: { active: false, state: "stopped" },
          peerHealth: { reachable: true },
          ddc: {
            ok: true,
            via: "windows-relay",
            values: { "0x10": { current: brightness }, "0x60": { current: 16 } },
          },
        };
      },
    });

    await broadcaster.tick();
    expect(fetches).toBe(0);

    hub.addWsClient(ws.socket, { serviceIndex: null });
    await broadcaster.tick();
    expect(fetches).toBe(1);
    expect(ws.sent.length).toBe(1);

    await broadcaster.tick();
    expect(fetches).toBe(2);
    expect(ws.sent.length).toBe(1);

    brightness = 85;
    await broadcaster.tick();
    expect(ws.sent.length).toBe(2);
    const second = JSON.parse(ws.sent[1]!) as {
      type: string;
      payload: { state: { ddc: { values: { "0x10": { current: number } } } } };
    };
    expect(second.type).toBe("state_snapshot");
    expect(second.payload.state.ddc.values["0x10"].current).toBe(85);

    expect(computeStateFingerprint({ activeMode: "mac" })).not.toBe(
      computeStateFingerprint({ activeMode: "split" })
    );
    broadcaster.stop();
  });
});

describe("Live Elysia /api/ws Zero-Trust & Realtime Sync", () => {
  it("blocks unauthenticated, query-token, and cross-origin WS upgrades, and streams state_snapshot + pong on authenticated socket", async () => {
    const cfg = tempCfg();
    const rootTmp = join(tmpdir(), `panedeck-ws-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const auth = createAuthManager({
      enabled: true,
      configDir: join(rootTmp, "config"),
      stateDir: join(rootTmp, "state"),
      publicOrigin: "http://127.0.0.1",
      trustedProxies: ["127.0.0.1"],
    });
    const app = createApp({
      ddc: {
        run: async (args) =>
          args[0] === "status"
            ? {
                ok: true,
                responsive: true,
                values: {
                  "0x10": { code: 16, current: 70, max: 100, type: 0 },
                  "0x60": { code: 96, current: 16, max: 19, type: 0 },
                },
              }
            : { ok: true },
      },
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
      auth,
      configPath: cfg,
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

    try {
      // 1. Unauthenticated HTTP check -> 401
      const unauth = await fetch(`${baseHttp}/api/ws`);
      expect(unauth.status).toBe(401);

      // 2. Query string ?token=... -> 410 rejected
      const qToken = await fetch(`${baseHttp}/api/ws?token=${auth.getToken()}`);
      expect(qToken.status).toBe(410);

      // 3. Cross-origin CSWSH attempt with valid Bearer -> 403
      const cswsh = await fetch(`${baseHttp}/api/ws`, {
        headers: {
          Authorization: `Bearer ${auth.getToken()}`,
          Origin: "https://evil.example.com",
        },
      });
      expect(cswsh.status).toBe(403);

      // 3b. Cross-site Sec-Fetch-Site attempt -> 403
      const crossSite = await fetch(`${baseHttp}/api/ws`, {
        headers: {
          Authorization: `Bearer ${auth.getToken()}`,
          "Sec-Fetch-Site": "cross-site",
        },
      });
      expect(crossSite.status).toBe(403);

      // 4. Session-cookie authenticated WebSocket -> receives connected + state_snapshot + pong + mutation push
      const issued = auth.issueSession({
        authMethod: "token",
        clientIp: "127.0.0.1",
        userAgent: "ws-test",
        secure: false,
      });
      const cookieHeader = issued.setCookies.map((c) => c.split(";")[0]).join("; ");

      const messages: Array<{ type: string; payload: Record<string, unknown> }> = [];
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${baseWs}/api/ws`, {
          headers: {
            Cookie: cookieHeader,
            Origin: baseHttp,
          },
        } as unknown as string[]);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error(`ws_timeout: received=${JSON.stringify(messages.map((m) => m.type))}`));
        }, 4000);
        let triggeredMutation = false;
        ws.onopen = () => {
          ws.send(JSON.stringify({ type: "ping", ts: 12345 }));
        };
        ws.onmessage = (ev) => {
          const parsed = JSON.parse(String(ev.data)) as { type: string; payload: Record<string, unknown> };
          messages.push(parsed);
          const hasSnapshot = messages.some((m) => m.type === "state_snapshot");
          const hasPong = messages.some((m) => m.type === "pong");
          if (hasSnapshot && hasPong && !triggeredMutation) {
            triggeredMutation = true;
            void fetch(`${baseHttp}/api/vcp`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${auth.getToken()}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ code: "0x10", value: 88 }),
            });
          }
          if (messages.some((m) => m.type === "vcp_confirmed")) {
            clearTimeout(timer);
            ws.close();
            resolve();
          }
        };
        ws.onerror = (err) => {
          clearTimeout(timer);
          reject(err);
        };
      });

      expect(messages.some((m) => m.type === "connected")).toBe(true);
      expect(messages.some((m) => m.type === "state_snapshot")).toBe(true);
      expect(messages.some((m) => m.type === "pong" && m.payload.ts === 12345)).toBe(true);
      expect(messages.some((m) => m.type === "vcp_confirmed" && m.payload.value === 88)).toBe(true);

      // 5. Cookie-authenticated WS upgrade WITHOUT Origin header MUST be rejected (403 origin_required)
      const wsUpgradeHeaders = {
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
      };
      const noOriginRes = await fetch(`${baseHttp}/api/ws`, {
        headers: { ...wsUpgradeHeaders, Cookie: cookieHeader },
      });
      expect(noOriginRes.status).toBe(403);
      expect(((await noOriginRes.json()) as { error?: string }).error).toBe("origin_required");

      // 6. Per-SID cap (8 sockets per cookie session -> 9th rejected with 429) & per-socket state rate limit
      const capSockets: WebSocket[] = [];
      try {
        for (let i = 0; i < 8; i++) {
          const s = new WebSocket(`${baseWs}/api/ws`, {
            headers: { Cookie: cookieHeader, Origin: baseHttp },
          } as unknown as string[]);
          await new Promise<void>((resolve, reject) => {
            s.onopen = () => resolve();
            s.onerror = (e) => reject(e);
          });
          capSockets.push(s);
        }
        const ninthRes = await fetch(`${baseHttp}/api/ws`, {
          headers: { ...wsUpgradeHeaders, Cookie: cookieHeader, Origin: baseHttp },
        });
        expect(ninthRes.status).toBe(429);
        expect(((await ninthRes.json()) as { error?: string }).error).toBe("too_many_session_ws_clients");

        // Burst request_state past 12/10s receives error: rate_limited
        const rateErrors: Array<{ type: string; payload: Record<string, unknown> }> = [];
        const firstSock = capSockets[0]!;
        const rateTimeout = AbortSignal.timeout(3000);
        await Promise.race([
          new Promise<void>((resolve) => {
            firstSock.onmessage = (ev) => {
              const p = JSON.parse(String(ev.data)) as { type: string; payload: Record<string, unknown> };
              if (p.type === "error" && p.payload.error === "rate_limited") {
                rateErrors.push(p);
                resolve();
              }
            };
            for (let i = 0; i < 15; i++) {
              firstSock.send(JSON.stringify({ type: "request_state" }));
            }
          }),
          new Promise<never>((_, reject) => {
            rateTimeout.addEventListener("abort", () => reject(new Error("ws_state_rate_limit_timeout")), {
              once: true,
            });
          }),
        ]);
        expect(rateErrors.length).toBeGreaterThan(0);
      } finally {
        for (const s of capSockets) {
          try {
            s.close();
          } catch {
            // ignore
          }
        }
      }
    } finally {
      await app.stop();
      rmSync(cfg, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });
});

describe("Web RealtimeClient helpers", () => {
  it("derives wss/ws URL from page origin and bounds exponential backoff", () => {
    expect(buildWsUrl("https://rig.aklkbqx.com")).toBe("wss://rig.aklkbqx.com/api/ws");
    expect(buildWsUrl("https://rig.aklkbqx.com/")).toBe("wss://rig.aklkbqx.com/api/ws");
    expect(buildWsUrl("http://127.0.0.1:3190")).toBe("ws://127.0.0.1:3190/api/ws");
    expect(nextBackoffMs(0)).toBe(1000);
    expect(nextBackoffMs(1)).toBe(2000);
    expect(nextBackoffMs(2)).toBe(4000);
    expect(nextBackoffMs(10)).toBe(15000);
  });

  it("ignores stale socket close and late open events from superseded WebSocket instances", () => {
    const gObj = globalThis as unknown as Record<string, unknown>;
    const hadDoc = "document" in gObj;
    const origDoc = gObj.document;
    const hadWin = "window" in gObj;
    const origWin = gObj.window;
    const origWs = globalThis.WebSocket;

    class FakeRealtimeWs {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      static instances: FakeRealtimeWs[] = [];

      readyState = FakeRealtimeWs.CONNECTING;
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      sent: string[] = [];

      constructor(readonly url: string) {
        FakeRealtimeWs.instances.push(this);
      }

      send(data: string) {
        this.sent.push(data);
      }

      close() {
        this.readyState = FakeRealtimeWs.CLOSED;
      }
    }

    const docListeners = new Map<string, Set<() => void>>();
    const mockDoc = {
      visibilityState: "visible",
      cookie: "",
      addEventListener(type: string, fn: () => void) {
        let set = docListeners.get(type);
        if (!set) {
          set = new Set();
          docListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        docListeners.get(type)?.delete(fn);
      },
      emit(type: string) {
        for (const fn of docListeners.get(type) ?? []) fn();
      },
    };
    const mockWin = {
      location: { pathname: "/", search: "", origin: "http://127.0.0.1:3190" },
      addEventListener() {},
      removeEventListener() {},
    };

    gObj.document = mockDoc;
    gObj.window = mockWin;
    (globalThis as unknown as { WebSocket: typeof FakeRealtimeWs }).WebSocket = FakeRealtimeWs;

    const statuses: RealtimeStatus[] = [];
    const receivedEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const handle = subscribeRealtime({
      onEvent: (type, payload) => receivedEvents.push({ type, payload }),
      onStatusChange: (s) => statuses.push(s),
    });

    try {
      const ws1 = FakeRealtimeWs.instances[0]!;
      ws1.readyState = FakeRealtimeWs.OPEN;
      ws1.onopen?.(new Event("open"));
      expect(statuses.at(-1)).toBe("connected");

      // Simulate unexpected drop of ws1
      ws1.readyState = FakeRealtimeWs.CLOSED;
      ws1.onclose?.({ code: 1006, reason: "" } as CloseEvent);
      expect(statuses.at(-1)).toBe("reconnecting");

      // Foreground visibilitychange triggers immediate ws2 reconnect
      mockDoc.visibilityState = "visible";
      mockDoc.emit("visibilitychange");
      expect(FakeRealtimeWs.instances.length).toBe(2);

      const ws2 = FakeRealtimeWs.instances[1]!;
      ws2.readyState = FakeRealtimeWs.OPEN;
      ws2.onopen?.(new Event("open"));
      expect(statuses.at(-1)).toBe("connected");

      const countBeforeStale = statuses.length;
      // Stale ws1 events and messages must be completely ignored without clearing timers or touching ws2
      ws1.onclose?.({ code: 1006, reason: "late_close" } as CloseEvent);
      ws1.onopen?.(new Event("open"));
      ws1.onmessage?.({
        data: JSON.stringify({ type: "state_changed", payload: { reason: "stale_ws1" } }),
      } as MessageEvent);

      expect(statuses.length).toBe(countBeforeStale);
      expect(receivedEvents.length).toBe(0);
      expect(statuses.at(-1)).toBe("connected");
      expect(ws1.readyState).toBe(FakeRealtimeWs.CLOSED);
      expect(ws2.readyState).toBe(FakeRealtimeWs.OPEN);

      // Active ws2 delivers events normally, then is ignored once closed
      ws2.onmessage?.({
        data: JSON.stringify({ type: "state_changed", payload: { reason: "fresh_ws2" } }),
      } as MessageEvent);
      expect(receivedEvents).toEqual([{ type: "state_changed", payload: { reason: "fresh_ws2" } }]);

      handle.close();
      ws2.onmessage?.({
        data: JSON.stringify({ type: "state_changed", payload: { reason: "after_close" } }),
      } as MessageEvent);
      expect(receivedEvents.length).toBe(1);
    } finally {
      handle.close();
      (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = origWs;
      if (hadDoc) gObj.document = origDoc;
      else delete gObj.document;
      if (hadWin) gObj.window = origWin;
      else delete gObj.window;
    }
  });
});
