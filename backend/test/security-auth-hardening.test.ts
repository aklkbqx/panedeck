import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import {
  MAX_LAUNCH_TICKETS,
  createAuthManager,
  registerSessionEvictionHook,
} from "../src/auth";
import { MAX_SESSIONS } from "../src/auth-types";
import { WS_CLOSE_SESSION_REVOKED } from "../src/server/realtime-hub";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

function cookieJarFromSetCookies(setCookies: string[]): string {
  return setCookies
    .filter((c) => !c.includes("Max-Age=0"))
    .map((c) => c.split(";")[0]!)
    .join("; ");
}

async function waitWithin<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return await Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`timed_out_waiting_for_${label}_after_${ms}ms`)), ms)
    ),
  ]);
}

describe("AuthManager & Passkey hardening (ticket cap, session eviction, bearer rate-limit, passkey sid binding)", () => {
  it("caps launchTickets at MAX_LAUNCH_TICKETS and evicts oldest tickets FIFO", () => {
    const rootTmp = join(
      tmpdir(),
      `panedeck-ticket-cap-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    const auth = createAuthManager({
      enabled: true,
      configDir: join(rootTmp, "config"),
      stateDir: join(rootTmp, "state"),
    });
    try {
      const overflow = 5;
      const issued: string[] = [];
      for (let i = 0; i < MAX_LAUNCH_TICKETS + overflow; i++) {
        issued.push(auth.createLaunchTicket(120).ticket);
      }

      // Oldest 5 tickets must have been evicted
      for (let i = 0; i < overflow; i++) {
        expect(auth.consumeLaunchTicket(issued[i]!)).toBe(false);
      }
      // Newest MAX_LAUNCH_TICKETS must still be valid and single-use
      for (let i = overflow; i < issued.length; i++) {
        expect(auth.consumeLaunchTicket(issued[i]!)).toBe(true);
        expect(auth.consumeLaunchTicket(issued[i]!)).toBe(false);
      }
    } finally {
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it("closes evicted session WS (4401) and SSE streams on MAX_SESSIONS eviction and fires replaced hook", async () => {
    const cfg = tempCfg();
    const rootTmp = join(
      tmpdir(),
      `panedeck-evict-test-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    const auth = createAuthManager({
      enabled: true,
      configDir: join(rootTmp, "config"),
      stateDir: join(rootTmp, "state"),
      publicOrigin: "http://127.0.0.1",
      trustedProxies: ["127.0.0.1"],
    });
    const evictedEvents: Array<{ sid: string; reason: string }> = [];
    const unsub = registerSessionEvictionHook(auth, (sid, reason) => {
      evictedEvents.push({ sid, reason });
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

    let ws1: WebSocket | null = null;
    const sseAbort = new AbortController();
    try {
      // 1. Issue oldest session and attach live WS + SSE
      const first = auth.issueSession({
        authMethod: "token",
        clientIp: "127.0.0.1",
        userAgent: "OldestClient",
        secure: false,
      });
      const jar1 = cookieJarFromSetCookies(first.setCookies);

      let resolveWsClose!: (ev: { code: number; reason: string }) => void;
      const wsClosed = new Promise<{ code: number; reason: string }>((res) => {
        resolveWsClose = res;
      });
      ws1 = new WebSocket(`${baseWs}/api/ws`, {
        headers: { Cookie: jar1, Origin: baseHttp },
      } as unknown as string[]);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("ws1_open_timeout")), 4000);
        ws1!.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as { type: string };
          if (msg.type === "connected") {
            clearTimeout(timer);
            resolve();
          }
        };
        ws1!.onclose = (ev) => resolveWsClose({ code: ev.code, reason: ev.reason });
        ws1!.onerror = (err) => {
          clearTimeout(timer);
          reject(err);
        };
      });

      const sseRes = await fetch(`${baseHttp}/api/events`, {
        headers: { Cookie: jar1 },
        signal: sseAbort.signal,
      });
      expect(sseRes.status).toBe(200);
      const sseReader = sseRes.body!.getReader();
      const firstChunk = await sseReader.read();
      expect(firstChunk.done).toBe(false);
      const sseClosed = (async () => {
        try {
          while (true) {
            const next = await sseReader.read();
            if (next.done) return true;
          }
        } catch {
          return true;
        } finally {
          sseReader.releaseLock();
        }
      })();

      // Ensure subsequent sessions have strictly newer timestamps than `first`
      await Bun.sleep(15);

      // Fill up to MAX_SESSIONS + 1 to evict `first`
      for (let i = 0; i < MAX_SESSIONS; i++) {
        auth.issueSession({
          authMethod: "pair",
          clientIp: "192.0.2.10",
          userAgent: `Device-${i}`,
          secure: false,
        });
      }

      const closedInfo = await waitWithin(wsClosed, 1500, "ws1_eviction_close");
      expect(closedInfo.code).toBe(WS_CLOSE_SESSION_REVOKED);
      expect(closedInfo.reason).toBe("session_evicted");
      expect(await waitWithin(sseClosed, 1500, "sse1_eviction_close")).toBe(true);
      expect(evictedEvents.some((e) => e.sid === first.session.sid && e.reason === "max_sessions")).toBe(
        true
      );
      expect(
        (await fetch(`${baseHttp}/api/state`, { headers: { Cookie: jar1 } })).status
      ).toBe(401);

      // 2. Local session replacement also triggers eviction hook with reason="replaced"
      const local1 = auth.issueSession({
        authMethod: "local",
        clientIp: "127.0.0.1",
        userAgent: "LocalBrowser/1",
        secure: false,
      });
      auth.issueSession({
        authMethod: "local",
        clientIp: "127.0.0.1",
        userAgent: "LocalBrowser/1",
        secure: false,
      });
      expect(evictedEvents.some((e) => e.sid === local1.session.sid && e.reason === "replaced")).toBe(
        true
      );
    } finally {
      unsub();
      sseAbort.abort();
      ws1?.close();
      await app.stop();
      rmSync(cfg, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it("checks per-IP rate limit BEFORE verifyMasterToken on Bearer auth", async () => {
    const cfg = tempCfg();
    const rootTmp = join(
      tmpdir(),
      `panedeck-bearer-rl-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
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
      getPeerIp: () => "127.0.0.1",
      configPath: cfg,
    });

    try {
      const attackerIp = "198.51.100.99";
      for (let i = 0; i < 10; i++) {
        const res = await app.handle(
          new Request("http://127.0.0.1/api/health", {
            headers: {
              Authorization: "Bearer wrong-master-token",
              "X-Forwarded-For": attackerIp,
            },
          })
        );
        expect(res.status).toBe(i < 9 ? 401 : 429);
      }

      // Locked-out attacker IP MUST remain blocked (429) even when sending the VALID master token
      const validFromLockedIp = await app.handle(
        new Request("http://127.0.0.1/api/health", {
          headers: {
            Authorization: `Bearer ${auth.getToken()}`,
            "X-Forwarded-For": attackerIp,
          },
        })
      );
      expect(validFromLockedIp.status).toBe(429);

      // Separate clean IP with valid Bearer token succeeds normally
      const validFromCleanIp = await app.handle(
        new Request("http://127.0.0.1/api/health", {
          headers: {
            Authorization: `Bearer ${auth.getToken()}`,
            "X-Forwarded-For": "198.51.100.100",
          },
        })
      );
      expect(validFromCleanIp.status).toBe(200);
    } finally {
      rmSync(cfg, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it("rejects Bearer (sid=undefined) or foreign session finishing a session-bound passkey registration", async () => {
    const rootTmp = join(
      tmpdir(),
      `panedeck-passkey-sid-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    const auth = createAuthManager({
      enabled: true,
      configDir: join(rootTmp, "config"),
      stateDir: join(rootTmp, "state"),
      publicOrigin: "https://panedeck.example.test",
    });

    try {
      const req = new Request("https://panedeck.example.test/api/auth/passkeys/register/options", {
        method: "POST",
        headers: { host: "panedeck.example.test" },
      });

      // 1. Cookie session starts registration, Bearer caller (sid: undefined) tries to complete -> session_mismatch
      const started1 = await auth.beginPasskeyRegistration(req, "127.0.0.1", "sid-owner-aaaa");
      const resBearer = await auth.finishPasskeyRegistration({
        challengeId: started1.challengeId,
        response: {} as unknown as RegistrationResponseJSON,
        label: "Hijack",
        clientIp: "127.0.0.1",
        sid: undefined,
      });
      expect(resBearer).toEqual({ ok: false, error: "session_mismatch" });

      // 2. Cookie session starts registration, different session tries to complete -> session_mismatch
      const started2 = await auth.beginPasskeyRegistration(req, "127.0.0.1", "sid-owner-aaaa");
      const resOther = await auth.finishPasskeyRegistration({
        challengeId: started2.challengeId,
        response: {} as unknown as RegistrationResponseJSON,
        label: "Foreign",
        clientIp: "127.0.0.1",
        sid: "sid-other-bbbb",
      });
      expect(resOther).toEqual({ ok: false, error: "session_mismatch" });

      // 3. Audit trail records session_mismatch
      const recent = auth.audit.recent(10);
      expect(
        recent.some((e) => e.kind === "passkey_register" && e.ok === false && e.detail === "session_mismatch")
      ).toBe(true);

      // 4. Bearer-initiated registration (pending.sid === undefined) is not blocked by session_mismatch
      const startedBearer = await auth.beginPasskeyRegistration(req, "127.0.0.1", undefined);
      const resSameBearer = await auth.finishPasskeyRegistration({
        challengeId: startedBearer.challengeId,
        response: {} as unknown as RegistrationResponseJSON,
        label: "CLI",
        clientIp: "127.0.0.1",
        sid: undefined,
      });
      expect(resSameBearer.ok).toBe(false);
      if (!resSameBearer.ok) {
        expect(resSameBearer.error).not.toBe("session_mismatch");
      }
    } finally {
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });
});
