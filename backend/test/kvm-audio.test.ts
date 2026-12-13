import { describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { createAudioController, type AudioController } from "../src/audio";
import { extractEdenError } from "../../web/src/lib/api";
import {
  defaultAudioConfig,
  defaultModulesConfig,
  defaultSplitConfig,
  type AudioShareConfig,
  type SplitModeConfig,
} from "../src/config";
import { createKvmController, createPbpWatcher, parseNetstatTcp, parseNetstatUdp, renderDeskflowLayout, renderDeskflowSettings } from "../src/kvm";
import { createPlatformAdapter } from "../src/platform";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

describe("PaneDeck KVM, Audio Bridges, PbpWatcher & Netstat", () => {
  it("renders Deskflow v1.27 configs, auto-mirrors ghost extended displays, and manages PBP transitions", async () => {
    const split: SplitModeConfig = {
      ...defaultSplitConfig(),
      macScreenName: "primary-host",
      windowsScreenName: "peer-host",
    };
    expect(split.pbpOnVcp).toBe("0xA5");
    expect(split.pbpOnValue).toBe(512);
    expect(split.pbpOffVcp).toBe("0xA5");
    expect(split.pbpOffValue).toBe(0);

    const layoutLeft = renderDeskflowLayout(split);
    expect(layoutLeft).toContain("right = peer-host");
    expect(layoutLeft).toContain("left = primary-host");

    const settingsSwap = renderDeskflowSettings({ ...split, swapCmdCtrlOnWindows: true });
    expect(settingsSwap).toContain("modifierSuper=ctrl");
    expect(settingsSwap).toContain("modifierCtrl=super");

    let mirrorCalls = 0;
    let currentDisplay = makeDisplay({
      pixelWidth: 2560,
      resolution: "2560 × 1440",
      pbpDetected: true,
      mirrored: false,
      ghostExtendedRisk: true,
    });
    // Start with Deskflow running -> default split policy stops Deskflow on PBP entry,
    // while allowing manual ON without watcher fighting it!
    const mockKvm = makeMockKvm(true);
    const mockAudio = makeMockAudio(false);
    const audioCfg = defaultAudioConfig();
    const watcher = createPbpWatcher({
      getSplitConfig: () => split,
      getAudioConfig: () => audioCfg,
      inspectDisplay: async () => currentDisplay,
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
      autoMirror: async () => {
        mirrorCalls++;
      },
    });

    await watcher.tick();
    expect(mirrorCalls).toBe(1);
    expect(split.autoStartDeskflowOnSplit).toBe(false);
    expect(mockKvm.events).toEqual(["stop"]);
    expect(mockAudio.events).toEqual(["audio:start"]);

    // User manually turns Deskflow ON in Split -> watcher respects manual ON and never stops it
    await mockKvm.controller.start(split, { manual: true });
    await mockAudio.controller.stop(audioCfg, { manual: true });
    await watcher.tick();
    expect(mockKvm.events).toEqual(["stop", "start:mac-left:manual"]);
    expect(mockAudio.events).toEqual(["audio:start", "audio:stop:manual"]);

    currentDisplay = makeDisplay({ pixelWidth: 5120, resolution: "5120 × 1440", pbpDetected: false });
    // 1st non-PBP sample resists transient geometry flicker
    await watcher.tick();
    expect(mockKvm.controller.getManualOverride()).toBe("on");
    expect(mockAudio.controller.getManualOverride()).toBe("off");
    // 2nd consecutive non-PBP fullscreen sample confirms PBP exit & clears overrides
    await watcher.tick();
    expect(mockKvm.controller.getManualOverride()).toBeNull();
    expect(mockAudio.controller.getManualOverride()).toBeNull();
  });

  it("exposes /api/audio/start, /api/audio/stop, and /api/workflow/stop-all with true OFF state", async () => {
    const cfg = tempCfg();
    const mockKvm = makeMockKvm(true);
    const mockAudio = makeMockAudio(false);
    const app = createApp({
      ddc: { run: async () => ({ ok: true }) },
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
      authDisabled: true,
      configPath: cfg,
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: true,
        monitorLanDetected: true,
        peripherals: [],
      }),
    });

    const startRes = await app.handle(
      new Request("http://localhost/api/audio/start", { method: "POST" })
    );
    expect(startRes.status).toBe(200);
    const startJson = (await startRes.json()) as { ok: boolean; active: boolean; state: string };
    expect(startJson.ok).toBe(true);
    expect(startJson.active).toBe(true);
    expect(startJson.state).toBe("streaming");

    const stopAllRes = await app.handle(
      new Request("http://localhost/api/workflow/stop-all", { method: "POST" })
    );
    expect(stopAllRes.status).toBe(200);
    const stopAllJson = (await stopAllRes.json()) as {
      ok: boolean;
      kvm: { serverRunning: boolean; manualOverride: string | null };
      audio: { active: boolean; state: string; manualOverride: string | null };
    };
    expect(stopAllJson.ok).toBe(true);
    expect(stopAllJson.kvm.serverRunning).toBe(false);
    expect(stopAllJson.kvm.manualOverride).toBe("off");
    expect(stopAllJson.audio.active).toBe(false);
    expect(stopAllJson.audio.state).toBe("stopped");
    expect(stopAllJson.audio.manualOverride).toBe("off");

    rmSync(cfg, { force: true });
  });

  it("skips redundant SSH/kickstart on already-active Audio & KVM bridges during automatic switches, while preserving manual/config-change/restart behavior", async () => {
    const audioCmds: string[][] = [];
    const peerIp = "192.0.2.50";
    const audioCfg: AudioShareConfig = {
      ...defaultAudioConfig(),
      windowsHost: peerIp,
    };
    const audioCtrl = createAudioController({
      exists: () => true,
      probeHost: async () => true,
      sleepMs: async () => {},
      exec: async (cmd) => {
        audioCmds.push(cmd);
        if (cmd[0] === "netstat" && cmd[3] === "tcp") {
          return {
            code: 0,
            stdout: `tcp4 0 0 *.${audioCfg.serverPort} *.* LISTEN\ntcp4 0 0 192.0.2.1.${audioCfg.serverPort} ${peerIp}.50123 ESTABLISHED`,
            stderr: "",
          };
        }
        if (cmd[0] === "netstat" && cmd[3] === "udp") {
          return {
            code: 0,
            stdout: `udp4 0 0 *.${audioCfg.macUdpPort} *.*`,
            stderr: "",
          };
        }
        if (cmd[0] === "pgrep") {
          return { code: 0, stdout: "101", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    // Non-manual audio start while already streaming must skip SSH & launchctl
    const autoAudio = await audioCtrl.start(audioCfg);
    expect(autoAudio).toEqual({
      ok: true,
      active: true,
      state: "streaming",
      direction: "win-to-mac",
      windowsSynced: true,
      windowsVia: "none",
    });
    expect(audioCmds.some((c) => c[0] === "ssh")).toBe(false);
    expect(audioCmds.some((c) => c[0] === "launchctl")).toBe(false);

    // Manual audio start must still run SSH sync when requested explicitly
    audioCmds.length = 0;
    const manualAudio = await audioCtrl.start(audioCfg, { manual: true });
    expect(manualAudio.ok).toBe(true);
    expect(audioCmds.some((c) => c[0] === "ssh")).toBe(true);

    // KVM controller fast-path + config change + explicit restart
    const kvmDir = join(
      tmpdir(),
      `panedeck-kvm-fast-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    mkdirSync(kvmDir, { recursive: true });
    const kvmPaths = {
      dir: kvmDir,
      settingsFile: join(kvmDir, "Deskflow.conf"),
      layoutFile: join(kvmDir, "deskflow-server.conf"),
      plistPath: join(kvmDir, "org.deskflow.server.plist"),
    };
    const splitCfg: SplitModeConfig = {
      ...defaultSplitConfig(),
      windowsHost: peerIp,
      macScreenName: "primary-host",
      windowsScreenName: "peer-host",
    };
    const kvmCmds: string[][] = [];
    const kvmCtrl = createKvmController({
      paths: kvmPaths,
      binPath: "/fake/deskflow-core",
      exists: () => true,
      probeHost: async () => true,
      sleepMs: async () => {},
      exec: async (cmd) => {
        kvmCmds.push(cmd);
        if (cmd[0] === "netstat" && cmd[3] === "tcp") {
          return {
            code: 0,
            stdout: `tcp4 0 0 *.${splitCfg.deskflowPort} *.* LISTEN\ntcp4 0 0 192.0.2.1.${splitCfg.deskflowPort} ${peerIp}.51234 ESTABLISHED`,
            stderr: "",
          };
        }
        if (cmd[0] === "launchctl" && cmd[1] === "print") {
          return { code: 0, stdout: "state = running", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    // Seed configs so first automatic start sees unchanged config + already-connected client
    await kvmCtrl.writeConfigs(splitCfg);
    await kvmCtrl.restart(splitCfg); // clears pendingConfigReload
    kvmCmds.length = 0;

    // Automatic start with unchanged config & connected client skips kickstart + SSH
    const fastKvm = await kvmCtrl.start(splitCfg);
    expect(fastKvm).toEqual({
      ok: true,
      running: true,
      windowsSynced: true,
      windowsClientConnected: true,
      windowsVia: "none",
    });
    expect(kvmCmds.some((c) => c[0] === "launchctl" && c[1] === "kickstart")).toBe(false);
    expect(kvmCmds.some((c) => c[0] === "ssh")).toBe(false);

    // Config change (layout swapped) forces kickstart even on non-manual start
    kvmCmds.length = 0;
    const changedKvm = await kvmCtrl.start({ ...splitCfg, layout: "mac-right" });
    expect(changedKvm.ok).toBe(true);
    expect(kvmCmds.some((c) => c[0] === "launchctl" && c[1] === "kickstart")).toBe(true);

    // Explicit restart forces kickstart even if writeConfigs was already called immediately prior
    await kvmCtrl.writeConfigs({ ...splitCfg, layout: "mac-right" });
    kvmCmds.length = 0;
    const restartedKvm = await kvmCtrl.restart({ ...splitCfg, layout: "mac-right" });
    expect(restartedKvm.ok).toBe(true);
    expect(kvmCmds.some((c) => c[0] === "launchctl" && c[1] === "kickstart")).toBe(true);

    // Peer IP matching must not falsely match IP prefixes (192.0.2.5 vs 192.0.2.50) or local host IP
    const prefixAudioCtrl = createAudioController({
      exists: () => true,
      probeHost: async () => false,
      sleepMs: async () => {},
      exec: async (cmd) => {
        if (cmd[0] === "netstat" && cmd[3] === "tcp") {
          return {
            code: 0,
            stdout: "tcp4 0 0 *.10999 *.* LISTEN\ntcp4 0 0 192.0.2.5.10999 192.0.2.50.50123 ESTABLISHED",
            stderr: "",
          };
        }
        if (cmd[0] === "netstat" && cmd[3] === "udp") {
          return { code: 0, stdout: "udp4 0 0 *.10997 *.*", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const prefixAudioSt = await prefixAudioCtrl.getStatus({ ...audioCfg, windowsHost: "192.0.2.5" });
    expect(prefixAudioSt.windowsPeerConnected).toBe(false);

    const prefixKvmCtrl = createKvmController({
      paths: kvmPaths,
      binPath: "/fake/deskflow-core",
      exists: () => true,
      probeHost: async () => false,
      sleepMs: async () => {},
      exec: async (cmd) => {
        if (cmd[0] === "netstat" && cmd[3] === "tcp") {
          return {
            code: 0,
            stdout: "tcp4 0 0 *.24800 *.* LISTEN\ntcp4 0 0 192.0.2.5.24800 192.0.2.50.51234 ESTABLISHED",
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const prefixKvmSt = await prefixKvmCtrl.getStatus({ ...splitCfg, windowsHost: "192.0.2.5" });
    expect(prefixKvmSt.windowsClientConnected).toBe(false);

    rmSync(kvmDir, { recursive: true, force: true });
  });

  it("aborts stale in-flight PbpWatcher ticks across mode transitions and returns fast 502 on silent DDC safe-snapshot", async () => {
    const cfg = tempCfg();
    let pbpActive = false;
    let hpdSettled = true;
    const mockKvm = makeMockKvm(true);
    const mockAudio = makeMockAudio(true);

    // Pause watcher mid-tick right after inspectDisplay() returned 5120 fullscreen
    let releaseProbe!: () => void;
    let probeStarted!: () => void;
    const probeStartedP = new Promise<void>((r) => {
      probeStarted = r;
    });
    const probeGate = new Promise<void>((r) => {
      releaseProbe = r;
    });
    let pauseFirstProbe = true;
    const origProbe = mockKvm.controller.probeWindows.bind(mockKvm.controller);
    mockKvm.controller.probeWindows = async (split) => {
      if (pauseFirstProbe) {
        pauseFirstProbe = false;
        probeStarted();
        await probeGate;
      }
      return origProbe(split);
    };

    const watcher = createPbpWatcher({
      getSplitConfig: () => defaultSplitConfig(),
      getAudioConfig: () => defaultAudioConfig(),
      inspectDisplay: async () =>
        makeDisplay(
          pbpActive && hpdSettled
            ? { pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true }
            : {}
        ),
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
    });

    const ddcCalls: string[][] = [];
    const app = createApp({
      ddc: {
        run: async (args) => {
          ddcCalls.push(args);
          if (args[0] === "safe-snapshot") {
            return { ok: false, error: "No responsive external DDC endpoint available" };
          }
          if (args[0] === "set" && args[1] === "0xA5" && args[2] === "512") {
            pbpActive = true;
            hpdSettled = false;
            return { ok: true };
          }
          if (args[0] === "get" && args[1] === "0x60") return { ok: true, current: 15 };
          return { ok: true };
        },
      },
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {
        // Attempt a watcher tick during pre-HPD window (display still 5120!)
        await watcher.tick();
        hpdSettled = true;
      },
      onModeTransitionStart: () => watcher.beginModeTransition(),
      onModeTransition: (mode) => watcher.syncObservedPbp(mode === "split"),
      onModeTransitionEnd: (mode, ok) => watcher.endModeTransition(ok ? mode === "split" : undefined),
      displayInspector: async () =>
        makeDisplay(
          pbpActive && hpdSettled
            ? { pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true }
            : {}
        ),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: true,
        monitorLanDetected: true,
        peripherals: [],
      }),
    });

    // 1. Start a watcher tick while display is 5120, wait until it's mid-flight
    const staleTickP = watcher.tick();
    await probeStartedP;
    mockKvm.events.length = 0;
    mockAudio.events.length = 0;

    // 2. While stale tick is mid-flight, API enters Split (begin -> sync -> pre-HPD tick -> end)
    const splitRes = await app.handle(
      new Request("http://localhost/api/mode/split?sync=1", { method: "POST" })
    );
    expect(splitRes.status).toBe(200);

    // 3. Release stale pre-transition tick -> MUST abort without stopping audio or clobbering lastPbp!
    releaseProbe();
    await staleTickP;
    expect(mockAudio.events).not.toContain("audio:stop");

    // 4. Turn Deskflow ON manually -> subsequent tick must keep it ON (proving lastPbp was not clobbered to false)
    mockKvm.events.length = 0;
    await app.handle(new Request("http://localhost/api/kvm/start", { method: "POST" }));
    await watcher.tick();
    expect(mockKvm.events).toEqual(["start:mac-left:manual"]);

    // 5. POST /api/inspector/snapshot on silent DDC must fail fast with 502 and ZERO fallback `get` calls
    ddcCalls.length = 0;
    const snapErrRes = await app.handle(
      new Request("http://localhost/api/inspector/snapshot", { method: "POST" })
    );
    expect(snapErrRes.status).toBe(502);
    expect(ddcCalls).toEqual([["safe-snapshot"]]);

    rmSync(cfg, { force: true });
  });

  it("notifies onModeTransition before bridge orchestration so mid-flight PbpWatcher ticks cannot run duplicate bridge actions", async () => {
    const cfg = tempCfg();
    let pbpActive = false;
    let usbOnMac = true;
    const mockKvm = makeMockKvm(true);
    const mockAudio = makeMockAudio(false);

    let watcherRef: ReturnType<typeof createPbpWatcher> | null = null;
    let tickedMidSplit = false;
    let tickedMidWin = false;

    const origKvmStop = mockKvm.controller.stop.bind(mockKvm.controller);
    mockKvm.controller.stop = async (split, opts) => {
      if (pbpActive && !tickedMidSplit && watcherRef) {
        tickedMidSplit = true;
        // Simulate PbpWatcher ticking right in the middle of Split bridge orchestration!
        await watcherRef.tick();
      }
      return origKvmStop(split, opts);
    };

    const origAudioStart = mockAudio.controller.start.bind(mockAudio.controller);
    mockAudio.controller.start = async (audioCfg, opts) => {
      if (!pbpActive && !tickedMidWin && watcherRef) {
        tickedMidWin = true;
        // Simulate PbpWatcher ticking mid-flight during Split -> Windows transition!
        await watcherRef.tick();
      }
      return origAudioStart(audioCfg, opts);
    };

    const app = createApp({
      ddc: {
        run: async (args) => {
          if (args[0] === "set" && args[1] === "0xA5" && args[2] === "512") pbpActive = true;
          if (args[0] === "set" && args[1] === "0xA5" && args[2] === "0") pbpActive = false;
          if (args[0] === "set" && args[1] === "0x60" && args[2] === "17") usbOnMac = false;
          if (args[0] === "get" && args[1] === "0x60") return { ok: true, current: 15 };
          if (args[0] === "get" && args[1] === "0xA5")
            return { ok: true, current: pbpActive ? 256 : 0 };
          return { ok: true };
        },
      },
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
      onModeTransition: (mode) => watcherRef?.syncObservedPbp(mode === "split"),
      displayInspector: async () =>
        makeDisplay(
          pbpActive ? { pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true } : {}
        ),
      usbInspector: async () => ({
        hubAttachedToMac: usbOnMac,
        webcamDetected: usbOnMac,
        monitorLanDetected: usbOnMac,
        peripherals: [],
      }),
    });

    watcherRef = createPbpWatcher({
      getSplitConfig: () => defaultSplitConfig(),
      getAudioConfig: () => defaultAudioConfig(),
      inspectDisplay: async () =>
        makeDisplay(
          pbpActive ? { pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true } : {}
        ),
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
    });

    // Establish initial fullscreen observation (lastPbp = false)
    await watcherRef.tick();
    mockKvm.events.length = 0;
    mockAudio.events.length = 0;

    // 1. Enter Split PBP -> mid-flight watcher.tick() MUST NOT cause duplicate kvm.stop or audio.start
    const splitRes = await app.handle(
      new Request("http://localhost/api/mode/split?sync=1", { method: "POST" })
    );
    expect(splitRes.status).toBe(200);
    expect(tickedMidSplit).toBe(true);
    expect(mockKvm.events).toEqual(["stop"]);
    expect(mockAudio.events).toEqual(["audio:start"]);

    // 2. Exit Split PBP -> Windows (audioOnWindowsMode=true) -> mid-flight watcher.tick() MUST NOT stop audio!
    mockKvm.events.length = 0;
    mockAudio.events.length = 0;
    const winRes = await app.handle(
      new Request("http://localhost/api/mode/windows?sync=1", { method: "POST" })
    );
    expect(winRes.status).toBe(200);
    expect(tickedMidWin).toBe(true);
    expect(mockAudio.events).toEqual(["audio:start"]);
    expect(mockAudio.events).not.toContain("audio:stop");

    rmSync(cfg, { force: true });
  });

  it("auto-flips 48 kHz audio to mac-to-win when USB audio DAC moves off Mac, switches Mac output to BlackHole 2ch, restores output on stop, and guards missing loopback", async () => {
    const peerIp = "192.0.2.65";
    const peerRelay = {
      enabled: true,
      windowsUrl: `http://${peerIp}:3850`,
      token: "relay-secret-bidir-test",
    };
    const audioCfg: AudioShareConfig = {
      ...defaultAudioConfig(),
      windowsHost: peerIp,
      outputDevice: "Studio USB Audio DAC",
      macLoopbackDevice: "BlackHole 2ch",
    };

    const relayPayloads: Array<{ path: string; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      relayPayloads.push({ path: u.pathname, body });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const writtenFiles = new Map<string, string>();
    const outputSwitches: string[] = [];
    let currentMacDefault = "Built-in Speakers";
    let loopbackPresent = true;
    let audioRunning = false;

    const audioCtrl = createAudioController({
      exists: () => true,
      probeHost: async () => true,
      sleepMs: async () => {},
      fetchImpl: fakeFetch,
      inspectMacAudio: async () => ({
        defaultOutput: currentMacDefault,
        outputs: loopbackPresent
          ? ["PHL 499P9", "Built-in Speakers", "BlackHole 2ch"]
          : ["PHL 499P9", "Built-in Speakers"],
        inputs: loopbackPresent ? ["BlackHole 2ch"] : [],
      }),
      setMacOutput: async (dev) => {
        const prev = currentMacDefault;
        outputSwitches.push(dev);
        currentMacDefault = dev;
        return { ok: true, previous: prev, selected: dev };
      },
      writeTextFile: (p, content) => {
        writtenFiles.set(p, content);
      },
      readTextFile: (p) => writtenFiles.get(p) ?? null,
      exec: async (cmd) => {
        if (cmd[0] === "launchctl" && (cmd[1] === "bootstrap" || cmd[1] === "kickstart")) {
          audioRunning = true;
        }
        if (cmd[0] === "launchctl" && (cmd[1] === "kill" || cmd[1] === "bootout")) {
          audioRunning = false;
        }
        if (cmd[0] === "netstat" && cmd[3] === "tcp") {
          return {
            code: 0,
            stdout: audioRunning
              ? `tcp4 0 0 *.${audioCfg.serverPort} *.* LISTEN\ntcp4 0 0 192.0.2.1.${audioCfg.serverPort} ${peerIp}.50123 ESTABLISHED`
              : "Active Internet connections",
            stderr: "",
          };
        }
        if (cmd[0] === "netstat" && cmd[3] === "udp") {
          return {
            code: 0,
            stdout: audioRunning ? `udp4 0 0 *.${audioCfg.macUdpPort} *.*` : "Active Internet connections",
            stderr: "",
          };
        }
        if (cmd[0] === "pgrep") {
          return { code: audioRunning ? 0 : 1, stdout: audioRunning ? "101" : "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    // 1. USB DAC is NOT on Mac -> auto direction selects mac-to-win, routes Mac to BlackHole 2ch, Windows to receiver
    const startRes = await audioCtrl.start(audioCfg, { direction: "auto", peerRelay });
    expect(startRes.ok).toBe(true);
    expect(startRes.direction).toBe("mac-to-win");
    expect(startRes.windowsVia).toBe("windows-relay");
    expect(outputSwitches).toEqual(["BlackHole 2ch"]);
    expect([...writtenFiles.values()].some((v) => v.includes('audioInputDeviceName="BlackHole 2ch"'))).toBe(true);
    expect([...writtenFiles.values()].some((v) => v.trim() === "sender")).toBe(true);
    expect(relayPayloads.at(-1)).toEqual({
      path: "/audio/start",
      body: {
        force: true,
        direction: "mac-to-win",
        targetDevice: "Studio USB Audio DAC",
      },
    });

    // 2. Stop restores Mac output away from BlackHole 2ch back to Built-in Speakers and stops Windows receiver
    const stopRes = await audioCtrl.stop(audioCfg, { peerRelay });
    expect(stopRes.ok).toBe(true);
    expect(currentMacDefault).toBe("Built-in Speakers");
    expect(relayPayloads.at(-1)?.path).toBe("/audio/stop");

    // 3. When BlackHole 2ch is NOT installed, fails gracefully with mac_loopback_missing and restores Windows output
    loopbackPresent = false;
    relayPayloads.length = 0;
    const missingRes = await audioCtrl.start(audioCfg, { direction: "auto", peerRelay });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.direction).toBe("mac-to-win");
    expect(missingRes.error).toBe("mac_loopback_missing");
    expect(relayPayloads.at(-1)?.path).toBe("/audio/stop");
  });

  it("parses netstat TCP/UDP accurately, forces KVM Peer reconnect, kills zombie audio processes, and bounces same-input USB routes", async () => {
    // 1. netstat IPv4/IPv6/mapped-IPv4 parsing with strict IP and port boundaries
    const tcpOut = [
      "Active Internet connections (including servers)",
      "tcp46 0 0 *.24800 *.* LISTEN",
      "tcp4 0 0 *.248001 *.* LISTEN",
      "tcp6 0 0 ::ffff:192.0.2.1.24800 ::ffff:192.0.2.50.51234 ESTABLISHED",
      "tcp4 0 0 192.0.2.1.10999 192.0.2.5.50123 ESTABLISHED",
    ].join("\n");
    expect(parseNetstatTcp(tcpOut, 24800, "192.0.2.5")).toEqual({
      listening: true,
      peerEstablished: false,
    });
    expect(parseNetstatTcp(tcpOut, 24800, "192.0.2.50")).toEqual({
      listening: true,
      peerEstablished: true,
    });
    expect(parseNetstatTcp("tcp4 0 0 *.248001 *.* LISTEN", 24800, "")).toEqual({
      listening: false,
      peerEstablished: false,
    });
    expect(parseNetstatUdp("udp4 0 0 *.10997 *.*\nudp6 0 0 *.109970 *.*", 10997)).toBe(true);
    expect(parseNetstatUdp("udp4 0 0 *.109970 *.*", 10997)).toBe(false);

    // 2. kvm.start() sends force=true when peer isn't connected yet; kvm.stop() still stops peer Relay on fast path
    const peerIp = "192.0.2.77";
    const peerRelay = { enabled: true, windowsUrl: `http://${peerIp}:3850`, token: "tok" };
    const kvmDir = join(
      tmpdir(),
      `panedeck-kvm-force-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    mkdirSync(kvmDir, { recursive: true });
    const kvmPaths = {
      dir: kvmDir,
      settingsFile: join(kvmDir, "Deskflow.conf"),
      layoutFile: join(kvmDir, "deskflow-server.conf"),
      plistPath: join(kvmDir, "org.deskflow.server.plist"),
    };
    const splitCfg: SplitModeConfig = {
      ...defaultSplitConfig(),
      windowsHost: peerIp,
      macScreenName: "primary-host",
      windowsScreenName: "peer-host",
    };
    const kvmRelayCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
    let kvmServerRunning = false;
    let kvmClientConnected = false;
    const kvmCtrl = createKvmController({
      paths: kvmPaths,
      binPath: "/fake/deskflow-core",
      exists: () => true,
      probeHost: async () => true,
      sleepMs: async () => {},
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        kvmRelayCalls.push({ path, body });
        if (path === "/kvm/start") kvmClientConnected = true;
        if (path === "/kvm/stop") kvmClientConnected = false;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      exec: async (cmd) => {
        if (cmd[0] === "launchctl" && (cmd[1] === "bootstrap" || cmd[1] === "kickstart")) {
          kvmServerRunning = true;
        }
        if (cmd[0] === "launchctl" && cmd[1] === "bootout") {
          kvmServerRunning = false;
        }
        if (cmd[0] === "launchctl" && cmd[1] === "print") {
          return { code: kvmServerRunning ? 0 : 1, stdout: kvmServerRunning ? "state = running" : "", stderr: "" };
        }
        if (cmd[0] === "netstat" && cmd[3] === "tcp") {
          const lines = ["Active Internet connections"];
          if (kvmServerRunning) lines.push(`tcp4 0 0 *.${splitCfg.deskflowPort} *.* LISTEN`);
          if (kvmServerRunning && kvmClientConnected) {
            lines.push(`tcp4 0 0 192.0.2.1.${splitCfg.deskflowPort} ${peerIp}.51234 ESTABLISHED`);
          }
          return { code: 0, stdout: lines.join("\n"), stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const kStartRes = await kvmCtrl.start(splitCfg, { peerRelay });
    expect(kStartRes.ok).toBe(true);
    expect(kStartRes.windowsClientConnected).toBe(true);
    expect(kvmRelayCalls.at(-1)).toEqual({ path: "/kvm/start", body: { force: true } });

    // Local process exited, peer Relay is still enabled -> non-manual stop still sends /kvm/stop HTTP
    kvmServerRunning = false;
    kvmRelayCalls.length = 0;
    const kFastStopWithRelay = await kvmCtrl.stop(splitCfg, { peerRelay });
    expect(kFastStopWithRelay.ok).toBe(true);
    expect(kFastStopWithRelay.skippedAlreadyStopped).toBe(true);
    expect(kFastStopWithRelay.windowsSynced).toBe(true);
    expect(kvmRelayCalls.map((c) => c.path)).toEqual(["/kvm/stop"]);

    // Without Peer Relay, non-manual stop stays zero-side-effect fast path
    kvmRelayCalls.length = 0;
    const kFastStopNoRelay = await kvmCtrl.stop(splitCfg);
    expect(kFastStopNoRelay.skippedAlreadyStopped).toBe(true);
    expect(kFastStopNoRelay.windowsSynced).toBe(false);

    // 3. audio.stop() catches & kills zombie SonoBus (unbound UDP, pgrep alive) and cleans Windows Relay on fast path
    const audioRelayCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const audioExecCalls: string[][] = [];
    let zombieSonoBusAlive = true;
    const audioCfg: AudioShareConfig = {
      ...defaultAudioConfig(),
      windowsHost: peerIp,
    };
    const audioCtrl = createAudioController({
      exists: () => true,
      probeHost: async () => true,
      sleepMs: async () => {},
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        audioRelayCalls.push({ path, body });
        return new Response(JSON.stringify({ ok: true, restoredMonitor: true }), { status: 200 });
      }) as typeof fetch,
      exec: async (cmd) => {
        audioExecCalls.push(cmd);
        if (cmd[0] === "netstat") return { code: 0, stdout: "Active Internet connections", stderr: "" };
        if (cmd[0] === "pgrep" && String(cmd[2]).includes("SonoBus")) {
          return { code: zombieSonoBusAlive ? 0 : 1, stdout: zombieSonoBusAlive ? "30002" : "", stderr: "" };
        }
        if (cmd[0] === "pgrep") return { code: 1, stdout: "", stderr: "" };
        if (cmd[0] === "pkill" && String(cmd[3]).includes("SonoBus")) {
          zombieSonoBusAlive = false;
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const zombieStopRes = await audioCtrl.stop(audioCfg, { peerRelay });
    expect(zombieStopRes.ok).toBe(true);
    expect(zombieSonoBusAlive).toBe(false);
    expect(audioExecCalls.some((c) => c[0] === "pkill" && c[3]?.includes("SonoBus"))).toBe(true);
    expect(audioRelayCalls.map((c) => c.path)).toEqual(["/audio/stop"]);

    // Local processes now completely gone -> non-manual audio.stop STILL stops Windows Relay fast
    audioRelayCalls.length = 0;
    const fastStopWithRelay = await audioCtrl.stop(audioCfg, { peerRelay });
    expect(fastStopWithRelay.ok).toBe(true);
    expect(fastStopWithRelay.windowsSynced).toBe(true);
    expect(fastStopWithRelay.windowsVia).toBe("windows-relay");
    expect(fastStopWithRelay.windowsRestoredMonitor).toBe(true);
    expect(audioRelayCalls.map((c) => c.path)).toEqual(["/audio/stop"]);

    // 4. POST /api/usb-route (target: "windows") bounces via USB-C (16 -> 17) when already on 17
    const cfg = tempCfg();
    let currentInput = 17;
    let hubAttached = true;
    const vcpSets: number[] = [];
    const app = createApp({
      ddc: {
        run: async (args) => {
          if (args[0] === "get" && args[1] === "0x60") return { ok: true, current: currentInput };
          if (args[0] === "set" && args[1] === "0x60") {
            const val = Number(args[2]);
            vcpSets.push(val);
            if (currentInput === 16 && val === 17) hubAttached = false;
            currentInput = val;
            return { ok: true };
          }
          return { ok: true };
        },
      },
      kvm: makeMockKvm(false).controller,
      audio: makeMockAudio(false).controller,
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({
        hubAttachedToMac: hubAttached,
        webcamDetected: hubAttached,
        monitorLanDetected: hubAttached,
        peripherals: hubAttached ? ["USB Keyboard"] : [],
      }),
    });
    await app.handle(
      new Request("http://localhost/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modes: { mac: { usbBounceInputVcp: 16 } } }),
      })
    );
    const bounceRes = await app.handle(
      new Request("http://localhost/api/usb-route", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target: "windows" }),
      })
    );
    expect(bounceRes.status).toBe(200);
    const bounceJson = (await bounceRes.json()) as {
      ok: boolean;
      moved: boolean;
      bouncedVia?: string;
    };
    expect(bounceJson.ok).toBe(true);
    expect(bounceJson.moved).toBe(true);
    expect(bounceJson.bouncedVia).toBe("0x10");
    expect(vcpSets).toEqual([16, 17]);

    rmSync(cfg, { force: true });
    rmSync(kvmDir, { recursive: true, force: true });
  });

  it("detects PBP swap USB-hub detach to Peer Host, re-asserts modes.mac.usbVcp, and resyncs audio", async () => {
    const cfg = tempCfg();
    const mockKvm = makeMockKvm(false);
    const mockAudio = makeMockAudio(true);
    const ensureCalls: string[] = [];
    const customAudio: AudioController = {
      ...mockAudio.controller,
      ensureMacOutput: async (audioCfg) => {
        ensureCalls.push(audioCfg.outputDevice);
        return { ok: true, selected: audioCfg.outputDevice };
      },
    };
    const peerWrites: Array<{ code: string; value: number }> = [];
    let currentLayoutIsMacRight = false;
    let hubAttached = true;

    const app = createApp({
      ddc: {
        run: async () => ({ ok: false, error: "No responsive external DDC endpoint available" }),
      },
      displayInspector: async () =>
        makeDisplay({ pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true }),
      usbInspector: async () => ({
        hubAttachedToMac: hubAttached,
        webcamDetected: hubAttached,
        monitorLanDetected: hubAttached,
        peripherals: hubAttached ? ["USB Keyboard"] : [],
      }),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url);
        if (u.pathname === "/vcp" && init?.method === "POST") {
          const parsed = JSON.parse(String(init.body)) as { code: string; value: number };
          peerWrites.push(parsed);
          if (parsed.code.toUpperCase() === "0XF6") {
            currentLayoutIsMacRight = !currentLayoutIsMacRight;
            hubAttached = !currentLayoutIsMacRight;
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (u.pathname === "/vcp" && (init?.method ?? "GET") === "GET") {
          const code = (u.searchParams.get("code") ?? "").toUpperCase();
          if (code === "0XA5") {
            return new Response(JSON.stringify({ ok: true, code: 0xa5, current: 256, max: 512 }), {
              status: 200,
            });
          }
          if (code === "0X60") {
            return new Response(
              JSON.stringify({
                ok: true,
                code: 0x60,
                current: currentLayoutIsMacRight ? 17 : 16,
                max: 255,
              }),
              { status: 200 }
            );
          }
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      kvm: mockKvm.controller,
      audio: customAudio,
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            modules: {
              pbp: true,
              kvm: true,
              kvmProvider: "deskflow",
              audio: true,
              audioProvider: "sonobus-aoo",
              peerRelay: true,
            },
            modes: {
              mac: { inputVcp: 16, usbVcp: "0xE7", usbValue: 1 },
              windows: { inputVcp: 17 },
            },
            split: { layout: "mac-left" },
            audio: { outputDevice: "USB Studio DAC" },
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.200:3850", token: "tok" },
          }),
        })
      );

      // Swap mac-left -> mac-right: monitor detaches USB to peer, audio re-syncs
      const swapRightRes = await app.handle(
        new Request("http://localhost/api/kvm/swap-layout", { method: "POST" })
      );
      expect(swapRightRes.status).toBe(200);
      const swapRight = (await swapRightRes.json()) as {
        layout: string;
        pbpSwapped: boolean;
        usbMovedToPeer: boolean;
        usbHub: { hubAttachedToMac: boolean };
        audio?: { active: boolean };
      };
      expect(swapRight.layout).toBe("mac-right");
      expect(swapRight.pbpSwapped).toBe(true);
      expect(swapRight.usbMovedToPeer).toBe(true);
      expect(swapRight.usbHub.hubAttachedToMac).toBe(false);
      expect(swapRight.audio?.active).toBe(true);
      expect(peerWrites).toContainEqual({ code: "0xE7", value: 1 });
      expect(mockAudio.events).toContain("audio:start");

      // Swap mac-right -> mac-left: USB returns to Primary Host, ensureMacOutput restores output device & audio resyncs
      ensureCalls.length = 0;
      mockAudio.events.length = 0;
      const swapLeftRes = await app.handle(
        new Request("http://localhost/api/kvm/swap-layout", { method: "POST" })
      );
      expect(swapLeftRes.status).toBe(200);
      const swapLeft = (await swapLeftRes.json()) as {
        layout: string;
        pbpSwapped: boolean;
        usbMovedToPeer: boolean;
        usbHub: { hubAttachedToMac: boolean };
      };
      expect(swapLeft.layout).toBe("mac-left");
      expect(swapLeft.pbpSwapped).toBe(true);
      expect(swapLeft.usbMovedToPeer).toBe(false);
      expect(swapLeft.usbHub.hubAttachedToMac).toBe(true);
      expect(ensureCalls).toEqual(["USB Studio DAC"]);
      expect(mockAudio.events).toContain("audio:start");
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("parses Windows 4-col netstat and Linux ss -Htan outputs accurately", () => {
    const winOut = [
      "  TCP    0.0.0.0:24800          0.0.0.0:0              LISTENING",
      "  TCP    192.0.2.1:24800        192.0.2.50:51234       ESTABLISHED",
    ].join("\n");
    expect(parseNetstatTcp(winOut, 24800, "192.0.2.50")).toEqual({
      listening: true,
      peerEstablished: true,
    });

    const ssOut = [
      "LISTEN 0      128    0.0.0.0:24800      0.0.0.0:*",
      "ESTAB  0      0      [::ffff:192.0.2.1]:24800 [::ffff:192.0.2.50]:51234",
    ].join("\n");
    expect(parseNetstatTcp(ssOut, 24800, "192.0.2.50")).toEqual({
      listening: true,
      peerEstablished: true,
    });
  });

  it("renders Deskflow v1.27 anti-ping-pong switchDelay, corner deadzones, heartbeat, and auto-retries kickstart once on crash", async () => {
    const split: SplitModeConfig = {
      ...defaultSplitConfig(),
      macScreenName: "macmini",
      windowsScreenName: "AKLKBQX",
      swapCmdCtrlOnWindows: true,
    };
    const settings = renderDeskflowSettings(split);
    expect(settings).toContain("defaultLockToComputerState=false");
    expect(settings).toContain("enableSwitchDelay=true");
    expect(settings).toContain("switchDelay=250");
    expect(settings).toContain("enableHeartbeat=true");
    expect(settings).toContain("heartbeat=5000");
    expect(settings).toContain("relativeMouseMoves=true");
    expect(settings).toContain("win32KeepForeground=false");
    expect(settings).toContain("switchCornerSize=24");
    expect(settings).toContain("switchCornerTopLeft=true");
    expect(settings).toContain("switchCornerBottomRight=true");

    const lockedSettings = renderDeskflowSettings(split, undefined, { defaultLockToComputer: true });
    expect(lockedSettings).toContain("defaultLockToComputerState=true");

    const layout = renderDeskflowLayout(split);
    expect(layout).toContain("keystroke(F13) = switchToScreen(macmini)");
    expect(layout).toContain("keystroke(F14) = lockCursorToScreen(toggle)");
    expect(layout).toContain("keystroke(F15) = switchToScreen(AKLKBQX)");
    expect(layout).toContain("keystroke(alt+control+l) = lockCursorToScreen(toggle)");
    expect(layout).toContain("keystroke(control+super+right) = switchInDirection(right)");
    expect(layout).toContain("keystroke(control+super+left) = switchInDirection(left)");
    expect(layout).not.toContain("ScrollLock");
    expect(layout).not.toContain("switchDelay");
    expect(layout).not.toContain("switchCorners");
    expect(layout).not.toContain("switchCornerSize");
    expect(layout).not.toContain("relativeMouseMoves");
    expect(layout).not.toContain("win32KeepForeground");
    expect(layout).not.toContain("screenSaverSync");

    const dir = join(tmpdir(), `panedeck-kvm-retry-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    let kickstartCount = 0;
    const kvm = createKvmController({
      paths: {
        dir,
        settingsFile: join(dir, "Deskflow.conf"),
        layoutFile: join(dir, "deskflow-server.conf"),
        plistPath: join(dir, "org.deskflow.server.plist"),
      },
      exists: () => true,
      sleepMs: async () => {},
      probeHost: async () => false,
      exec: async (cmd) => {
        if (cmd[0] === "launchctl" && cmd[1] === "print") {
          return { code: 0, stdout: "state = waiting", stderr: "" };
        }
        if (cmd[0] === "launchctl" && cmd[1] === "kickstart") {
          kickstartCount++;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd[0] === "netstat") {
          // Simulate event-queue crash on first kickstart, healthy listen on retry #2
          const listening = kickstartCount >= 2;
          return {
            code: 0,
            stdout: listening ? "tcp4 0 0 *.24800 *.* LISTEN" : "",
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    try {
      const res = await kvm.start(split, { manual: true });
      expect(kickstartCount).toBe(2);
      expect(res.ok).toBe(true);
      expect(res.running).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prevents phantom local 0x60=17 from locking /api/kvm/swap-layout on mac-right when Peer Relay / USB confirm mac-left", async () => {
    const cfg = tempCfg();
    let hubOnMac = false;
    const mockKvm = makeMockKvm(true);
    const app = createApp({
      ddc: {
        run: async (args) => {
          if (args[0] === "get" && args[1] === "0x60") {
            // Degraded Mac USB-C DDC returns stale phantom 17 even after hardware swap
            return { ok: true, current: 17, max: 19 };
          }
          if (args[0] === "set" && args[1] === "0xF6") {
            hubOnMac = true;
            return { ok: true };
          }
          if (args[0] === "status") {
            return { ok: true, values: { "0x60": { code: 0x60, current: 17, max: 19, type: 0 } } };
          }
          return { ok: true };
        },
      },
      kvm: mockKvm.controller,
      audio: makeMockAudio(false).controller,
      authDisabled: true,
      configPath: cfg,
      displayInspector: async () =>
        makeDisplay({ pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true }),
      usbInspector: async () => ({
        hubAttachedToMac: hubOnMac,
        webcamDetected: hubOnMac,
        monitorLanDetected: hubOnMac,
        peripherals: hubOnMac ? ["Keychron"] : [],
      }),
      fetchImpl: (async (url: string | URL) => {
        const u = String(url);
        if (u.endsWith("/health")) {
          return new Response(JSON.stringify({ ok: true, version: "3.3.0" }), { status: 200 });
        }
        if (u.includes("/vcp?code=0x60") || u.includes("/vcp?code=0x60".toLowerCase())) {
          return new Response(JSON.stringify({ ok: true, code: 0x60, current: 16, max: 19 }), {
            status: 200,
          });
        }
        if (u.endsWith("/vcp")) {
          hubOnMac = true;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            modes: { mac: { inputVcp: 16 }, windows: { inputVcp: 17 } },
            split: { layout: "mac-right" },
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.200:3850", token: "tok" },
          }),
        })
      );

      const swapRes = await app.handle(
        new Request("http://localhost/api/kvm/swap-layout", { method: "POST" })
      );
      expect(swapRes.status).toBe(200);
      const swapJson = (await swapRes.json()) as {
        layout: string;
        pbpSwapped: boolean;
        usbHub: { hubAttachedToMac: boolean };
      };
      expect(swapJson.pbpSwapped).toBe(true);
      expect(swapJson.usbHub.hubAttachedToMac).toBe(true);
      expect(swapJson.layout).toBe("mac-left");
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("resolves LaunchAgent plists from configured serverLabel/receiverLabel and extracts Eden JSON errors cleanly", async () => {
    const existingFiles = new Set([
      "/Applications/SonoBus.app/Contents/MacOS/SonoBus",
      "/tmp/test-home/.local/bin/aoo-lan-server",
      "/tmp/test-home/.config/panedeck/audio/secret",
      "/tmp/test-home/Library/LaunchAgents/org.displaycontrol.aooserver.plist",
      "/tmp/test-home/Library/LaunchAgents/org.sonobus.receiver.plist",
      "/tmp/test-home/Library/Application Support/SonoBus/display-audio-sender.sonobus",
    ]);
    let aooRunning = false;
    let macReceiverRunning = false;
    const bootstrapped: string[] = [];
    const writtenFiles: Record<string, string> = {};

    const audio = createAudioController({
      paths: {
        secretFile: "/tmp/test-home/.config/panedeck/audio/secret",
        roleFile: "/tmp/test-home/.config/panedeck/audio/role",
        aooServerBin: "/tmp/test-home/.local/bin/aoo-lan-server",
        receiverRunner: "/tmp/test-home/.local/bin/run-mac-sonobus-receiver.sh",
        aooServerPlist: "/tmp/test-home/Library/LaunchAgents/dev.panedeck.aooserver.plist",
        receiverPlist: "/tmp/test-home/Library/LaunchAgents/dev.panedeck.audio-receiver.plist",
        setupFile: "/tmp/test-home/Library/Application Support/SonoBus/panedeck-audio-receiver.sonobus",
        senderSetupFile: "/tmp/test-home/Library/Application Support/SonoBus/panedeck-audio-sender.sonobus",
      },
      exists: (p) => existingFiles.has(p),
      probeHost: async () => false,
      sleepMs: async () => {},
      inspectMacAudio: async () => ({
        defaultOutput: "Mac mini Speakers",
        outputs: ["Mac mini Speakers", "BlackHole 2ch"],
        inputs: ["BlackHole 2ch"],
      }),
      setMacOutput: async (name) => ({ ok: true, selected: name }),
      writeTextFile: (p, c) => {
        writtenFiles[p] = c;
      },
      readTextFile: (p) => writtenFiles[p] ?? null,
      exec: async (cmd) => {
        if (cmd[0] === "launchctl" && cmd[1] === "print") return { code: 1, stdout: "", stderr: "not loaded" };
        if (cmd[0] === "launchctl" && cmd[1] === "bootstrap") {
          bootstrapped.push(cmd[3] ?? "");
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd[0] === "launchctl" && cmd[1] === "kickstart") {
          if (cmd[3]?.includes("aooserver")) aooRunning = true;
          if (cmd[3]?.includes("sonobus")) macReceiverRunning = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd[0] === "netstat" && cmd[3] === "tcp") {
          return {
            code: 0,
            stdout: aooRunning ? "tcp4 0 0 *.10999 *.* LISTEN\n" : "",
            stderr: "",
          };
        }
        if (cmd[0] === "netstat" && cmd[3] === "udp") {
          return {
            code: 0,
            stdout: macReceiverRunning ? "udp4 0 0 *.10997 *.*\n" : "",
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    const audioCfg: AudioShareConfig = {
      ...defaultAudioConfig(),
      outputDevice: "Scarlett 2i2 4th Gen",
      serverLabel: "org.displaycontrol.aooserver",
      receiverLabel: "org.sonobus.receiver",
    };

    const stBefore = await audio.getStatus(audioCfg);
    expect(stBefore.installed).toBe(true);

    const res = await audio.start(audioCfg, { manual: true, direction: "auto" });
    expect(res.ok).toBe(true);
    expect(res.direction).toBe("mac-to-win");
    expect(bootstrapped).toContain("/tmp/test-home/Library/LaunchAgents/org.displaycontrol.aooserver.plist");
    expect(bootstrapped).toContain("/tmp/test-home/Library/LaunchAgents/org.sonobus.receiver.plist");
    expect(
      writtenFiles["/tmp/test-home/Library/Application Support/SonoBus/display-audio-sender.sonobus"]
    ).toContain("BlackHole 2ch");

    expect(extractEdenError({ ok: false, error: "audio_bridge_not_installed" }, "fallback")).toBe(
      "audio_bridge_not_installed"
    );
    expect(extractEdenError({ message: "timeout" }, "fallback")).toBe("timeout");
    expect(extractEdenError("raw_error", "fallback")).toBe("raw_error");
    expect(extractEdenError({}, "fallback")).toBe("fallback");
  });

  it("probes Windows and resyncs LAN audio when peer comes online even with software KVM disabled", async () => {
    const mockKvm = makeMockKvm(false);
    const mockAudio = makeMockAudio(true);
    mockKvm.setWindowsReachable(false);
    mockAudio.setWindowsReachable(false);

    const watcher = createPbpWatcher({
      getSplitConfig: () => defaultSplitConfig(),
      getAudioConfig: () => ({ ...defaultAudioConfig(), autoManageWithMode: true }),
      getModulesConfig: () => ({
        ...defaultModulesConfig(),
        kvm: false,
        kvmProvider: "hardware-usb",
        audio: true,
        audioProvider: "sonobus-aoo",
      }),
      inspectDisplay: async () =>
        makeDisplay({ pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true }),
      kvm: mockKvm.controller,
      audio: mockAudio.controller,
    });

    await watcher.tick();
    expect(mockAudio.events).not.toContain("audio:sync-win");

    mockKvm.setWindowsReachable(true);
    mockAudio.setWindowsReachable(true);
    await watcher.tick();
    expect(mockAudio.events).toContain("audio:sync-win");
  });

  it("supports layoutOnly flip without hardware 0xF6 write, keeps GET /api/state read-only, and guards 0xF6 VCP sync by pbpDetected", async () => {
    const cfg = join(tmpdir(), `panedeck-layout-sync-${Date.now()}.json`);
    const mockKvm = makeMockKvm(true);
    let ddcWriteCount = 0;
    let pbpActive = true;

    const app = createApp({
      port: 0,
      ddc: {
        async run(args) {
          if (args[0] === "set") ddcWriteCount++;
          if (args[0] === "status") {
            return {
              ok: true,
              values: {
                "0x60": { code: 0x60, current: 16, max: 19, type: 0 },
                "0xA5": { code: 0xa5, current: pbpActive ? 256 : 0, max: 65535, type: 0 },
              },
            };
          }
          return { ok: true };
        },
      },
      kvm: mockKvm.controller,
      audio: makeMockAudio(false).controller,
      authDisabled: true,
      configPath: cfg,
      displayInspector: async () =>
        makeDisplay({
          pixelWidth: pbpActive ? 2560 : 5120,
          resolution: pbpActive ? "2560 × 1440" : "5120 × 1440",
          pbpDetected: pbpActive,
        }),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: true,
        monitorLanDetected: false,
        peripherals: ["Keychron"],
      }),
      fetchImpl: (async (url: string | URL) => {
        const u = String(url);
        if (u.endsWith("/health")) {
          return new Response(JSON.stringify({ ok: true, version: "3.3.0" }), { status: 200 });
        }
        if (u.includes("/vcp?code=0x60") || u.includes("/vcp/batch")) {
          return new Response(
            JSON.stringify({
              ok: true,
              code: 0x60,
              current: 16,
              max: 19,
              values: {
                "0x60": { code: 0x60, current: 16, max: 19, type: 0 },
                "0xA5": { code: 0xa5, current: pbpActive ? 256 : 0, max: 65535, type: 0 },
              },
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            modes: { mac: { inputVcp: 16 }, windows: { inputVcp: 17 } },
            split: { layout: "mac-left" },
          }),
        })
      );

      // 1. layoutOnly swap flips UI/KVM layout without sending any DDC set command
      const flipRes = await app.handle(
        new Request("http://localhost/api/kvm/swap-layout", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ layoutOnly: true }),
        })
      );
      expect(flipRes.status).toBe(200);
      const flipJson = (await flipRes.json()) as {
        ok: boolean;
        layout: string;
        layoutOnly?: boolean;
        pbpSwapped: boolean;
      };
      expect(flipJson.ok).toBe(true);
      expect(flipJson.layoutOnly).toBe(true);
      expect(flipJson.pbpSwapped).toBe(false);
      expect(flipJson.layout).toBe("mac-right");
      expect(ddcWriteCount).toBe(0);

      // 2. Subsequent GET /api/state must remain read-only and NOT revert mac-right back to mac-left
      const afterFlipStateRes = await app.handle(new Request("http://localhost/api/state"));
      expect(afterFlipStateRes.status).toBe(200);
      const afterFlipState = (await afterFlipStateRes.json()) as { config: { split: { layout: string } } };
      expect(afterFlipState.config.split.layout).toBe("mac-right");

      // 3. POST /api/vcp 0xF6=1 while NOT in PBP must NOT mutate split.layout
      pbpActive = false;
      const nonPbpVcpRes = await app.handle(
        new Request("http://localhost/api/vcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "0xF6", value: 1 }),
        })
      );
      expect(nonPbpVcpRes.status).toBe(200);
      const stateAfterNonPbpVcp = (await (
        await app.handle(new Request("http://localhost/api/state"))
      ).json()) as { config: { split: { layout: string } } };
      expect(stateAfterNonPbpVcp.config.split.layout).toBe("mac-right");

      // 4. POST /api/vcp 0xF6=1 while in PBP DOES toggle split.layout
      pbpActive = true;
      const pbpVcpRes = await app.handle(
        new Request("http://localhost/api/vcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "0xF6", value: 1 }),
        })
      );
      expect(pbpVcpRes.status).toBe(200);
      const stateAfterPbpVcp = (await (
        await app.handle(new Request("http://localhost/api/state"))
      ).json()) as { config: { split: { layout: string } } };
      expect(stateAfterPbpVcp.config.split.layout).toBe("mac-left");
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("restarts Deskflow and applies cursor lock via launchctl kill SIGKILL + kickstart without -k", async () => {
    const split: SplitModeConfig = {
      ...defaultSplitConfig(),
      macScreenName: "macmini",
      windowsScreenName: "AKLKBQX",
    };
    const dir = join(tmpdir(), `panedeck-kvm-fastkick-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const cmds: string[][] = [];
    let running = true;
    const midRestartState: { captured?: boolean; locked?: boolean | null; manualOverride?: string | null } = {};
    const settingsFile = join(dir, "Deskflow.conf");

    const kvm = createKvmController({
      paths: {
        dir,
        settingsFile,
        layoutFile: join(dir, "deskflow-server.conf"),
        plistPath: join(dir, "org.deskflow.server.plist"),
      },
      exists: () => true,
      sleepMs: async () => {},
      probeHost: async () => false,
      exec: async (cmd) => {
        cmds.push(cmd);
        if (cmd[0] === "launchctl" && cmd[1] === "print") {
          return { code: 0, stdout: running ? "state = running" : "state = waiting", stderr: "" };
        }
        if (cmd[0] === "launchctl" && cmd[1] === "kill" && cmd[2] === "SIGKILL") {
          running = false;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd[0] === "launchctl" && cmd[1] === "kickstart") {
          if (!midRestartState.captured && !running && cmds.filter((c) => c[1] === "kickstart").length >= 3) {
            const st = await kvm.getStatus(split);
            midRestartState.captured = true;
            midRestartState.locked = st.gameLock?.locked ?? null;
            midRestartState.manualOverride = st.gameLock?.manualOverride ?? null;
          }
          running = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd[0] === "netstat" && cmd[3] === "tcp") {
          return {
            code: 0,
            stdout: running ? "tcp4 0 0 *.24800 *.* LISTEN" : "",
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    try {
      const restartRes = await kvm.restart(split, { manual: true });
      expect(restartRes.ok).toBe(true);
      expect(restartRes.running).toBe(true);

      const lockRes = await kvm.setCursorLock?.("on", split);
      expect(lockRes?.ok).toBe(true);
      expect(lockRes?.gameLock.locked).toBe(true);
      expect(readFileSync(settingsFile, "utf8")).toContain("defaultLockToComputerState=true");

      // Concurrent getStatus() while restart is mid-flight (running=false) must NOT clear gameLock state
      const secondRestart = await kvm.restart(split, { manual: true });
      expect(secondRestart.ok).toBe(true);
      expect(midRestartState.captured).toBe(true);
      expect(midRestartState.locked).toBe(true);
      expect(midRestartState.manualOverride).toBe("on");

      // Never use `launchctl kickstart -k` (which hits Deskflow's 15s SIGTERM ExitTimeOut stall)
      expect(cmds.some((c) => c[0] === "launchctl" && c[1] === "kickstart" && c.includes("-k"))).toBe(false);
      expect(cmds.filter((c) => c[0] === "launchctl" && c[1] === "kill" && c.includes("SIGKILL")).length).toBeGreaterThanOrEqual(3);
      expect(cmds.filter((c) => c[0] === "launchctl" && c[1] === "kickstart" && !c.includes("-k")).length).toBeGreaterThanOrEqual(3);
    } finally {
      kvm.stopGameLock?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates and forwards POST /api/kvm/cursor-lock mode and target parameters", async () => {
    const cfg = tempCfg();
    const calls: Array<{ mode: string; target?: string }> = [];
    const baseKvm = makeMockKvm(true).controller;
    const app = createApp({
      authDisabled: true,
      configPath: cfg,
      kvm: {
        ...baseKvm,
        setCursorLock: async (mode, split, _peer, target) => {
          calls.push({ mode, target });
          const activeScreen =
            target === "windows" ? (split?.windowsScreenName ?? "AKLKBQX") : (split?.macScreenName ?? "macmini");
          const locked = mode === "on";
          return {
            ok: true,
            gameLock: {
              enabled: true,
              locked,
              reason: locked ? "manual" : null,
              processName: null,
              manualOverride: locked ? "on" : mode === "off" ? "off" : null,
              activeScreen,
              lockedScreen: locked ? activeScreen : null,
            },
          };
        },
      },
      audio: makeMockAudio(false).controller,
    });

    try {
      const badTarget = await app.handle(
        new Request("http://localhost/api/kvm/cursor-lock", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode: "keep", target: "linux" }),
        })
      );
      expect(badTarget.status).toBe(400);

      const winSwitch = await app.handle(
        new Request("http://localhost/api/kvm/cursor-lock", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ target: "windows" }),
        })
      );
      expect(winSwitch.status).toBe(200);
      const winJson = (await winSwitch.json()) as {
        ok: boolean;
        gameLock: { activeScreen: string };
      };
      expect(winJson.ok).toBe(true);
      expect(calls).toEqual([{ mode: "keep", target: "windows" }]);
    } finally {
      rmSync(cfg, { force: true });
    }
  });

  it("uses native inspectLocalSockets fast path for KVM and Audio without spawning netstat/lsof, and keeps defaultLockToComputerState=false on darwin+ddc", async () => {
    const dir = join(tmpdir(), `panedeck-native-sock-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    let execCalled = 0;
    const netPortsCalls: string[] = [];
    const peerIp = "192.168.8.200";
    const split = {
      ...defaultSplitConfig(),
      windowsHost: peerIp,
      macScreenName: "macmini",
      windowsScreenName: "AKLKBQX",
    };

    const macAdapter = createPlatformAdapter("darwin", {
      ddc: {
        run: async (args) => {
          netPortsCalls.push(args.join(" "));
          return {
            ok: true,
            via: "libproc",
            tcp: [
              { pid: 100, proc: "deskflow-core", localPort: 24800, remoteIp: "0.0.0.0", remotePort: 0, state: "LISTEN" },
              { pid: 100, proc: "deskflow-core", localPort: 24800, remoteIp: peerIp, remotePort: 54321, state: "ESTABLISHED" },
              { pid: 101, proc: "aoo-lan-server", localPort: 10999, remoteIp: "0.0.0.0", remotePort: 0, state: "LISTEN" },
              { pid: 101, proc: "aoo-lan-server", localPort: 10999, remoteIp: peerIp, remotePort: 54322, state: "ESTABLISHED" },
            ],
            udp: [{ pid: 102, proc: "SonoBus", localPort: 10997 }],
          };
        },
      },
    });

    const settingsFile = join(dir, "Deskflow.conf");
    const layoutFile = join(dir, "deskflow-server.conf");
    const kvmCtrl = createKvmController({
      paths: {
        dir,
        settingsFile,
        layoutFile,
        plistPath: join(dir, "org.deskflow.server.plist"),
      },
      platformAdapter: macAdapter,
      ddc: { run: async () => ({ ok: true }) },
      exists: () => true,
      probeHost: async () => true,
      exec: async () => {
        execCalled++;
        return { code: 1, stdout: "", stderr: "should_not_run_netstat_or_lsof" };
      },
    });

    const audioCtrl = createAudioController({
      platformAdapter: macAdapter,
      exists: () => true,
      probeHost: async () => true,
      inspectMacAudio: async () => ({
        defaultOutput: "Scarlett 2i2 4th Gen",
        outputs: ["Scarlett 2i2 4th Gen", "BlackHole 2ch"],
        inputs: ["BlackHole 2ch"],
      }),
      exec: async () => {
        execCalled++;
        return { code: 1, stdout: "", stderr: "should_not_run_netstat_or_lsof" };
      },
    });

    try {
      const audioCfg = { ...defaultAudioConfig(), windowsHost: peerIp };
      const [kvmStatus, audioStatus] = await Promise.all([
        kvmCtrl.getStatus(split),
        audioCtrl.getStatus(audioCfg),
      ]);
      expect(kvmStatus.serverRunning).toBe(true);
      expect(kvmStatus.windowsClientConnected).toBe(true);
      expect(audioStatus.aooServerRunning).toBe(true);
      expect(audioStatus.macReceiverRunning).toBe(true);
      expect(audioStatus.windowsPeerConnected).toBe(true);
      expect(audioStatus.state).toBe("streaming");
      expect(execCalled).toBe(0);
      expect(netPortsCalls.length).toBe(2);

      // Cached read within 500ms coalesces without invoking native worker again
      await audioCtrl.getStatus(audioCfg);
      expect(netPortsCalls.length).toBe(2);

      // With ddc present on darwin, writeConfigs keeps defaultLockToComputerState=false
      await kvmCtrl.writeConfigs(split, "deskflow");
      expect(readFileSync(settingsFile, "utf8")).toContain("defaultLockToComputerState=false");
      expect(readFileSync(layoutFile, "utf8")).toContain("keystroke(F13) = switchToScreen(macmini)");
      expect(readFileSync(layoutFile, "utf8")).toContain("keystroke(F15) = switchToScreen(AKLKBQX)");
    } finally {
      kvmCtrl.stopGameLock?.();
      macAdapter.close?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("invalidates macOS native socket cache cleanly across mutations, avoids joining stale in-flight polls on fresh reads, and syncs gameLock on non-darwin kvm.stop", async () => {
    let callIdx = 0;
    let releaseFirstPoll!: () => void;
    const firstPollGate = new Promise<void>((resolve) => {
      releaseFirstPoll = resolve;
    });

    const macAdapter = createPlatformAdapter("darwin", {
      ddc: {
        run: async () => {
          const idx = ++callIdx;
          if (idx === 1) {
            await firstPollGate;
            return {
              ok: true,
              via: "libproc",
              tcp: [{ pid: 1, proc: "deskflow-core", localPort: 24800, remoteIp: "0.0.0.0", remotePort: 0, state: "LISTEN" }],
              udp: [],
            };
          }
          return {
            ok: true,
            via: "libproc",
            tcp: [],
            udp: [],
          };
        },
      },
    });

    try {
      // 1. Cached poll #1 starts, meanwhile fresh poll (useCache: false) must NOT join #1 and must read latest
      const p1 = macAdapter.inspectLocalSockets!([24800], { useCache: true });
      const pFresh = await macAdapter.inspectLocalSockets!([24800], { useCache: false });
      expect(callIdx).toBe(2);
      expect(pFresh?.tcp).toEqual([]);

      // Invalidate cache before p1 resolves -> new useCache poll must bypass stale in-flight p1 AND p1 resolving later must NOT overwrite fresh cache
      macAdapter.invalidateLocalSocketsCache?.();
      const postInvalidationWhileInflight = await macAdapter.inspectLocalSockets!([24800], { useCache: true });
      expect(callIdx).toBe(3);
      expect(postInvalidationWhileInflight?.tcp).toEqual([]);

      releaseFirstPoll();
      const r1 = await p1;
      expect(r1?.tcp.length).toBe(1);

      const postResolveCached = await macAdapter.inspectLocalSockets!([24800], { useCache: true });
      expect(callIdx).toBe(3);
      expect(postResolveCached?.tcp).toEqual([]);
    } finally {
      macAdapter.close?.();
    }

    // 2. Non-darwin kvm.stop syncs gameLock to stopped (clears locked + manualOverride immediately)
    const dir = join(tmpdir(), `panedeck-linux-stop-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const peerIp = "192.168.8.200";
    const split = { ...defaultSplitConfig(), windowsHost: peerIp };
    let serviceRunning = true;
    const linuxAdapter = createPlatformAdapter("linux");
    linuxAdapter.startKvmService = async () => {
      serviceRunning = true;
      return { ok: true };
    };
    linuxAdapter.stopKvmService = async () => {
      serviceRunning = false;
      return { ok: true };
    };
    linuxAdapter.getKvmServiceStatus = async () => ({
      installed: true,
      running: serviceRunning,
      manager: "systemd",
    });
    linuxAdapter.inspectLocalSockets = async () =>
      serviceRunning
        ? {
            tcp: [
              { pid: 10, proc: "deskflow", localPort: 24800, remoteIp: "0.0.0.0", remotePort: 0, state: "LISTEN" },
              { pid: 10, proc: "deskflow", localPort: 24800, remoteIp: peerIp, remotePort: 50000, state: "ESTABLISHED" },
            ],
            udp: [],
          }
        : { tcp: [], udp: [] };

    const linuxKvm = createKvmController({
      paths: {
        dir,
        settingsFile: join(dir, "Deskflow.conf"),
        layoutFile: join(dir, "deskflow-server.conf"),
        plistPath: join(dir, "deskflow.service"),
      },
      platformAdapter: linuxAdapter,
      probeHost: async () => true,
      sleepMs: async () => {},
    });

    try {
      const started = await linuxKvm.start(split);
      expect(started.ok).toBe(true);
      const locked = await linuxKvm.setCursorLock!("on", split);
      expect(locked.ok).toBe(true);
      expect(locked.gameLock.locked).toBe(true);
      expect(locked.gameLock.manualOverride).toBe("on");

      const stopped = await linuxKvm.stop(split);
      expect(stopped.ok).toBe(true);
      expect(stopped.running).toBe(false);

      // Next setCursorLock("toggle") before getStatus() sees cleared state (false -> true, not stale true -> false)
      const afterStopToggle = await linuxKvm.setCursorLock!("toggle", split);
      expect(afterStopToggle.gameLock.locked).toBe(true);
      expect(afterStopToggle.gameLock.manualOverride).toBe("on");
    } finally {
      linuxKvm.stopGameLock?.();
      linuxAdapter.close?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops Deskflow automatically when swap-layout detaches USB to peer and raises clipboardSize=16", async () => {
    const settings = renderDeskflowSettings(defaultSplitConfig(), {
      dir: "/tmp/df",
      settingsFile: "/tmp/df/Deskflow.conf",
      layoutFile: "/tmp/df/deskflow-server.conf",
      plistPath: "/tmp/df/org.deskflow.server.plist",
    });
    expect(settings).toContain("clipboardSize=16");

    const cfg = tempCfg();
    const mockKvm = makeMockKvm(true);
    let hubAttached = true;
    const app = createApp({
      ddc: {
        run: async (args) => {
          if (args[0] === "set" && String(args[1]).toUpperCase() === "0XF6") {
            hubAttached = false;
          }
          return { ok: true };
        },
      },
      displayInspector: async () => makeDisplay({ pixelWidth: 2560, resolution: "2560 × 1440", pbpDetected: true }),
      usbInspector: async () => ({
        hubAttachedToMac: hubAttached,
        webcamDetected: hubAttached,
        monitorLanDetected: hubAttached,
        peripherals: hubAttached ? ["USB Keyboard"] : [],
      }),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url);
        if (u.pathname === "/vcp" && init?.method === "POST") {
          const parsed = JSON.parse(String(init.body)) as { code: string; value: number };
          if (parsed.code.toUpperCase() === "0XF6") hubAttached = false;
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      kvm: mockKvm.controller,
      audio: makeMockAudio(false).controller,
      authDisabled: true,
      configPath: cfg,
      sleepMs: async () => {},
    });

    try {
      await app.handle(
        new Request("http://localhost/api/config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            modules: { pbp: true, kvm: true, kvmProvider: "deskflow", peerRelay: true },
            modes: { mac: { inputVcp: 16 }, windows: { inputVcp: 17 } },
            split: { layout: "mac-left", pbpSwapVcp: "0xF6", pbpSwapValue: 1 },
            peerRelay: { enabled: true, windowsUrl: "http://192.0.2.200:3850", token: "tok" },
          }),
        })
      );
      const swapRes = await app.handle(new Request("http://localhost/api/kvm/swap-layout", { method: "POST" }));
      expect(swapRes.status).toBe(200);
      expect(mockKvm.events).toContain("stop");
      expect(mockKvm.events).not.toContain("restart:mac-right");
    } finally {
      rmSync(cfg, { force: true });
    }
  });
});
