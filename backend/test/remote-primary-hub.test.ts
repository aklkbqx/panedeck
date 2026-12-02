import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { createConfigStore } from "../src/config";
import { createRemotePrimaryDeps, probePrimaryRelayHealth } from "../src/remote-primary";
import { tempCfg } from "./helpers";

describe("Remote Primary Relay Hub Guards & Parity", () => {
  it("supports ddc list, respects displaysInspector skipDdcProbe, blocks loopback/admin relay URLs, and only mutates manualOverride on relay success", async () => {
    const cfgPath = tempCfg();
    const store = createConfigStore(cfgPath);
    store.patch({
      primaryRelay: {
        enabled: true,
        url: "http://192.168.8.20:3850",
        token: "primary-relay-token-0123456789abcdef",
      },
    });

    const requestedUrls: string[] = [];
    let failControlCalls = true;
    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/displays")) {
        return new Response(
          JSON.stringify({
            ok: true,
            displays: [
              { id: "disp-0", name: "49-inch DQHD", serviceIndex: 0, builtin: false, ddcSupported: true },
              { id: "disp-1", name: "Studio Display", serviceIndex: 1, builtin: false, ddcSupported: false },
            ],
          }),
          { status: 200 }
        );
      }
      if (failControlCalls) {
        return new Response(JSON.stringify({ ok: false, error: "agent_busy" }), { status: 503 });
      }
      return new Response(JSON.stringify({ ok: true, running: true, active: true, state: "running" }), { status: 200 });
    }) as typeof fetch;

    try {
      const deps = createRemotePrimaryDeps({ getConfig: () => store.read(), fetchImpl: mockFetch });

      // 1. ddc.run(["list"]) maps /displays into { ok, count, endpoints }
      const listRes = await deps.ddc.run(["list"]);
      expect(listRes.ok).toBe(true);
      expect(listRes.count).toBe(2);
      expect(Array.isArray(listRes.endpoints)).toBe(true);

      // 2. displaysInspector forwards skipDdcProbe=0 when explicitly requested
      const displays = await deps.displaysInspector?.({ skipDdcProbe: false });
      expect(displays?.length).toBe(2);
      expect(requestedUrls.some((u) => u.endsWith("/displays?skipDdcProbe=0"))).toBe(true);

      // 3. Failed kvm.start / audio.start MUST NOT poison manualOverride
      const cfg = store.read();
      const kvmFail = await deps.kvm.start(cfg.split, { manual: true });
      expect(kvmFail.ok).toBe(false);
      expect(deps.kvm.getManualOverride()).toBeNull();

      const audioFail = await deps.audio.start(cfg.audio, { manual: true });
      expect(audioFail.ok).toBe(false);
      expect(deps.audio.getManualOverride()).toBeNull();

      // Succeeding kvm.start / audio.stop updates manualOverride cleanly
      failControlCalls = false;
      const kvmOk = await deps.kvm.start(cfg.split, { manual: true });
      expect(kvmOk.ok).toBe(true);
      expect(deps.kvm.getManualOverride()).toBe("on");

      const audioOk = await deps.audio.stop(cfg.audio, { manual: true });
      expect(audioOk.ok).toBe(true);
      expect(deps.audio.getManualOverride()).toBe("off");

      // 4. Loopback & blocked admin ports are rejected on primary relay health probe
      const loopbackHealth = await probePrimaryRelayHealth(
        { enabled: true, url: "http://127.0.0.1:3850", token: "tok" },
        mockFetch
      );
      expect(loopbackHealth.configured).toBe(false);
      const blockedPortHealth = await probePrimaryRelayHealth(
        { enabled: true, url: "http://192.168.8.20:3190", token: "tok" },
        mockFetch
      );
      expect(blockedPortHealth.configured).toBe(false);
    } finally {
      rmSync(cfgPath, { force: true });
    }
  });
});
