import { describe, expect, it } from "bun:test";
import { DANGEROUS_VCP_CODES, parseIntStrict, readDefaultConfig } from "../src/config";
import {
  buildDisplayConfigResetPatch,
  buildSafePictureResetSteps,
  SAFE_PICTURE_DEFAULTS,
} from "../src/config-reset";
import { loadCommunityProfiles } from "../src/profiles";

describe("Safe Display & Picture Reset Builders", () => {
  it("never emits hard-blocked factory-reset VCP codes", () => {
    const steps = buildSafePictureResetSteps();
    expect(steps.length).toBeGreaterThanOrEqual(4);
    for (const step of steps) {
      const num = parseIntStrict(step.code, 0, 255);
      expect(num).not.toBeNull();
      expect(DANGEROUS_VCP_CODES.has(num!)).toBe(false);
    }
    expect(steps.find((s) => s.code === "0x10")?.value).toBe(SAFE_PICTURE_DEFAULTS.brightness);
    expect(steps.find((s) => s.code === "0x12")?.value).toBe(SAFE_PICTURE_DEFAULTS.contrast);
  });

  it("resets display/mode/split/inputs from matched profile while preserving auth and peerRelay", () => {
    const def = readDefaultConfig();
    const profiles = loadCommunityProfiles();
    const philips = profiles.find((p) => p.id === "philips-499p9h")!;
    const customized = {
      ...def,
      publicHost: "https://rig.example.com",
      securityTier: "tunnel" as const,
      setupCompleted: true,
      authAccess: { autoUnlockLocalhost: true, autoUnlockLan: false },
      peerRelay: { enabled: true, windowsUrl: "http://192.168.8.200:3850", token: "secret-tok" },
      usbHubBinding: { vidPid: "045e:0b12", label: "Custom Hub" },
      modes: {
        mac: {
          ...def.modes.mac,
          inputVcp: 18,
          brightness: 15,
          smartImage: 8,
          usbVcp: "0xE7",
          usbValue: 1,
        },
        windows: { ...def.modes.windows, inputVcp: 15, brightness: 99, colorTemp: 8 },
      },
      split: { ...def.split, layout: "mac-right" as const, pbpOnVcp: "0xFF", pbpOnValue: 999 },
    };

    const patch = buildDisplayConfigResetPatch(customized, philips, { scope: "display" });

    expect(patch.profileId).toBe("philips-499p9h");
    expect(patch.monitorName).toBe(philips.displayName);
    expect(patch.modes?.mac.inputVcp).toBe(16);
    expect(patch.modes?.mac.usbBounceInputVcp).toBe(16);
    expect(patch.modes?.mac.brightness).toBeNull();
    expect(patch.modes?.mac.usbVcp).toBe("");
    expect(patch.modes?.windows.inputVcp).toBe(17);
    expect(patch.modes?.windows.brightness).toBeNull();
    expect(patch.split?.layout).toBe("mac-left");
    expect(patch.split?.pbpOnVcp).toBe("0xA5");
    expect(patch.split?.pbpOnValue).toBe(512);
    expect(patch.usbHubBinding?.vidPid).toBe("");
    // Security & Peer Relay MUST NOT be wiped by display reset
    expect(patch.publicHost).toBeUndefined();
    expect(patch.securityTier).toBeUndefined();
    expect(patch.authAccess).toBeUndefined();
    expect(patch.peerRelay).toBeUndefined();
  });
});

import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { createAuthManager } from "../src/auth";
import { makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

describe("POST /api/display/reset-picture, POST /api/config/reset & setup/complete", () => {
  it("resets picture via safe DDC registers and tolerates unsupported optional VCPs", async () => {
    const cfg = tempCfg();
    const writes: Array<{ code: string; value: string }> = [];
    const app = createApp({
      ddc: {
        run: async (args) => {
          if (args[0] === "set") {
            writes.push({ code: args[1] ?? "", value: args[2] ?? "" });
            if (args[1] === "0xDC" || args[1] === "0x14") {
              return { ok: false, error: "unsupported_vcp" };
            }
            return { ok: true, code: args[1], value: Number(args[2]) };
          }
          return { ok: true, responsive: true, values: {} };
        },
      },
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
      authDisabled: true,
      configPath: cfg,
    });

    const res = await app.handle(
      new Request("http://localhost/api/display/reset-picture", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      })
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; transport: string };
    expect(json.ok).toBe(true);
    expect(json.transport).toBe("ddc");
    expect(writes.some((w) => w.code === "0x10" && w.value === "70")).toBe(true);
    expect(writes.some((w) => w.code === "0x12" && w.value === "50")).toBe(true);
    expect(writes.some((w) => ["0x04", "0x05", "0x08", "0xB0"].includes(w.code))).toBe(false);
    rmSync(cfg, { force: true });
  });

  it("falls back to software-gamma when DDC fails and resets config via POST /api/config/reset", async () => {
    const cfg = tempCfg();
    const gammaCalls: string[][] = [];
    const ddcSetCodes: string[] = [];
    const app = createApp({
      ddc: {
        run: async (args) => {
          if (args[0] === "gamma-set") {
            gammaCalls.push(args);
            return { ok: true, brightness: 70, transport: "software-gamma" };
          }
          if (args[0] === "set") {
            ddcSetCodes.push(args[1] ?? "");
            return { ok: false, error: "ddc_unavailable" };
          }
          return { ok: true, responsive: false, values: {} };
        },
      },
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
      authDisabled: true,
      configPath: cfg,
    });

    const picRes = await app.handle(
      new Request("http://localhost/api/display/reset-picture", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayId: "internal-panel" }),
      })
    );
    expect(picRes.status).toBe(200);
    const picJson = (await picRes.json()) as { ok: boolean; transport: string };
    expect(picJson.ok).toBe(true);
    expect(picJson.transport).toBe("software-gamma");
    expect(gammaCalls.length).toBe(1);
    // Skips optional VCP writes once primary luminance/contrast both fail
    expect(ddcSetCodes).toEqual(["0x10", "0x12"]);

    const setupRes = await app.handle(
      new Request("http://localhost/api/setup/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ applyProfile: true, profileId: "philips-499p9h" }),
      })
    );
    expect(setupRes.status).toBe(200);
    const setupJson = (await setupRes.json()) as {
      ok: boolean;
      config: { modes: { mac: { usbBounceInputVcp: number | null } } };
    };
    expect(setupJson.config.modes.mac.usbBounceInputVcp).toBe(16);

    const rstRes = await app.handle(
      new Request("http://localhost/api/config/reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: "display", profileId: "philips-499p9h" }),
      })
    );
    expect(rstRes.status).toBe(200);
    const rstJson = (await rstRes.json()) as {
      ok: boolean;
      profileId: string;
      config: { modes: { mac: { usbBounceInputVcp: number | null } } };
    };
    expect(rstJson.ok).toBe(true);
    expect(rstJson.profileId).toBe("philips-499p9h");
    expect(rstJson.config.modes.mac.usbBounceInputVcp).toBe(16);
    rmSync(cfg, { force: true });
  });

  it("enforces Step-Up on POST /api/config/reset and preserves publicHost/peerRelay when granted", async () => {
    const cfg = tempCfg();
    const rootTmp = join(
      tmpdir(),
      `panedeck-reset-stepup-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    const testOrigin = "https://panedeck.example.test";
    writeFileSync(
      cfg,
      JSON.stringify({
        publicHost: testOrigin,
        securityTier: "tunnel",
        peerRelay: { enabled: true, windowsUrl: "http://192.0.2.200:3850", token: "keep-secret" },
      }),
      "utf8"
    );
    const auth = createAuthManager({
      enabled: true,
      configDir: join(rootTmp, "config"),
      stateDir: join(rootTmp, "state"),
      publicOrigin: testOrigin,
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

    const noStepIssued = auth.issueSession({
      deviceLabel: "Reset Test",
      userAgent: "Test",
      authMethod: "pair",
      clientIp: "198.51.100.12",
      secure: true,
      grantInitialStepUp: false,
    });
    const jar = noStepIssued.setCookies
      .filter((c) => !c.includes("Max-Age=0"))
      .map((c) => c.split(";")[0]!)
      .join("; ");

    const blocked = await app.handle(
      new Request(`${testOrigin}/api/config/reset`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: jar,
          "x-panedeck-csrf": noStepIssued.csrfToken,
        },
        body: JSON.stringify({ scope: "display", profileId: "philips-499p9h" }),
      })
    );
    expect(blocked.status).toBe(403);
    const blockedJson = (await blocked.json()) as { code?: string };
    expect(blockedJson.code).toBe("STEP_UP_REQUIRED");

    const stepUpRes = await app.handle(
      new Request(`${testOrigin}/api/auth/step-up/token`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: jar,
          "x-panedeck-csrf": noStepIssued.csrfToken,
        },
        body: JSON.stringify({ token: auth.getToken() }),
      })
    );
    expect(stepUpRes.status).toBe(200);

    const allowed = await app.handle(
      new Request(`${testOrigin}/api/config/reset`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: jar,
          "x-panedeck-csrf": noStepIssued.csrfToken,
        },
        body: JSON.stringify({ scope: "display", profileId: "philips-499p9h" }),
      })
    );
    expect(allowed.status).toBe(200);
    const allowedJson = (await allowed.json()) as {
      ok: boolean;
      config: {
        publicHost: string;
        securityTier: string;
        peerRelay: { enabled: boolean; windowsUrl: string; hasToken?: boolean };
        modes: { mac: { usbBounceInputVcp: number | null } };
      };
    };
    expect(allowedJson.ok).toBe(true);
    expect(allowedJson.config.modes.mac.usbBounceInputVcp).toBe(16);
    expect(allowedJson.config.publicHost).toBe(testOrigin);
    expect(allowedJson.config.securityTier).toBe("tunnel");
    expect(allowedJson.config.peerRelay.enabled).toBe(true);
    expect(allowedJson.config.peerRelay.windowsUrl).toBe("http://192.0.2.200:3850");
    expect(allowedJson.config.peerRelay.hasToken).toBe(true);

    rmSync(cfg, { force: true });
    rmSync(rootTmp, { recursive: true, force: true });
  });
});
