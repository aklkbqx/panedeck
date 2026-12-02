import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildAppPath,
  buildRedirectUrl,
  hasPairHash,
  normalizeBasePath,
  resolveAppRoute,
} from "../../web/src/lib/routes";
import { createApp } from "../src/app";
import { makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

describe("Login Route Isolation & SPA Fallback", () => {
  it("normalizes base paths and resolves /login vs / across root and /demo/ bases", () => {
    expect(normalizeBasePath("/")).toBe("/");
    expect(normalizeBasePath("")).toBe("/");
    expect(normalizeBasePath("demo")).toBe("/demo/");
    expect(normalizeBasePath("/demo/")).toBe("/demo/");

    expect(resolveAppRoute("/", "/")).toBe("console");
    expect(resolveAppRoute("/login", "/")).toBe("login");
    expect(resolveAppRoute("/login/", "/")).toBe("login");
    expect(resolveAppRoute("/demo/", "/demo/")).toBe("console");
    expect(resolveAppRoute("/demo/login", "/demo/")).toBe("login");
    expect(resolveAppRoute("/demo/login/", "/demo/")).toBe("login");

    expect(buildAppPath("login", "/")).toBe("/login");
    expect(buildAppPath("console", "/")).toBe("/");
    expect(buildAppPath("login", "/demo/")).toBe("/demo/login");
    expect(buildAppPath("console", "/demo/")).toBe("/demo/");
  });

  it("preserves #pair= hashes when redirecting unauthenticated visits to /login and strips them on unlock", () => {
    expect(hasPairHash("#pair=K7M2-9X4P-3Q8R")).toBe(true);
    expect(hasPairHash("#settings")).toBe(false);
    expect(hasPairHash("")).toBe(false);

    // Unauthenticated root visit -> /login
    expect(
      buildRedirectUrl("login", { pathname: "/", search: "", hash: "" }, "/")
    ).toBe("/login");

    // Unauthenticated CLI pairing link -> /login#pair=...
    expect(
      buildRedirectUrl("login", { pathname: "/", search: "", hash: "#pair=K7M2-9X4P-3Q8R" }, "/")
    ).toBe("/login#pair=K7M2-9X4P-3Q8R");

    // Unauthenticated visit with query & non-pair hash -> preserves query for post-login deep-link, drops non-pair hash
    expect(
      buildRedirectUrl("login", { pathname: "/", search: "?foo=1", hash: "#section" }, "/")
    ).toBe("/login?foo=1");

    // Already on canonical /login -> no-op
    expect(
      buildRedirectUrl("login", { pathname: "/login", search: "", hash: "" }, "/")
    ).toBeNull();
    expect(
      buildRedirectUrl(
        "login",
        { pathname: "/login", search: "", hash: "#pair=K7M2-9X4P-3Q8R" },
        "/"
      )
    ).toBeNull();

    // Unlocked while on /login -> redirect back to /
    expect(
      buildRedirectUrl("console", { pathname: "/login", search: "", hash: "#pair=ABC" }, "/")
    ).toBe("/");

    // Unlocked in /demo/ while on /demo/login -> /demo/
    expect(
      buildRedirectUrl("console", { pathname: "/demo/login", search: "?demo=1", hash: "" }, "/demo/")
    ).toBe("/demo/?demo=1");

    // Unlocked already on / -> no-op
    expect(
      buildRedirectUrl("console", { pathname: "/", search: "", hash: "" }, "/")
    ).toBeNull();
  });

  it("serves SPA index.html with strict security headers on GET /login and 404 JSON on unknown /api/*", async () => {
    const cfg = tempCfg();
    const distDir = mkdtempSync(join(tmpdir(), "panedeck-dist-"));
    writeFileSync(
      join(distDir, "index.html"),
      '<!doctype html><html data-theme="dark"><body><div id="root"></div></body></html>',
      "utf8"
    );
    const { controller } = makeMockKvm();
    const mockAudio = makeMockAudio();
    const app = createApp({
      ddc: { run: async () => ({ ok: true }) },
      kvm: controller,
      audio: mockAudio.controller,
      authDisabled: true,
      configPath: cfg,
      webDistDir: distDir,
    });

    try {
      const loginRes = await app.handle(new Request("http://localhost/login"));
      expect(loginRes.status).toBe(200);
      expect(loginRes.headers.get("content-type")).toContain("text/html");
      expect(loginRes.headers.get("cache-control")).toBe("no-cache");
      expect(loginRes.headers.get("x-robots-tag")).toContain("noindex");
      expect(loginRes.headers.get("x-frame-options")).toBe("DENY");
      expect(loginRes.headers.get("content-security-policy")).toBeTruthy();
      expect(await loginRes.text()).toContain('<div id="root"></div>');

      const remoteSessions = await app.handle(new Request("http://localhost/api/remote/sessions"));
      expect(remoteSessions.status).toBe(200);
      const remoteBody = (await remoteSessions.json()) as { ok: boolean; sessions: unknown[] };
      expect(remoteBody.ok).toBe(true);
      expect(Array.isArray(remoteBody.sessions)).toBe(true);

      const hostsStatus = await app.handle(new Request("http://localhost/api/hosts/status"));
      expect(hostsStatus.status).toBe(200);
      const hostsBody = (await hostsStatus.json()) as { ok: boolean };
      expect(hostsBody.ok).toBe(true);

      const missingApi = await app.handle(new Request("http://localhost/api/nonexistent"));
      expect(missingApi.status).toBe(404);
      const body = (await missingApi.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
    } finally {
      rmSync(cfg, { force: true });
      rmSync(distDir, { recursive: true, force: true });
    }
  });
});
