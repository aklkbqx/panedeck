import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { createAuthManager } from "../src/auth";
import { SystemLogger } from "../src/logger";

function tempPath(prefix: string, ext: string) {
  return join(
    tmpdir(),
    `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}.${ext}`
  );
}

describe("SystemLogger & /api/logs", () => {
  it("persists NDJSON logs, reloads ring buffer, redacts secrets, and computes latency stats", () => {
    const logPath = tempPath("panedeck-log-test", "jsonl");
    const logger = new SystemLogger({ filePath: logPath });

    logger.info("mode", "mode.switch", "Switched to split", {
      durationMs: 1240,
      meta: {
        token: "top-secret-token-value",
        authorization: "Bearer supersecret1234567890",
        nested: { cookie: "session=abc", safeField: "ok" },
      },
    });
    logger.warn("usb", "usb.route", "Header Bearer secretToken999888777 stayed on host", {
      ok: false,
      durationMs: 420,
    });
    logger.error("kvm", "kvm.start", "Failed to start KVM", {
      ok: false,
      durationMs: 310,
    });

    expect(existsSync(logPath)).toBe(true);
    const rawDisk = readFileSync(logPath, "utf8");
    expect(rawDisk).not.toContain("top-secret-token-value");
    expect(rawDisk).not.toContain("supersecret1234567890");
    expect(rawDisk).not.toContain("secretToken999888777");
    expect(rawDisk).not.toContain("session=abc");
    expect(rawDisk).toContain("[redacted]");

    // Reload from disk in a fresh instance
    const reloaded = new SystemLogger({ filePath: logPath });
    const all = reloaded.recent({ limit: 10 });
    expect(all.length).toBe(3);
    expect(all[0]?.action).toBe("kvm.start"); // newest first
    expect(reloaded.recent({ category: "mode" }).length).toBe(1);
    expect(reloaded.recent({ level: "error" }).length).toBe(1);

    const stats = reloaded.stats();
    expect(stats.totalBuffered).toBe(3);
    expect(stats.warnCount).toBe(1);
    expect(stats.errorCount).toBe(1);
    expect(stats.avgModeSwitchMs).toBe(1240);
    expect(stats.fileBytes).toBeGreaterThan(0);

    reloaded.clear();
    expect(reloaded.recent().length).toBe(0);
    expect(readFileSync(logPath, "utf8")).toBe("");

    rmSync(logPath, { force: true });
  });

  it("rotates NDJSON archives within ceiling, skips malformed lines, tracks fast state latency, and clears rotated files", () => {
    const logPath = tempPath("panedeck-log-rotate", "jsonl");
    const base = logPath.slice(0, -".jsonl".length);
    const logger = new SystemLogger({
      filePath: logPath,
      maxFileBytes: 1024,
      maxRotatedFiles: 2,
    });

    // Write enough entries to trigger >2 rotations
    for (let i = 0; i < 30; i++) {
      logger.info("mode", "mode.switch", `Switch iteration #${i} with padding payload ${"x".repeat(80)}`, {
        durationMs: 200 + i,
      });
    }

    expect(existsSync(logPath)).toBe(true);
    expect(existsSync(`${base}.1.jsonl`)).toBe(true);
    expect(existsSync(`${base}.2.jsonl`)).toBe(true);
    expect(existsSync(`${base}.3.jsonl`)).toBe(false);

    // exportNdjson() must concatenate rotated archives oldest-to-newest (.2 -> .1 -> active)
    const activeLines = readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
    const rot1Lines = readFileSync(`${base}.1.jsonl`, "utf8").trim().split("\n").filter(Boolean);
    const rot2Lines = readFileSync(`${base}.2.jsonl`, "utf8").trim().split("\n").filter(Boolean);
    const exportedRaw = logger.exportNdjson();
    const exportedLines = exportedRaw.trim().split("\n").filter(Boolean);
    expect(exportedLines.length).toBe(rot2Lines.length + rot1Lines.length + activeLines.length);
    expect(exportedLines.length).toBeGreaterThan(activeLines.length);
    const parsedSeqs = exportedLines.map((line) => {
      const parsed = JSON.parse(line) as { message: string };
      const m = parsed.message.match(/#(\d+)/);
      return m ? Number(m[1]) : -1;
    });
    for (let i = 1; i < parsedSeqs.length; i++) {
      expect(parsedSeqs[i]).toBeGreaterThan(parsedSeqs[i - 1]!);
    }
    expect(exportedLines[0]).toBe(rot2Lines[0]);
    expect(exportedLines[exportedLines.length - 1]).toBe(activeLines[activeLines.length - 1]);

    // Observe fast /api/state fetches without spamming disk
    logger.observeStateFetch(120);
    logger.observeStateFetch(180);
    const stats = logger.stats();
    expect(stats.avgStateFetchMs).toBe(150);
    expect(stats.fileBytes).toBeGreaterThan(1024);

    // Append malformed JSONL line and ensure reload skips it cleanly
    const { appendFileSync } = require("node:fs") as typeof import("node:fs");
    appendFileSync(logPath, "{corrupted-json-line\n", "utf8");
    const reloaded = new SystemLogger({
      filePath: logPath,
      maxFileBytes: 1024,
      maxRotatedFiles: 2,
    });
    // Reload across rotation boundary must retain entries from rotated archives + active file
    expect(reloaded.recent({ limit: 50 }).length).toBe(exportedLines.length);
    expect(reloaded.stats().latestEntryId).toBe(reloaded.recent({ limit: 1 })[0]?.id ?? null);

    // Clear must clean active file AND rotated archives
    reloaded.clear();
    expect(existsSync(`${base}.1.jsonl`)).toBe(false);
    expect(existsSync(`${base}.2.jsonl`)).toBe(false);
    expect(reloaded.stats().fileBytes).toBe(0);
    expect(reloaded.stats().avgStateFetchMs).toBeNull();
    expect(reloaded.exportNdjson()).toBe("");

    rmSync(logPath, { force: true });
  });

  it("exposes /api/logs, /api/logs/export, and Step-Up gated DELETE /api/logs", async () => {
    const cfg = tempPath("panedeck-log-cfg", "json");
    const logPath = tempPath("panedeck-log-api", "jsonl");
    const rootTmp = join(
      tmpdir(),
      `panedeck-log-sec-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    const auth = createAuthManager({
      enabled: true,
      configDir: join(rootTmp, "config"),
      stateDir: join(rootTmp, "state"),
      publicOrigin: "http://localhost:3190",
      trustedProxies: ["127.0.0.1"],
    });
    const app = createApp({
      ddc: { run: async () => ({ ok: true }) },
      auth,
      configPath: cfg,
      logPath,
      getPeerIp: () => "127.0.0.1",
      sleepMs: async () => {},
    });

    // Unauthenticated /api/logs must be rejected
    const unauth = await app.handle(new Request("http://localhost/api/logs"));
    expect(unauth.status).toBe(401);

    const sessionNoStep = auth.issueSession({
      authMethod: "pair",
      clientIp: "127.0.0.1",
      userAgent: "Test",
      secure: false,
      grantInitialStepUp: false,
    });
    const cookieJar = sessionNoStep.setCookies
      .filter((c) => !c.includes("Max-Age=0"))
      .map((c) => c.split(";")[0]!)
      .join("; ");

    // Trigger a logged VCP action
    const vcpRes = await app.handle(
      new Request("http://localhost/api/vcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookieJar,
          "x-panedeck-csrf": sessionNoStep.csrfToken,
        },
        body: JSON.stringify({ code: "0x60", value: 15 }),
      })
    );
    expect(vcpRes.status).toBe(200);

    const logsRes = await app.handle(
      new Request("http://localhost/api/logs?category=ddc&limit=10", {
        headers: { cookie: cookieJar },
      })
    );
    expect(logsRes.status).toBe(200);
    const logsJson = (await logsRes.json()) as {
      ok: boolean;
      entries: Array<{ action: string; category: string }>;
      stats: { totalBuffered: number };
    };
    expect(logsJson.ok).toBe(true);
    expect(logsJson.entries.some((e) => e.action === "vcp.set")).toBe(true);

    const exportRes = await app.handle(
      new Request("http://localhost/api/logs/export", {
        headers: { cookie: cookieJar },
      })
    );
    expect(exportRes.status).toBe(200);
    expect(await exportRes.text()).toContain("vcp.set");

    // DELETE /api/logs requires Step-Up
    const delBlocked = await app.handle(
      new Request("http://localhost/api/logs", {
        method: "DELETE",
        headers: {
          cookie: cookieJar,
          "x-panedeck-csrf": sessionNoStep.csrfToken,
        },
      })
    );
    expect(delBlocked.status).toBe(403);

    auth.grantSessionStepUp(sessionNoStep.session.sid);
    const delOk = await app.handle(
      new Request("http://localhost/api/logs", {
        method: "DELETE",
        headers: {
          cookie: cookieJar,
          "x-panedeck-csrf": sessionNoStep.csrfToken,
        },
      })
    );
    expect(delOk.status).toBe(200);

    rmSync(cfg, { force: true });
    rmSync(logPath, { force: true });
    rmSync(rootTmp, { recursive: true, force: true });
  });

  it("computes p50/p95 latency percentiles for Phase 1, Phase 2, and state polls and filters /api/logs?q=", async () => {
    const cfg = tempPath("panedeck-log-q-cfg", "json");
    const logPath = tempPath("panedeck-log-q", "jsonl");
    const logger = new SystemLogger({ filePath: logPath });

    // Record 20 Phase 1 mode switches: 100..2000ms (step 100)
    for (let i = 1; i <= 20; i++) {
      logger.info("mode", "mode.switch", `Display switched step ${i}`, {
        durationMs: i * 100,
        meta: { inputHex: i === 20 ? "0x11" : "0x0F" },
      });
    }
    // Record 10 Phase 2 syncs: 50..500ms (step 50)
    for (let i = 1; i <= 10; i++) {
      logger.info("mode", "mode.sync", `Phase 2 bridge sync ${i}`, {
        durationMs: i * 50,
      });
    }
    logger.warn("relay", "relay.kvm_fallback", "Windows Relay returned http_503", {
      ok: false,
      meta: { endpoint: "/kvm/start", relayError: "http_503" },
    });
    for (const ms of [80, 100, 120, 140, 500]) {
      logger.observeStateFetch(ms);
    }

    const stats = logger.stats();
    expect(stats.p50ModeSwitchMs).toBe(1000);
    expect(stats.p95ModeSwitchMs).toBe(1900);
    expect(stats.p50Phase2SyncMs).toBe(250);
    expect(stats.p95Phase2SyncMs).toBe(500);
    expect(stats.p50StateFetchMs).toBe(120);
    expect(stats.p95StateFetchMs).toBe(500);

    // Search via SystemLogger.recent() across message, action, and meta
    expect(logger.recent({ search: "HTTP_503" }).length).toBe(1);
    expect(logger.recent({ search: "0x11" }).length).toBe(1);
    expect(logger.recent({ search: "nonexistent-needle" }).length).toBe(0);

    // Search via GET /api/logs?q=...
    const app = createApp({
      ddc: { run: async () => ({ ok: true }) },
      logger,
      authDisabled: true,
      configPath: cfg,
    });
    const qRes = await app.handle(new Request("http://localhost/api/logs?q=relay.kvm_fallback"));
    expect(qRes.status).toBe(200);
    const qJson = (await qRes.json()) as {
      ok: boolean;
      entries: Array<{ action: string }>;
      stats: { p50ModeSwitchMs: number | null; p95Phase2SyncMs: number | null };
    };
    expect(qJson.ok).toBe(true);
    expect(qJson.entries.length).toBe(1);
    expect(qJson.entries[0]?.action).toBe("relay.kvm_fallback");
    expect(qJson.stats.p50ModeSwitchMs).toBe(1000);
    expect(qJson.stats.p95Phase2SyncMs).toBe(500);

    rmSync(cfg, { force: true });
    rmSync(logPath, { force: true });
  });
});
