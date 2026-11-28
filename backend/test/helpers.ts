import type { AudioController, AudioStatus, ManualOverride } from "../src/audio";
import type { AudioShareConfig, SplitModeConfig } from "../src/config";
import type { DisplaySummary } from "../src/ddc";
import type { KvmController, KvmManualOverride, KvmStatus, PbpWatcherState } from "../src/kvm";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function tempCfg(): string {
  return join(
    tmpdir(),
    `panedeck-test-${Date.now()}-${Math.random().toString(16).slice(2)}.json`
  );
}

export function makeMockAudio(initialActive = false) {
  let active = initialActive;
  let windowsReachable = true;
  let windowsPeerConnected = initialActive;
  let manualOverride: ManualOverride = null;
  const events: string[] = [];

  const controller: AudioController = {
    async getStatus(cfg: AudioShareConfig): Promise<AudioStatus> {
      return {
        installed: true,
        aooServerRunning: active,
        macReceiverRunning: active,
        windowsReachable,
        windowsPeerConnected: active && windowsReachable && windowsPeerConnected,
        active,
        state:
          active && windowsReachable && windowsPeerConnected
            ? "streaming"
            : active
              ? "waiting-windows"
              : "stopped",
        outputDevice: cfg.outputDevice,
        sampleRateHz: 48000,
        codecLabel: "PCM 32-bit float",
        serverPort: cfg.serverPort,
        macUdpPort: cfg.macUdpPort,
        manualOverride,
        autoManageWithMode: cfg.autoManageWithMode,
        audioOnWindowsMode: cfg.audioOnWindowsMode,
        restoreMonitorAudioOnOff: cfg.restoreMonitorAudioOnOff,
        lastEvent: null,
        lastChangedAt: null,
      };
    },
    async start(_cfg, opts) {
      if (opts?.manual !== undefined) manualOverride = opts.manual ? "on" : null;
      events.push(opts?.manual ? "audio:start:manual" : "audio:start");
      active = true;
      windowsPeerConnected = windowsReachable;
      return {
        ok: true,
        active: true,
        state: windowsReachable ? "streaming" : "waiting-windows",
        windowsSynced: windowsReachable,
      };
    },
    async stop(cfg, opts) {
      if (opts?.manual !== undefined) manualOverride = opts.manual ? "off" : null;
      events.push(opts?.manual ? "audio:stop:manual" : "audio:stop");
      active = false;
      windowsPeerConnected = false;
      return {
        ok: true,
        active: false,
        state: "stopped",
        windowsSynced: windowsReachable,
        windowsRestoredMonitor:
          windowsReachable && (opts?.restoreMonitorAudio ?? cfg.restoreMonitorAudioOnOff),
      };
    },
    async syncWindowsOnly() {
      events.push("audio:sync-win");
      windowsPeerConnected = windowsReachable;
      return { ok: windowsReachable, synced: windowsReachable };
    },
    getManualOverride: () => manualOverride,
    clearManualOverride: () => {
      manualOverride = null;
    },
  };

  return {
    controller,
    events,
    setActive: (v: boolean) => {
      active = v;
      windowsPeerConnected = v && windowsReachable;
    },
    setWindowsReachable: (v: boolean) => {
      windowsReachable = v;
      if (!v) windowsPeerConnected = false;
    },
  };
}

export function makeMockKvm(initialRunning = false) {
  let running = initialRunning;
  let windowsReachable = true;
  let windowsClientConnected = initialRunning;
  let manualOverride: KvmManualOverride = null;
  let watcherState: PbpWatcherState = "idle";
  let lastEvent: string | null = null;
  const events: string[] = [];

  const controller: KvmController = {
    async getStatus(split: SplitModeConfig): Promise<KvmStatus> {
      return {
        deskflowInstalled: true,
        plistInstalled: true,
        tlsCertPresent: true,
        serverRunning: running,
        portListening: running,
        windowsReachable,
        windowsClientConnected: running && windowsReachable && windowsClientConnected,
        windowsHost: split.windowsHost,
        deskflowPort: split.deskflowPort,
        layout: split.layout,
        autoWatchPbp: split.autoWatchPbp,
        autoManageDeskflow: split.autoManageDeskflow,
        manualOverride,
        watcherState,
        lastEvent,
        lastChangedAt: null,
      };
    },
    async writeConfigs(split) {
      events.push(`write:${split.layout}:${split.swapCmdCtrlOnWindows}`);
      return {
        ok: true,
        settingsFile: "/tmp/Deskflow.conf",
        layoutFile: "/tmp/deskflow-server.conf",
      };
    },
    async start(split, opts) {
      if (opts?.manual !== undefined) manualOverride = opts.manual ? "on" : null;
      events.push(opts?.manual ? `start:${split.layout}:manual` : `start:${split.layout}`);
      running = true;
      windowsClientConnected = windowsReachable;
      return { ok: true, running: true, windowsSynced: windowsReachable };
    },
    async stop(_split, opts) {
      if (opts?.manual !== undefined) manualOverride = opts.manual ? "off" : null;
      events.push(opts?.manual ? "stop:manual" : "stop");
      running = false;
      windowsClientConnected = false;
      return { ok: true, running: false, windowsSynced: windowsReachable };
    },
    async restart(split) {
      events.push(`restart:${split.layout}`);
      running = true;
      windowsClientConnected = windowsReachable;
      return { ok: true, running: true, windowsSynced: windowsReachable };
    },
    async syncWindowsOnly() {
      events.push("kvm:sync-win");
      windowsClientConnected = windowsReachable;
      return { ok: windowsReachable, synced: windowsReachable };
    },
    async probeWindows() {
      return windowsReachable;
    },
    async wakeWindows() {
      events.push("wake");
      return { ok: true, via: "panedeck-hw-wol" };
    },
    getManualOverride: () => manualOverride,
    clearManualOverride: () => {
      manualOverride = null;
    },
    noteWatcherState(st, ev) {
      watcherState = st;
      if (ev) lastEvent = ev;
    },
  };

  return {
    controller,
    events,
    setRunning: (v: boolean) => {
      running = v;
      windowsClientConnected = v && windowsReachable;
    },
    setWindowsReachable: (v: boolean) => {
      windowsReachable = v;
      if (!v) windowsClientConnected = false;
    },
  };
}

export function makeDisplay(overrides: Partial<DisplaySummary> = {}): DisplaySummary {
  return {
    name: "PHL 499P9",
    resolution: "5120 × 1440",
    refreshHz: 70,
    asleep: false,
    pixelWidth: 5120,
    pixelHeight: 1440,
    physicalCount: 2,
    mirrored: true,
    ghostExtendedRisk: false,
    pbpDetected: false,
    edidPnp: "PHL",
    aspectRatio: "32:9",
    ...overrides,
  };
}
