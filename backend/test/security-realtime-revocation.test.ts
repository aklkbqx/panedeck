import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { createAuthManager } from "../src/auth";
import {
  WS_CLOSE_SESSION_REVOKED,
  createRealtimeHub,
  type WsSocketLike,
} from "../src/server/realtime-hub";
import { parseWsServiceParam } from "../src/server/routes/ws";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

function makeMockWs(): {
  socket: WsSocketLike;
  sent: string[];
  closed: Array<{ code?: number; reason?: string }>;
} {
  const sent: string[] = [];
  const closed: Array<{ code?: number; reason?: string }> = [];
  return {
    sent,
    closed,
    socket: {
      send: (data: string) => sent.push(data),
      close: (code?: number, reason?: string) => closed.push({ code, reason }),
    },
  };
}

function makeMockSse(): {
  controller: ReadableStreamDefaultController<Uint8Array>;
  closed: { count: number };
  onCloseCalls: { count: number };
} {
  const closed = { count: 0 };
  const onCloseCalls = { count: 0 };
  const controller = {
    enqueue: () => undefined,
    close: () => {
      closed.count++;
    },
  } as unknown as ReadableStreamDefaultController<Uint8Array>;
  return { controller, closed, onCloseCalls };
}

function cookieJarFromSetCookies(setCookies: string[]): string {
  return setCookies
    .filter((c) => !c.includes("Max-Age=0"))
    .map((c) => c.split(";")[0]!)
    .join("; ");
}

async function openAuthedWs(
  url: string,
  headers: Record<string, string>
): Promise<{
  ws: WebSocket;
  messages: Array<{ type: string; payload: Record<string, unknown> }>;
  closedPromise: Promise<{ code: number; reason: string; closedAt: number }>;
}> {
  const messages: Array<{ type: string; payload: Record<string, unknown> }> = [];
  let resolveClose!: (ev: { code: number; reason: string; closedAt: number }) => void;
  const closedPromise = new Promise<{ code: number; reason: string; closedAt: number }>((res) => {
    resolveClose = res;
  });

  const ws = new WebSocket(url, { headers } as unknown as string[]);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`ws_open_timeout: ${url}`)), 4000);
    ws.onmessage = (ev) => {
      const parsed = JSON.parse(String(ev.data)) as { type: string; payload: Record<string, unknown> };
      messages.push(parsed);
      if (parsed.type === "connected") {
        clearTimeout(timer);
        resolve();
      }
    };
    ws.onerror = (err) => {
      clearTimeout(timer);
      reject(err);
    };
    ws.onclose = (ev) => {
      resolveClose({ code: ev.code, reason: ev.reason, closedAt: Date.now() });
    };
  });
  return { ws, messages, closedPromise };
}

async function openAuthedSse(
  url: string,
  headers: Record<string, string>
): Promise<{
  abort: () => void;
  closedPromise: Promise<number>;
}> {
  const ac = new AbortController();
  const res = await fetch(url, { headers, signal: ac.signal });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const first = await reader.read();
  expect(first.done).toBe(false);
  expect(new TextDecoder().decode(first.value)).toContain("event: connected");

  const closedPromise = (async () => {
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) return Date.now();
      }
    } catch {
      return Date.now();
    } finally {
      reader.releaseLock();
    }
  })();

  return {
    abort: () => ac.abort(),
    closedPromise,
  };
}

async function waitWithin<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return await Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`timed_out_waiting_for_${label}_after_${ms}ms`)), ms)
    ),
  ]);
}

describe("RealtimeHub session revocation primitives", () => {
  it("selectively closes WS (4401) and SSE clients by sid, exceptSid, allSessions, and bearer", () => {
    const hub = createRealtimeHub();
    const wsA = makeMockWs();
    const wsB = makeMockWs();
    const wsBearer = makeMockWs();
    const sseA = makeMockSse();
    const sseB = makeMockSse();
    const sseBearer = makeMockSse();

    expect(hub.addWsClient(wsA.socket, { sid: "sid-aaaa-1111" })).toBe(true);
    expect(hub.addWsClient(wsB.socket, { sid: "sid-bbbb-2222" })).toBe(true);
    expect(hub.addWsClient(wsBearer.socket, { viaBearer: true })).toBe(true);
    expect(
      hub.addSseClient(sseA.controller, {
        sid: "sid-aaaa-1111",
        onClose: () => sseA.onCloseCalls.count++,
      })
    ).toBe(true);
    expect(
      hub.addSseClient(sseB.controller, {
        sid: "sid-bbbb-2222",
        onClose: () => sseB.onCloseCalls.count++,
      })
    ).toBe(true);
    expect(
      hub.addSseClient(sseBearer.controller, {
        viaBearer: true,
        onClose: () => sseBearer.onCloseCalls.count++,
      })
    ).toBe(true);

    // 1. closeBySid kicks only sid-aaaa-1111
    expect(hub.closeBySid("sid-aaaa-1111")).toBe(2);
    expect(wsA.closed).toEqual([{ code: WS_CLOSE_SESSION_REVOKED, reason: "session_revoked" }]);
    expect(sseA.closed.count).toBe(1);
    expect(sseA.onCloseCalls.count).toBe(1);
    expect(wsB.closed.length).toBe(0);
    expect(wsBearer.closed.length).toBe(0);
    expect(sseB.closed.count).toBe(0);
    expect(sseBearer.closed.count).toBe(0);

    // 2. closeExceptSid keeps sid-bbbb-2222 and bearer, kicks newly added sid-cccc-3333
    const wsC = makeMockWs();
    const sseC = makeMockSse();
    hub.addWsClient(wsC.socket, { sid: "sid-cccc-3333" });
    hub.addSseClient(sseC.controller, { sid: "sid-cccc-3333" });
    expect(hub.closeExceptSid("sid-bbbb-2222")).toBe(2);
    expect(wsC.closed).toEqual([{ code: WS_CLOSE_SESSION_REVOKED, reason: "session_revoked" }]);
    expect(sseC.closed.count).toBe(1);
    expect(wsB.closed.length).toBe(0);
    expect(wsBearer.closed.length).toBe(0);

    // 3. closeAllSessions closes sid-bbbb-2222, leaves bearer open
    expect(hub.closeAllSessions()).toBe(2);
    expect(wsB.closed).toEqual([{ code: WS_CLOSE_SESSION_REVOKED, reason: "session_revoked" }]);
    expect(sseB.closed.count).toBe(1);
    expect(wsBearer.closed.length).toBe(0);
    expect(sseBearer.closed.count).toBe(0);

    // 4. closeBearerClients closes bearer WS & SSE with 4401
    expect(hub.closeBearerClients()).toBe(2);
    expect(wsBearer.closed).toEqual([{ code: WS_CLOSE_SESSION_REVOKED, reason: "token_rotated" }]);
    expect(sseBearer.closed.count).toBe(1);
    expect(sseBearer.onCloseCalls.count).toBe(1);
    expect(hub.totalClients()).toBe(0);
  });
});

describe("Live WS/SSE instant revocation & Step-Up consistency", () => {
  it("immediately closes WS (4401) and SSE on revoke, logout, logout-others, logout-all, and token/rotate", async () => {
    const cfg = tempCfg();
    const rootTmp = join(
      tmpdir(),
      `panedeck-revocation-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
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
            ? { ok: true, responsive: true, values: { "0x10": { code: 16, current: 70, max: 100, type: 0 } } }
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

    const mkSess = (stepUp: boolean, label: string) =>
      auth.issueSession({
        authMethod: stepUp ? "token" : "pair",
        clientIp: "127.0.0.1",
        userAgent: label,
        secure: false,
        grantInitialStepUp: stepUp,
      });

    const cleanups: Array<() => void> = [];
    try {
      const sessA = mkSess(true, "SessionA-Stepped");
      const sessB = mkSess(false, "SessionB-NoStep");
      const sessC = mkSess(false, "SessionC-SelfRevoke");
      const jarA = cookieJarFromSetCookies(sessA.setCookies);
      const jarB = cookieJarFromSetCookies(sessB.setCookies);
      const jarC = cookieJarFromSetCookies(sessC.setCookies);

      const wsA = await openAuthedWs(`${baseWs}/api/ws`, { Cookie: jarA, Origin: baseHttp });
      const sseA = await openAuthedSse(`${baseHttp}/api/events`, { Cookie: jarA });
      const wsB = await openAuthedWs(`${baseWs}/api/ws`, { Cookie: jarB, Origin: baseHttp });
      const sseB = await openAuthedSse(`${baseHttp}/api/events`, { Cookie: jarB });
      const wsC = await openAuthedWs(`${baseWs}/api/ws`, { Cookie: jarC, Origin: baseHttp });
      const sseC = await openAuthedSse(`${baseHttp}/api/events`, { Cookie: jarC });
      const wsBearer = await openAuthedWs(`${baseWs}/api/ws`, {
        Authorization: `Bearer ${auth.getToken()}`,
        Origin: baseHttp,
      });
      const sseBearer = await openAuthedSse(`${baseHttp}/api/events`, {
        Authorization: `Bearer ${auth.getToken()}`,
      });
      cleanups.push(
        () => wsA.ws.close(),
        () => sseA.abort(),
        () => wsB.ws.close(),
        () => sseB.abort(),
        () => wsC.ws.close(),
        () => sseC.abort(),
        () => wsBearer.ws.close(),
        () => sseBearer.abort()
      );

      // 1. Non-stepped-up Session B CANNOT revoke another session (Session C) -> 403 STEP_UP_REQUIRED
      const blockedRevoke = await fetch(`${baseHttp}/api/auth/sessions/${sessC.session.sid}`, {
        method: "DELETE",
        headers: { Cookie: jarB, "X-PaneDeck-CSRF": sessB.csrfToken, Origin: baseHttp },
      });
      expect(blockedRevoke.status).toBe(403);
      expect(((await blockedRevoke.json()) as { code?: string }).code).toBe("STEP_UP_REQUIRED");
      expect(wsC.ws.readyState).toBe(WebSocket.OPEN);

      // 2. Non-stepped-up Session C CAN revoke its OWN session -> WS closes with 4401 & SSE closes immediately
      const tOwn = Date.now();
      const ownRevoke = await fetch(`${baseHttp}/api/auth/sessions/${sessC.session.sid}`, {
        method: "DELETE",
        headers: { Cookie: jarC, "X-PaneDeck-CSRF": sessC.csrfToken, Origin: baseHttp },
      });
      expect(ownRevoke.status).toBe(200);
      const wsCClosed = await waitWithin(wsC.closedPromise, 1500, "wsC_own_revoke");
      expect(wsCClosed.code).toBe(WS_CLOSE_SESSION_REVOKED);
      expect(wsCClosed.closedAt - tOwn).toBeLessThan(500);
      await waitWithin(sseC.closedPromise, 1500, "sseC_own_revoke");
      expect(wsA.ws.readyState).toBe(WebSocket.OPEN);
      expect(wsB.ws.readyState).toBe(WebSocket.OPEN);

      // 3. Stepped-up Session A revokes another session (Session D) -> D's WS (4401) & SSE close immediately
      const sessD = mkSess(false, "SessionD-Target");
      const jarD = cookieJarFromSetCookies(sessD.setCookies);
      const wsD = await openAuthedWs(`${baseWs}/api/ws`, { Cookie: jarD, Origin: baseHttp });
      const sseD = await openAuthedSse(`${baseHttp}/api/events`, { Cookie: jarD });
      cleanups.push(() => wsD.ws.close(), () => sseD.abort());

      const kickD = await fetch(`${baseHttp}/api/auth/sessions/${sessD.session.sid}`, {
        method: "DELETE",
        headers: { Cookie: jarA, "X-PaneDeck-CSRF": sessA.csrfToken, Origin: baseHttp },
      });
      expect(kickD.status).toBe(200);
      const wsDClosed = await waitWithin(wsD.closedPromise, 1500, "wsD_revoked");
      expect(wsDClosed.code).toBe(WS_CLOSE_SESSION_REVOKED);
      await waitWithin(sseD.closedPromise, 1500, "sseD_revoked");
      expect(wsA.ws.readyState).toBe(WebSocket.OPEN);

      // 4. POST /api/auth/logout closes own WS (4401) & SSE immediately
      const sessE = mkSess(false, "SessionE-Logout");
      const jarE = cookieJarFromSetCookies(sessE.setCookies);
      const wsE = await openAuthedWs(`${baseWs}/api/ws`, { Cookie: jarE, Origin: baseHttp });
      const sseE = await openAuthedSse(`${baseHttp}/api/events`, { Cookie: jarE });
      cleanups.push(() => wsE.ws.close(), () => sseE.abort());

      const logoutE = await fetch(`${baseHttp}/api/auth/logout`, {
        method: "POST",
        headers: { Cookie: jarE, "X-PaneDeck-CSRF": sessE.csrfToken, Origin: baseHttp },
      });
      expect(logoutE.status).toBe(200);
      const wsEClosed = await waitWithin(wsE.closedPromise, 1500, "wsE_logout");
      expect(wsEClosed.code).toBe(WS_CLOSE_SESSION_REVOKED);
      await waitWithin(sseE.closedPromise, 1500, "sseE_logout");
      expect(wsA.ws.readyState).toBe(WebSocket.OPEN);

      // 5. POST /api/auth/logout-others requires Step-Up; once stepped-up, kicks Session B while preserving Session A & Bearer
      const blockedOthers = await fetch(`${baseHttp}/api/auth/logout-others`, {
        method: "POST",
        headers: { Cookie: jarB, "X-PaneDeck-CSRF": sessB.csrfToken, Origin: baseHttp },
      });
      expect(blockedOthers.status).toBe(403);
      expect(((await blockedOthers.json()) as { code?: string }).code).toBe("STEP_UP_REQUIRED");

      const okOthers = await fetch(`${baseHttp}/api/auth/logout-others`, {
        method: "POST",
        headers: { Cookie: jarA, "X-PaneDeck-CSRF": sessA.csrfToken, Origin: baseHttp },
      });
      expect(okOthers.status).toBe(200);
      const wsBClosed = await waitWithin(wsB.closedPromise, 1500, "wsB_logout_others");
      expect(wsBClosed.code).toBe(WS_CLOSE_SESSION_REVOKED);
      await waitWithin(sseB.closedPromise, 1500, "sseB_logout_others");
      expect(wsA.ws.readyState).toBe(WebSocket.OPEN);
      expect(wsBearer.ws.readyState).toBe(WebSocket.OPEN);

      // 6. POST /api/auth/logout-all kicks Session A (4401) & SSE while leaving Bearer intact
      const okAll = await fetch(`${baseHttp}/api/auth/logout-all`, {
        method: "POST",
        headers: { Cookie: jarA, "X-PaneDeck-CSRF": sessA.csrfToken, Origin: baseHttp },
      });
      expect(okAll.status).toBe(200);
      const wsAClosed = await waitWithin(wsA.closedPromise, 1500, "wsA_logout_all");
      expect(wsAClosed.code).toBe(WS_CLOSE_SESSION_REVOKED);
      await waitWithin(sseA.closedPromise, 1500, "sseA_logout_all");
      expect(wsBearer.ws.readyState).toBe(WebSocket.OPEN);

      // 7. POST /api/auth/token/rotate kicks Bearer WS (4401) & SSE while keeping Session F open
      const sessF = mkSess(true, "SessionF-Rotate");
      const jarF = cookieJarFromSetCookies(sessF.setCookies);
      const wsF = await openAuthedWs(`${baseWs}/api/ws`, { Cookie: jarF, Origin: baseHttp });
      cleanups.push(() => wsF.ws.close());

      const rotRes = await fetch(`${baseHttp}/api/auth/token/rotate`, {
        method: "POST",
        headers: { Cookie: jarF, "X-PaneDeck-CSRF": sessF.csrfToken, Origin: baseHttp },
      });
      expect(rotRes.status).toBe(200);
      const wsBearerClosed = await waitWithin(wsBearer.closedPromise, 1500, "wsBearer_rotate");
      expect(wsBearerClosed.code).toBe(WS_CLOSE_SESSION_REVOKED);
      await waitWithin(sseBearer.closedPromise, 1500, "sseBearer_rotate");
      expect(wsF.ws.readyState).toBe(WebSocket.OPEN);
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
});

describe("WS ?service=<digits> single-fetch optimization", () => {
  it("validates service param and fetches secondary monitor in a single snapshot on open", async () => {
    expect(parseWsServiceParam("0")).toBe(0);
    expect(parseWsServiceParam("2")).toBe(2);
    expect(parseWsServiceParam("7")).toBe(7);
    expect(parseWsServiceParam("8")).toBeNull();
    expect(parseWsServiceParam("-1")).toBeNull();
    expect(parseWsServiceParam("abc")).toBeNull();
    expect(parseWsServiceParam(null)).toBeNull();

    const cfg = tempCfg();
    const statusCalls: string[][] = [];
    const app = createApp({
      authDisabled: true,
      ddc: {
        run: async (args) => {
          if (args[0] === "status") {
            statusCalls.push(args);
            return {
              ok: true,
              responsive: true,
              serviceIndex: args.includes("--service") ? Number(args[args.indexOf("--service") + 1]) : 0,
              values: { "0x10": { code: 16, current: 55, max: 100, type: 0 } },
            };
          }
          return { ok: true };
        },
      },
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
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
      const received: Array<{ type: string; payload: Record<string, unknown> }> = [];
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${baseWs}/api/ws?service=2`, {
          headers: { Origin: baseHttp },
        } as unknown as string[]);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("ws_service_snapshot_timeout"));
        }, 4000);
        ws.onmessage = (ev) => {
          const parsed = JSON.parse(String(ev.data)) as { type: string; payload: Record<string, unknown> };
          received.push(parsed);
          if (parsed.type === "state_snapshot") {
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

      const connected = received.find((m) => m.type === "connected");
      expect(connected?.payload.serviceIndex).toBe(2);
      expect(statusCalls.length).toBe(1);
      expect(statusCalls[0]).toEqual(["status", "--fast", "--service", "2"]);
    } finally {
      await app.stop();
      rmSync(cfg, { force: true });
    }
  });
});
