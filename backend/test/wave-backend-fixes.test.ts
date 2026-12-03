import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { createAuthManager } from "../src/auth";
import { createConfigStore, readDefaultConfig } from "../src/config";
import type { ConnectedDisplay, DdcRunner, DisplaySummary } from "../src/ddc";
import { SystemLogger } from "../src/logger";
import type { PlatformAdapter } from "../src/platform";
import { computeStateFingerprint } from "../src/server/state-broadcaster";
import { createSecurityPolicyHelpers } from "../src/server/security-policy";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("Wave 1-4 Backend API, Auth, Config, Mode & Telemetry Fixes", () => {
  test("C1 + M7: isHttpsRequest accepts wss:// and X-Forwarded-Proto:wss; isAllowedOrigin accepts IPv6 [::1]", () => {
    const dir = makeTempDir("panedeck-c1-m7-");
    try {
      const auth = createAuthManager({
        configDir: dir,
        stateDir: dir,
        trustedProxies: ["127.0.0.1", "docker"],
      });
      try {
        expect(auth.isHttpsRequest(new Request("wss://rig.aklkbqx.com/api/ws"), "10.0.0.5")).toBe(true);
        expect(
          auth.isHttpsRequest(
            new Request("http://rig.aklkbqx.com/api/ws", { headers: { "X-Forwarded-Proto": "wss" } }),
            "172.18.0.2"
          )
        ).toBe(true);
        expect(
          auth.isHttpsRequest(
            new Request("http://rig.aklkbqx.com/api/ws", { headers: { "X-Forwarded-Proto": "wss" } }),
            "203.0.113.9"
          )
        ).toBe(false);

        const store = createConfigStore(join(dir, "config.json"));
        store.patch({ securityTier: "tunnel", publicHost: "https://rig.aklkbqx.com" });
        const sec = createSecurityPolicyHelpers({ auth, store, port: 3190, runtimeMode: "hub" });
        expect(sec.isAllowedOrigin("http://[::1]:3190", "[::1]:3190")).toBe(true);
        store.patch({ securityTier: "lan" });
        expect(sec.isAllowedOrigin("http://[::1]:3190", "[::1]:3190")).toBe(true);
      } finally {
        auth.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("H5 + H10 + M8: preserves custom service labels, clears host USB fields, preserves custom scenes, and ignores non-JSON I/O errors", () => {
    const dir = makeTempDir("panedeck-cfg-wave-");
    const cfgPath = join(dir, "config.json");
    try {
      const store = createConfigStore(cfgPath);
      const patched = store.patch({
        split: { launchAgentLabel: "org.custom.deskflow" } as never,
        audio: {
          serverLabel: "org.displaycontrol.aooserver",
          receiverLabel: "org.sonobus.receiver",
          windowsTaskName: "Custom-Audio-Task",
        } as never,
        scenes: [
          ...readDefaultConfig().scenes,
          { id: "gaming-4k", label: "Gaming 4K", kind: "multi-display" },
        ],
        modes: {
          mac: { ...readDefaultConfig().modes.mac, usbBounceInputVcp: 16, usbVcp: "0xE7", usbValue: 1 },
          windows: readDefaultConfig().modes.windows,
        },
      });
      expect(patched.split.launchAgentLabel).toBe("org.custom.deskflow");
      expect(patched.audio.serverLabel).toBe("org.displaycontrol.aooserver");
      expect(patched.audio.receiverLabel).toBe("org.sonobus.receiver");
      expect(patched.audio.windowsTaskName).toBe("Custom-Audio-Task");

      // Reload from disk via fresh store -> labels must NOT be clobbered
      const freshStore = createConfigStore(cfgPath);
      const reloaded = freshStore.read();
      expect(reloaded.split.launchAgentLabel).toBe("org.custom.deskflow");
      expect(reloaded.audio.serverLabel).toBe("org.displaycontrol.aooserver");
      expect(reloaded.audio.receiverLabel).toBe("org.sonobus.receiver");
      expect(reloaded.audio.windowsTaskName).toBe("Custom-Audio-Task");

      // Reject shell-injection service labels (fallback preserved)
      const safe = freshStore.patch({
        audio: { serverLabel: "bad; rm -rf /", receiverLabel: "../etc/passwd" } as never,
      });
      expect(safe.audio.serverLabel).toBe("org.displaycontrol.aooserver");
      expect(safe.audio.receiverLabel).toBe("org.sonobus.receiver");

      // Partial modes/split patch must preserve custom v2 scenes[]
      const afterSplit = freshStore.patch({ split: { layout: "mac-right" } as never });
      expect(afterSplit.scenes.some((s) => s.id === "gaming-4k")).toBe(true);

      // Clearing USB fields on HostNode must clear modes.mac.* instead of retaining stale values
      const primaryHost = afterSplit.hosts.find((h) => h.id === "primary")!;
      const clearedHosts = afterSplit.hosts.map((h) =>
        h.id === "primary"
          ? { id: primaryHost.id, label: primaryHost.label, os: primaryHost.os, role: primaryHost.role, inputVcp: primaryHost.inputVcp }
          : h
      );
      const afterClear = freshStore.patch({ hosts: clearedHosts });
      expect(afterClear.modes.mac.usbBounceInputVcp).toBeNull();
      expect(afterClear.modes.mac.usbVcp).toBe("");
      expect(afterClear.modes.mac.usbValue).toBeNull();

      // M8: non-JSON read error must NOT overwrite healthy config.json when cached or uncached
      const originalRaw = readFileSync(cfgPath, "utf8");
      if (process.getuid?.() !== 0) {
        chmodSync(cfgPath, 0o000);
        try {
          const uncachedStore = createConfigStore(cfgPath);
          expect(() => uncachedStore.read()).toThrow();
        } finally {
          chmodSync(cfgPath, 0o600);
        }
        expect(readFileSync(cfgPath, "utf8")).toBe(originalRaw);
      }

      // Corrupt JSON STILL recovers cleanly
      writeFileSync(cfgPath, "{not-valid-json", "utf8");
      const recovered = createConfigStore(cfgPath).read();
      expect(recovered.schemaVersion).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("H8: PUT /api/config requires Step-Up when clearing relay tokens and avoids false Step-Up on partial authAccess", async () => {
    const dir = makeTempDir("panedeck-h8-stepup-");
    const cfgPath = join(dir, "config.json");
    try {
      const store = createConfigStore(cfgPath);
      store.patch({
        peerRelay: { enabled: true, windowsUrl: "http://192.168.8.200:3850", token: "secret-peer-tok" },
        primaryRelay: { enabled: true, url: "http://192.168.8.20:3850", token: "secret-primary-tok" },
        authAccess: { autoUnlockLocalhost: false, autoUnlockLan: false },
      });
      const auth = createAuthManager({ configDir: dir, stateDir: dir, enabled: true });
      try {
        const app = createApp({
          port: 3190,
          configPath: cfgPath,
          auth,
          logger: new SystemLogger({ filePath: "" }),
          getPeerIp: () => "192.168.8.50",
        });
        // Issue non-stepped-up session
        const issued = auth.issueSession({
          authMethod: "lan",
          clientIp: "192.168.8.50",
          userAgent: "Test",
          secure: false,
          grantInitialStepUp: false,
        });
        const cookieHdr = issued.setCookies.map((c) => c.split(";")[0]).join("; ");
        const headers = {
          Cookie: cookieHdr,
          "X-PaneDeck-CSRF": issued.csrfToken,
          Origin: "http://127.0.0.1:3190",
          "Content-Type": "application/json",
        };

        // Clearing primaryRelay.token via "" must require Step-Up (403)
        const wipePrimary = await app.handle(
          new Request("http://127.0.0.1:3190/api/config", {
            method: "PUT",
            headers,
            body: JSON.stringify({ primaryRelay: { token: "" } }),
          })
        );
        expect(wipePrimary.status).toBe(403);
        expect(store.read().primaryRelay?.token).toBe("secret-primary-tok");

        // Clearing peerRelay.token via "" must require Step-Up (403)
        const wipePeer = await app.handle(
          new Request("http://127.0.0.1:3190/api/config", {
            method: "PUT",
            headers,
            body: JSON.stringify({ peerRelay: { token: "" } }),
          })
        );
        expect(wipePeer.status).toBe(403);
        expect(store.read().peerRelay.token).toBe("secret-peer-tok");

        // Partial unchanged authAccess must NOT false-trigger Step-Up
        const noopAuthAccess = await app.handle(
          new Request("http://127.0.0.1:3190/api/config", {
            method: "PUT",
            headers,
            body: JSON.stringify({ authAccess: { autoUnlockLocalhost: false } }),
          })
        );
        expect(noopAuthAccess.status).toBe(200);
      } finally {
        auth.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("C3: superseded Phase 2 clears activeSyncState when superseding Phase 1 fails", async () => {
    const dir = makeTempDir("panedeck-c3-sync-");
    const cfgPath = join(dir, "config.json");
    let failDdc = false;
    let enteredPhase2!: () => void;
    const phase2Started = new Promise<void>((r) => {
      enteredPhase2 = r;
    });
    let releaseSlowUsb!: () => void;
    const slowUsb = new Promise<void>((r) => {
      releaseSlowUsb = r;
    });
    let usbCalls = 0;

    try {
      const app = createApp({
        port: 3190,
        configPath: cfgPath,
        authDisabled: true,
        logger: new SystemLogger({ filePath: "" }),
        sleepMs: async () => undefined,
        ddc: {
          async run(args) {
            if (failDdc && args[0] === "set") return { ok: false, error: "ddc_timeout" };
            if (args[0] === "set") return { ok: true, code: args[1], written: Number(args[2]) };
            if (args[0] === "get") return { ok: true, current: 0, max: 512 };
            return { ok: true, values: { "0x60": { current: 15, max: 255 } } };
          },
        },
        usbInspector: async () => {
          usbCalls += 1;
          if (usbCalls === 1) {
            enteredPhase2();
            await slowUsb;
          }
          return { hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] };
        },
        displayInspector: async () => ({
          name: "PHL 499P9",
          resolution: "5120 × 1440",
          refreshHz: 60,
          asleep: false,
          pixelWidth: 5120,
          pixelHeight: 1440,
          physicalCount: 1,
          mirrored: false,
          ghostExtendedRisk: false,
          pbpDetected: false,
        }),
      });

      // Mode A (windows) succeeds Phase 1 and enters background Phase 2 (held on slowUsb)
      const resA = await app.handle(new Request("http://127.0.0.1:3190/api/mode/windows", { method: "POST" }));
      expect(resA.status).toBe(200);
      await phase2Started;

      const stMid = (await (await app.handle(new Request("http://127.0.0.1:3190/api/state"))).json()) as {
        syncState: { active: boolean };
      };
      expect(stMid.syncState.active).toBe(true);

      // Mode B (mac) supersedes A and FAILS in Phase 1
      failDdc = true;
      const resB = await app.handle(new Request("http://127.0.0.1:3190/api/mode/mac", { method: "POST" }));
      expect(resB.status).toBe(502);
      releaseSlowUsb();
      await Promise.resolve();

      // activeSyncState MUST be cleared (active: false), never permanently stuck!
      const stAfter = (await (await app.handle(new Request("http://127.0.0.1:3190/api/state"))).json()) as {
        syncState: { active: boolean };
      };
      expect(stAfter.syncState.active).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("H6 + H7 + M4 + M5 + M6: displaysInspector forwards skipDdcProbe, usb/platform delegate, syncAllDisplays skips primary, usb-route reports return failure, reset uses edidProductCode", async () => {
    const dir = makeTempDir("panedeck-h6-m6-");
    const cfgPath = join(dir, "config.json");
    const observedSkipFlags: Array<boolean | undefined> = [];
    const ddcCalls: string[][] = [];
    let failReturnInput = false;
    let usbCheckCount = 0;
    let holdWakeCalls = 0;

    const mockDisplays: ConnectedDisplay[] = [
      {
        id: "ext-0",
        index: 0,
        serviceIndex: 0,
        name: "External Display",
        edidPnp: "PHL",
        modelHex: "0xC16F",
        pixelWidth: 5120,
        pixelHeight: 1440,
        refreshHz: 60,
        aspectRatio: "32:9",
        builtin: false,
        isMain: true,
        asleep: false,
        mirrored: false,
        ddcSupported: false,
        transport: "none",
      },
      {
        id: "builtin-0",
        index: 1,
        serviceIndex: null,
        name: "Built-in",
        pixelWidth: 1512,
        pixelHeight: 982,
        refreshHz: 60,
        aspectRatio: "16:10",
        builtin: true,
        isMain: false,
        asleep: false,
        mirrored: false,
        ddcSupported: false,
        transport: "software-gamma",
      },
    ];

    const fakePlatform = {
      platform: "linux",
      displayName: "Linux",
      resolveRemotePlatform: async () => ({
        platform: "macos",
        kvmBinaries: { deskflow: true, inputLeap: false },
      }),
      detectKvmBinary: () => null,
      inspectUsbHub: async () => {
        throw new Error("should_not_call_local_platform_usb_hub_in_hub_mode");
      },
      inspectUsbDevices: async () => [],
      inspectAudioDevices: async () => ({ defaultOutput: "Scarlett", outputs: ["Scarlett"], inputs: [] }),
      setDefaultAudioOutput: async (d: string) => ({ ok: true, selected: d }),
      holdDisplayWake: () => () => undefined,
      detectAudioLoopback: async () => false,
    } as unknown as PlatformAdapter;

    const mockDdc: DdcRunner = {
      async run(args) {
        ddcCalls.push(args);
        if (args[0] === "set" && args[1]?.toLowerCase() === "0x60") {
          if (failReturnInput && args[2] === "15") return { ok: false, error: "return_ddc_failed" };
          return { ok: true, code: args[1], written: Number(args[2]) };
        }
        if (args[0] === "set") return { ok: true, code: args[1], written: Number(args[2]) };
        if (args[0] === "gamma-set") return { ok: true };
        return { ok: true, values: { "0x60": { current: 15, max: 255 } } };
      },
    };

    try {
      const store = createConfigStore(cfgPath);
      store.patch({
        modes: {
          mac: { ...readDefaultConfig().modes.mac, inputVcp: 15, usbBounceInputVcp: 16 },
          windows: readDefaultConfig().modes.windows,
        },
      });
      const app = createApp({
        port: 3190,
        configPath: cfgPath,
        authDisabled: true,
        runtimeMode: "hub",
        platformAdapter: fakePlatform,
        ddc: mockDdc,
        logger: new SystemLogger({ filePath: "" }),
        sleepMs: async () => undefined,
        holdDisplayWake: () => {
          holdWakeCalls += 1;
          return () => undefined;
        },
        displaysInspector: async (probeOpts) => {
          observedSkipFlags.push(probeOpts?.skipDdcProbe);
          return mockDisplays;
        },
        displayInspector: async (): Promise<DisplaySummary> => ({
          name: "External Display",
          edidPnp: "PHL",
          edidProductCode: "0xC16F",
          resolution: "5120 × 1440",
          refreshHz: 60,
          asleep: false,
          pixelWidth: 5120,
          pixelHeight: 1440,
          physicalCount: 1,
          mirrored: false,
          ghostExtendedRisk: false,
          pbpDetected: false,
        }),
        usbInspector: async () => {
          usbCheckCount += 1;
          return { hubAttachedToMac: true, webcamDetected: true, monitorLanDetected: true, peripherals: ["045e:0800"] };
        },
      });

      // H7: /api/state?full=1 passes skipDdcProbe: false to displaysInspector
      await app.handle(new Request("http://127.0.0.1:3190/api/state?full=1"));
      expect(observedSkipFlags).toContain(false);

      // H6: /api/platform uses resolveRemotePlatform and /api/usb/learn uses ctx.checkUsb()
      const platRes = await app.handle(new Request("http://127.0.0.1:3190/api/platform"));
      const platBody = (await platRes.json()) as { platform: string; kvmProviders: { deskflow: boolean } };
      expect(platBody.platform).toBe("macos");
      expect(platBody.kvmProviders.deskflow).toBe(true);

      const beforeUsb = usbCheckCount;
      const learnRes = await app.handle(
        new Request("http://127.0.0.1:3190/api/usb/learn", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ vidPid: "045e:0800", label: "Monitor Hub" }),
        })
      );
      expect(learnRes.status).toBe(200);
      expect(usbCheckCount).toBeGreaterThan(beforeUsb);

      // M4: syncAllDisplays must NOT double-dim primary external display (ext-0) via gamma-set
      ddcCalls.length = 0;
      const vcpRes = await app.handle(
        new Request("http://127.0.0.1:3190/api/vcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: "0x10", value: 70, syncAllDisplays: true }),
        })
      );
      expect(vcpRes.status).toBe(200);
      expect(ddcCalls.some((a) => a[0] === "gamma-set" && a.includes("ext-0"))).toBe(false);
      expect(ddcCalls.some((a) => a[0] === "gamma-set" && a.includes("builtin-0"))).toBe(true);

      // M4 on /api/display/reset-picture
      ddcCalls.length = 0;
      const picResetRes = await app.handle(
        new Request("http://127.0.0.1:3190/api/display/reset-picture", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ syncAllDisplays: true }),
        })
      );
      expect(picResetRes.status).toBe(200);
      expect(ddcCalls.some((a) => a[0] === "gamma-set" && a.includes("ext-0"))).toBe(false);
      expect(ddcCalls.some((a) => a[0] === "gamma-set" && a.includes("builtin-0"))).toBe(true);

      // M5: /api/usb-route acquires holdWake and reports 502 when return-to-input 0x60 fails
      failReturnInput = true;
      const usbRouteRes = await app.handle(
        new Request("http://127.0.0.1:3190/api/usb-route", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ target: "mac", returnToInput: 15 }),
        })
      );
      expect(usbRouteRes.status).toBe(502);
      const usbRouteBody = (await usbRouteRes.json()) as { ok: boolean; error?: string };
      expect(usbRouteBody.ok).toBe(false);
      expect(usbRouteBody.error).toBe("return_ddc_failed");
      expect(holdWakeCalls).toBeGreaterThan(0);

      // M6: /api/config/reset matches Philips 499P9H via edidProductCode 0x0929 even with generic display name
      const cfgResetRes = await app.handle(
        new Request("http://127.0.0.1:3190/api/config/reset", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scope: "display" }),
        })
      );
      expect(cfgResetRes.status).toBe(200);
      const cfgResetBody = (await cfgResetRes.json()) as { ok: boolean; profileId: string };
      expect(cfgResetBody.profileId).toBe("philips-499p9h");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("M3 + H9 + C4: computeStateFingerprint reflects config/primaryHealth/usb/audio; split mode wakes & avoids dead peer spam; WS guard is idempotent", async () => {
    // M3: fingerprint detects non-secret config, primaryHealth, usb LAN/webcam, audio.installed & strips raw secrets
    const baseState = {
      activeMode: "mac",
      primaryHealth: { configured: true, reachable: true },
      usbHub: { hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] },
      audio: { active: false, state: "stopped", installed: false, macDefaultOutput: "Built-in" },
      config: {
        monitorName: "Display A",
        profileId: "generic-mccs",
        split: { layout: "mac-left" },
        peerRelay: { enabled: true, windowsUrl: "http://192.168.8.200:3850", token: "raw-secret-1" },
      },
    };
    const fp1 = computeStateFingerprint(baseState);
    expect(fp1).not.toContain("raw-secret-1");
    expect(computeStateFingerprint({ ...baseState, config: { ...baseState.config, monitorName: "Display B" } })).not.toBe(fp1);
    expect(computeStateFingerprint({ ...baseState, primaryHealth: { configured: true, reachable: false } })).not.toBe(fp1);
    expect(computeStateFingerprint({ ...baseState, usbHub: { ...baseState.usbHub, monitorLanDetected: true } })).not.toBe(fp1);
    expect(computeStateFingerprint({ ...baseState, audio: { ...baseState.audio, installed: true } })).not.toBe(fp1);

    // H9: Split mode with offline Peer + asleep primary wakes primary & syncs physical layout without self-blocking
    const dir = makeTempDir("panedeck-h9-split-");
    const cfgPath = join(dir, "config.json");
    let peerCalls = 0;
    let wokePrimary = false;
    let displayAwake = false;
    let pbpOn = false;
    try {
      const store = createConfigStore(cfgPath);
      store.patch({
        peerRelay: { enabled: true, windowsUrl: "http://192.168.8.200:3850", token: "tok-12345678901234567890" },
        split: { ...readDefaultConfig().split, layout: "mac-left" },
      });
      const app = createApp({
        port: 3190,
        configPath: cfgPath,
        authDisabled: true,
        logger: new SystemLogger({ filePath: "" }),
        sleepMs: async () => undefined,
        fetchImpl: (async () => {
          peerCalls += 1;
          throw new Error("Connection refused");
        }) as unknown as typeof fetch,
        ddc: {
          async run(args) {
            if (args[0] === "wake") {
              wokePrimary = true;
              displayAwake = true;
              return { ok: true };
            }
            if (args[0] === "set" && args[1]?.toLowerCase() === "0xa5") {
              pbpOn = true;
              return { ok: true };
            }
            if (args[0] === "set") {
              displayAwake = true;
              return { ok: true };
            }
            if (args[0] === "get" && args[1]?.toLowerCase() === "0x60") {
              // Report Windows input (17) on left -> physical layout mac-right!
              return { ok: true, current: 17, max: 255 };
            }
            return { ok: true };
          },
        },
        displayInspector: async () => ({
          name: "PHL 499P9",
          resolution: pbpOn ? "2560 × 1440" : displayAwake ? "5120 × 1440" : "640 × 480",
          refreshHz: 60,
          asleep: !displayAwake,
          pixelWidth: pbpOn ? 2560 : displayAwake ? 5120 : 640,
          pixelHeight: pbpOn || displayAwake ? 1440 : 480,
          physicalCount: 1,
          mirrored: false,
          ghostExtendedRisk: false,
          pbpDetected: pbpOn,
        }),
        usbInspector: async () => ({
          hubAttachedToMac: !pbpOn,
          webcamDetected: false,
          monitorLanDetected: false,
          peripherals: [],
        }),
      });

      const res = await app.handle(new Request("http://127.0.0.1:3190/api/mode/split", { method: "POST" }));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; layout: string };
      expect(body.ok).toBe(true);
      expect(wokePrimary).toBe(true);
      expect(peerCalls).toBe(1); // backoff prevented repeated dead peer retries!
      expect(body.layout).toBe("mac-right"); // syncPhysicalSplitLayout read 0x60 without self-blocking!
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("C4 + H11: /api/ws guard does not double-consume upgrade rate limit and Bun enforces websocket maxPayloadLength", async () => {
    const dir = makeTempDir("panedeck-c4-h11-ws-");
    const cfgPath = join(dir, "config.json");
    const app = createApp({
      port: 0,
      configPath: cfgPath,
      authDisabled: true,
      logger: new SystemLogger({ filePath: "" }),
      displayInspector: async () => ({
        name: "Mock",
        resolution: "1920 × 1080",
        refreshHz: 60,
        asleep: false,
        pixelWidth: 1920,
        pixelHeight: 1080,
        physicalCount: 1,
        mirrored: false,
        ghostExtendedRisk: false,
        pbpDetected: false,
      }),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: false,
        monitorLanDetected: false,
        peripherals: [],
      }),
      ddc: { async run() { return { ok: true, values: {} }; } },
    });
    const server = app.listen(0);
    const port = server.server?.port ?? 0;
    try {
      // C4: WS_UPGRADE_RATE_LIMIT is 30/min; 16 sequential connects would 429 on #16 if beforeHandle double-counted!
      for (let i = 0; i < 16; i++) {
        await new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
          ws.onopen = () => {
            ws.close();
          };
          ws.onclose = () => resolve();
          ws.onerror = () => reject(new Error(`WS connect #${i + 1} failed`));
        });
      }

      // H11: oversized frame (> 131_072 bytes) must be rejected by Bun websocket.maxPayloadLength without replying pong
      let gotOversizedPong = false;
      const closeCode = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
        ws.onopen = () => {
          ws.send(JSON.stringify({ type: "ping", pad: "x".repeat(200_000) }));
        };
        ws.onmessage = (ev) => {
          if (typeof ev.data === "string" && ev.data.includes('"type":"pong"')) gotOversizedPong = true;
        };
        ws.onclose = (ev) => resolve(ev.code);
        ws.onerror = () => reject(new Error("unexpected error"));
      });
      expect(gotOversizedPong).toBe(false);
      expect([1006, 1009]).toContain(closeCode);
    } finally {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
