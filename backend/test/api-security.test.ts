import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { createAuthManager } from "../src/auth";
import { normalizeAllowedPeerUrl } from "../src/config";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

describe("PaneDeck API Security, Auth, PIN & Zero-Trust", () => {
  it("exposes /healthz, /readyz, /robots.txt and blocks link-preview crawlers", async () => {
    const cfg = tempCfg();
    const { controller } = makeMockKvm();
    const mockAudio = makeMockAudio();
    const app = createApp({
      ddc: { run: async () => ({ ok: true }) },
      kvm: controller,
      audio: mockAudio.controller,
      authDisabled: true,
      configPath: cfg,
    });

    const health = await app.handle(new Request("http://localhost/healthz"));
    expect(health.status).toBe(200);
    expect(health.headers.get("x-robots-tag")).toContain("noindex");
    const hJson = (await health.json()) as { service: string; version: string };
    expect(hJson.service).toBe("panedeck");
    expect(hJson.version).toBe("3.5.1");

    const robots = await app.handle(new Request("http://localhost/robots.txt"));
    expect(await robots.text()).toContain("Disallow: /");

    const blocked = await app.handle(
      new Request("http://localhost/healthz", {
        headers: { "user-agent": "Linespider/1.0" },
      })
    );
    expect(blocked.status).toBe(403);

    rmSync(cfg, { force: true });
  });

  it("redacts peerRelay.token and enforces private-LAN SSRF allowlist on windowsUrl", async () => {
    const cfg = tempCfg();
    const { controller } = makeMockKvm();
    const app = createApp({
      ddc: { run: async () => ({ ok: true }) },
      kvm: controller,
      audio: makeMockAudio().controller,
      authDisabled: true,
      configPath: cfg,
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: true,
        monitorLanDetected: true,
        peripherals: [],
      }),
    });

    expect(normalizeAllowedPeerUrl("http://192.0.2.200:3850")).toBe("http://192.0.2.200:3850");
    expect(normalizeAllowedPeerUrl("http://198.51.100.20:3850")).toBe("http://198.51.100.20:3850");
    expect(normalizeAllowedPeerUrl("http://100.64.0.10:3850")).toBe("http://100.64.0.10:3850");
    expect(normalizeAllowedPeerUrl("http://peer-host.local:3850")).toBe("http://peer-host.local:3850");
    expect(normalizeAllowedPeerUrl("http://169.254.169.254/latest/meta-data")).toBeNull();
    expect(normalizeAllowedPeerUrl("https://evil.example.com")).toBeNull();

    // Seed valid peer URL first
    await app.handle(
      new Request("http://localhost/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          peerRelay: { enabled: true, windowsUrl: "http://192.0.2.200:3850", token: "" },
        }),
      })
    );

    // Attempt SSRF overwrite must fail fast with 400 invalid_config_fields and preserve valid URL
    const rejectedRes = await app.handle(
      new Request("http://localhost/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          peerRelay: {
            enabled: true,
            windowsUrl: "https://evil.example.com",
            token: "super-secret-relay-token",
          },
        }),
      })
    );
    expect(rejectedRes.status).toBe(400);
    const rejectedJson = (await rejectedRes.json()) as { ok: boolean; error: string; fields: string[] };
    expect(rejectedJson.error).toBe("invalid_config_fields");
    expect(rejectedJson.fields).toContain("peerRelay.windowsUrl");

    // Saving a valid peerRelay URL with token preserves URL and redacts token
    const saveRes = await app.handle(
      new Request("http://localhost/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          peerRelay: {
            enabled: true,
            windowsUrl: "http://192.0.2.200:3850",
            token: "super-secret-relay-token",
          },
        }),
      })
    );
    expect(saveRes.status).toBe(200);
    const savedJson = (await saveRes.json()) as {
      config: { peerRelay: { windowsUrl: string; hasToken: boolean; token?: string } };
    };
    expect(savedJson.config.peerRelay.windowsUrl).toBe("http://192.0.2.200:3850");
    expect(savedJson.config.peerRelay.hasToken).toBe(true);
    expect(savedJson.config.peerRelay.token).toBeUndefined();

    const stateRes = await app.handle(new Request("http://localhost/api/state"));
    const stateText = await stateRes.text();
    expect(stateText).not.toContain("super-secret-relay-token");

    rmSync(cfg, { force: true });
  });

  it("enforces Zero-Trust auth: pinned trustedProxies, __Host- cookies, CSRF, 60-bit pairing, Step-Up, WebAuthn RPID & per-device revoke", async () => {
    const cfg = tempCfg();
    const rootTmp = join(
      tmpdir(),
      `panedeck-sec-test-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    const configDir = join(rootTmp, "config");
    const stateDir = join(rootTmp, "state");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "passcode.txt"), "old-OLD1-OLD2\n");

    const testOrigin = "https://panedeck.example.test";
    const auth = createAuthManager({
      enabled: true,
      configDir,
      stateDir,
      publicOrigin: testOrigin,
      trustedProxies: ["127.0.0.1", "198.51.100.5"],
    });
    expect(existsSync(join(configDir, "passcode.txt"))).toBe(false);
    expect(existsSync(join(configDir, "web.token"))).toBe(true);
    const liveToken = auth.getToken();
    expect(liveToken.length).toBeGreaterThanOrEqual(40);

    // Seed config publicHost to testOrigin so Host allowlist accepts it
    writeFileSync(cfg, JSON.stringify({ publicHost: testOrigin }), "utf8");

    let simulatedPeerIp: string | null = "127.0.0.1";
    const { controller } = makeMockKvm();
    const mockAudio = makeMockAudio();
    const app = createApp({
      ddc: { run: async () => ({ ok: true }) },
      kvm: controller,
      audio: mockAudio.controller,
      auth,
      getPeerIp: () => simulatedPeerIp,
      configPath: cfg,
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: true,
        monitorLanDetected: true,
        peripherals: [],
      }),
    });

    // 1. Unauthenticated access blocked + hardened headers + crawler 403 + /?token= 410
    const unauthState = await app.handle(new Request(`${testOrigin}/api/state`));
    expect(unauthState.status).toBe(401);
    expect(unauthState.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(unauthState.headers.get("x-frame-options")).toBe("DENY");
    expect(unauthState.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(unauthState.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(unauthState.headers.get("strict-transport-security")).toContain("max-age=31536000");

    const crawler = await app.handle(
      new Request(`${testOrigin}/`, {
        headers: { "user-agent": "Linespider/1.1" },
      })
    );
    expect(crawler.status).toBe(403);

    const queryTok = await app.handle(new Request(`${testOrigin}/?token=secret`));
    expect(queryTok.status).toBe(410);

    // 2. Anti-DNS-Rebinding & Anti-CSRF Origin / Fetch Metadata
    const badHost = await app.handle(
      new Request(`${testOrigin}/api/auth/status`, {
        headers: { host: "evil.attacker.com" },
      })
    );
    expect(badHost.status).toBe(403);

    const badOrigin = await app.handle(
      new Request(`${testOrigin}/api/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.attacker.com",
        },
        body: JSON.stringify({ token: liveToken }),
      })
    );
    expect(badOrigin.status).toBe(403);

    const oversized = await app.handle(
      new Request(`${testOrigin}/api/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "8192",
        },
        body: JSON.stringify({ token: "x" }),
      })
    );
    expect(oversized.status).toBe(413);

    // 3. Untrusted peer CANNOT rotate X-Real-IP / X-Forwarded-For or spoof HTTPS
    simulatedPeerIp = "192.0.2.77";
    expect(
      auth.isHttpsRequest(
        new Request("http://localhost/api/auth/status", {
          headers: { "x-forwarded-proto": "https" },
        }),
        simulatedPeerIp
      )
    ).toBe(false);

    for (let i = 0; i < 10; i++) {
      const fail = await app.handle(
        new Request("http://localhost/api/auth/login", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-real-ip": `10.0.0.${i + 1}`,
            "x-forwarded-for": `10.0.1.${i + 1}`,
          },
          body: JSON.stringify({ token: "wrong-token" }),
        })
      );
      expect(fail.status).toBe(i < 9 ? 401 : 429);
    }
    const stillLocked = await app.handle(
      new Request("http://localhost/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-real-ip": "10.9.9.9",
        },
        body: JSON.stringify({ token: liveToken }),
      })
    );
    expect(stillLocked.status).toBe(429);

    // Trusted proxy (127.0.0.1) uses RIGHTMOST XFF hop
    simulatedPeerIp = "127.0.0.1";
    for (let i = 0; i < 10; i++) {
      const r = await app.handle(
        new Request(`${testOrigin}/api/auth/login`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": `203.0.113.${i + 1}, 192.0.2.88`,
            "x-forwarded-proto": "https",
          },
          body: JSON.stringify({ token: "wrong-token" }),
        })
      );
      expect(r.status).toBe(i < 9 ? 401 : 429);
    }

    // 4. Valid HTTPS login issues __Host-panedeck-session & __Host-panedeck-csrf cookies
    const login = await app.handle(
      new Request(`${testOrigin}/api/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) Chrome/135.0",
          "x-forwarded-for": "192.0.2.20",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ token: liveToken }),
      })
    );
    expect(login.status).toBe(200);
    const setCookies = login.headers.getSetCookie();
    const sessCookieRaw = setCookies.find((c) => c.startsWith("__Host-panedeck-session=")) ?? "";
    const csrfCookieRaw = setCookies.find((c) => c.startsWith("__Host-panedeck-csrf=")) ?? "";
    expect(sessCookieRaw).toContain("HttpOnly");
    expect(sessCookieRaw).toContain("SameSite=Strict");
    expect(sessCookieRaw).toContain("Secure");
    expect(sessCookieRaw).toContain("Path=/");
    expect(csrfCookieRaw).toContain("SameSite=Strict");
    expect(csrfCookieRaw).toContain("Secure");

    const sessPair = sessCookieRaw.split(";")[0]!;
    const csrfPair = csrfCookieRaw.split(";")[0]!;
    const csrfVal = decodeURIComponent(csrfPair.split("=")[1]!);
    const cookieJar = `${sessPair}; ${csrfPair}`;

    // 5. Duplicate session cookie shadowing must be rejected (401)
    const shadowed = await app.handle(
      new Request(`${testOrigin}/api/state`, {
        headers: { cookie: `__Host-panedeck-session=evil; ${sessPair}` },
      })
    );
    expect(shadowed.status).toBe(401);

    // 6. Double-Submit CSRF: mutation without X-PaneDeck-CSRF -> 403; with header -> 200
    const noCsrf = await app.handle(
      new Request(`${testOrigin}/api/windows/wake`, {
        method: "POST",
        headers: { cookie: cookieJar },
      })
    );
    expect(noCsrf.status).toBe(403);

    const withCsrf = await app.handle(
      new Request(`${testOrigin}/api/windows/wake`, {
        method: "POST",
        headers: { cookie: cookieJar, "x-panedeck-csrf": csrfVal },
      })
    );
    expect(withCsrf.status).toBe(200);

    // 7. 60-bit One-Time Pairing
    const pairIssue = await app.handle(
      new Request(`${testOrigin}/api/auth/pair`, {
        method: "POST",
        headers: { cookie: cookieJar, "x-panedeck-csrf": csrfVal },
      })
    );
    expect(pairIssue.status).toBe(200);
    const pairJson = (await pairIssue.json()) as { ok: boolean; formatted: string; code: string };
    expect(pairJson.formatted).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const pairEx1 = await app.handle(
      new Request(`${testOrigin}/api/auth/pair/exchange`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Safari/604.1",
          "x-forwarded-for": "192.0.2.44",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ code: pairJson.formatted }),
      })
    );
    expect(pairEx1.status).toBe(200);
    const iphoneCookie = pairEx1.headers
      .getSetCookie()
      .find((c) => c.startsWith("__Host-panedeck-session="))!
      .split(";")[0]!;

    const pairReplay = await app.handle(
      new Request(`${testOrigin}/api/auth/pair/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "192.0.2.44" },
        body: JSON.stringify({ code: pairJson.formatted }),
      })
    );
    expect(pairReplay.status).toBe(401);

    // 8. Per-Device Session Registry
    const sessListRes = await app.handle(
      new Request(`${testOrigin}/api/auth/sessions`, {
        headers: { cookie: cookieJar },
      })
    );
    expect(sessListRes.status).toBe(200);
    const sessList = (await sessListRes.json()) as {
      sessions: Array<{ sid: string; current: boolean; deviceLabel: string }>;
    };
    expect(sessList.sessions.length).toBe(2);
    const iphoneSess = sessList.sessions.find((s) => !s.current)!;
    expect(iphoneSess.deviceLabel).toContain("iPhone");

    const kickIphone = await app.handle(
      new Request(`${testOrigin}/api/auth/sessions/${iphoneSess.sid}`, {
        method: "DELETE",
        headers: { cookie: cookieJar, "x-panedeck-csrf": csrfVal },
      })
    );
    expect(kickIphone.status).toBe(200);

    expect(
      (await app.handle(new Request(`${testOrigin}/api/state`, { headers: { cookie: iphoneCookie } })))
        .status
    ).toBe(401);
    expect(
      (await app.handle(new Request(`${testOrigin}/api/state`, { headers: { cookie: cookieJar } })))
        .status
    ).toBe(200);

    // 9. Launch Ticket (60s single-use)
    const tkIssue = await app.handle(
      new Request(`${testOrigin}/api/auth/ticket`, {
        method: "POST",
        headers: { cookie: cookieJar, "x-panedeck-csrf": csrfVal },
      })
    );
    const tkJson = (await tkIssue.json()) as { ticket: string };
    const tkRedir = await app.handle(
      new Request(`${testOrigin}/?ticket=${encodeURIComponent(tkJson.ticket)}`)
    );
    expect(tkRedir.status).toBe(302);
    expect(tkRedir.headers.get("location")).toBe("/");
    const tkReplay = await app.handle(
      new Request(`${testOrigin}/?ticket=${encodeURIComponent(tkJson.ticket)}`)
    );
    expect(tkReplay.status).toBe(401);

    // 10. Step-Up enforcement
    const noStepIssued = auth.issueSession({
      authMethod: "pair",
      clientIp: "192.0.2.21",
      userAgent: "TestBrowser",
      secure: true,
      grantInitialStepUp: false,
    });
    const noStepJar = noStepIssued.setCookies
      .filter((c) => !c.includes("Max-Age=0"))
      .map((c) => c.split(";")[0]!)
      .join("; ");
    const stepBlocked = await app.handle(
      new Request(`${testOrigin}/api/peers/pair`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: noStepJar,
          "x-panedeck-csrf": noStepIssued.csrfToken,
        },
        body: JSON.stringify({ url: "http://192.168.50.30:3850", token: "tok-1" }),
      })
    );
    expect(stepBlocked.status).toBe(403);
    const stepBlockedJson = (await stepBlocked.json()) as { code?: string };
    expect(stepBlockedJson.code).toBe("STEP_UP_REQUIRED");

    const doStepUp = await app.handle(
      new Request(`${testOrigin}/api/auth/step-up/token`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: noStepJar,
          "x-panedeck-csrf": noStepIssued.csrfToken,
        },
        body: JSON.stringify({ token: liveToken }),
      })
    );
    expect(doStepUp.status).toBe(200);
    const afterStepUp = await app.handle(
      new Request(`${testOrigin}/api/peers/pair`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: noStepJar,
          "x-panedeck-csrf": noStepIssued.csrfToken,
        },
        body: JSON.stringify({ url: "http://192.168.50.30:3850", token: "tok-1" }),
      })
    );
    expect(afterStepUp.status).toBe(200);

    const resetStillBlocked = await app.handle(
      new Request(`${testOrigin}/api/vcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: noStepJar,
          "x-panedeck-csrf": noStepIssued.csrfToken,
        },
        body: JSON.stringify({ code: "0x04", value: 1, allowDangerous: true }),
      })
    );
    expect(resetStillBlocked.status).toBe(400);

    // 11. WebAuthn registration options pin RPID strictly to panedeck.example.test + UV required
    const regOptRes = await app.handle(
      new Request(`${testOrigin}/api/auth/passkeys/register/options`, {
        method: "POST",
        headers: { cookie: cookieJar, "x-panedeck-csrf": csrfVal },
      })
    );
    expect(regOptRes.status).toBe(200);
    const regOptJson = (await regOptRes.json()) as {
      options: { rp: { id: string }; authenticatorSelection?: { userVerification?: string } };
    };
    expect(regOptJson.options.rp.id).toBe("panedeck.example.test");
    expect(regOptJson.options.authenticatorSelection?.userVerification).toBe("required");

    // 12. Passkey-only policy blocks web token login (403) while CLI Bearer token still works (200)
    auth.setAllowWebTokenLogin(false);
    const webTokBlocked = await app.handle(
      new Request(`${testOrigin}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "192.0.2.20" },
        body: JSON.stringify({ token: liveToken }),
      })
    );
    expect(webTokBlocked.status).toBe(403);

    const cliBearer = await app.handle(
      new Request("http://localhost/api/windows/wake", {
        method: "POST",
        headers: { authorization: `Bearer ${liveToken}` },
      })
    );
    expect(cliBearer.status).toBe(200);

    // 13. Audit log captures auth events without leaking secrets
    const auditRes = await app.handle(
      new Request(`${testOrigin}/api/auth/audit`, {
        headers: { authorization: `Bearer ${liveToken}` },
      })
    );
    expect(auditRes.status).toBe(200);
    const auditText = await auditRes.text();
    expect(auditText).toContain("pair_issue");
    expect(auditText).not.toContain(liveToken);

    rmSync(cfg, { force: true });
    rmSync(rootTmp, { recursive: true, force: true });
  });

  it("enforces 6-8 digit salted scrypt PIN lifecycle, rate limiting, and PIN Step-Up", async () => {
    const cfg = tempCfg();
    const rootTmp = join(
      tmpdir(),
      `panedeck-pin-test-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    const configDir = join(rootTmp, "config");
    const stateDir = join(rootTmp, "state");
    mkdirSync(configDir, { recursive: true });
    const testOrigin = "https://panedeck.example.test";
    writeFileSync(cfg, JSON.stringify({ publicHost: testOrigin }), "utf8");

    const auth = createAuthManager({
      enabled: true,
      configDir,
      stateDir,
      publicOrigin: testOrigin,
      trustedProxies: ["127.0.0.1"],
    });
    const { controller } = makeMockKvm();
    const mockAudio = makeMockAudio();
    const app = createApp({
      ddc: { run: async () => ({ ok: true }) },
      kvm: controller,
      audio: mockAudio.controller,
      auth,
      getPeerIp: () => "127.0.0.1",
      configPath: cfg,
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: true,
        monitorLanDetected: true,
        peripherals: [],
      }),
    });

    const unconfiguredLogin = await app.handle(
      new Request(`${testOrigin}/api/auth/pin/login`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.10" },
        body: JSON.stringify({ pin: "246810" }),
      })
    );
    expect(unconfiguredLogin.status).toBe(403);

    const noStepIssued = auth.issueSession({
      authMethod: "pair",
      clientIp: "198.51.100.10",
      userAgent: "TestBrowser",
      secure: true,
      grantInitialStepUp: false,
    });
    const noStepJar = noStepIssued.setCookies
      .filter((c) => !c.includes("Max-Age=0"))
      .map((c) => c.split(";")[0]!)
      .join("; ");

    const setNoStep = await app.handle(
      new Request(`${testOrigin}/api/auth/pin`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          cookie: noStepJar,
          "x-panedeck-csrf": noStepIssued.csrfToken,
        },
        body: JSON.stringify({ pin: "246810" }),
      })
    );
    expect(setNoStep.status).toBe(403);

    const stepIssued = auth.issueSession({
      authMethod: "token",
      clientIp: "198.51.100.10",
      userAgent: "TestBrowser",
      secure: true,
      grantInitialStepUp: true,
    });
    const stepJar = stepIssued.setCookies
      .filter((c) => !c.includes("Max-Age=0"))
      .map((c) => c.split(";")[0]!)
      .join("; ");

    // Rejects invalid PIN formats (non-numeric or wrong length)
    expect(
      (
        await app.handle(
          new Request(`${testOrigin}/api/auth/pin`, {
            method: "PUT",
            headers: {
              "content-type": "application/json",
              cookie: stepJar,
              "x-panedeck-csrf": stepIssued.csrfToken,
            },
            body: JSON.stringify({ pin: "12345" }),
          })
        )
      ).status
    ).toBe(422);
    expect(
      (
        await app.handle(
          new Request(`${testOrigin}/api/auth/pin`, {
            method: "PUT",
            headers: {
              "content-type": "application/json",
              cookie: stepJar,
              "x-panedeck-csrf": stepIssued.csrfToken,
            },
            body: JSON.stringify({ pin: "24681a" }),
          })
        )
      ).status
    ).toBe(400);

    // Setting valid 6-digit PIN stores salted scrypt-v1 hash (never plaintext)
    const setOk = await app.handle(
      new Request(`${testOrigin}/api/auth/pin`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          cookie: stepJar,
          "x-panedeck-csrf": stepIssued.csrfToken,
        },
        body: JSON.stringify({ pin: "246810" }),
      })
    );
    expect(setOk.status).toBe(200);
    const keysRaw = readFileSync(join(configDir, "auth-keys.json"), "utf8");
    expect(keysRaw).toContain("scrypt-v1");
    expect(keysRaw).not.toContain("246810");

    // Rate limit blocks after 5 wrong attempts from attacker IP
    for (let i = 0; i < 5; i++) {
      const bad = await app.handle(
        new Request(`${testOrigin}/api/auth/pin/login`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.77" },
          body: JSON.stringify({ pin: "000000" }),
        })
      );
      expect(bad.status).toBe(i < 4 ? 401 : 429);
    }

    // Valid PIN login succeeds on clean client IP
    const loginOk = await app.handle(
      new Request(`${testOrigin}/api/auth/pin/login`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.11" },
        body: JSON.stringify({ pin: "246810" }),
      })
    );
    expect(loginOk.status).toBe(200);
    const loginCookies = loginOk.headers
      .getSetCookie()
      .filter((c) => !c.includes("Max-Age=0"))
      .map((c) => c.split(";")[0]!)
      .join("; ");
    expect(loginCookies).toContain("__Host-panedeck-session=");
    expect(
      (await app.handle(new Request(`${testOrigin}/api/state`, { headers: { cookie: loginCookies } })))
        .status
    ).toBe(200);

    // PIN Step-Up upgrades a session without Step-Up so dangerous VCP write succeeds
    const stepPinRes = await app.handle(
      new Request(`${testOrigin}/api/auth/step-up/pin`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: noStepJar,
          "x-panedeck-csrf": noStepIssued.csrfToken,
        },
        body: JSON.stringify({ pin: "246810" }),
      })
    );
    expect(stepPinRes.status).toBe(200);
    const pairAfterPinStep = await app.handle(
      new Request(`${testOrigin}/api/peers/pair`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: noStepJar,
          "x-panedeck-csrf": noStepIssued.csrfToken,
        },
        body: JSON.stringify({ url: "http://192.168.50.30:3850", token: "tok-pin" }),
      })
    );
    expect(pairAfterPinStep.status).toBe(200);

    // Removing PIN disables PIN login
    const delPin = await app.handle(
      new Request(`${testOrigin}/api/auth/pin`, {
        method: "DELETE",
        headers: { cookie: stepJar, "x-panedeck-csrf": stepIssued.csrfToken },
      })
    );
    expect(delPin.status).toBe(200);
    expect(
      (
        await app.handle(
          new Request(`${testOrigin}/api/auth/pin/login`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.12" },
            body: JSON.stringify({ pin: "246810" }),
          })
        )
      ).status
    ).toBe(403);

    rmSync(cfg, { force: true });
    rmSync(rootTmp, { recursive: true, force: true });
  });

  it("enforces fail-closed Localhost & Home LAN auto-unlock with anti-spoofing and manual-lock", async () => {
    const cfg = tempCfg();
    const rootTmp = join(
      tmpdir(),
      `panedeck-autounlock-test-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    const configDir = join(rootTmp, "config");
    const stateDir = join(rootTmp, "state");
    mkdirSync(configDir, { recursive: true });
    const testOrigin = "https://panedeck.example.test";
    const prevAllowed = process.env.PANEDECK_ALLOWED_HOSTS;
    process.env.PANEDECK_ALLOWED_HOSTS = "192.168.50.2";

    try {
      writeFileSync(cfg, JSON.stringify({ publicHost: testOrigin, securityTier: "lan" }), "utf8");

      let simulatedPeerIp: string | null = "127.0.0.1";
      const auth = createAuthManager({
        enabled: true,
        configDir,
        stateDir,
        publicOrigin: testOrigin,
        trustedProxies: ["127.0.0.1"],
      });
      const { controller } = makeMockKvm();
      const mockAudio = makeMockAudio();
      const app = createApp({
        ddc: { run: async () => ({ ok: true }) },
        kvm: controller,
        audio: mockAudio.controller,
        auth,
        getPeerIp: () => simulatedPeerIp,
        configPath: cfg,
        displayInspector: async () => makeDisplay(),
        usbInspector: async () => ({
          hubAttachedToMac: true,
          webcamDetected: true,
          monitorLanDetected: true,
          peripherals: [],
        }),
      });

      // Default config leaves auto-unlock OFF
      const defaultStatus = (await (
        await app.handle(new Request("http://127.0.0.1:3190/api/auth/status"))
      ).json()) as { authenticated: boolean; autoUnlockEligible?: boolean };
      expect(defaultStatus.authenticated).toBe(false);
      expect(defaultStatus.autoUnlockEligible).toBe(false);

      // Toggling authAccess requires Step-Up
      const noStepIssued = auth.issueSession({
        authMethod: "pair",
        clientIp: "198.51.100.20",
        userAgent: "Test",
        secure: true,
        grantInitialStepUp: false,
      });
      const noStepJar = noStepIssued.setCookies
        .filter((c) => !c.includes("Max-Age=0"))
        .map((c) => c.split(";")[0]!)
        .join("; ");
      expect(
        (
          await app.handle(
            new Request(`${testOrigin}/api/config`, {
              method: "PUT",
              headers: {
                "content-type": "application/json",
                cookie: noStepJar,
                "x-panedeck-csrf": noStepIssued.csrfToken,
              },
              body: JSON.stringify({ authAccess: { autoUnlockLocalhost: true, autoUnlockLan: true } }),
            })
          )
        ).status
      ).toBe(403);

      const stepIssued = auth.issueSession({
        authMethod: "token",
        clientIp: "198.51.100.20",
        userAgent: "Test",
        secure: true,
        grantInitialStepUp: true,
      });
      const stepJar = stepIssued.setCookies
        .filter((c) => !c.includes("Max-Age=0"))
        .map((c) => c.split(";")[0]!)
        .join("; ");
      expect(
        (
          await app.handle(
            new Request(`${testOrigin}/api/config`, {
              method: "PUT",
              headers: {
                "content-type": "application/json",
                cookie: stepJar,
                "x-panedeck-csrf": stepIssued.csrfToken,
              },
              body: JSON.stringify({ authAccess: { autoUnlockLocalhost: true, autoUnlockLan: true } }),
            })
          )
        ).status
      ).toBe(200);

      // Direct loopback GET /api/auth/status is strictly read-only (no cookie issuance on GET) and reports autoUnlockEligible
      simulatedPeerIp = "127.0.0.1";
      const localStatusRes = await app.handle(
        new Request("http://127.0.0.1:3190/api/auth/status", {
          headers: { host: "127.0.0.1:3190" },
        })
      );
      expect(localStatusRes.status).toBe(200);
      expect(localStatusRes.headers.getSetCookie()).toEqual([]);
      const localStatusJson = (await localStatusRes.json()) as {
        authenticated: boolean;
        autoUnlockEligible?: boolean;
        autoUnlockScope?: string | null;
        manualLocked?: boolean;
        publicHttpsUrl?: string;
      };
      expect(localStatusJson.authenticated).toBe(false);
      expect(localStatusJson.autoUnlockEligible).toBe(true);
      expect(localStatusJson.autoUnlockScope).toBe("localhost");
      expect(localStatusJson.manualLocked).toBe(false);
      expect(localStatusJson.publicHttpsUrl).toBe(testOrigin);

      // Explicit POST /api/auth/local-unlock issues session cookies cleanly
      const localRes = await app.handle(
        new Request("http://127.0.0.1:3190/api/auth/local-unlock", {
          method: "POST",
          headers: { host: "127.0.0.1:3190", origin: "http://127.0.0.1:3190" },
        })
      );
      expect(localRes.status).toBe(200);
      const localJson = (await localRes.json()) as {
        authenticated: boolean;
        authMethod?: string;
        csrfToken?: string;
      };
      expect(localJson.authenticated).toBe(true);
      expect(localJson.authMethod).toBe("local");
      const localCookies = localRes.headers
        .getSetCookie()
        .filter((c) => !c.includes("Max-Age=0"))
        .map((c) => c.split(";")[0]!)
        .join("; ");
      expect(localCookies).toContain("panedeck_dev_session=");
      expect(
        (
          await app.handle(
            new Request("http://127.0.0.1:3190/api/state", {
              headers: { host: "127.0.0.1:3190", cookie: localCookies },
            })
          )
        ).status
      ).toBe(200);

      // Proxied/spoofed requests from 127.0.0.1 (reverse proxy / tunnel) MUST NEVER auto-unlock or leak publicHttpsUrl
      for (const headers of [
        { host: "127.0.0.1:3190", "x-forwarded-for": "203.0.113.5" },
        { host: "127.0.0.1:3190", "cf-connecting-ip": "198.51.100.7" },
        { host: "panedeck.example.test", "x-forwarded-for": "192.168.50.10" },
        { host: "panedeck.example.test" },
      ] as Array<Record<string, string>>) {
        const spoofed = (await (
          await app.handle(new Request("http://127.0.0.1:3190/api/auth/status", { headers }))
        ).json()) as {
          authenticated: boolean;
          autoUnlockEligible?: boolean;
          publicHttpsUrl?: string;
        };
        expect(spoofed.authenticated).toBe(false);
        expect(spoofed.autoUnlockEligible).toBe(false);
        if (headers["x-forwarded-for"] === "203.0.113.5" || headers["cf-connecting-ip"]) {
          expect(spoofed.publicHttpsUrl).toBeUndefined();
        }
      }

      // Direct RFC1918 LAN reports autoUnlockEligible=true on GET and unlocks cleanly via POST /api/auth/local-unlock without bypassing Step-Up
      simulatedPeerIp = "192.168.50.10";
      const lanStatusJson = (await (
        await app.handle(
          new Request("http://192.168.50.2:3190/api/auth/status", {
            headers: { host: "192.168.50.2:3190" },
          })
        )
      ).json()) as {
        authenticated: boolean;
        autoUnlockEligible?: boolean;
        autoUnlockScope?: string | null;
      };
      expect(lanStatusJson.authenticated).toBe(false);
      expect(lanStatusJson.autoUnlockEligible).toBe(true);
      expect(lanStatusJson.autoUnlockScope).toBe("lan");

      const lanRes = await app.handle(
        new Request("http://192.168.50.2:3190/api/auth/local-unlock", {
          method: "POST",
          headers: { host: "192.168.50.2:3190", origin: "http://192.168.50.2:3190" },
        })
      );
      expect(lanRes.status).toBe(200);
      const lanJson = (await lanRes.json()) as {
        authenticated: boolean;
        authMethod?: string;
        stepUpActive?: boolean;
      };
      expect(lanJson.authenticated).toBe(true);
      expect(lanJson.authMethod).toBe("lan");
      expect(lanJson.stepUpActive).toBe(false);

      // Tunnel header blocks even LAN peer auto-unlock
      const lanTunnelJson = (await (
        await app.handle(
          new Request("http://192.168.50.2:3190/api/auth/status", {
            headers: { host: "192.168.50.2:3190", "cf-connecting-ip": "192.168.50.10" },
          })
        )
      ).json()) as { authenticated: boolean; autoUnlockEligible?: boolean };
      expect(lanTunnelJson.authenticated).toBe(false);
      expect(lanTunnelJson.autoUnlockEligible).toBe(false);

      // Explicit logout sets manual lock cookie so status reports manualLocked=true until explicit local unlock
      simulatedPeerIp = "127.0.0.1";
      const logoutRes = await app.handle(
        new Request("http://127.0.0.1:3190/api/auth/logout", {
          method: "POST",
          headers: {
            host: "127.0.0.1:3190",
            cookie: localCookies,
            "x-panedeck-csrf": localJson.csrfToken ?? "",
          },
        })
      );
      expect(logoutRes.status).toBe(200);
      const lockCookie = logoutRes.headers
        .getSetCookie()
        .find((c) => c.startsWith("panedeck_dev_locked="))!
        .split(";")[0]!;
      expect(lockCookie).toBe("panedeck_dev_locked=1");

      const afterLogoutStatus = (await (
        await app.handle(
          new Request("http://127.0.0.1:3190/api/auth/status", {
            headers: { host: "127.0.0.1:3190", cookie: lockCookie },
          })
        )
      ).json()) as { authenticated: boolean; autoUnlockEligible?: boolean; manualLocked?: boolean };
      expect(afterLogoutStatus.authenticated).toBe(false);
      expect(afterLogoutStatus.autoUnlockEligible).toBe(true);
      expect(afterLogoutStatus.manualLocked).toBe(true);

      // External /auth/local-unlock is rejected; direct loopback succeeds
      expect(
        (
          await app.handle(
            new Request(`${testOrigin}/api/auth/local-unlock`, {
              method: "POST",
              headers: { "cf-connecting-ip": "203.0.113.5" },
            })
          )
        ).status
      ).toBe(403);
      const manualUnlockRes = await app.handle(
        new Request("http://127.0.0.1:3190/api/auth/local-unlock", {
          method: "POST",
          headers: { host: "127.0.0.1:3190", cookie: lockCookie },
        })
      );
      expect(manualUnlockRes.status).toBe(200);
      expect(manualUnlockRes.headers.getSetCookie().some((c) => c.includes("panedeck_dev_locked=;"))).toBe(
        true
      );

      // securityTier = "tunnel" disables auto-unlock even on direct 127.0.0.1
      await app.handle(
        new Request(`${testOrigin}/api/config`, {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            cookie: stepJar,
            "x-panedeck-csrf": stepIssued.csrfToken,
          },
          body: JSON.stringify({ securityTier: "tunnel" }),
        })
      );
      const tunnelLocalJson = (await (
        await app.handle(
          new Request("http://127.0.0.1:3190/api/auth/status", {
            headers: { host: "127.0.0.1:3190" },
          })
        )
      ).json()) as { authenticated: boolean; autoUnlockEligible?: boolean };
      expect(tunnelLocalJson.authenticated).toBe(false);
      expect(tunnelLocalJson.autoUnlockEligible).toBe(false);
    } finally {
      if (prevAllowed === undefined) delete process.env.PANEDECK_ALLOWED_HOSTS;
      else process.env.PANEDECK_ALLOWED_HOSTS = prevAllowed;
      rmSync(cfg, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });
  it("enforces Step-Up on post-setup /api/setup/complete and preserves split config on unverified profiles", async () => {
    const cfg = tempCfg();
    const rootTmp = join(
      tmpdir(),
      `panedeck-setup-stepup-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    const auth = createAuthManager({
      enabled: true,
      tokenOverride: "setup-step-tok",
      configDir: join(rootTmp, "cfg"),
      stateDir: join(rootTmp, "data"),
      publicOrigin: "https://panedeck.example.test",
    });
    const testOrigin = "https://panedeck.example.test";
    writeFileSync(cfg, JSON.stringify({ publicHost: testOrigin }), "utf8");
    const app = createApp({
      auth,
      ddc: { run: async () => ({ ok: true }) },
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
      configPath: cfg,
    });

    try {
      const noStep = auth.issueSession({
        authMethod: "pair",
        clientIp: "192.0.2.30",
        userAgent: "TestBrowser",
        secure: true,
        grantInitialStepUp: false,
      });
      const jar = noStep.setCookies
        .filter((c) => !c.includes("Max-Age=0"))
        .map((c) => c.split(";")[0]!)
        .join("; ");

      const initialSetup = await app.handle(
        new Request(`${testOrigin}/api/setup/complete`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: jar,
            "x-panedeck-csrf": noStep.csrfToken,
          },
          body: JSON.stringify({
            profileId: "msi-mpg-321urx-oled",
            applyProfile: true,
          }),
        })
      );
      expect(initialSetup.status).toBe(200);
      const initJson = (await initialSetup.json()) as {
        config: { setupCompleted: boolean; split: { pbpOnVcp: string } };
      };
      expect(initJson.config.setupCompleted).toBe(true);
      // Unverified profile msi-mpg-321urx-oled (verified: false) must NOT overwrite existing PBP split config
      expect(initJson.config.split.pbpOnVcp).toBe("0xA5");

      const repeatBlocked = await app.handle(
        new Request(`${testOrigin}/api/setup/complete`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: jar,
            "x-panedeck-csrf": noStep.csrfToken,
          },
          body: JSON.stringify({ securityTier: "localhost" }),
        })
      );
      expect(repeatBlocked.status).toBe(403);
      expect(((await repeatBlocked.json()) as { code?: string }).code).toBe("STEP_UP_REQUIRED");
    } finally {
      rmSync(cfg, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

});
