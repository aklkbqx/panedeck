import { describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createApp } from "../src/app";
import { createAuthManager } from "../src/auth";
import {
  BLOCKED_WAKE_PROBE_PORTS,
  createConfigStore,
  normalizeAllowedWolRelayUrl,
  sanitizeHostIp,
  sanitizeHostRemote,
} from "../src/config";
import { fetchJsonStrict } from "../src/hosts/relay-client";
import { SystemLogger } from "../src/logger";
import {
  createIpKvmProvider,
  gatewayFetch,
  mintCoturnIceServers,
  REMOTE_TURN_TTL_SEC,
  resolveLoopbackGatewayEndpoint,
} from "../src/remote";
import { buildCspPolicy, CSP_POLICY, PUBLIC_API_PATHS } from "../src/server/context";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

function cookieJarFromSetCookies(setCookies: string[]): string {
  return setCookies
    .filter((c) => !c.includes("Max-Age=0"))
    .map((c) => c.split(";")[0]!)
    .join("; ");
}

describe("Coturn HMAC, autoUnlockLan Anti-Bypass, SSRF/Redirect Guards, CSP & Secret Hygiene", () => {
  it("blocks autoUnlockLan bypasses (tunnel tier, XFF public hop, X-Forwarded-Host, Via, hub mode, HTTPS public origin)", () => {
    const rootTmp = join(tmpdir(), `panedeck-autounlock-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const auth = createAuthManager({
      enabled: true,
      configDir: join(rootTmp, "config"),
      stateDir: join(rootTmp, "state"),
      publicOrigin: "https://console.example.test",
      trustedProxies: ["127.0.0.1", "172.18.0.1"],
    });

    try {
      const basePolicy = { securityTier: "lan", autoUnlockLocalhost: true, autoUnlockLan: true };

      // 1. securityTier === "tunnel" ALWAYS blocked
      expect(
        auth.resolveAutoUnlockScope(
          new Request("http://192.168.8.10:3190/api/auth/status", { headers: { host: "192.168.8.10:3190" } }),
          "192.168.8.50",
          { ...basePolicy, securityTier: "tunnel" }
        )
      ).toBeNull();

      // 2. X-Forwarded-For with public hop + Docker bridge rightmost hop MUST be rejected
      expect(
        auth.resolveAutoUnlockScope(
          new Request("http://192.168.8.10:3190/api/auth/status", {
            headers: {
              host: "192.168.8.10:3190",
              "x-forwarded-for": "203.0.113.5, 172.18.0.1",
            },
          }),
          "172.18.0.1",
          basePolicy
        )
      ).toBeNull();

      // 3. Non-private X-Forwarded-Host MUST be rejected even when Host is rewritten to LAN IP
      expect(
        auth.resolveAutoUnlockScope(
          new Request("http://192.168.8.10:3190/api/auth/status", {
            headers: {
              host: "192.168.8.10:3190",
              "x-forwarded-for": "192.168.8.50",
              "x-forwarded-host": "console.example.test",
            },
          }),
          "127.0.0.1",
          basePolicy
        )
      ).toBeNull();

      // 4. Via proxy header MUST be rejected
      expect(
        auth.resolveAutoUnlockScope(
          new Request("http://192.168.8.10:3190/api/auth/status", {
            headers: { host: "192.168.8.10:3190", via: "1.1 edge-proxy" },
          }),
          "192.168.8.50",
          basePolicy
        )
      ).toBeNull();

      // 5. runtimeMode === "hub" MUST disable autoUnlockLan
      expect(
        auth.resolveAutoUnlockScope(
          new Request("http://192.168.8.10:3190/api/auth/status", { headers: { host: "192.168.8.10:3190" } }),
          "192.168.8.50",
          { ...basePolicy, runtimeMode: "hub" }
        )
      ).toBeNull();

      // 6. HTTPS request when publicOrigin is non-private MUST reject autoUnlockLan
      expect(
        auth.resolveAutoUnlockScope(
          new Request("http://192.168.8.10:3190/api/auth/status", {
            headers: {
              host: "192.168.8.10:3190",
              "x-forwarded-proto": "https",
              "x-forwarded-for": "192.168.8.50",
            },
          }),
          "127.0.0.1",
          basePolicy
        )
      ).toBeNull();

      // 7. Direct genuine LAN HTTP request with no proxy headers succeeds on local mode AND never grants Step-Up
      const scope = auth.resolveAutoUnlockScope(
        new Request("http://192.168.8.10:3190/api/auth/status", { headers: { host: "192.168.8.10:3190" } }),
        "192.168.8.50",
        basePolicy
      );
      expect(scope).toBe("lan");
      const lanIssued = auth.issueSession({
        authMethod: "lan",
        clientIp: "192.168.8.50",
        userAgent: "iPad",
        secure: false,
        grantInitialStepUp: true, // Even if caller passes true, auth.ts must NEVER grant Step-Up on lan!
      });
      expect(auth.isSessionSteppedUp(lanIssued.session)).toBe(false);
    } finally {
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it("mints RFC-compliant 600s Coturn HMAC-SHA1 creds, fails closed without secret, and hardens turnserver.conf.example", () => {
    const secret = "super-secret-coturn-hmac-key-0123456789abcdef";
    const nowMs = 1_750_000_000_000;
    const ice = mintCoturnIceServers({
      sid: "abcdef1234567890",
      remoteSessionId: "9988776655443322",
      nowMs,
      turnUrls: [
        "stun:turn.example.test:3478",
        "turn:turn.example.test:3478?transport=udp",
        "turns:turn.example.test:443?transport=tcp",
      ],
      turnSecret: secret,
    });
    expect(ice.length).toBe(2);
    expect(ice[0]).toEqual({ urls: ["stun:turn.example.test:3478"] });
    const turnEntry = ice[1]!;
    expect(turnEntry.urls).toEqual([
      "turn:turn.example.test:3478?transport=udp",
      "turns:turn.example.test:443?transport=tcp",
    ]);
    const [expStr, sidPref, rsidPref] = (turnEntry.username ?? "").split(":");
    expect(Number(expStr)).toBe(Math.floor(nowMs / 1000) + REMOTE_TURN_TTL_SEC);
    expect(sidPref).toBe("abcdef12");
    expect(rsidPref).toBe("99887766");
    const expectedCred = createHmac("sha1", secret).update(turnEntry.username!).digest("base64");
    expect(turnEntry.credential).toBe(expectedCred);

    // Fail-closed: no secret -> omit turn:/turns: entries completely
    const noSecret = mintCoturnIceServers({
      sid: "abcdef12",
      remoteSessionId: "99887766",
      nowMs,
      turnUrls: ["stun:turn.example.test:3478", "turn:turn.example.test:3478?transport=udp"],
      turnSecret: "",
    });
    expect(noSecret).toEqual([{ urls: ["stun:turn.example.test:3478"] }]);

    // Verify hardened turnserver.conf.example ships default-deny SSRF directives
    const turnConf = readFileSync(join(REPO_ROOT, "docs", "examples", "turnserver.conf.example"), "utf8");
    for (const directive of [
      "use-auth-secret",
      "no-loopback-peers",
      "no-multicast-peers",
      "no-tcp-relay",
      "no-cli",
      "no-tlsv1",
      "no-tlsv1_1",
      "denied-peer-ip=0.0.0.0-255.255.255.255",
      "denied-peer-ip=::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "allowed-peer-ip=",
    ]) {
      expect(turnConf).toContain(directive);
    }
  });

  it("enforces SSRF guards on detect-mac, redirect:'error', loopback gateway, HostNode.remote stripping, and IP-KVM TOFU pin", async () => {
    // 1. Gateway IPC strictly loopback or unix:// without ..
    expect(resolveLoopbackGatewayEndpoint("http://127.0.0.1:3860")).toEqual({ kind: "http", baseUrl: "http://127.0.0.1:3860" });
    expect(resolveLoopbackGatewayEndpoint("unix:///data/remote-gw.sock")).toEqual({
      kind: "unix",
      baseUrl: "http://localhost",
      unixSocketPath: "/data/remote-gw.sock",
    });
    expect(resolveLoopbackGatewayEndpoint("unix:///data/../etc/passwd")).toBeNull();
    expect(resolveLoopbackGatewayEndpoint("http://192.168.8.10:3860")).toBeNull();
    expect(resolveLoopbackGatewayEndpoint("https://evil.example.test")).toBeNull();

    // 2. Host IP & WoL Relay URL SSRF bounds
    expect(sanitizeHostIp("192.168.8.200")).toBe("192.168.8.200");
    expect(sanitizeHostIp("100.64.10.20")).toBe("100.64.10.20");
    expect(sanitizeHostIp("workstation.local")).toBe("workstation.local");
    for (const bad of ["127.0.0.1", "localhost", "localhost.local", "::1", "169.254.169.254", "224.0.0.1", "0.0.0.0", "8.8.8.8"]) {
      expect(sanitizeHostIp(bad)).toBe("");
    }
    expect(normalizeAllowedWolRelayUrl("http://100.64.10.20:3851")).toBe("http://100.64.10.20:3851");
    expect(normalizeAllowedWolRelayUrl("http://127.0.0.1:3851")).toBeNull();
    expect(normalizeAllowedWolRelayUrl("http://169.254.169.254/latest")).toBeNull();
    expect(normalizeAllowedWolRelayUrl("https://evil.example.test")).toBeNull();

    // 3. HostNode.remote strips gatewayUrl, password, privateKey, tlsVerify & blocks admin ports
    const sanitized = sanitizeHostRemote({
      enabled: true,
      provider: "apollo-webrtc",
      port: 3190, // blocked Hub self-loop port!
      gatewayUrl: "https://evil.example.test",
      password: "plaintext-os-password",
      privateKey: "dummy-private-key-material-for-strip-test",
      tlsVerify: false,
      certFingerprintSha256: "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99",
    }) as unknown as Record<string, unknown>;
    expect(sanitized.gatewayUrl).toBeUndefined();
    expect(sanitized.password).toBeUndefined();
    expect(sanitized.privateKey).toBeUndefined();
    expect(sanitized.tlsVerify).toBeUndefined();
    expect(sanitized.port).toBeUndefined();
    expect(sanitized.certFingerprintSha256).toBe("aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899");
    for (const p of [2375, 2376, 3190, 5432, 6379, 9222, 9223]) {
      expect(BLOCKED_WAKE_PROBE_PORTS.has(p)).toBe(true);
    }

    // 4. Outbound fetches strictly pass redirect: "error"
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    const redirectMockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenRedirects.push(init?.redirect);
      if (init?.redirect === "error") {
        throw new TypeError("redirect_blocked_by_policy");
      }
      return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } });
    }) as typeof fetch;

    const rRelay = await fetchJsonStrict(redirectMockFetch, () => Date.now(), "http://192.168.8.200:3850/health");
    expect(rRelay.ok).toBe(false);
    const rGw = await gatewayFetch(
      { kind: "http", baseUrl: "http://127.0.0.1:3860" },
      "gw-tok",
      "/internal/health",
      { fetchImpl: redirectMockFetch }
    );
    expect(rGw.ok).toBe(false);
    expect(seenRedirects).toEqual(["error", "error"]);

    // 5. IP-KVM enforces mandatory TOFU certFingerprintSha256 & private LAN IP
    const ipkvm = createIpKvmProvider({ gatewayUrl: "http://127.0.0.1:3860", gatewayToken: "tok" });
    const cfgPath = tempCfg();
    const cfg = createConfigStore(cfgPath).read();
    const noPin = await ipkvm.probeHealth(
      { id: "kvm1", label: "KVM", os: "unknown", role: "peer", inputVcp: 17, ip: "192.168.8.99", remote: { enabled: true, provider: "ipkvm" } },
      cfg
    );
    expect(noPin.ok).toBe(false);
    expect(noPin.error).toBe("ipkvm_cert_pin_required");

    // 6. POST /api/hosts/detect-mac enforces Step-Up for unconfigured IP + private LAN SSRF block
    const rootTmp = join(tmpdir(), `panedeck-detectmac-${Date.now()}-${Math.random().toString(16).slice(2)}`);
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
      configPath: cfgPath,
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({ hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] }),
    });

    try {
      const unstepped = auth.issueSession({
        authMethod: "pair",
        clientIp: "127.0.0.1",
        userAgent: "Browser",
        secure: false,
        grantInitialStepUp: false,
      });
      const stepped = auth.issueSession({
        authMethod: "passkey",
        clientIp: "127.0.0.1",
        userAgent: "Browser",
        secure: false,
        grantInitialStepUp: true,
      });

      const unsteppedDetect = await app.handle(
        new Request("http://127.0.0.1/api/hosts/detect-mac", {
          method: "POST",
          headers: {
            host: "127.0.0.1",
            origin: "http://127.0.0.1",
            "content-type": "application/json",
            cookie: cookieJarFromSetCookies(unstepped.setCookies),
            "x-panedeck-csrf": unstepped.csrfToken,
          },
          body: JSON.stringify({ host: "192.168.8.222" }),
        })
      );
      expect(unsteppedDetect.status).toBe(403);
      expect(((await unsteppedDetect.json()) as { code?: string }).code).toBe("STEP_UP_REQUIRED");

      for (const badTarget of [
        { host: "127.0.0.1" },
        { host: "169.254.169.254" },
        { host: "8.8.8.8" },
        { peerUrl: "http://169.254.169.254/latest/meta-data" },
      ]) {
        const res = await app.handle(
          new Request("http://127.0.0.1/api/hosts/detect-mac", {
            method: "POST",
            headers: {
              host: "127.0.0.1",
              origin: "http://127.0.0.1",
              "content-type": "application/json",
              cookie: cookieJarFromSetCookies(stepped.setCookies),
              "x-panedeck-csrf": stepped.csrfToken,
            },
            body: JSON.stringify(badTarget),
          })
        );
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error?: string }).error).toBe("invalid_private_lan_target");
      }
      expect(auth.audit.recent(20).some((e) => e.kind === "host_detect_mac")).toBe(true);
    } finally {
      rmSync(cfgPath, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it("enforces strict CSP_POLICY / buildCspPolicy, Permissions-Policy, PUBLIC_API_PATHS, and zero secret leaks in logs/config/state", async () => {
    const httpCsp = buildCspPolicy(false);
    const httpsCsp = buildCspPolicy(true);
    expect(CSP_POLICY).toBe(httpCsp);

    for (const csp of [httpCsp, httpsCsp]) {
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("worker-src 'self'");
      expect(csp).toContain("media-src 'self' mediastream:");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("frame-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toContain("blob:");
      expect(csp).not.toContain("unsafe-eval");
      expect(csp).not.toContain("wasm-unsafe-eval");
    }
    expect(httpsCsp).toContain("connect-src 'self' wss:");
    expect(httpsCsp).not.toContain(" ws:");

    // PUBLIC_API_PATHS must never include /api/remote/* or /api/hosts/*
    for (const p of PUBLIC_API_PATHS) {
      expect(p.startsWith("/api/remote")).toBe(false);
      expect(p.startsWith("/api/hosts")).toBe(false);
    }

    // Logger redacts ticket, clipboard, sdp, icePwd, turnSecret, hmac
    const logger = new SystemLogger({ filePath: "" });
    const entry = logger.info("remote", "remote.test", "test entry", {
      meta: {
        ticket: "RAW_REMOTE_TICKET_SECRET_1234",
        clipboard: "SECRET_CLIPBOARD_PASSWORD_5678",
        sdp: "a=ice-pwd:SECRET_ICE_PWD_9999",
        turnSecret: "SECRET_TURN_HMAC_KEY_ABCD",
        hmac: "SECRET_HMAC_DIGEST_EFGH",
        safeField: "visible-ok",
      },
    });
    const serialized = JSON.stringify(entry) + logger.exportNdjson();
    expect(serialized).not.toContain("RAW_REMOTE_TICKET_SECRET_1234");
    expect(serialized).not.toContain("SECRET_CLIPBOARD_PASSWORD_5678");
    expect(serialized).not.toContain("SECRET_ICE_PWD_9999");
    expect(serialized).not.toContain("SECRET_TURN_HMAC_KEY_ABCD");
    expect(serialized).not.toContain("SECRET_HMAC_DIGEST_EFGH");
    expect(serialized).toContain("visible-ok");

    // HTTP headers on HTTPS app response enforce hardened CSP & Permissions-Policy
    const cfgPath = tempCfg();
    const app = createApp({
      ddc: { run: async () => ({ ok: true }) },
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
      authDisabled: true,
      logger,
      getPeerIp: () => "127.0.0.1",
      trustedProxies: ["127.0.0.1"],
      configPath: cfgPath,
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({ hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] }),
    });
    try {
      const res = await app.handle(
        new Request("https://localhost/api/config", {
          headers: { host: "localhost", "x-forwarded-proto": "https" },
        })
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toBe(httpsCsp);
      const perm = res.headers.get("permissions-policy") ?? "";
      expect(perm).toContain("display-capture=()");
      expect(perm).toContain("fullscreen=(self)");
      expect(perm).toContain("screen-wake-lock=(self)");
      expect(perm).toContain("camera=()");
      expect(perm).toContain("microphone=()");

      const stateText = await (await app.handle(new Request("http://localhost/api/state"))).text();
      const logsText = await (await app.handle(new Request("http://localhost/api/logs"))).text();
      for (const body of [stateText, logsText]) {
        expect(body).not.toContain("RAW_REMOTE_TICKET_SECRET_1234");
        expect(body).not.toContain("SECRET_CLIPBOARD_PASSWORD_5678");
        expect(body).not.toContain("SECRET_TURN_HMAC_KEY_ABCD");
      }
    } finally {
      rmSync(cfgPath, { force: true });
    }
  });
});
