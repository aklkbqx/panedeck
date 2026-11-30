import { describe, expect, it } from "bun:test";
import { demoFetch } from "../../web/src/lib/demo-transport";

describe("Browser-Only DemoTransport", () => {
  it("exposes unlocked auth status and simulated displays", async () => {
    const authRes = await demoFetch("/api/auth/status");
    expect(authRes.status).toBe(200);
    const authJson = (await authRes.json()) as { authenticated: boolean; authRequired: boolean };
    expect(authJson.authenticated).toBe(true);
    expect(authJson.authRequired).toBe(false);

    const stateRes = await demoFetch("/api/state");
    expect(stateRes.status).toBe(200);
    const stateJson = (await stateRes.json()) as {
      displays: Array<{ name: string }>;
      activeMode: string;
    };
    expect(stateJson.displays.length).toBe(3);
    expect(stateJson.displays[0]?.name).toBe("PHL 499P9");
  });

  it("enforces factory-reset VCP blocklist and mutates split mode & brightness", async () => {
    const blocked = await demoFetch("/api/vcp", {
      method: "POST",
      body: JSON.stringify({ code: "0x04", value: 1 }),
    });
    expect(blocked.status).toBe(400);
    const blockedJson = (await blocked.json()) as { error: string };
    expect(blockedJson.error).toBe("blocked_reset_vcp");

    const okBri = await demoFetch("/api/vcp", {
      method: "POST",
      body: JSON.stringify({ code: "0x10", value: 82 }),
    });
    expect(okBri.status).toBe(200);

    const split = await demoFetch("/api/mode/split", { method: "POST" });
    expect(split.status).toBe(200);
    const splitJson = (await split.json()) as { pbpDetected: boolean; mode: string };
    expect(splitJson.mode).toBe("split");
    expect(splitJson.pbpDetected).toBe(true);

    const swap = await demoFetch("/api/kvm/swap-layout", { method: "POST" });
    expect(swap.status).toBe(200);
    const swapJson = (await swap.json()) as { layout: string };
    expect(["mac-left", "mac-right"]).toContain(swapJson.layout);

    const diff = await demoFetch("/api/inspector/diff", {
      method: "POST",
      body: JSON.stringify({
        displayName: "Demo Display",
        before: { "0x10": { current: 50 } },
        after: { "0x10": { current: 80 } },
      }),
    });
    expect(diff.status).toBe(200);
    const diffJson = (await diff.json()) as { yaml: string };
    expect(diffJson.yaml).toContain("license: CC0-1.0");

    const resetPic = await demoFetch("/api/display/reset-picture", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(resetPic.status).toBe(200);
    const resetPicJson = (await resetPic.json()) as {
      ok: boolean;
      transport: string;
      values: { brightness: number; contrast: number };
    };
    expect(resetPicJson.ok).toBe(true);
    expect(resetPicJson.transport).toBe("ddc");
    expect(resetPicJson.values.brightness).toBe(70);
    expect(resetPicJson.values.contrast).toBe(50);

    const resetCfg = await demoFetch("/api/config/reset", {
      method: "POST",
      body: JSON.stringify({ scope: "display" }),
    });
    expect(resetCfg.status).toBe(200);
    const resetCfgJson = (await resetCfg.json()) as {
      ok: boolean;
      config: { split: { layout: string }; modes: { mac: { usbBounceInputVcp: number | null } } };
    };
    expect(resetCfgJson.ok).toBe(true);
    expect(resetCfgJson.config.split.layout).toBe("mac-left");
    expect(resetCfgJson.config.modes.mac.usbBounceInputVcp).toBe(16);
  });
});
