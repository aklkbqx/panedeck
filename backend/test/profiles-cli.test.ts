import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { createApp } from "../src/app";
import { DANGEROUS_VCP_CODES, REPO_ROOT, parseIntStrict } from "../src/config";
import { createDemoDeps } from "../src/demo";
import { loadCommunityProfiles } from "../src/profiles";
import { validateCommunityProfiles } from "../../scripts/validate-profiles";

describe("Milestone 4: Community Profiles, CLI, Standalone Packager & Demo Mode", () => {
  it("loads >= 14 CC0-1.0 community profiles with zero dangerous factory-reset VCP codes", () => {
    const profiles = loadCommunityProfiles();
    expect(profiles.length).toBeGreaterThanOrEqual(14);
    for (const p of profiles) {
      expect(p.license).toBe("CC0-1.0");
      for (const codeRaw of [
        p.luminanceVcp,
        p.contrastVcp,
        p.speakerVcp,
        p.muteVcp,
        p.pbpVcp,
        p.pbpSwapVcp,
      ]) {
        if (!codeRaw) continue;
        const num = parseIntStrict(codeRaw, 0, 255);
        expect(num).not.toBeNull();
        expect(DANGEROUS_VCP_CODES.has(num!)).toBe(false);
      }
    }
    const validation = validateCommunityProfiles();
    expect(validation.ok).toBe(true);
    expect(validation.errors).toEqual([]);
    expect(validation.count).toBeGreaterThanOrEqual(14);
  });

  it("supports CLI doctor, udev, service --dry-run, and package-standalone --dry-run", () => {
    const cliPath = join(REPO_ROOT, "backend", "src", "cli.ts");
    const doctorRes = spawnSync(process.execPath, ["run", cliPath, "doctor"], { encoding: "utf8" });
    expect(doctorRes.status).toBe(0);
    expect(doctorRes.stdout).toContain("CC0-1.0 display profiles loaded");

    const udevRes = spawnSync(process.execPath, ["run", cliPath, "udev"], { encoding: "utf8" });
    expect(udevRes.status).toBe(0);
    expect(udevRes.stdout).toContain("99-panedeck-ddc.rules");

    const svcRes = spawnSync(
      process.execPath,
      ["run", cliPath, "service", "status", "--dry-run"],
      { encoding: "utf8" }
    );
    expect(svcRes.status).toBe(0);
    const svcJson = JSON.parse(svcRes.stdout) as { ok: boolean; dryRun: boolean; target: string };
    expect(svcJson.ok).toBe(true);
    expect(svcJson.dryRun).toBe(true);

    const pkgRes = spawnSync(
      process.execPath,
      ["run", join(REPO_ROOT, "scripts", "package-standalone.ts"), "--dry-run"],
      { encoding: "utf8" }
    );
    expect(pkgRes.status).toBe(0);
    const pkgJson = JSON.parse(pkgRes.stdout) as { ok: boolean; dryRun: boolean; version: string };
    expect(pkgJson.ok).toBe(true);
    expect(pkgJson.dryRun).toBe(true);
  });

  it("provides self-contained interactive demo dependencies enforcing blocklist and multi-monitor simulation", async () => {
    const demoDeps = createDemoDeps();
    const app = createApp({
      ...demoDeps,
      authDisabled: true,
      configPath: join(REPO_ROOT, "backend", "test", `.tmp-demo-${Date.now()}.json`),
    });

    try {
      const stateRes = await app.handle(new Request("http://localhost/api/state"));
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as {
        displays: Array<{ name: string; ddcSupported: boolean }>;
      };
      expect(stateJson.displays.length).toBe(3);

      const blockedRes = await app.handle(
        new Request("http://localhost/api/vcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "0x04", value: 1 }),
        })
      );
      expect(blockedRes.status).toBe(400);
      const demoDdcBlocked = await demoDeps.ddc!.run(["set", "0x04", "1"]);
      expect(demoDdcBlocked.ok).toBe(false);
      expect(demoDdcBlocked.error).toBe("blocked_factory_reset_vcp");

      const gammaRes = await app.handle(
        new Request("http://localhost/api/display/gamma", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ brightness: 62, displayId: "sim-builtin-2" }),
        })
      );
      expect(gammaRes.status).toBe(200);
    } finally {
      // cleanup temp cfg if created
      const { readdirSync, rmSync } = await import("node:fs");
      for (const f of readdirSync(join(REPO_ROOT, "backend", "test"))) {
        if (f.startsWith(".tmp-demo-")) rmSync(join(REPO_ROOT, "backend", "test", f), { force: true });
      }
    }
  });
});
