import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { createAuthManager } from "../src/auth";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

function makeChunkedJsonStream(
  payload: string,
  chunkSize = 1024,
  onChunkPushed?: (pushedBytes: number) => void
): ReadableStream<Uint8Array> {
  const encoded = new TextEncoder().encode(payload);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= encoded.byteLength) {
        controller.close();
        return;
      }
      const next = encoded.subarray(offset, Math.min(offset + chunkSize, encoded.byteLength));
      offset += next.byteLength;
      onChunkPushed?.(offset);
      controller.enqueue(next);
    },
  });
}

describe("Chunked request body byte-cap & ticket rate-limit hardening", () => {
  it("rejects chunked payloads without Content-Length exceeding path caps with 413 and aborts early", async () => {
    const cfg = tempCfg();
    const rootTmp = join(
      tmpdir(),
      `panedeck-bodycap-${Date.now()}-${Math.random().toString(16).slice(2)}`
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

    try {
      // 1. Chunked > 4 KB (no Content-Length) to /api/auth/login -> 413
      const oversizeAuth = JSON.stringify({ token: "a".repeat(5_000) });
      const resAuth4k = await fetch(`${baseHttp}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: baseHttp },
        body: makeChunkedJsonStream(oversizeAuth, 512),
      });
      expect(resAuth4k.status).toBe(413);
      expect(resAuth4k.headers.get("cache-control")).toBe("no-store");
      expect(resAuth4k.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await resAuth4k.json()).toEqual({ ok: false, error: "payload_too_large" });

      // 2. Huge 2 MB chunked stream to /api/auth/login -> 413 and cancels well before full read
      let pushedBytes = 0;
      const hugeBody = JSON.stringify({ token: "b".repeat(2_000_000) });
      const resAuthHuge = await app.handle(
        new Request(`${baseHttp}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: baseHttp },
          body: makeChunkedJsonStream(hugeBody, 2048, (n) => {
            pushedBytes = n;
          }),
        })
      );
      expect(resAuthHuge.status).toBe(413);
      expect(pushedBytes).toBeLessThan(32_768);

      // 3. Valid small chunked login (<= 4 KB) succeeds cleanly
      const validLogin = await fetch(`${baseHttp}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: baseHttp },
        body: makeChunkedJsonStream(JSON.stringify({ token: auth.getToken() }), 32),
      });
      expect(validLogin.status).toBe(200);

      // 4. Passkey endpoint allows up to 16 KB (8 KB passes cap), rejects > 16 KB (20 KB -> 413)
      const passkey8k = await app.handle(
        new Request(`${baseHttp}/api/auth/passkey/login/verify`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: baseHttp },
          body: makeChunkedJsonStream(
            JSON.stringify({ challengeId: "1234567890", response: { pad: "p".repeat(8_000) } }),
            1024
          ),
        })
      );
      expect(passkey8k.status).not.toBe(413);

      const passkey20k = await app.handle(
        new Request(`${baseHttp}/api/auth/passkey/login/verify`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: baseHttp },
          body: makeChunkedJsonStream(
            JSON.stringify({ challengeId: "1234567890", response: { pad: "p".repeat(20_000) } }),
            1024
          ),
        })
      );
      expect(passkey20k.status).toBe(413);

      // 5. General /api/* endpoint enforces 256 KB chunked cap (270 KB -> 413, small -> 200)
      const api270k = await fetch(`${baseHttp}/api/config`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${auth.getToken()}`,
          Origin: baseHttp,
        },
        body: makeChunkedJsonStream(JSON.stringify({ monitorName: "m".repeat(270_000) }), 8192),
      });
      expect(api270k.status).toBe(413);

      const apiSmall = await fetch(`${baseHttp}/api/config`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${auth.getToken()}`,
          Origin: baseHttp,
        },
        body: makeChunkedJsonStream(JSON.stringify({ monitorName: "Studio Display" }), 16),
      });
      expect(apiSmall.status).toBe(200);
    } finally {
      await app.stop();
      rmSync(cfg, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it("rate-limits invalid GET /?ticket=... attempts to prevent audit log flooding", async () => {
    const cfg = tempCfg();
    const rootTmp = join(
      tmpdir(),
      `panedeck-ticket-rl-${Date.now()}-${Math.random().toString(16).slice(2)}`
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
      getPeerIp: () => "192.0.2.55",
      configPath: cfg,
    });

    try {
      for (let i = 0; i < 10; i++) {
        const res = await app.handle(new Request("http://127.0.0.1/?ticket=invalid-ticket-value-0000"));
        expect(res.status).toBe(401);
      }
      const limited = await app.handle(new Request("http://127.0.0.1/?ticket=invalid-ticket-value-0000"));
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    } finally {
      rmSync(cfg, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it("restricts CORS exposeHeaders, guards auth/host before body parse, and adds security headers on invalid JSON", async () => {
    const cfg = tempCfg();
    const rootTmp = join(
      tmpdir(),
      `panedeck-cors-parse-${Date.now()}-${Math.random().toString(16).slice(2)}`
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
      configPath: cfg,
    });

    try {
      // 1. Access-Control-Expose-Headers must never reflect arbitrary or proxy request headers
      const probeGet = await app.handle(
        new Request("http://127.0.0.1/healthz", {
          headers: {
            Origin: "http://127.0.0.1",
            "X-Real-IP": "192.0.2.10",
            "X-Forwarded-Host": "internal.proxy.local",
            "X-Audit-Probe-Header": "leak-test",
          },
        })
      );
      expect(probeGet.status).toBe(200);
      const exposed = probeGet.headers.get("access-control-expose-headers") ?? "";
      expect(exposed).toBe("Retry-After");
      expect(exposed.toLowerCase()).not.toContain("x-real-ip");
      expect(exposed.toLowerCase()).not.toContain("x-forwarded-host");
      expect(exposed.toLowerCase()).not.toContain("x-audit-probe-header");

      const probeOpts = await app.handle(
        new Request("http://127.0.0.1/api/config", {
          method: "OPTIONS",
          headers: {
            Origin: "http://127.0.0.1",
            "Access-Control-Request-Method": "PUT",
            "X-Audit-Probe-Header": "leak-test",
          },
        })
      );
      expect(probeOpts.status).toBe(204);
      const optExposed = probeOpts.headers.get("access-control-expose-headers") ?? "";
      expect(optExposed).toBe("Retry-After");
      expect(optExposed.toLowerCase()).not.toContain("x-audit-probe-header");

      // 2. Unauthenticated POST to protected /api/config must fail 401 BEFORE reading/parsing body stream
      let chunksRead = 0;
      const unauthStream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            chunksRead++;
            controller.enqueue(new TextEncoder().encode("{broken"));
            controller.close();
          },
        },
        { highWaterMark: 0 }
      );
      const unauthRes = await app.handle(
        new Request("http://127.0.0.1/api/config", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1" },
          body: unauthStream,
        })
      );
      expect(unauthRes.status).toBe(401);
      expect(chunksRead).toBe(0);
      expect(unauthRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(unauthRes.headers.get("cache-control")).toBe("no-store");

      // 3. Malformed JSON on public /api/auth/login returns 400 invalid_json WITH full security headers
      const badJsonRes = await app.handle(
        new Request("http://127.0.0.1/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1" },
          body: "{not-valid-json",
        })
      );
      expect(badJsonRes.status).toBe(400);
      expect(badJsonRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(badJsonRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(badJsonRes.headers.get("cache-control")).toBe("no-store");
      expect(await badJsonRes.json()).toEqual({ ok: false, error: "invalid_json" });
    } finally {
      auth.close();
      rmSync(cfg, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });
});
