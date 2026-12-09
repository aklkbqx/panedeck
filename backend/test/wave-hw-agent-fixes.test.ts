import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHardwareAgentApp } from "../src/agent";
import { createAgentInputStreamController, decodeAgentInputFrame } from "../src/agent-input";
import { handleAgentPower } from "../src/agent-power";
import type { AudioController } from "../src/audio";
import { createConfigStore, type AudioShareConfig, type MonitorConfig, type SplitModeConfig } from "../src/config";
import { inspectConnectedDisplays, sendPeerVcp, type DdcRunner } from "../src/ddc";
import type { KvmController } from "../src/kvm";
import { createLinuxPlatformAdapter } from "../src/platform/linux";
import type { PlatformAdapter } from "../src/platform/types";
import { createWindowsPlatformAdapter } from "../src/platform/windows";
import { createRemotePrimaryDeps } from "../src/remote-primary";

const TEST_TOKEN = "0123456789abcdef0123456789abcdef";

function makeDeferred<T = void>() {
  let resolve!: (val: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeBinaryMouseAbs(x: number, y: number, displayId: number): Uint8Array {
  const buf = new ArrayBuffer(11);
  const dv = new DataView(buf);
  dv.setUint8(0, 0x02);
  dv.setUint16(1, 1, true);
  dv.setUint16(3, x, true);
  dv.setUint16(5, y, true);
  dv.setUint16(7, displayId, true);
  dv.setUint16(9, 0, true);
  return new Uint8Array(buf);
}

function makeBinaryMouseBtn(btn: number, down: number, mods: number): Uint8Array {
  const buf = new ArrayBuffer(5);
  const dv = new DataView(buf);
  dv.setUint8(0, 0x10);
  dv.setUint8(1, btn);
  dv.setUint8(2, down);
  dv.setUint16(3, mods, true);
  return new Uint8Array(buf);
}

function makeBinaryMouseRel(dx: number, dy: number): Uint8Array {
  const buf = new ArrayBuffer(9);
  const dv = new DataView(buf);
  dv.setUint8(0, 0x01);
  dv.setUint16(1, 1, true);
  dv.setInt16(3, dx, true);
  dv.setInt16(5, dy, true);
  return new Uint8Array(buf);
}

function makeStubPlatform(onClose?: () => void): PlatformAdapter {
  return {
    platform: "darwin",
    displayName: "macOS",
    inspectUsbDevices: async () => [{ vidPid: "0b95:1790", name: "AX88179B", vendor: "ASIX" }],
    inspectUsbHub: async () => ({
      hubAttachedToMac: true,
      webcamDetected: true,
      monitorLanDetected: true,
      peripherals: ["AX88179B"],
    }),
    holdDisplayWake: () => () => undefined,
    inspectAudioDevices: async () => ({ defaultOutput: "Scarlett", outputs: ["Scarlett"], inputs: ["Mic"] }),
    setDefaultAudioOutput: async () => ({ ok: true, selected: "Scarlett" }),
    detectKvmBinary: (p) => (p === "deskflow" ? "/Applications/Deskflow.app/Contents/MacOS/deskflow-core" : null),
    getKvmServiceStatus: async () => ({ installed: true, running: false, manager: "launchd" }),
    startKvmService: async () => ({ ok: true }),
    stopKvmService: async () => ({ ok: true }),
    close: onClose,
  };
}

describe("Wave HW/Agent fixes (H6, H30-H37, C5, M13-M17)", () => {
  test("H33 & H34: decodeAgentInputFrame forwards displayId/mods/ping and coalesces pointer bursts", async () => {
    expect(decodeAgentInputFrame(makeBinaryMouseAbs(32000, 16000, 2))).toEqual([
      ["input", "mouse-abs", "32000", "16000", "2"],
    ]);
    expect(decodeAgentInputFrame(makeBinaryMouseBtn(1, 1, 0x08))).toEqual([
      ["input", "mouse-btn", "1", "1", "8"],
    ]);
    expect(decodeAgentInputFrame(new Uint8Array([0x30]))).toEqual([["input", "ping"]]);
    expect(decodeAgentInputFrame({ type: "ping" })).toEqual([["input", "ping"]]);
    expect(decodeAgentInputFrame({ type: "keepalive" })).toEqual([["input", "ping"]]);

    const firstGate = makeDeferred<void>();
    const calls: string[][] = [];
    const ddc: DdcRunner = {
      async run(args) {
        calls.push(args);
        if (calls.length === 1) await firstGate.promise;
        return { ok: true };
      },
    };
    const ctrl = createAgentInputStreamController(ddc);
    const wsKey = {};
    ctrl.open(wsKey, () => undefined);

    const p1 = ctrl.message(wsKey, makeBinaryMouseRel(5, -2));
    // Flood 100 mouse-rel deltas while first RPC is in-flight; all must coalesce into a single command
    const rest: Promise<void>[] = [];
    for (let i = 0; i < 100; i++) {
      rest.push(ctrl.message(wsKey, makeBinaryMouseRel(2, 1)));
    }
    firstGate.resolve();
    await Promise.all([p1, ...rest]);
    ctrl.shutdown();

    expect(calls.length).toBe(2);
    expect(calls[0]).toEqual(["input", "mouse-rel", "5", "-2"]);
    expect(calls[1]).toEqual(["input", "mouse-rel", "200", "100"]);
  });

  test("H35: macOS lock invokes native panedeck-hw lock-screen instead of pmset displaysleepnow", async () => {
    const ddcCalls: string[][] = [];
    const execCalls: string[][] = [];
    const done = makeDeferred<void>();
    const ddc: DdcRunner = {
      async run(args) {
        ddcCalls.push(args);
        done.resolve();
        return { ok: true, via: "macos-sac-lock" };
      },
    };
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const set: { status?: number | string } = {};
    const res = handleAgentPower({
      allowPower: true,
      body: { action: "lock", delaySec: 0 },
      set,
      pendingPowerTimers: timers,
      powerExec: (cmd) => {
        execCalls.push(cmd);
      },
      ddc,
      platform: "darwin",
    });
    expect(res.ok).toBe(true);
    await done.promise;
    expect(ddcCalls).toEqual([["lock-screen"]]);
    expect(execCalls).toEqual([]);
  });

  test("H36, H37, M16, H6, H31: agent platform, Linux input suppression, bare 12-hex WoL, override clear, and close()", async () => {
    let closedPlatform = false;
    let kvmCleared = false;
    let audioCleared = false;
    let watcherNoted = "";
    let kvmSynced = false;
    let audioSynced = false;

    const ddc: DdcRunner = {
      async run(args) {
        if (args[0] === "display") {
          return { ok: true, name: "PHL 499P9", pixelWidth: 5120, pixelHeight: 1440, physicalCount: 1 };
        }
        return { ok: true, args };
      },
    };
    const kvm = {
      getStatus: async () => ({ deskflowInstalled: true }) as never,
      writeConfigs: async () => ({ ok: true, settingsFile: "", layoutFile: "" }),
      start: async () => ({ ok: true, running: true }),
      stop: async () => ({ ok: true, running: false }),
      restart: async () => ({ ok: true, running: true }),
      syncWindowsOnly: async () => {
        kvmSynced = true;
        return { ok: true, synced: true, via: "windows-relay" as const };
      },
      probeWindows: async () => false,
      wakeWindows: async () => ({ ok: true, via: "wol" }),
      getManualOverride: () => null,
      clearManualOverride: () => {
        kvmCleared = true;
      },
      noteWatcherState: (st: string) => {
        watcherNoted = st;
      },
    } as unknown as KvmController;
    const audio = {
      getStatus: async () => ({ installed: true }) as never,
      start: async () => ({ ok: true, active: true, state: "waiting-windows" as const }),
      stop: async () => ({ ok: true, active: false, state: "stopped" as const }),
      syncWindowsOnly: async () => {
        audioSynced = true;
        return { ok: true, synced: true, via: "windows-relay" as const };
      },
      getManualOverride: () => null,
      clearManualOverride: () => {
        audioCleared = true;
      },
    } as unknown as AudioController;

    const linuxAgent = createHardwareAgentApp({
      token: TEST_TOKEN,
      ddc,
      kvm,
      audio,
      platform: makeStubPlatform(() => {
        closedPlatform = true;
      }),
      allowInput: true,
      allowPower: false,
      osPlatform: "linux",
      getPeerIp: () => "127.0.0.1",
    });

    const healthRes = await linuxAgent.app.handle(new Request("http://127.0.0.1/health"));
    const healthJson = (await healthRes.json()) as { capabilities: string[]; os: string };
    expect(healthJson.os).toBe("linux");
    expect(healthJson.capabilities).not.toContain("input");

    const authHeaders = { "X-Relay-Token": TEST_TOKEN, "Content-Type": "application/json" };
    const platRes = await linuxAgent.app.handle(new Request("http://127.0.0.1/platform", { headers: authHeaders }));
    expect(platRes.status).toBe(200);
    const platJson = (await platRes.json()) as { platform: string; kvmBinaries: { deskflow: boolean; inputLeap: boolean } };
    expect(platJson.platform).toBe("darwin");
    expect(platJson.kvmBinaries).toEqual({ deskflow: true, inputLeap: false });

    const wolRes = await linuxAgent.app.handle(
      new Request("http://127.0.0.1/wol", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ mac: "02BBCCDDEEFF", broadcast: "127.0.0.1" }),
      })
    );
    // Reaches handler validation (400 invalid_broadcast_ip), NOT 422 schema rejection on 12-char MAC
    expect(wolRes.status).toBe(400);
    expect(((await wolRes.json()) as { error: string }).error).toBe("invalid_broadcast_ip");

    await linuxAgent.app.handle(
      new Request("http://127.0.0.1/kvm/sync-windows", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ split: {} }),
      })
    );
    await linuxAgent.app.handle(new Request("http://127.0.0.1/kvm/clear-override", { method: "POST", headers: authHeaders }));
    await linuxAgent.app.handle(
      new Request("http://127.0.0.1/kvm/watcher-state", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ state: "pbp-active" }),
      })
    );
    await linuxAgent.app.handle(
      new Request("http://127.0.0.1/audio/sync-windows", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ cfg: {} }),
      })
    );
    await linuxAgent.app.handle(new Request("http://127.0.0.1/audio/clear-override", { method: "POST", headers: authHeaders }));

    expect(kvmSynced).toBe(true);
    expect(audioSynced).toBe(true);
    expect(kvmCleared).toBe(true);
    expect(audioCleared).toBe(true);
    expect(watcherNoted).toBe("pbp-active");

    linuxAgent.close();
    expect(closedPlatform).toBe(true);
  });

  test("H6 & H31: remote-primary proxies platformAdapter, syncWindowsOnly, clearManualOverride, and watcherState", async () => {
    const seen: Array<{ path: string; method: string }> = [];
    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      seen.push({ path: url.pathname, method: init?.method ?? "GET" });
      if (url.pathname === "/platform") {
        return new Response(JSON.stringify({ ok: true, platform: "darwin", kvmBinaries: { deskflow: true, inputLeap: false } }));
      }
      if (url.pathname === "/usb/devices") {
        return new Response(JSON.stringify({ ok: true, devices: [{ vidPid: "0b95:1790", name: "AX88179B" }] }));
      }
      if (url.pathname === "/kvm/sync-windows" || url.pathname === "/audio/sync-windows") {
        return new Response(JSON.stringify({ ok: true, synced: true, via: "windows-relay" }));
      }
      return new Response(JSON.stringify({ ok: true }));
    }) as typeof fetch;

    const tmp = mkdtempSync(join(tmpdir(), "panedeck-rp-"));
    try {
      const store = createConfigStore(join(tmp, "config.json"));
      const base = store.read();
      const cfg: MonitorConfig = {
        ...base,
        primaryRelay: { enabled: true, url: "http://192.168.8.20:3850", token: TEST_TOKEN },
      };
      const deps = createRemotePrimaryDeps({ getConfig: () => cfg, fetchImpl: fetchMock });

      const rp = await deps.platformAdapter.resolveRemotePlatform?.();
      expect(rp).toEqual({ platform: "darwin", kvmBinaries: { deskflow: true, inputLeap: false } });
      const usbDevs = await deps.platformAdapter.inspectUsbDevices();
      expect(usbDevs).toEqual([{ vidPid: "0b95:1790", name: "AX88179B" }]);

      const kvmSync = await deps.kvm.syncWindowsOnly({} as SplitModeConfig);
      expect(kvmSync.ok && kvmSync.synced).toBe(true);
      const audioSync = await deps.audio.syncWindowsOnly({} as AudioShareConfig);
      expect(audioSync.ok && audioSync.synced).toBe(true);

      deps.kvm.clearManualOverride();
      deps.audio.clearManualOverride();
      deps.kvm.noteWatcherState("watching");
      await Promise.resolve();

      expect(seen.some((s) => s.path === "/kvm/clear-override")).toBe(true);
      expect(seen.some((s) => s.path === "/audio/clear-override")).toBe(true);
      expect(seen.some((s) => s.path === "/kvm/watcher-state")).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("M13 & M14: sendPeerVcp sends bypassQuiet + serviceIndex; cold skipDdcProbe keeps ddcSupported null", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const peerFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true }));
    }) as typeof fetch;

    const res = await sendPeerVcp(
      { enabled: true, windowsUrl: "http://192.168.8.200:3850", token: TEST_TOKEN },
      "0x60",
      15,
      peerFetch,
      { serviceIndex: 2 }
    );
    expect(res.ok).toBe(true);
    expect(sentBodies[0]).toEqual({ code: "0x60", value: 15, bypassQuiet: true, serviceIndex: 2 });

    const coldRunner: DdcRunner = {
      async run() {
        return {
          ok: true,
          displays: [
            {
              id: "cold-ext-999",
              index: 0,
              serviceIndex: 0,
              name: "PHL 499P9",
              builtin: false,
              ddcProbed: false,
              ddcSupported: null,
              transport: "ddc-unprobed",
            },
            {
              id: "cold-builtin-999",
              index: 1,
              serviceIndex: null,
              name: "Built-in Display",
              builtin: true,
              ddcProbed: false,
              ddcSupported: null,
              transport: "software-gamma",
            },
          ],
        };
      },
    };
    const displays = await inspectConnectedDisplays(coldRunner, { skipDdcProbe: true });
    expect(displays[0]?.ddcSupported).toBeNull();
    expect(displays[1]?.ddcSupported).toBe(false);
  });

  test("M17: Philips 499P9H includes 0x092A; Windows detects ASIX/RTL815x; Linux ignores Realtek audio false-positive", async () => {
    const yaml = readFileSync(join(import.meta.dir, "../../profiles/philips/499p9h.yaml"), "utf8");
    expect(yaml).toContain("0x092A");

    const winAdapter = createWindowsPlatformAdapter({
      exec: async () => ({
        code: 0,
        stdout: JSON.stringify([
          { FriendlyName: "ASIX AX88179B USB 3.2 Gen1 to Gigabit Ethernet Adapter", InstanceId: "USB\\VID_0B95&PID_1790\\1" },
        ]),
        stderr: "",
      }),
    });
    const winHub = await winAdapter.inspectUsbHub();
    expect(winHub.monitorLanDetected).toBe(true);

    const sysTmp = mkdtempSync(join(tmpdir(), "panedeck-sysusb-"));
    try {
      const audioDir = join(sysTmp, "1-1");
      mkdirSync(audioDir);
      writeFileSync(join(audioDir, "idVendor"), "0bda\n");
      writeFileSync(join(audioDir, "idProduct"), "49fa\n");
      writeFileSync(join(audioDir, "product"), "Realtek USB2.0 Audio\n");
      const linuxNoLan = createLinuxPlatformAdapter({ sysUsbRoot: sysTmp });
      expect((await linuxNoLan.inspectUsbHub()).monitorLanDetected).toBe(false);

      const lanDir = join(sysTmp, "1-2");
      mkdirSync(lanDir);
      writeFileSync(join(lanDir, "idVendor"), "0b95\n");
      writeFileSync(join(lanDir, "idProduct"), "1790\n");
      writeFileSync(join(lanDir, "product"), "AX88179B\n");
      expect((await linuxNoLan.inspectUsbHub()).monitorLanDetected).toBe(true);
    } finally {
      rmSync(sysTmp, { recursive: true, force: true });
    }
  });

  test("agent-input only arms deadman release-all while keys or mouse buttons are held", async () => {
    const calls: string[][] = [];
    let releaseWaiter: (() => void) | null = null;
    const ctrl = createAgentInputStreamController(
      {
        async run(args) {
          calls.push(args);
          if (args[1] === "release-all") {
            releaseWaiter?.();
            releaseWaiter = null;
          }
          return { ok: true };
        },
      } as DdcRunner,
      { deadmanMs: 40 }
    );
    const wsKey = {};
    ctrl.open(wsKey, () => undefined);

    try {
      // Idle pointer/wheel/ping without held keys or buttons must NOT trigger release-all after deadman window
      await ctrl.message(wsKey, makeBinaryMouseRel(6, -3));
      await ctrl.message(wsKey, { type: "wheel", dx: 0, dy: -2 });
      await ctrl.message(wsKey, { type: "ping" });
      await Bun.sleep(85);
      expect(calls.some((c) => c[1] === "release-all")).toBe(false);

      // Held key must trigger release-all if keyup is missing
      const gotRelease = new Promise<void>((resolve) => {
        releaseWaiter = resolve;
      });
      await ctrl.message(wsKey, { type: "key", hid: 4, mods: 0, down: true });
      await gotRelease;
      expect(calls.filter((c) => c[1] === "release-all").length).toBe(1);

      // Press and release cleanly must clear deadman and NOT emit a spurious release-all
      calls.length = 0;
      await ctrl.message(wsKey, { type: "key", hid: 4, mods: 0, down: true });
      await ctrl.message(wsKey, { type: "key", hid: 4, mods: 0, down: false });
      await Bun.sleep(85);
      expect(calls.some((c) => c[1] === "release-all")).toBe(false);
    } finally {
      ctrl.shutdown();
    }
  });
});
