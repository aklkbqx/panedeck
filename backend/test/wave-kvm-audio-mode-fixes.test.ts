import { describe, expect, it } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { createAudioController, type AudioController } from "../src/audio";
import { execQuiet, runWindowsAudioControl } from "../src/audio-helpers";
import { createConfigStore, defaultAudioConfig, defaultSplitConfig, readDefaultConfig } from "../src/config";
import type { ConnectedDisplay, DdcRunner } from "../src/ddc";
import { createKvmController, renderDeskflowLayout, renderDeskflowSettings, renderInputLeapLayout } from "../src/kvm";
import { SystemLogger } from "../src/logger";
import { createPbpWatcher } from "../src/pbp-watcher";
import type { PlatformAdapter } from "../src/platform";
import type { MonitorProfile } from "../src/profiles";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

function makeTempDir(prefix: string): string {
  return join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
}

describe("Wave 1 KVM, Audio, PbpWatcher, Mode & Control/Reset Fixes", () => {
  it("[KVM-01, KVM-08, KVM-12] enforces defense-in-depth sanitization, times out FD-holder child pipes cleanly, and serializes controller actions", async () => {
    // 1. Single-line screen name validation in kvm-config renderers rejects INI/SGC injection
    const maliciousSplit = {
      ...defaultSplitConfig(),
      macScreenName: "mac\nsection: options\nevil=1",
      windowsScreenName: "win; calc.exe",
      deskflowPort: 24800,
    };
    const layout = renderDeskflowLayout(maliciousSplit);
    const settings = renderDeskflowSettings(maliciousSplit);
    const leap = renderInputLeapLayout(maliciousSplit);
    expect(layout).not.toContain("evil=1");
    expect(layout).toContain("primary-host:");
    expect(layout).toContain("peer-host:");
    expect(settings).not.toContain("evil=1");
    expect(settings).toContain("computerName=primary-host");
    expect(leap).not.toContain("calc.exe");

    // 2. runWindowsAudioControl sanitizes windowsToolsDir against SSH command injection
    const audioSshCmds: string[][] = [];
    await runWindowsAudioControl({
      exec: async (cmd) => {
        audioSshCmds.push(cmd);
        return { code: 0, stdout: "", stderr: "" };
      },
      fetchImpl: fetch,
      cfg: {
        ...defaultAudioConfig(),
        windowsToolsDir: "C:\\Tools\\panedeck; calc.exe",
        outputDevice: "Studio USB DAC",
      },
      action: "start",
      direction: "win-to-mac",
    });
    const remoteCmd = audioSshCmds[0]?.at(-1) ?? "";
    expect(remoteCmd).not.toContain("calc.exe");
    expect(remoteCmd).toContain("C:\\Tools\\panedeck\\audio-control.ps1");
    expect(remoteCmd).toContain("-TargetDevice 'Studio USB DAC'");

    // 3. execQuiet / execPlatformQuiet returns 124 promptly when a descendant holds stdout open
    const t0 = Date.now();
    const timed = await execQuiet(["/bin/sh", "-c", "sleep 5 & echo started; exit 0"], 150);
    expect(timed.code).toBe(124);
    expect(timed.stderr).toBe("exec_timeout");
    expect(Date.now() - t0).toBeLessThan(1500);

    // 4. Per-controller serialization queues prevent concurrent start/stop interleaving
    const kvmDir = makeTempDir("panedeck-kvm-serial");
    mkdirSync(kvmDir, { recursive: true });
    let activeKvmOps = 0;
    let maxConcurrentKvmOps = 0;
    let kvmRunning = false;
    const kvm = createKvmController({
      paths: {
        dir: kvmDir,
        settingsFile: join(kvmDir, "Deskflow.conf"),
        layoutFile: join(kvmDir, "deskflow-server.conf"),
        plistPath: join(kvmDir, "org.deskflow.server.plist"),
      },
      exists: () => true,
      probeHost: async () => false,
      sleepMs: async () => {},
      exec: async (cmd) => {
        if (cmd[0] === "launchctl" && cmd[1] === "kickstart") {
          activeKvmOps++;
          maxConcurrentKvmOps = Math.max(maxConcurrentKvmOps, activeKvmOps);
          await Bun.sleep(25);
          kvmRunning = true;
          activeKvmOps--;
        }
        if (cmd[0] === "launchctl" && cmd[1] === "kill") {
          activeKvmOps++;
          maxConcurrentKvmOps = Math.max(maxConcurrentKvmOps, activeKvmOps);
          await Bun.sleep(25);
          kvmRunning = false;
          activeKvmOps--;
        }
        if (cmd[0] === "launchctl" && cmd[1] === "print") {
          return { code: kvmRunning ? 0 : 1, stdout: kvmRunning ? "state = running" : "", stderr: "" };
        }
        if (cmd[0] === "netstat" && cmd[3] === "tcp") {
          return { code: 0, stdout: kvmRunning ? "tcp4 0 0 *.24800 *.* LISTEN" : "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    try {
      await Promise.all([
        kvm.start(defaultSplitConfig(), { manual: true }),
        kvm.stop(defaultSplitConfig(), { manual: true }),
      ]);
      expect(maxConcurrentKvmOps).toBe(1);
    } finally {
      rmSync(kvmDir, { recursive: true, force: true });
    }
  });

  it("[KVM-02, KVM-05, KVM-12, KVM-14] gates PbpWatcher by module/provider, deduplicates watcherState, requires 2 fullscreen samples, and safely handles sleep-detach & transient USB errors", async () => {
    // 1. Module/provider gating: hardware-usb & native-os must never start/stop Deskflow or SonoBus
    const gatedKvm = makeMockKvm(true);
    const gatedAudio = makeMockAudio(true);
    const notedStates: Array<{ state: string; event?: string }> = [];
    const origNote = gatedKvm.controller.noteWatcherState.bind(gatedKvm.controller);
    gatedKvm.controller.noteWatcherState = (state, event) => {
      notedStates.push({ state, event });
      origNote(state, event);
    };
    const gatedCfg = readDefaultConfig();
    gatedCfg.modules.kvmProvider = "hardware-usb";
    gatedCfg.modules.audioProvider = "native-os";

    let disp = makeDisplay({ pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true });
    const gatedWatcher = createPbpWatcher({
      getSplitConfig: () => ({ ...gatedCfg.split, autoWatchPbp: true, autoManageDeskflow: true }),
      getAudioConfig: () => ({ ...gatedCfg.audio, autoManageWithMode: true }),
      getModulesConfig: () => gatedCfg.modules,
      inspectDisplay: async () => disp,
      kvm: gatedKvm.controller,
      audio: gatedAudio.controller,
    });
    await gatedWatcher.tick();
    await gatedWatcher.tick();
    await gatedWatcher.tick();
    expect(gatedKvm.events).toEqual([]);
    expect(gatedAudio.events).toEqual([]);
    // Unchanged pbp-active state must only be noted once (no 5s spam)
    expect(notedStates.filter((n) => n.state === "pbp-active").length).toBe(1);

    // 2. input-leap provider is forwarded to kvm.* calls + 2-sample fullscreen debounce using getProfile
    const providerCalls: string[] = [];
    const leapKvm = makeMockKvm(false);
    const origGetStatus = leapKvm.controller.getStatus.bind(leapKvm.controller);
    const origStart = leapKvm.controller.start.bind(leapKvm.controller);
    const origStop = leapKvm.controller.stop.bind(leapKvm.controller);
    leapKvm.controller.getStatus = async (s, p, pr) => {
      providerCalls.push(`getStatus:${p ?? "default"}`);
      return origGetStatus(s, p, pr);
    };
    leapKvm.controller.start = async (s, o) => {
      providerCalls.push(`start:${o?.provider ?? "default"}`);
      return origStart(s, o);
    };
    leapKvm.controller.stop = async (s, o) => {
      providerCalls.push(`stop:${o?.provider ?? "default"}`);
      return origStop(s, o);
    };

    const philipsProfile: MonitorProfile = {
      schemaVersion: 1,
      license: "CC0-1.0",
      id: "philips-499p9h",
      verified: true,
      displayName: "Philips Brilliance 499P9H",
      vendor: "Philips",
      edidPnp: "PHL",
      edidProductCodes: ["0x0929"],
      modelMatchers: ["499P9"],
      aspectRatio: "32:9",
      nativeWidth: 5120,
      nativeHeight: 1440,
      transports: ["ddc-native"],
      luminanceVcp: "0x10",
      contrastVcp: "0x12",
      speakerVcp: "0x62",
      muteVcp: "0x8D",
      pbpVcp: "0xA5",
      pbpOnValue: 512,
      pbpOffValue: 0,
      pbpReadbackActiveMin: 1,
      pbpHalfWidth: 2560,
      pbpSwapVcp: "0xF6",
      pbpSwapValue: 1,
      usbBounceInputVcp: 16,
      cmdDelayMs: 60,
      wakeDelayMs: 1200,
      inputs: [],
      notes: "",
    };
    const leapAudio = makeMockAudio(false);
    let usbState = { hubAttachedToMac: true, webcamDetected: true, monitorLanDetected: true, peripherals: [] as string[], ok: true as boolean | undefined };
    let currentDisp = makeDisplay({ name: "External Display", pixelWidth: 2560, pbpDetected: true });

    const leapWatcher = createPbpWatcher({
      getSplitConfig: () => ({ ...readDefaultConfig().split, autoWatchPbp: true, autoManageDeskflow: true, autoStartDeskflowOnSplit: true }),
      getAudioConfig: () => ({ ...readDefaultConfig().audio, autoManageWithMode: true, audioOnWindowsMode: true }),
      getModulesConfig: () => ({ ...readDefaultConfig().modules, kvmProvider: "input-leap" }),
      getProfile: () => philipsProfile,
      getMonitorName: () => "Philips Brilliance 499P9H",
      inspectDisplay: async () => currentDisp,
      inspectUsb: async () => usbState,
      kvm: leapKvm.controller,
      audio: leapAudio.controller,
    });

    await leapWatcher.tick();
    expect(providerCalls).toContain("getStatus:input-leap");
    expect(providerCalls).toContain("start:input-leap");
    expect(leapAudio.events).toEqual(["audio:start"]);

    // 1st fullscreen sample followed by PBP flicker must NOT exit PBP or stop bridges
    leapKvm.events.length = 0;
    leapAudio.events.length = 0;
    currentDisp = makeDisplay({ name: "External Display", pixelWidth: 5120, pbpDetected: false });
    await leapWatcher.tick();
    expect(leapKvm.events).toEqual([]);
    expect(leapAudio.events).toEqual([]);
    currentDisp = makeDisplay({ name: "External Display", pixelWidth: 2560, pbpDetected: true });
    await leapWatcher.tick();
    expect(leapKvm.events).toEqual([]);

    // 2 consecutive fullscreen samples confirm exit & stop both bridges
    currentDisp = makeDisplay({ name: "External Display", pixelWidth: 5120, pbpDetected: false });
    await leapWatcher.tick();
    expect(leapKvm.events).toEqual([]);
    await leapWatcher.tick();
    expect(leapKvm.events).toEqual(["stop"]);
    expect(leapAudio.events).toEqual(["audio:stop"]);

    // Re-enter PBP, then simulate sleep:
    // (a) usb.ok === false must be treated as transient agent outage (do NOT sleep-detach)
    currentDisp = makeDisplay({ name: "External Display", pixelWidth: 2560, pbpDetected: true });
    await leapWatcher.tick();
    leapKvm.events.length = 0;
    leapAudio.events.length = 0;
    currentDisp = makeDisplay({ name: "Display Standby", asleep: true, physicalCount: 0, pixelWidth: null, pixelHeight: null, pbpDetected: false });
    usbState = { ...usbState, hubAttachedToMac: false, ok: false };
    await leapWatcher.tick();
    expect(leapKvm.events).toEqual([]);
    expect(leapAudio.events).toEqual([]);

    // (b) Healthy USB probe with hubAttachedToMac === true while asleep MUST still stop BOTH KVM and Audio (never start audio!)
    usbState = { ...usbState, hubAttachedToMac: true, ok: true };
    await leapWatcher.tick();
    expect(leapKvm.events).toEqual(["stop"]);
    expect(leapAudio.events).toEqual(["audio:stop"]);
    expect(leapAudio.events).not.toContain("audio:start");
  });

  it("[KVM-05, KVM-06, KVM-09, KVM-10, KVM-11, KVM-12, KVM-13] fixes Audio loopback filtering/receiver XML/partial-fail/SIGKILL & KVM provider/label/syncWindowsOnly", async () => {
    // 1. Audio: partial start failure (aooServerRunning=true, macReceiverRunning=false) in mac-to-win
    //    must restore Mac output (filtering BlackHole 2ch from ALL restore candidates), fail start, and NOT set manualOverride!
    const writtenFiles = new Map<string, string>();
    let macDefault = "Built-in Speakers";
    let macReceiverListening = false;
    let aooListening = false;
    let sonoBusAlive = false;
    const audioExecs: string[][] = [];
    const sshAudioCmds: string[][] = [];

    const audio = createAudioController({
      paths: {
        secretFile: "/tmp/t-audio/secret",
        roleFile: "/tmp/t-audio/role",
        aooServerBin: "/tmp/t-audio/aoo-lan-server",
        receiverRunner: "/tmp/t-audio/run.sh",
        aooServerPlist: "/tmp/t-audio/dev.panedeck.aooserver.plist",
        receiverPlist: "/tmp/t-audio/dev.panedeck.audio-receiver.plist",
        setupFile: "/tmp/t-audio/panedeck-audio-receiver.sonobus",
        senderSetupFile: "/tmp/t-audio/panedeck-audio-sender.sonobus",
      },
      exists: () => true,
      probeHost: async () => true,
      sleepMs: async () => {},
      inspectMacAudio: async () => ({
        defaultOutput: macDefault,
        outputs: ["BlackHole 2ch", "Built-in Speakers"],
        inputs: ["BlackHole 2ch"],
      }),
      setMacOutput: async (dev) => {
        macDefault = dev;
        return { ok: true, selected: dev };
      },
      writeTextFile: (p, c) => {
        writtenFiles.set(p, c);
      },
      readTextFile: (p) => writtenFiles.get(p) ?? null,
      exec: async (cmd) => {
        audioExecs.push(cmd);
        if (cmd[0] === "ssh") sshAudioCmds.push(cmd);
        if (cmd[0] === "launchctl" && cmd[1] === "kickstart" && cmd[3]?.includes("aooserver")) {
          aooListening = true;
        }
        if (cmd[0] === "netstat" && cmd[3] === "tcp") {
          return { code: 0, stdout: aooListening ? "tcp4 0 0 *.10999 *.* LISTEN" : "", stderr: "" };
        }
        if (cmd[0] === "netstat" && cmd[3] === "udp") {
          return { code: 0, stdout: macReceiverListening ? "udp4 0 0 *.10997 *.*" : "", stderr: "" };
        }
        if (cmd[0] === "pgrep" && String(cmd[2]).includes("SonoBus")) {
          return { code: sonoBusAlive ? 0 : 1, stdout: sonoBusAlive ? "999" : "", stderr: "" };
        }
        if (cmd[0] === "pgrep" && String(cmd[2]).includes("aoo-lan-server")) {
          return { code: aooListening ? 0 : 1, stdout: aooListening ? "998" : "", stderr: "" };
        }
        if (cmd[0] === "pkill" && cmd[1] === "-KILL") {
          sonoBusAlive = false;
          aooListening = false;
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    // Configure BlackHole 2ch as cfg.outputDevice to verify restoreMacOutputFromLoopback filters it out!
    const badOutputCfg = {
      ...defaultAudioConfig(),
      windowsHost: "192.0.2.50",
      outputDevice: "BlackHole 2ch",
    };
    const partialRes = await audio.start(badOutputCfg, { manual: true, direction: "mac-to-win" });
    expect(partialRes.ok).toBe(false);
    expect(partialRes.error).toBe("audio_receiver_failed_to_start");
    expect(macDefault).toBe("Built-in Speakers");
    expect(audio.getManualOverride()).toBeNull();
    expect(writtenFiles.get("/tmp/t-audio/panedeck-audio-sender.sonobus")).toContain('audioInputDeviceName="BlackHole 2ch"');

    // win-to-mac renders dynamic panedeck-audio-receiver.sonobus with outputDevice & macUdpPort
    macReceiverListening = true;
    sonoBusAlive = true;
    const winToMacCfg = { ...defaultAudioConfig(), windowsHost: "192.0.2.50", outputDevice: "Scarlett 2i2", macUdpPort: 11005 };
    await audio.start(winToMacCfg, { direction: "win-to-mac" });
    const receiverXml = writtenFiles.get("/tmp/t-audio/panedeck-audio-receiver.sonobus") ?? "";
    expect(receiverXml).toContain('audioOutputDeviceName="Scarlett 2i2"');
    expect(receiverXml).toContain("UseUdpPort=&quot;11005&quot;");

    // stopAudioBridge escalates SIGKILL when SIGTERM leaves processes alive and runs Windows SSH stop
    await audio.stop(winToMacCfg, { manual: true });
    expect(audioExecs.some((c) => c[0] === "pkill" && c[1] === "-KILL")).toBe(true);
    expect(sshAudioCmds.some((c) => c.join(" ").includes("-Action stop"))).toBe(true);

    // 2. KVM: input-leap maps org.deskflow.server -> org.input-leap.server and syncs Windows;
    //    getStatus/probeWindows resolve peerRelay.windowsUrl; syncWindowsOnly sends force=true; failed start doesn't commit manualOverride
    const platformCalls: string[] = [];
    const relayPosts: Array<{ path: string; body: Record<string, unknown> }> = [];
    let failPlatformStart = true;
    const fakePlatform: PlatformAdapter = {
      platform: "darwin",
      displayName: "macOS",
      inspectUsbDevices: async () => [],
      inspectUsbHub: async () => ({ hubAttachedToMac: true, webcamDetected: false, monitorLanDetected: false, peripherals: [] }),
      holdDisplayWake: () => () => {},
      inspectAudioDevices: async () => null,
      setDefaultAudioOutput: async () => ({ ok: false }),
      detectKvmBinary: () => "/Applications/InputLeap.app/Contents/MacOS/input-leaps",
      getKvmServiceStatus: async (label) => {
        platformCalls.push(`status:${label}`);
        return { installed: true, running: false, manager: "launchd" };
      },
      startKvmService: async (label) => {
        platformCalls.push(`start:${label}`);
        return failPlatformStart ? { ok: false, error: "service_failed" } : { ok: true };
      },
      stopKvmService: async (label) => {
        platformCalls.push(`stop:${label}`);
        return { ok: true };
      },
    };
    const leapDir = makeTempDir("panedeck-leap");
    const peerRelay = { enabled: true, windowsUrl: "http://192.0.2.88:3850", token: "tok-123" };
    const kvmCtrl = createKvmController({
      paths: {
        dir: leapDir,
        settingsFile: join(leapDir, "Deskflow.conf"),
        layoutFile: join(leapDir, "deskflow-server.conf"),
        plistPath: join(leapDir, "org.deskflow.server.plist"),
      },
      platformAdapter: fakePlatform,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = new URL(String(url));
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        relayPosts.push({ path: u.pathname, body });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    try {
      const splitEmptyWin = { ...defaultSplitConfig(), windowsHost: "" };
      const failedStart = await kvmCtrl.start(splitEmptyWin, { manual: true, provider: "input-leap", peerRelay });
      expect(failedStart.ok).toBe(false);
      expect(platformCalls).toContain("start:org.input-leap.server");
      expect(kvmCtrl.getManualOverride()).toBeNull();

      const stWithRelay = await kvmCtrl.getStatus(splitEmptyWin, "input-leap", peerRelay);
      expect(stWithRelay.windowsHost).toBe("192.0.2.88");
      expect(stWithRelay.windowsReachable).toBe(true);

      await kvmCtrl.syncWindowsOnly(splitEmptyWin, "windows", peerRelay);
      expect(relayPosts.some((r) => r.path === "/kvm/start" && r.body.force === true)).toBe(true);
    } finally {
      rmSync(leapDir, { recursive: true, force: true });
    }
  });

  it("[KVM-04, KVM-06, DDC-05, DDC-06] blocks failed 0xF6 side-swap without mutating layout, sends 0xE7 in Split/usb-route, and surfaces manualPbpHint", async () => {
    const cfg = tempCfg();
    const mockKvm = makeMockKvm(true);
    const mockAudio = makeMockAudio(true);
    let ensureAttempts = 0;
    const customAudio: AudioController = {
      ...mockAudio.controller,
      ensureMacOutput: async (aCfg) => {
        ensureAttempts++;
        return ensureAttempts >= 3
          ? { ok: true, selected: aCfg.outputDevice }
          : { ok: false, error: "output_device_not_attached" };
      },
    };

    let pbpDetected = false;
    let usbOnMac = false;
    let failSwap = true;
    const ddcWrites: Array<{ code: string; value: number }> = [];
    let transitionStartCount = 0;
    let transitionEndCount = 0;

    const app = createApp({
      authDisabled: true,
      configPath: cfg,
      kvm: mockKvm.controller,
      audio: customAudio,
      sleepMs: async () => {},
      onModeTransitionStart: () => {
        transitionStartCount++;
      },
      onModeTransitionEnd: () => {
        transitionEndCount++;
      },
      ddc: {
        run: async (args) => {
          if (args[0] === "set") {
            const code = args[1] ?? "";
            const val = Number(args[2]);
            ddcWrites.push({ code, value: val });
            if (code.toUpperCase() === "0XE7" && val === 1) {
              usbOnMac = true;
              return { ok: true };
            }
            if (code.toUpperCase() === "0XF6" && failSwap) {
              return { ok: false, error: "ddc_f6_nack" };
            }
            if (code.toUpperCase() === "0XF6" && !failSwap) {
              usbOnMac = !usbOnMac;
              return { ok: true };
            }
            return { ok: true };
          }
          if (args[0] === "get" && args[1]?.toUpperCase() === "0XA5") {
            return { ok: true, current: pbpDetected ? 256 : 0, max: 512 };
          }
          if (args[0] === "get" && args[1]?.toUpperCase() === "0X60") {
            return { ok: true, current: 16, max: 255 };
          }
          return { ok: true, mirroredCount: 0 };
        },
      },
      displayInspector: async () =>
        makeDisplay({
          pixelWidth: pbpDetected ? 2560 : 5120,
          resolution: pbpDetected ? "2560 × 1440" : "5120 × 1440",
          pbpDetected,
        }),
      usbInspector: async () => ({
        hubAttachedToMac: usbOnMac,
        webcamDetected: usbOnMac,
        monitorLanDetected: usbOnMac,
        peripherals: usbOnMac ? ["USB DAC"] : [],
      }),
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            modes: {
              mac: { inputVcp: 16, usbVcp: "0xE7", usbValue: 1, usbBounceInputVcp: null },
              windows: { inputVcp: 17 },
            },
            split: { layout: "mac-left", pbpSwapVcp: "0xF6", pbpSwapValue: 1 },
            audio: { outputDevice: "Studio USB DAC" },
            inputs: [
              { id: "usbc", vcpValue: 16, hex: "0x10", portLabel: "USB-C", deviceName: "Mac" },
            ],
          }),
        })
      );

      // 1. /api/usb-route sends 0xE7=1, polls USB, and skips 0x60 bounce once attached (with transition bracketing)
      ddcWrites.length = 0;
      const routeRes = await app.handle(
        new Request("http://localhost/api/usb-route", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ target: "mac" }),
        })
      );
      expect(routeRes.status).toBe(200);
      const routeJson = (await routeRes.json()) as { ok: boolean; usbVcpSent: boolean; moved: boolean };
      expect(routeJson.usbVcpSent).toBe(true);
      expect(routeJson.moved).toBe(true);
      expect(ddcWrites).toEqual([{ code: "0xE7", value: 1 }]);
      expect(transitionStartCount).toBe(1);
      expect(transitionEndCount).toBe(1);

      // 2. Side-swap outside PBP returns 409 not_in_pbp_mode without mutating layout or restarting Deskflow
      mockKvm.events.length = 0;
      const notPbpSwap = await app.handle(new Request("http://localhost/api/kvm/swap-layout", { method: "POST" }));
      expect(notPbpSwap.status).toBe(409);
      const notPbpJson = (await notPbpSwap.json()) as { ok: boolean; error: string; layout: string };
      expect(notPbpJson.ok).toBe(false);
      expect(notPbpJson.error).toBe("not_in_pbp_mode");
      expect(notPbpJson.layout).toBe("mac-left");
      expect(mockKvm.events).toEqual([]);

      // 3. Split Phase 1 sends 0xE7=1 when USB detached and surfaces manualPbpHint=true when !pbpDetected
      usbOnMac = false;
      ddcWrites.length = 0;
      const splitRes = await app.handle(new Request("http://localhost/api/mode/split?sync=1", { method: "POST" }));
      expect(splitRes.status).toBe(200);
      const splitJson = (await splitRes.json()) as { ok: boolean; pbpVcpSent: boolean; pbpDetected: boolean; manualPbpHint: boolean };
      expect(splitJson.pbpVcpSent).toBe(true);
      expect(splitJson.pbpDetected).toBe(false);
      expect(splitJson.manualPbpHint).toBe(true);
      expect(ddcWrites.some((w) => w.code === "0xE7" && w.value === 1)).toBe(true);

      // 4. Failed 0xF6 write inside PBP returns 502 pbp_swap_ddc_failed without flipping layout or restarting Deskflow
      pbpDetected = true;
      mockKvm.events.length = 0;
      const failSwapRes = await app.handle(new Request("http://localhost/api/kvm/swap-layout", { method: "POST" }));
      expect(failSwapRes.status).toBe(502);
      const failSwapJson = (await failSwapRes.json()) as { ok: boolean; error: string; layout: string; pbpSwapped: boolean };
      expect(failSwapJson.ok).toBe(false);
      expect(failSwapJson.pbpSwapped).toBe(false);
      expect(failSwapJson.error).toBe("pbp_swap_ddc_failed");
      expect(failSwapJson.layout).toBe("mac-left");
      expect(mockKvm.events).toEqual([]);

      // 5. Successful swap back from mac-right -> mac-left retries ensureMacOutput via restoreMacAudioOutput
      ensureAttempts = 0;
      failSwap = false;
      usbOnMac = false;
      const okSwapRes = await app.handle(new Request("http://localhost/api/kvm/swap-layout", { method: "POST" }));
      expect(okSwapRes.status).toBe(200);
      expect(ensureAttempts).toBe(3);
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("[DDC-04, DDC-07, DDC-08, DDC-09] locks & respects quiet window on POST /api/vcp, isolates secondary monitors, releases wake before retrain, and fixes gamma reset/sync", async () => {
    const cfg = tempCfg();
    const ddcLog: string[] = [];
    const displays: ConnectedDisplay[] = [
      {
        id: "disp-0",
        index: 0,
        serviceIndex: 0,
        name: "Primary",
        pixelWidth: 5120,
        pixelHeight: 1440,
        refreshHz: 70,
        aspectRatio: "32:9",
        builtin: false,
        isMain: true,
        asleep: false,
        mirrored: false,
        ddcSupported: true,
        transport: "ddc-native",
      },
      {
        id: "disp-1",
        index: 1,
        serviceIndex: 1,
        name: "Unprobed Secondary",
        pixelWidth: 2560,
        pixelHeight: 1440,
        refreshHz: 60,
        aspectRatio: "16:9",
        builtin: false,
        isMain: false,
        asleep: false,
        mirrored: false,
        ddcSupported: null,
        transport: "ddc-unprobed",
      },
    ];

    let modeTransitions = 0;
    let wakeHeld = false;
    let retrainSawWakeHeld: boolean | null = null;
    let retrained = false;
    let displayCheckCount = 0;
    let failLocalSets = false;

    const app = createApp({
      authDisabled: true,
      configPath: cfg,
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      sleepMs: async () => {},
      onModeTransitionStart: () => {
        modeTransitions++;
      },
      onModeTransitionEnd: () => {
        modeTransitions--;
      },
      holdDisplayWake: () => {
        wakeHeld = true;
        return () => {
          wakeHeld = false;
        };
      },
      displaysInspector: async () => displays,
      displayInspector: async () => {
        displayCheckCount++;
        if (displayCheckCount === 1) {
          return makeDisplay({ asleep: true, physicalCount: 0, pixelWidth: null, pixelHeight: null });
        }
        return retrained
          ? makeDisplay()
          : makeDisplay({ name: "EDID Missing (Fallback)", edidMissing: true, physicalCount: 0, pixelWidth: 800, pixelHeight: 600 });
      },
      usbInspector: async () => ({ hubAttachedToMac: true, webcamDetected: true, monitorLanDetected: true, peripherals: [] }),
      ddc: {
        run: async (args) => {
          ddcLog.push(args.join(" "));
          if (args[0] === "retrain-display") {
            retrainSawWakeHeld = wakeHeld;
            retrained = true;
            return { ok: true };
          }
          if (args[0] === "set" && failLocalSets) {
            return { ok: false, error: "local_ddc_nack" };
          }
          if (args[0] === "gamma-set") {
            return { ok: true, brightness: Number(args[1]) };
          }
          return { ok: true };
        },
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: false, error: "peer_vcp_rejected" }), { status: 502 })) as unknown as typeof fetch,
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            modules: { kvm: false, audio: false },
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.99:3850", token: "tok" },
          }),
        })
      );

      // 1. Secondary monitor mode switch (serviceIndex: 1) must NOT trigger primary onModeTransition hooks
      const secRes = await app.handle(
        new Request("http://localhost/api/mode/mac?service=1&sync=1", { method: "POST" })
      );
      expect(secRes.status).toBe(200);
      expect(modeTransitions).toBe(0);

      // 2. Primary Mac switch with zero-EDID Phase 2 releases wake BEFORE retrain-display
      displayCheckCount = 0;
      const primRes = await app.handle(
        new Request("http://localhost/api/mode/mac?sync=1", { method: "POST" })
      );
      expect(primRes.status).toBe(200);
      expect(retrainSawWakeHeld as boolean | null).toBe(false);

      // 3. syncAllDisplays tries DDC 0x10 for unprobed secondary display (ddcSupported: null, serviceIndex: 1)
      ddcLog.length = 0;
      const syncVcpRes = await app.handle(
        new Request("http://localhost/api/vcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "0x10", value: 80, serviceIndex: 0, syncAllDisplays: true }),
        })
      );
      expect(syncVcpRes.status).toBe(200);
      expect(ddcLog).toContain("set 0x10 80 --service 1");

      // 4. POST /api/vcp propagates Peer Relay error when both local & peer fail
      failLocalSets = true;
      const errVcpRes = await app.handle(
        new Request("http://localhost/api/vcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "0x10", value: 65, serviceIndex: 0 }),
        })
      );
      expect(errVcpRes.status).toBe(502);
      const errVcpJson = (await errVcpRes.json()) as { ok: boolean; error?: string; peerError?: string };
      expect(errVcpJson.ok).toBe(false);
      expect(errVcpJson.peerError).toBe("peer_vcp_rejected");

      // 5. Software-gamma picture reset returns ONLY brightness (never fake contrast/volume)
      const rstRes = await app.handle(
        new Request("http://localhost/api/display/reset-picture", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ displayId: "disp-0" }),
        })
      );
      expect(rstRes.status).toBe(200);
      const rstJson = (await rstRes.json()) as {
        ok: boolean;
        transport: string;
        values: Record<string, number>;
      };
      expect(rstJson.transport).toBe("software-gamma");
      expect(rstJson.values).toEqual({ brightness: 70 });

      // 6. POST /api/vcp emits vcp_confirmed with serviceIndex and cancels Phase 2 on 0x60 writes
      failLocalSets = false;
      const sseAbort = new AbortController();
      const sseRes = await app.handle(new Request("http://localhost/api/events", { signal: sseAbort.signal }));
      const sseReader = sseRes.body!.getReader();
      const dec = new TextDecoder();
      const chunks: string[] = [];
      const pump = (async () => {
        try {
          while (true) {
            const { done, value } = await sseReader.read();
            if (done) break;
            chunks.push(dec.decode(value));
          }
        } catch {
          // aborted
        }
      })();
      const vcpSvc1Res = await app.handle(
        new Request("http://localhost/api/vcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "0x10", value: 55, serviceIndex: 1 }),
        })
      );
      expect(vcpSvc1Res.status).toBe(200);
      await Bun.sleep(20);
      sseAbort.abort();
      await sseReader.cancel().catch(() => {});
      await pump;
      const joinedSse = chunks.join("");
      expect(joinedSse).toContain("event: vcp_confirmed");
      expect(joinedSse).toContain('"serviceIndex":1');
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("[DDC-07] preserves preferPeer after Peer Relay bounce in runSinglePhase1, rolls back on target failure, and respects quiet window on POST /api/vcp", async () => {
    const cfg = tempCfg();
    const localSets: string[] = [];
    const peerSets: Array<{ code: string; value: number }> = [];
    let failLocal0x60 = false;
    let ddcCallCount = 0;

    const app = createApp({
      authDisabled: true,
      configPath: cfg,
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      sleepMs: async () => {},
      displayInspector: async () => makeDisplay({ asleep: true, physicalCount: 0, pixelWidth: null, pixelHeight: null }),
      usbInspector: async () => ({ hubAttachedToMac: false, webcamDetected: false, monitorLanDetected: false, peripherals: [] }),
      ddc: {
        run: async (args) => {
          ddcCallCount++;
          if (args[0] === "set") {
            localSets.push(`${args[1]}=${args[2]}`);
            if (failLocal0x60 && args[1]?.toLowerCase() === "0x60") {
              return { ok: false, error: "local_60_failed" };
            }
          }
          return { ok: true, current: 0 };
        },
      },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = new URL(String(url));
        if (u.pathname === "/health") {
          return new Response(JSON.stringify({ ok: true, version: "3.5.0" }), { status: 200 });
        }
        if (u.pathname === "/vcp" && init?.method === "POST") {
          const parsed = JSON.parse(String(init.body)) as { code: string; value: number };
          peerSets.push(parsed);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, current: 17 }), { status: 200 });
      }) as typeof fetch,
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            modes: {
              mac: { inputVcp: 15, usbBounceInputVcp: 16 },
              windows: { inputVcp: 17 },
            },
            modules: { kvm: false, audio: false },
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.88:3850", token: "tok" },
          }),
        })
      );

      // Primary is asleep + Peer Relay bounces 0x60=16 -> 0x60=15 MUST ALSO preserve preferPeer!
      failLocal0x60 = true;
      const macRes = await app.handle(new Request("http://localhost/api/mode/mac?sync=1", { method: "POST" }));
      expect(macRes.status).toBe(200);
      expect(peerSets).toContainEqual({ code: "0x60", value: 16 });
      expect(peerSets).toContainEqual({ code: "0x60", value: 15 });
      expect(localSets.some((s) => s.startsWith("0x60="))).toBe(false);

      // Disable peerRelay so POST /api/vcp hits local quiet window armed by mode/mac
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ peerRelay: { enabled: false, windowsUrl: "http://192.0.2.88:3850" } }),
        })
      );
      // Trigger mode/mac (arms 5500ms local quiet window while display remains asleep)
      failLocal0x60 = false;
      await app.handle(new Request("http://localhost/api/mode/mac?sync=1", { method: "POST" }));
      const setCountAfterMode = localSets.length;
      const quietVcpRes = await app.handle(
        new Request("http://localhost/api/vcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "0x10", value: 50 }),
        })
      );
      expect(ddcCallCount).toBeGreaterThan(0);
      expect(quietVcpRes.status).toBe(502);
      const quietJson = (await quietVcpRes.json()) as { ok: boolean; error?: string };
      expect(quietJson.error).toBe("local_ddc_quiet_window");
      expect(localSets.length).toBe(setCountAfterMode);
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("[KVM-03, DDC-07] cancels background Phase 2 on /api/kvm/swap-layout and rolls back 0x60 to targetInput when post-bounce switch fails locally", async () => {
    // 1. /api/kvm/swap-layout cancels active Split Phase 2 immediately
    const cfg1 = tempCfg();
    let releasePhase2!: () => void;
    let phase2Started!: () => void;
    const phase2StartedP = new Promise<void>((r) => {
      phase2Started = r;
    });
    const phase2Gate = new Promise<void>((r) => {
      releasePhase2 = r;
    });
    const mockKvm = makeMockKvm(true);
    const origStop = mockKvm.controller.stop.bind(mockKvm.controller);
    mockKvm.controller.stop = async (split, stopOpts) => {
      phase2Started();
      await phase2Gate;
      return origStop(split, stopOpts);
    };
    const mockAudio = makeMockAudio(false);

    const appSwap = createApp({
      authDisabled: true,
      configPath: cfg1,
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
      sleepMs: async () => {},
      displayInspector: async () => makeDisplay({ pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true }),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: true,
        monitorLanDetected: true,
        peripherals: [],
      }),
      ddc: {
        run: async (args) => {
          if (args[0] === "get" && args[1]?.toUpperCase() === "0X60") return { ok: true, current: 16, max: 255 };
          return { ok: true };
        },
      },
    });
    try {
      const splitFast = await appSwap.handle(new Request("http://localhost/api/mode/split", { method: "POST" }));
      expect(splitFast.status).toBe(200);
      await phase2StartedP;

      const swapRes = await appSwap.handle(new Request("http://localhost/api/kvm/swap-layout", { method: "POST" }));
      expect(swapRes.status).toBe(200);
      releasePhase2();
      await Bun.sleep(20);
      const stAfter = (await (await appSwap.handle(new Request("http://localhost/api/state"))).json()) as {
        syncState: { active: boolean };
      };
      expect(stAfter.syncState.active).toBe(false);
    } finally {
      rmSync(cfg1, { force: true });
    }

    // 2. runSinglePhase1 best-effort rollback to targetInput via Peer Relay if local 0x60=targetInput fails after bounce
    const cfg2 = tempCfg();
    const peerWrites: Array<{ code: string; value: number }> = [];
    let peer60 = 17;
    const appRollback = createApp({
      authDisabled: true,
      configPath: cfg2,
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      sleepMs: async () => {},
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({ hubAttachedToMac: false, webcamDetected: false, monitorLanDetected: false, peripherals: [] }),
      ddc: {
        run: async (args) => {
          if (args[0] === "set" && args[1]?.toUpperCase() === "0X60" && args[2] === "15") {
            return { ok: false, error: "local_target_failed" };
          }
          return { ok: true, current: 17 };
        },
      },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = new URL(String(url));
        if (u.pathname === "/health") return new Response(JSON.stringify({ ok: true }), { status: 200 });
        if (u.pathname === "/vcp" && init?.method === "POST") {
          const parsed = JSON.parse(String(init.body)) as { code: string; value: number };
          peerWrites.push(parsed);
          if (parsed.code === "0x60" && parsed.value === 15 && peerWrites.filter((p) => p.code === "0x60" && p.value === 15).length === 1) {
            // First fallback inside writeBestVcp fails; rollback step then succeeds on peer.
            return new Response(JSON.stringify({ ok: false, error: "transient_peer_busy" }), { status: 502 });
          }
          if (parsed.code === "0x60") {
            peer60 = parsed.value;
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, current: peer60 }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    try {
      await appRollback.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            modes: { mac: { inputVcp: 15, usbBounceInputVcp: 16 }, windows: { inputVcp: 17 } },
            modules: { kvm: false, audio: false },
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.89:3850", token: "tok" },
          }),
        })
      );
      const rbRes = await appRollback.handle(new Request("http://localhost/api/mode/mac?sync=1", { method: "POST" }));
      expect(rbRes.status).toBe(200);
      expect(peerWrites.filter((p) => p.code === "0x60" && p.value === 15).length).toBe(2);
    } finally {
      rmSync(cfg2, { force: true });
    }
  });
});
