import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { createApp } from "../src/app";
import { createRealtimeHub, type WsSocketLike } from "../src/server/realtime-hub";
import { computeStateFingerprint, createStateBroadcaster } from "../src/server/state-broadcaster";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

function makeMockWs(): { socket: WsSocketLike; sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    socket: {
      send: (data: string) => sent.push(data),
      close: () => {},
    },
  };
}

describe("StateSnapshotService tiered cache & slow-poll elimination", () => {
  it("completes steady-state background ticks in <150ms via tiered TTL caches and invalidates on writes & fresh=1", async () => {
    const cfg = tempCfg();
    let ddcStatusCalls = 0;
    let usbCalls = 0;
    let displayCalls = 0;
    let peerHealthCalls = 0;
    let brightness = 70;
    let peripherals = ["USB Keyboard", "Studio DAC"];
    let pbpDetected = false;

    const app = createApp({
      authDisabled: true,
      configPath: cfg,
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      ddc: {
        run: async (args) => {
          if (args[0] === "status") {
            ddcStatusCalls++;
            await Bun.sleep(220);
            return {
              ok: true,
              responsive: true,
              values: {
                "0x10": { code: 0x10, current: brightness, max: 100, type: 0 },
                "0x60": { code: 0x60, current: 15, max: 255, type: 1 },
              },
            };
          }
          if (args[0] === "set" && args[1] === "0x10") {
            brightness = Number(args[2]);
          }
          return { ok: true };
        },
      },
      usbInspector: async () => {
        usbCalls++;
        await Bun.sleep(160);
        return {
          hubAttachedToMac: true,
          webcamDetected: false,
          monitorLanDetected: false,
          peripherals: [...peripherals],
        };
      },
      displayInspector: async () => {
        displayCalls++;
        await Bun.sleep(160);
        return makeDisplay({ pbpDetected });
      },
      displaysInspector: async () => [
        {
          id: "mock-0",
          index: 0,
          serviceIndex: 0,
          name: "PHL 499P9",
          pixelWidth: 5120,
          pixelHeight: 1440,
          refreshHz: 70,
          aspectRatio: "32:9",
          builtin: false,
          isMain: true,
          asleep: false,
          mirrored: true,
          ddcSupported: true,
          transport: "mock",
        },
      ],
      fetchImpl: (async (url: string | URL | Request) => {
        const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url);
        if (u.pathname === "/health") {
          peerHealthCalls++;
          await Bun.sleep(140);
          return new Response(JSON.stringify({ ok: true, version: "1.0.0", capabilities: ["vcp"] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }) as typeof fetch,
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.200:3850", token: "tok" },
          }),
        })
      );

      // 1. Cold poll populates all tiered caches
      const coldRes = await app.handle(new Request("http://localhost/api/state"));
      expect(coldRes.status).toBe(200);
      expect(ddcStatusCalls).toBe(1);
      expect(usbCalls).toBe(1);
      expect(displayCalls).toBe(1);
      expect(peerHealthCalls).toBe(1);

      // 2. Steady-state background tick hits tiered caches and finishes well under 150ms
      const t0 = Date.now();
      const warmRes = await app.handle(new Request("http://localhost/api/state"));
      const warmMs = Date.now() - t0;
      expect(warmRes.status).toBe(200);
      expect(warmMs).toBeLessThan(150);
      expect(ddcStatusCalls).toBe(1);
      expect(usbCalls).toBe(1);
      expect(displayCalls).toBe(1);
      expect(peerHealthCalls).toBe(1);

      // 3. Explicit ?fresh=1 bypasses caches and reflects live hardware mutations
      peripherals = ["USB Trackpad", "Studio DAC"];
      pbpDetected = true;
      const freshRes = await app.handle(new Request("http://localhost/api/state?fresh=1"));
      expect(freshRes.status).toBe(200);
      const freshJson = (await freshRes.json()) as {
        usbHub: { peripherals: string[] };
        display: { pbpDetected: boolean };
      };
      expect(freshJson.usbHub.peripherals).toEqual(["USB Trackpad", "Studio DAC"]);
      expect(freshJson.display.pbpDetected).toBe(true);
      expect(ddcStatusCalls).toBe(2);
      expect(usbCalls).toBe(2);
      expect(displayCalls).toBe(2);
      expect(peerHealthCalls).toBe(2);

      // 4. Write via POST /api/vcp invalidates DDC & probe caches so subsequent /api/state is accurate
      peripherals = ["USB Webcam"];
      const vcpRes = await app.handle(
        new Request("http://localhost/api/vcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "0x10", value: 92 }),
        })
      );
      expect(vcpRes.status).toBe(200);

      const postWriteRes = await app.handle(new Request("http://localhost/api/state"));
      expect(postWriteRes.status).toBe(200);
      const postWriteJson = (await postWriteRes.json()) as {
        ddc: { values: { "0x10": { current: number } } };
        usbHub: { peripherals: string[] };
      };
      expect(postWriteJson.ddc.values["0x10"].current).toBe(92);
      expect(postWriteJson.usbHub.peripherals).toEqual(["USB Webcam"]);
      expect(ddcStatusCalls).toBe(3);
      expect(usbCalls).toBe(3);
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("caps stalled peer health probes at ~600ms and caches unreachable peer result for 5,000ms", async () => {
    const cfg = tempCfg();
    let healthAttempts = 0;

    const app = createApp({
      authDisabled: true,
      configPath: cfg,
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      ddc: {
        run: async () => ({
          ok: true,
          responsive: true,
          values: {
            "0x10": { code: 0x10, current: 60, max: 100, type: 0 },
            "0x60": { code: 0x60, current: 15, max: 255, type: 1 },
          },
        }),
      },
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: false,
        monitorLanDetected: false,
        peripherals: [],
      }),
      fetchImpl: (async () => {
        healthAttempts++;
        // Intentionally ignore AbortSignal to verify hard 600ms race guard
        await Bun.sleep(2500);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.201:3850", token: "tok" },
          }),
        })
      );

      const t0 = Date.now();
      const firstRes = await app.handle(new Request("http://localhost/api/state"));
      const firstMs = Date.now() - t0;
      expect(firstRes.status).toBe(200);
      const firstJson = (await firstRes.json()) as {
        peerHealth: { configured: boolean; reachable: boolean; error?: string };
      };
      expect(firstJson.peerHealth.configured).toBe(true);
      expect(firstJson.peerHealth.reachable).toBe(false);
      expect(firstMs).toBeLessThan(950);
      expect(healthAttempts).toBe(1);

      // Cached unreachable peer health returns immediately without hitting the hung endpoint again
      const t1 = Date.now();
      const secondRes = await app.handle(new Request("http://localhost/api/state"));
      const secondMs = Date.now() - t1;
      expect(secondRes.status).toBe(200);
      expect(secondMs).toBeLessThan(80);
      expect(healthAttempts).toBe(1);
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("speculatively overlaps peer VCP batch with probe checks when local DDC is already silent", async () => {
    const cfg = tempCfg();
    const app = createApp({
      authDisabled: true,
      configPath: cfg,
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      ddc: {
        run: async () => ({ ok: false, error: "No responsive external DDC endpoint" }),
      },
      displayInspector: async () => {
        await Bun.sleep(100);
        return makeDisplay();
      },
      usbInspector: async () => {
        await Bun.sleep(100);
        return {
          hubAttachedToMac: true,
          webcamDetected: false,
          monitorLanDetected: false,
          peripherals: [],
        };
      },
      fetchImpl: (async (url: string | URL | Request) => {
        const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url);
        if (u.pathname === "/health") {
          await Bun.sleep(100);
          return new Response(JSON.stringify({ ok: true, version: "1.0.0" }), { status: 200 });
        }
        if (u.pathname === "/vcp/batch") {
          await Bun.sleep(100);
          return new Response(
            JSON.stringify({
              ok: true,
              values: {
                "0x60": { code: 0x60, current: 15, max: 255 },
                "0x10": { code: 0x10, current: 75, max: 100 },
              },
            }),
            { status: 200 }
          );
        }
        if (u.pathname === "/vcp") {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }) as typeof fetch,
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.202:3850", token: "tok" },
          }),
        })
      );

      // Warm local-DDC-silent learning
      await app.handle(new Request("http://localhost/api/state"));
      // Invalidate caches via VCP write so next /api/state must re-fetch peer health + USB + display + /vcp/batch
      await app.handle(
        new Request("http://localhost/api/vcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "0x10", value: 75 }),
        })
      );

      // All 100ms probes (display, usb, health, speculative /vcp/batch) overlap in parallel -> < 195ms (vs 200ms+ serial)
      const t0 = Date.now();
      const res = await app.handle(new Request("http://localhost/api/state"));
      const elapsed = Date.now() - t0;
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ddc: { via: string; values: { "0x10": { current: number } } } };
      expect(json.ddc.via).toBe("windows-relay");
      expect(json.ddc.values["0x10"].current).toBe(75);
      expect(elapsed).toBeLessThan(195);
    } finally {
      rmSync(cfg, { force: true });
    }
  });
});

describe("StateBroadcaster fingerprint completeness", () => {
  const baseSnapshot = () => ({
    activeMode: "mac",
    syncState: {
      active: false,
      syncId: 1,
      mode: "mac",
      phase: "done",
      targets: { usb: false, kvm: false, audio: false },
    },
    display: {
      name: "PHL 499P9",
      asleep: false,
      pbpDetected: false,
      pixelWidth: 5120,
      pixelHeight: 1440,
      mirrored: true,
      physicalCount: 2,
    },
    usbHub: {
      hubAttachedToMac: true,
      peripherals: ["Mechanical Keyboard", "Studio DAC"],
    },
    kvm: { serverRunning: false, windowsClientConnected: false, layout: "mac-left" },
    audio: { active: false, state: "stopped", direction: "auto", outputDevice: "Studio DAC" },
    peerHealth: { reachable: true },
    ddc: {
      ok: true,
      via: "local",
      values: {
        "0x10": { current: 70 },
        "0x60": { current: 15 },
        "0xE9": { current: 0 },
      },
    },
    config: {
      profileId: "dell-u4025qw",
      split: { layout: "mac-left", pbpOnVcp: "0xE9" },
    },
  });

  it("detects USB peripheral identity swaps of identical length, custom pbpOnVcp value, pbpDetected, mirrored, and syncState.phase", async () => {
    const base = baseSnapshot();
    const baseFp = computeStateFingerprint(base);

    // Order-insensitive for identical peripheral set
    const reordered = baseSnapshot();
    reordered.usbHub.peripherals = ["Studio DAC", "Mechanical Keyboard"];
    expect(computeStateFingerprint(reordered)).toBe(baseFp);

    // Same length (2), different peripheral identity -> MUST change fingerprint
    const swappedPeripheral = baseSnapshot();
    swappedPeripheral.usbHub.peripherals = ["Wireless Mouse", "Studio DAC"];
    expect(computeStateFingerprint(swappedPeripheral)).not.toBe(baseFp);

    // Custom config.split.pbpOnVcp ("0xE9") value changes -> MUST change fingerprint
    const customPbpChanged = baseSnapshot();
    customPbpChanged.ddc.values["0xE9"] = { current: 2 };
    expect(computeStateFingerprint(customPbpChanged)).not.toBe(baseFp);

    // display.pbpDetected toggles -> MUST change fingerprint
    const pbpToggled = baseSnapshot();
    pbpToggled.display.pbpDetected = true;
    expect(computeStateFingerprint(pbpToggled)).not.toBe(baseFp);

    // display.mirrored toggles -> MUST change fingerprint
    const mirroredToggled = baseSnapshot();
    mirroredToggled.display.mirrored = false;
    expect(computeStateFingerprint(mirroredToggled)).not.toBe(baseFp);

    // syncState.phase changes -> MUST change fingerprint
    const phaseChanged = baseSnapshot();
    phaseChanged.syncState.phase = "verifying_usb";
    expect(computeStateFingerprint(phaseChanged)).not.toBe(baseFp);

    // End-to-end broadcaster tick emits snapshot on peripheral swap & custom PBP register change
    const hub = createRealtimeHub();
    const ws = makeMockWs();
    hub.addWsClient(ws.socket, { serviceIndex: null });
    let current = baseSnapshot();
    const broadcaster = createStateBroadcaster({
      hub,
      fetchState: async () => current,
    });

    await broadcaster.tick();
    expect(ws.sent.length).toBe(1);

    // Unchanged -> suppressed
    await broadcaster.tick();
    expect(ws.sent.length).toBe(1);

    // Peripheral swap (same length!) -> emitted
    current = swappedPeripheral;
    await broadcaster.tick();
    expect(ws.sent.length).toBe(2);

    // Custom pbpOnVcp change -> emitted
    current = customPbpChanged;
    await broadcaster.tick();
    expect(ws.sent.length).toBe(3);

    broadcaster.stop();
  });
});
