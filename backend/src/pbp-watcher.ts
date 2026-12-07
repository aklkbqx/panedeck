import type { AudioController } from "./audio";
import type {
  AudioShareConfig,
  KvmProvider,
  ModulesConfig,
  PeerRelayConfig,
  SplitModeConfig,
} from "./config";
import type { DisplaySummary, UsbHubStatus } from "./ddc";
import type { KvmController, PbpWatcherState } from "./kvm";
import type { SystemLogger } from "./logger";
import {
  loadCommunityProfiles,
  matchMonitorProfile,
  resolveEffectiveDisplayName,
  type MonitorProfile,
} from "./profiles";

interface PbpWatcherOptions {
  getSplitConfig: () => SplitModeConfig;
  getAudioConfig?: () => AudioShareConfig;
  getPeerRelayConfig?: () => PeerRelayConfig;
  getModulesConfig?: () => ModulesConfig;
  getProfile?: () => MonitorProfile | undefined;
  getMonitorName?: () => string;
  inspectDisplay: () => Promise<DisplaySummary>;
  inspectUsb?: () => Promise<UsbHubStatus & { ok?: boolean }>;
  kvm: KvmController;
  audio?: AudioController;
  autoMirror?: () => Promise<unknown>;
  onStateChanged?: (reason: string) => void;
  logger?: SystemLogger;
  intervalMs?: number;
}

interface WatcherPolicy {
  kvmProvider: KvmProvider;
  kvmActive: boolean;
  audioActive: boolean;
}

function resolveWatcherPolicy(
  opts: PbpWatcherOptions,
  audioCfg: AudioShareConfig | undefined
): WatcherPolicy {
  const modules = opts.getModulesConfig?.();
  const kvmProvider: KvmProvider = modules?.kvmProvider ?? "deskflow";
  const kvmActive = modules
    ? modules.kvm && kvmProvider !== "none" && kvmProvider !== "hardware-usb"
    : true;
  const audioProvider = modules?.audioProvider ?? "sonobus-aoo";
  const audioActive = Boolean(
    opts.audio &&
      audioCfg?.autoManageWithMode &&
      (!modules || (modules.audio && audioProvider === "sonobus-aoo"))
  );
  return { kvmProvider, kvmActive, audioActive };
}

let cachedProfilesForWatcher: { list: MonitorProfile[]; at: number } | null = null;
function getWatcherProfiles(): MonitorProfile[] {
  const now = Date.now();
  if (cachedProfilesForWatcher && now - cachedProfilesForWatcher.at < 60_000) {
    return cachedProfilesForWatcher.list;
  }
  try {
    const list = loadCommunityProfiles();
    cachedProfilesForWatcher = { list, at: now };
    return list;
  } catch {
    return cachedProfilesForWatcher?.list ?? [];
  }
}

function isFullscreenNativeDisplay(
  display: DisplaySummary,
  explicitProfile?: MonitorProfile,
  configuredMonitorName?: string
): boolean {
  if (display.asleep || display.edidMissing || display.pbpDetected) return false;
  const w = display.pixelWidth;
  if (!w || w <= 0) return false;
  const effectiveName = resolveEffectiveDisplayName(
    display.name,
    configuredMonitorName ?? explicitProfile?.displayName
  );
  const profile =
    explicitProfile ??
    matchMonitorProfile({
      displayName: effectiveName,
      edidPnp: display.edidPnp,
      edidProductCode: display.edidProductCode,
      profiles: getWatcherProfiles(),
    }).profile;
  if (profile && profile.nativeWidth > 0 && profile.pbpVcp) {
    return Math.abs(w - profile.nativeWidth) <= 16 || w >= profile.nativeWidth;
  }
  return w >= 3440;
}

async function handlePbpActive(
  opts: PbpWatcherOptions,
  split: SplitModeConfig,
  audioCfg: AudioShareConfig | undefined,
  peerRelay: PeerRelayConfig | undefined,
  policy: WatcherPolicy,
  noteState: (state: PbpWatcherState, event?: string) => void,
  enteredPbp: boolean,
  firstSightPbp: boolean,
  aborted: () => boolean
) {
  noteState("pbp-active");
  if (enteredPbp) {
    opts.kvm.clearManualOverride();
    opts.audio?.clearManualOverride();
  }
  if (enteredPbp || firstSightPbp) {
    if (policy.kvmActive) {
      if (
        split.autoStartDeskflowOnSplit &&
        split.autoManageDeskflow &&
        opts.kvm.getManualOverride() !== "off"
      ) {
        const st = await opts.kvm.getStatus(split, policy.kvmProvider, peerRelay);
        if (aborted()) return;
        if (!st.serverRunning) {
          await opts.kvm.start(split, {
            windowsSshAlias: audioCfg?.windowsSshAlias,
            peerRelay,
            provider: policy.kvmProvider,
          });
          if (aborted()) return;
          noteState("pbp-active", "PBP detected · Auto-started Deskflow");
          opts.logger?.info("pbp-watcher", "kvm.auto_start", "PBP detected, auto-started Deskflow");
          opts.onStateChanged?.("pbp_kvm_auto_start");
        }
      } else if (!split.autoStartDeskflowOnSplit && opts.kvm.getManualOverride() !== "on") {
        const st = await opts.kvm.getStatus(split, policy.kvmProvider, peerRelay);
        if (aborted()) return;
        if (st.serverRunning) {
          await opts.kvm.stop(split, {
            windowsSshAlias: audioCfg?.windowsSshAlias,
            peerRelay,
            provider: policy.kvmProvider,
          });
          if (aborted()) return;
          noteState("pbp-active", "PBP detected · Paused Deskflow (manual toggle stays open)");
          opts.logger?.info(
            "pbp-watcher",
            "kvm.split_default_off",
            "PBP detected, stopped Deskflow per split policy (manual toggle stays open)"
          );
          opts.onStateChanged?.("pbp_kvm_split_default_off");
        }
      }
    }
  }
  if (
    (enteredPbp || firstSightPbp) &&
    policy.audioActive &&
    opts.audio &&
    audioCfg &&
    opts.audio.getManualOverride() !== "off"
  ) {
    const ast = await opts.audio.getStatus(audioCfg, peerRelay);
    if (aborted()) return;
    if (!ast.active) {
      await opts.audio.start(audioCfg, { peerRelay });
      if (aborted()) return;
      opts.logger?.info("pbp-watcher", "audio.auto_start", "PBP detected, started 48 kHz LAN audio");
      opts.onStateChanged?.("pbp_audio_auto_start");
    }
  }
}

async function handleFullscreenExit(
  opts: PbpWatcherOptions,
  split: SplitModeConfig,
  audioCfg: AudioShareConfig | undefined,
  peerRelay: PeerRelayConfig | undefined,
  policy: WatcherPolicy,
  noteState: (state: PbpWatcherState, event?: string) => void,
  aborted: () => boolean
) {
  opts.kvm.clearManualOverride();
  opts.audio?.clearManualOverride();
  if (policy.kvmActive && split.autoManageDeskflow) {
    const st = await opts.kvm.getStatus(split, policy.kvmProvider, peerRelay);
    if (aborted()) return;
    if (st.serverRunning) {
      await opts.kvm.stop(split, {
        windowsSshAlias: audioCfg?.windowsSshAlias,
        peerRelay,
        provider: policy.kvmProvider,
      });
      if (aborted()) return;
      noteState("fullscreen", "Fullscreen display detected · Paused Deskflow to prevent ghost edge");
      opts.logger?.info("pbp-watcher", "kvm.auto_stop", "Fullscreen 5120x1440 detected, stopped Deskflow");
      opts.onStateChanged?.("fullscreen_kvm_auto_stop");
    }
  }
  if (policy.audioActive && opts.audio && audioCfg) {
    const ast = await opts.audio.getStatus(audioCfg, peerRelay);
    if (aborted()) return;
    if (ast.active) {
      await opts.audio.stop(audioCfg, { peerRelay });
      if (aborted()) return;
      opts.logger?.info("pbp-watcher", "audio.auto_stop", "Fullscreen 5120x1440 detected, stopped 48 kHz LAN audio");
      opts.onStateChanged?.("fullscreen_audio_auto_stop");
    }
  }
}

async function syncPeerCameOnline(
  opts: PbpWatcherOptions,
  split: SplitModeConfig,
  audioCfg: AudioShareConfig | undefined,
  peerRelay: PeerRelayConfig | undefined,
  policy: WatcherPolicy,
  aborted: () => boolean
) {
  if (policy.kvmActive && split.autoManageDeskflow && opts.kvm.getManualOverride() !== "off") {
    const kst = await opts.kvm.getStatus(split, policy.kvmProvider, peerRelay);
    if (aborted()) return;
    if (kst.serverRunning && !kst.windowsClientConnected) {
      await opts.kvm.syncWindowsOnly(split, audioCfg?.windowsSshAlias, peerRelay);
      if (aborted()) return;
      opts.logger?.info("pbp-watcher", "kvm.sync_peer", "Peer came online while Deskflow active, synced client");
      opts.onStateChanged?.("peer_online_kvm_sync");
    }
  }
  if (policy.audioActive && opts.audio && audioCfg && opts.audio.getManualOverride() !== "off") {
    const ast = await opts.audio.getStatus(audioCfg, peerRelay);
    if (aborted()) return;
    if (ast.active && !ast.windowsPeerConnected) {
      await opts.audio.syncWindowsOnly(audioCfg, peerRelay);
      if (aborted()) return;
      opts.logger?.info("pbp-watcher", "audio.sync_peer", "Peer came online while audio active, synced sender");
      opts.onStateChanged?.("peer_online_audio_sync");
    }
  }
}

async function handlePrimarySleepDetachFromPbp(
  opts: PbpWatcherOptions,
  split: SplitModeConfig,
  audioCfg: AudioShareConfig | undefined,
  peerRelay: PeerRelayConfig | undefined,
  policy: WatcherPolicy,
  noteState: (state: PbpWatcherState, event?: string) => void,
  aborted: () => boolean
) {
  if (policy.kvmActive && split.autoManageDeskflow && opts.kvm.getManualOverride() !== "off") {
    const st = await opts.kvm.getStatus(split, policy.kvmProvider, peerRelay);
    if (aborted()) return;
    if (st.serverRunning) {
      await opts.kvm.stop(split, {
        windowsSshAlias: audioCfg?.windowsSshAlias,
        peerRelay,
        provider: policy.kvmProvider,
      });
      if (aborted()) return;
      noteState("watching", "Primary display asleep · Paused Deskflow");
      opts.logger?.info("pbp-watcher", "kvm.sleep_detach_stop", "Primary display slept from PBP, stopped Deskflow");
      opts.onStateChanged?.("pbp_sleep_kvm_stop");
    }
  }
  if (policy.audioActive && opts.audio && audioCfg && opts.audio.getManualOverride() !== "off") {
    const ast = await opts.audio.getStatus(audioCfg, peerRelay);
    if (aborted()) return;
    const loopbackActive = Boolean(
      ast.macLoopbackDevice &&
        ast.macDefaultOutput &&
        ast.macDefaultOutput.toLowerCase().includes(ast.macLoopbackDevice.toLowerCase())
    );
    if (ast.active || loopbackActive) {
      await opts.audio.stop(audioCfg, { peerRelay });
      if (aborted()) return;
      opts.logger?.info("pbp-watcher", "audio.sleep_detach_stop", "Primary display slept from PBP, stopped LAN audio");
      opts.onStateChanged?.("pbp_sleep_audio_stop");
    }
  }
}

export function createPbpWatcher(opts: PbpWatcherOptions) {
  const intervalMs = opts.intervalMs ?? 4000;
  let timer: ReturnType<typeof setInterval> | null = null;
  let busy = false;
  let lastPbp: boolean | null = null;
  let lastWindowsOnline: boolean | null = null;
  let consecutiveFullscreenSamples = 0;
  let autoMirrorCooldownUntil = 0;
  let syncEpoch = 0;
  let activeTransitions = 0;
  let lastNotedState: PbpWatcherState | null = null;
  let lastNotedEvent: string | undefined;

  const noteState = (state: PbpWatcherState, event?: string) => {
    if (state === lastNotedState && (event === undefined || event === lastNotedEvent)) {
      return;
    }
    lastNotedState = state;
    if (event !== undefined) lastNotedEvent = event;
    opts.kvm.noteWatcherState(state, event);
  };

  const tick = async () => {
    if (busy || activeTransitions > 0) return;
    busy = true;
    const epoch = syncEpoch;
    const aborted = () => activeTransitions > 0 || syncEpoch !== epoch;
    try {
      const split = opts.getSplitConfig();
      const audioCfg = opts.getAudioConfig?.();
      const peerRelay = opts.getPeerRelayConfig?.();
      const policy = resolveWatcherPolicy(opts, audioCfg);
      if (!split.autoWatchPbp) {
        noteState("disabled");
        return;
      }
      const display = await opts.inspectDisplay();
      if (aborted()) return;
      if (display.asleep) {
        consecutiveFullscreenSamples = 0;
        if (
          lastPbp === true &&
          display.physicalCount === 0 &&
          display.name !== "Primary Host Offline"
        ) {
          if (opts.inspectUsb) {
            const usb = await opts.inspectUsb();
            if (aborted()) return;
            if ((usb as { ok?: boolean }).ok === false) return;
          }
          await handlePrimarySleepDetachFromPbp(opts, split, audioCfg, peerRelay, policy, noteState, aborted);
          if (!aborted()) {
            lastPbp = false;
            opts.onStateChanged?.("pbp_sleep_detached");
          }
        }
        return;
      }
      if (display.ghostExtendedRisk && opts.autoMirror) {
        const now = Date.now();
        if (now >= autoMirrorCooldownUntil) {
          let mirroredOk = false;
          try {
            const mirrorRes = await opts.autoMirror();
            mirroredOk =
              mirrorRes === undefined ||
              mirrorRes === null ||
              (typeof mirrorRes === "object" && (mirrorRes as { ok?: unknown }).ok !== false);
          } catch {
            mirroredOk = false;
          }
          autoMirrorCooldownUntil = Date.now() + 30_000;
          if (mirroredOk) {
            opts.logger?.info("pbp-watcher", "display.auto_mirror", "Collapsed dual-cable ghost extended display");
            opts.onStateChanged?.("display_auto_mirror");
          } else {
            opts.logger?.warn("pbp-watcher", "display.auto_mirror_failed", "Auto-mirror attempt failed; backing off 30s");
          }
          if (aborted()) return;
        }
      } else if (!display.ghostExtendedRisk) {
        autoMirrorCooldownUntil = 0;
      }

      const windowsOnline =
        policy.kvmActive || policy.audioActive
          ? await opts.kvm.probeWindows(split, peerRelay)
          : false;
      if (aborted()) return;

      if (display.pbpDetected) {
        consecutiveFullscreenSamples = 0;
        const prevPbp = lastPbp;
        await handlePbpActive(
          opts,
          split,
          audioCfg,
          peerRelay,
          policy,
          noteState,
          prevPbp === false,
          prevPbp === null,
          aborted
        );
        if (!aborted()) {
          lastPbp = true;
          if (prevPbp === false) opts.onStateChanged?.("pbp_entered");
        }
      } else if (isFullscreenNativeDisplay(display, opts.getProfile?.(), opts.getMonitorName?.())) {
        consecutiveFullscreenSamples++;
        noteState("fullscreen");
        const prevPbp = lastPbp;
        if (prevPbp === true) {
          if (consecutiveFullscreenSamples >= 2) {
            await handleFullscreenExit(opts, split, audioCfg, peerRelay, policy, noteState, aborted);
            if (!aborted()) {
              lastPbp = false;
              opts.onStateChanged?.("pbp_exited");
            }
          }
        } else if (!aborted()) {
          lastPbp = false;
        }
      } else {
        consecutiveFullscreenSamples = 0;
        noteState("watching");
      }

      if (lastWindowsOnline === false && windowsOnline) {
        await syncPeerCameOnline(opts, split, audioCfg, peerRelay, policy, aborted);
      }
      if (!aborted()) lastWindowsOnline = windowsOnline;
    } finally {
      busy = false;
    }
  };

  const start = () => {
    if (timer) return;
    noteState("watching");
    timer = setInterval(() => {
      void tick();
    }, intervalMs);
  };

  const stop = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  };

  const beginModeTransition = () => {
    activeTransitions++;
    syncEpoch++;
  };

  const endModeTransition = (inPbp?: boolean) => {
    activeTransitions = Math.max(0, activeTransitions - 1);
    syncEpoch++;
    consecutiveFullscreenSamples = 0;
    if (typeof inPbp === "boolean") {
      lastPbp = inPbp;
      noteState(inPbp ? "pbp-active" : "fullscreen");
    }
  };

  const syncObservedPbp = (inPbp: boolean) => {
    syncEpoch++;
    consecutiveFullscreenSamples = 0;
    lastPbp = inPbp;
    noteState(inPbp ? "pbp-active" : "fullscreen");
  };

  return { start, stop, tick, syncObservedPbp, beginModeTransition, endModeTransition };
}
