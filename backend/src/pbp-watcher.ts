import type { AudioController } from "./audio";
import type { AudioShareConfig, PeerRelayConfig, SplitModeConfig } from "./config";
import type { DisplaySummary } from "./ddc";
import type { KvmController } from "./kvm";
import type { SystemLogger } from "./logger";

interface PbpWatcherOptions {
  getSplitConfig: () => SplitModeConfig;
  getAudioConfig?: () => AudioShareConfig;
  getPeerRelayConfig?: () => PeerRelayConfig;
  inspectDisplay: () => Promise<DisplaySummary>;
  kvm: KvmController;
  audio?: AudioController;
  autoMirror?: () => Promise<unknown>;
  onStateChanged?: (reason: string) => void;
  logger?: SystemLogger;
  intervalMs?: number;
}

async function handlePbpActive(
  opts: PbpWatcherOptions,
  split: SplitModeConfig,
  audioCfg: AudioShareConfig | undefined,
  peerRelay: PeerRelayConfig | undefined,
  enteredPbp: boolean,
  firstSightPbp: boolean,
  aborted: () => boolean
) {
  opts.kvm.noteWatcherState("pbp-active");
  if (enteredPbp) {
    opts.kvm.clearManualOverride();
    opts.audio?.clearManualOverride();
  }
  if (enteredPbp || firstSightPbp) {
    if (
      split.autoStartDeskflowOnSplit &&
      split.autoManageDeskflow &&
      opts.kvm.getManualOverride() !== "off"
    ) {
      const st = await opts.kvm.getStatus(split);
      if (aborted()) return;
      if (!st.serverRunning) {
        await opts.kvm.start(split, { windowsSshAlias: audioCfg?.windowsSshAlias, peerRelay });
        if (aborted()) return;
        opts.kvm.noteWatcherState("pbp-active", "PBP detected · Auto-started Deskflow");
        opts.logger?.info("pbp-watcher", "kvm.auto_start", "PBP detected, auto-started Deskflow");
        opts.onStateChanged?.("pbp_kvm_auto_start");
      }
    } else if (!split.autoStartDeskflowOnSplit && opts.kvm.getManualOverride() !== "on") {
      const st = await opts.kvm.getStatus(split);
      if (aborted()) return;
      if (st.serverRunning) {
        await opts.kvm.stop(split, { windowsSshAlias: audioCfg?.windowsSshAlias, peerRelay });
        if (aborted()) return;
        opts.kvm.noteWatcherState(
          "pbp-active",
          "PBP detected · Paused Deskflow (manual toggle stays open)"
        );
        opts.logger?.info(
          "pbp-watcher",
          "kvm.split_default_off",
          "PBP detected, stopped Deskflow per split policy (manual toggle stays open)"
        );
        opts.onStateChanged?.("pbp_kvm_split_default_off");
      }
    }
  }
  if (
    (enteredPbp || firstSightPbp) &&
    opts.audio &&
    audioCfg?.autoManageWithMode &&
    opts.audio.getManualOverride() !== "off"
  ) {
    const ast = await opts.audio.getStatus(audioCfg);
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
  aborted: () => boolean
) {
  opts.kvm.clearManualOverride();
  opts.audio?.clearManualOverride();
  if (split.autoManageDeskflow) {
    const st = await opts.kvm.getStatus(split);
    if (aborted()) return;
    if (st.serverRunning) {
      await opts.kvm.stop(split, { windowsSshAlias: audioCfg?.windowsSshAlias, peerRelay });
      if (aborted()) return;
      opts.kvm.noteWatcherState(
        "fullscreen",
        "Fullscreen display detected · Paused Deskflow to prevent ghost edge"
      );
      opts.logger?.info("pbp-watcher", "kvm.auto_stop", "Fullscreen 5120x1440 detected, stopped Deskflow");
      opts.onStateChanged?.("fullscreen_kvm_auto_stop");
    }
  }
  if (opts.audio && audioCfg?.autoManageWithMode) {
    const ast = await opts.audio.getStatus(audioCfg);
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
  aborted: () => boolean
) {
  if (opts.kvm.getManualOverride() !== "off") {
    const kst = await opts.kvm.getStatus(split);
    if (aborted()) return;
    if (kst.serverRunning && !kst.windowsClientConnected) {
      await opts.kvm.syncWindowsOnly(split, audioCfg?.windowsSshAlias, peerRelay);
      if (aborted()) return;
      opts.logger?.info("pbp-watcher", "kvm.sync_peer", "Peer came online while Deskflow active, synced client");
      opts.onStateChanged?.("peer_online_kvm_sync");
    }
  }
  if (opts.audio && audioCfg && opts.audio.getManualOverride() !== "off") {
    const ast = await opts.audio.getStatus(audioCfg);
    if (aborted()) return;
    if (ast.active && !ast.windowsPeerConnected) {
      await opts.audio.syncWindowsOnly(audioCfg, peerRelay);
      if (aborted()) return;
      opts.logger?.info("pbp-watcher", "audio.sync_peer", "Peer came online while audio active, synced sender");
      opts.onStateChanged?.("peer_online_audio_sync");
    }
  }
}

export function createPbpWatcher(opts: PbpWatcherOptions) {
  const intervalMs = opts.intervalMs ?? 4000;
  let timer: ReturnType<typeof setInterval> | null = null;
  let busy = false;
  let lastPbp: boolean | null = null;
  let lastWindowsOnline: boolean | null = null;
  let syncEpoch = 0;
  let activeTransitions = 0;

  const tick = async () => {
    if (busy || activeTransitions > 0) return;
    busy = true;
    const epoch = syncEpoch;
    const aborted = () => activeTransitions > 0 || syncEpoch !== epoch;
    try {
      const split = opts.getSplitConfig();
      const audioCfg = opts.getAudioConfig?.();
      const peerRelay = opts.getPeerRelayConfig?.();
      if (!split.autoWatchPbp) {
        opts.kvm.noteWatcherState("disabled");
        return;
      }
      const display = await opts.inspectDisplay();
      if (aborted() || display.asleep) return;
      if (display.ghostExtendedRisk && opts.autoMirror) {
        await opts.autoMirror().catch(() => undefined);
        opts.logger?.info("pbp-watcher", "display.auto_mirror", "Collapsed dual-cable ghost extended display");
        opts.onStateChanged?.("display_auto_mirror");
        if (aborted()) return;
      }

      const windowsOnline = await opts.kvm.probeWindows(split);
      if (aborted()) return;

      if (display.pbpDetected) {
        const prevPbp = lastPbp;
        await handlePbpActive(opts, split, audioCfg, peerRelay, prevPbp === false, prevPbp === null, aborted);
        if (!aborted()) {
          lastPbp = true;
          if (prevPbp === false) opts.onStateChanged?.("pbp_entered");
        }
      } else if (display.pixelWidth === 5120) {
        opts.kvm.noteWatcherState("fullscreen");
        const prevPbp = lastPbp;
        if (prevPbp === true) {
          await handleFullscreenExit(opts, split, audioCfg, peerRelay, aborted);
        }
        if (!aborted()) {
          lastPbp = false;
          if (prevPbp === true) opts.onStateChanged?.("pbp_exited");
        }
      } else {
        opts.kvm.noteWatcherState("watching");
      }

      if (lastWindowsOnline === false && windowsOnline) {
        await syncPeerCameOnline(opts, split, audioCfg, peerRelay, aborted);
      }
      if (!aborted()) lastWindowsOnline = windowsOnline;
    } finally {
      busy = false;
    }
  };

  const start = () => {
    if (timer) return;
    opts.kvm.noteWatcherState("watching");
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
    if (typeof inPbp === "boolean") {
      lastPbp = inPbp;
      opts.kvm.noteWatcherState(inPbp ? "pbp-active" : "fullscreen");
    }
  };

  const syncObservedPbp = (inPbp: boolean) => {
    syncEpoch++;
    lastPbp = inPbp;
    opts.kvm.noteWatcherState(inPbp ? "pbp-active" : "fullscreen");
  };

  return { start, stop, tick, syncObservedPbp, beginModeTransition, endModeTransition };
}
