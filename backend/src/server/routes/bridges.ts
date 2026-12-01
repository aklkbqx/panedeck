import { Elysia } from "elysia";
import type { AudioController } from "../../audio";
import {
  DANGEROUS_VCP_CODES,
  parseIntStrict,
  redactConfig,
  toHexByte,
  type MonitorConfig,
  type SplitLayout,
} from "../../config";
import type { UsbHubStatus } from "../../ddc";
import { sendLanWolPacket } from "../../remote-primary";
import type { AppContext } from "../context";

async function handleKvmStart(ctx: AppContext, set: { status?: number | string }) {
  const { kvm, store, logger, emitEvent, emitProgress } = ctx;
  const startedAt = Date.now();
  const config = store.read();
  emitProgress("kvm:toggle", "starting_kvm", startedAt);
  const providerOpt =
    config.modules.kvmProvider !== "deskflow" ? { provider: config.modules.kvmProvider } : {};
  const res = await kvm.start(config.split, {
    manual: true,
    windowsSshAlias: config.audio.windowsSshAlias,
    peerRelay: config.peerRelay,
    ...providerOpt,
  });
  if (res.relayError) {
    logger.warn("relay", "relay.kvm_fallback", `Windows Relay /kvm/start failed (${res.relayError}); fell back to SSH`, {
      ok: res.ok,
      meta: { action: "start", relayError: res.relayError, via: res.windowsVia },
    });
  }
  const status =
    config.modules.kvmProvider !== "deskflow"
      ? await kvm.getStatus(config.split, config.modules.kvmProvider)
      : await kvm.getStatus(config.split);
  const durationMs = Date.now() - startedAt;
  logger.record({
    level: res.ok ? "info" : "error",
    category: "kvm",
    action: "kvm.start",
    ok: res.ok,
    durationMs,
    message: res.ok
      ? status.windowsClientConnected
        ? "Deskflow KVM started and peer connected"
        : "Deskflow KVM server started (waiting for peer)"
      : `Deskflow KVM failed to start: ${res.error ?? "unknown"}`,
    meta: {
      manual: true,
      running: res.running,
      windowsSynced: res.windowsSynced,
      windowsVia: res.windowsVia,
      windowsClientConnected: status.windowsClientConnected,
      error: res.error,
    },
  });
  if (!res.ok) set.status = 502;
  emitEvent("kvm_changed", { action: "start", kvm: status });
  return { ...res, kvm: status, durationMs };
}

async function handleKvmStop(ctx: AppContext) {
  const { kvm, store, logger, emitEvent, emitProgress } = ctx;
  const startedAt = Date.now();
  const config = store.read();
  emitProgress("kvm:toggle", "stopping_kvm", startedAt);
  const providerOpt =
    config.modules.kvmProvider !== "deskflow" ? { provider: config.modules.kvmProvider } : {};
  const res = await kvm.stop(config.split, {
    manual: true,
    windowsSshAlias: config.audio.windowsSshAlias,
    peerRelay: config.peerRelay,
    ...providerOpt,
  });
  if (res.relayError) {
    logger.warn("relay", "relay.kvm_fallback", `Windows Relay /kvm/stop failed (${res.relayError}); fell back to SSH`, {
      ok: res.ok,
      meta: { action: "stop", relayError: res.relayError, via: res.windowsVia },
    });
  }
  const status =
    config.modules.kvmProvider !== "deskflow"
      ? await kvm.getStatus(config.split, config.modules.kvmProvider)
      : await kvm.getStatus(config.split);
  const durationMs = Date.now() - startedAt;
  logger.record({
    level: res.ok ? "info" : "warn",
    category: "kvm",
    action: "kvm.stop",
    ok: res.ok,
    durationMs,
    message: res.ok ? "Deskflow KVM stopped" : "Deskflow KVM stop incomplete",
    meta: { manual: true, running: res.running, windowsSynced: res.windowsSynced, windowsVia: res.windowsVia },
  });
  emitEvent("kvm_changed", { action: "stop", kvm: status });
  return { ...res, kvm: status, durationMs };
}

async function handleAudioStart(ctx: AppContext, set: { status?: number | string }) {
  const { audio, store, logger, emitEvent, emitProgress } = ctx;
  const startedAt = Date.now();
  const config = store.read();
  emitProgress("audio:toggle", "starting_audio", startedAt);
  const res = await audio.start(config.audio, {
    manual: true,
    direction: "auto",
    peerRelay: config.peerRelay,
  });
  if (res.relayError) {
    logger.warn("relay", "relay.audio_fallback", `Windows Relay /audio/start failed (${res.relayError}); fell back to SSH`, {
      ok: res.ok,
      meta: { action: "start", direction: res.direction, relayError: res.relayError, via: res.windowsVia },
    });
  }
  const status = await audio.getStatus(config.audio);
  const durationMs = Date.now() - startedAt;
  logger.record({
    level: res.ok ? "info" : "error",
    category: "audio",
    action: "audio.start",
    ok: res.ok,
    durationMs,
    message: res.ok
      ? `48 kHz audio bridge active (${status.state}, ${res.direction ?? "win-to-mac"})`
      : `Audio bridge start failed: ${res.error ?? "unknown"}`,
    meta: {
      manual: true,
      direction: res.direction ?? status.direction,
      state: status.state,
      windowsSynced: res.windowsSynced,
      windowsVia: res.windowsVia,
      error: res.error,
    },
  });
  if (!res.ok) set.status = 502;
  emitEvent("audio_changed", { action: "start", direction: res.direction ?? status.direction, audio: status });
  return { ...res, audio: status, durationMs };
}

async function handleAudioStop(ctx: AppContext) {
  const { audio, store, logger, emitEvent, emitProgress } = ctx;
  const startedAt = Date.now();
  const config = store.read();
  emitProgress("audio:toggle", "stopping_audio", startedAt);
  const res = await audio.stop(config.audio, { manual: true, peerRelay: config.peerRelay });
  if (res.relayError) {
    logger.warn("relay", "relay.audio_fallback", `Windows Relay /audio/stop failed (${res.relayError}); fell back to SSH`, {
      ok: res.ok,
      meta: { action: "stop", relayError: res.relayError, via: res.windowsVia },
    });
  }
  const status = await audio.getStatus(config.audio);
  const durationMs = Date.now() - startedAt;
  logger.record({
    level: res.ok ? "info" : "warn",
    category: "audio",
    action: "audio.stop",
    ok: res.ok,
    durationMs,
    message: res.ok ? "48 kHz audio bridge stopped" : "Audio bridge stop incomplete",
    meta: {
      manual: true,
      state: status.state,
      windowsSynced: res.windowsSynced,
      windowsVia: res.windowsVia,
      windowsRestoredMonitor: res.windowsRestoredMonitor,
    },
  });
  emitEvent("audio_changed", { action: "stop", audio: status });
  return { ...res, audio: status, durationMs };
}

async function handleWorkflowStopAll(ctx: AppContext) {
  const { kvm, audio, store, logger, emitEvent, emitProgress } = ctx;
  const startedAt = Date.now();
  const config = store.read();
  emitProgress("workflow:stop-all", "stopping_bridges", startedAt);
  const [kvmRes, audioRes] = await Promise.all([
    kvm.stop(config.split, { manual: true, windowsSshAlias: config.audio.windowsSshAlias, peerRelay: config.peerRelay }),
    audio.stop(config.audio, { manual: true, peerRelay: config.peerRelay }),
  ]);
  const [kvmStatus, audioStatus] = await Promise.all([kvm.getStatus(config.split), audio.getStatus(config.audio)]);
  const durationMs = Date.now() - startedAt;
  const ok = kvmRes.ok && audioRes.ok;
  logger.record({
    level: ok ? "info" : "warn",
    category: "system",
    action: "workflow.stop_all",
    ok,
    durationMs,
    message: ok ? "Stopped KVM and 48 kHz audio bridges" : "Partial stop on workflow bridges",
    meta: { kvmRunning: kvmStatus.serverRunning, kvmVia: kvmRes.windowsVia, audioState: audioStatus.state, audioVia: audioRes.windowsVia },
  });
  emitEvent("kvm_changed", { action: "stop", kvm: kvmStatus });
  emitEvent("audio_changed", { action: "stop", audio: audioStatus });
  return { ok, kvm: kvmStatus, audio: audioStatus, durationMs };
}

async function resolvePostSwapLayout(
  ctx: AppContext,
  cur: MonitorConfig,
  toggledLayout: SplitLayout,
  usbBefore: UsbHubStatus,
  usbAfter: UsbHubStatus
): Promise<SplitLayout> {
  // Ground truth #1: monitor USB-C KVM Auto follows the Left (Main) PBP source on Philips 499P9H
  if (usbAfter.hubAttachedToMac !== usbBefore.hubAttachedToMac) {
    return usbAfter.hubAttachedToMac ? "mac-left" : "mac-right";
  }
  // Ground truth #2: read 0x60 preferring Peer Relay so degraded Apple Silicon USB-C phantom 0x60=17 cannot lock mac-right
  const peerConfigured = ctx.isPeerRelayConfigured(cur);
  if (!peerConfigured && ctx.isLocalDdcSilentFast(cur)) {
    return toggledLayout;
  }
  const cur60 = await ctx.readBestVcp(cur, "0x60", {
    preferPeer: peerConfigured,
    timeoutMs: 900,
    learnSilent: true,
  });
  const mainInput = typeof cur60.current === "number" ? cur60.current : null;
  if (
    mainInput === cur.modes.mac.inputVcp ||
    (typeof cur.modes.mac.usbBounceInputVcp === "number" && mainInput === cur.modes.mac.usbBounceInputVcp)
  ) {
    return "mac-left";
  }
  if (mainInput === cur.modes.windows.inputVcp) {
    return "mac-right";
  }
  return toggledLayout;
}

async function handleKvmSwapLayout(ctx: AppContext) {
  const {
    ddc,
    kvm,
    audio,
    store,
    logger,
    checkUsb,
    checkDisplay,
    waitMs,
    emitEvent,
    emitProgress,
    invalidateDdcCache,
    readBestVcp,
    writeBestVcp,
  } = ctx;
  const startedAt = Date.now();
  invalidateDdcCache();
  emitProgress("kvm:swap", "swapping_sides", startedAt);
  const cur = store.read();
  const toggledLayout: SplitLayout = cur.split.layout === "mac-left" ? "mac-right" : "mac-left";
  let nextLayout: SplitLayout = toggledLayout;
  let pbpSwapped = false;
  const usbBefore = await checkUsb();

  const display = await checkDisplay();
  let inPbp = display.pbpDetected;
  if (!inPbp && cur.split.pbpOnVcp) {
    const pbpCheck = await readBestVcp(cur, cur.split.pbpOnVcp, { timeoutMs: 900, learnSilent: true });
    if (typeof pbpCheck.current === "number" && pbpCheck.current > 0) inPbp = true;
  }

  if (inPbp && cur.split.pbpSwapVcp && cur.split.pbpSwapValue !== null) {
    const swapRes = await writeBestVcp(cur, cur.split.pbpSwapVcp, cur.split.pbpSwapValue, { learnSilent: true });
    pbpSwapped = swapRes.ok;
    if (pbpSwapped) {
      await waitMs(1100);
      const macUsbCode =
        cur.modes.mac.usbVcp && cur.modes.mac.usbValue !== null && cur.modes.mac.usbValue !== undefined
          ? parseIntStrict(cur.modes.mac.usbVcp, 0, 255)
          : null;
      if (
        macUsbCode !== null &&
        cur.modes.mac.usbValue !== null &&
        cur.modes.mac.usbValue !== undefined &&
        !DANGEROUS_VCP_CODES.has(macUsbCode)
      ) {
        await writeBestVcp(cur, toHexByte(macUsbCode), cur.modes.mac.usbValue, { learnSilent: true });
      }
      const dispAfter = await checkDisplay();
      if (dispAfter.ghostExtendedRisk) await ddc.run(["mirror"]);
    }
  }

  let usbAfter = await checkUsb();
  if (pbpSwapped && usbAfter.hubAttachedToMac === usbBefore.hubAttachedToMac) {
    await waitMs(400);
    for (let i = 0; i < 5; i++) {
      usbAfter = await checkUsb();
      if (usbAfter.hubAttachedToMac !== usbBefore.hubAttachedToMac) break;
      if (i < 4) await waitMs(350);
    }
  }
  if (pbpSwapped) {
    nextLayout = await resolvePostSwapLayout(ctx, cur, toggledLayout, usbBefore, usbAfter);
  }
  const usbMovedToPeer = Boolean(pbpSwapped && nextLayout === "mac-right" && !usbAfter.hubAttachedToMac);

  const next = store.patch({
    split: {
      ...cur.split,
      layout: nextLayout,
      subtitle:
        nextLayout === "mac-left"
          ? "Primary Left · Peer Right + LAN KVM"
          : "Peer Left · Primary Right + LAN KVM",
    },
  });

  const beforeStatus = await kvm.getStatus(next.split);
  await kvm.writeConfigs(next.split);
  if (beforeStatus.serverRunning) {
    // Allow macOS WindowServer/CoreGraphics event queue to settle after PBP display/USB reconfiguration
    if (pbpSwapped) await waitMs(450);
    await kvm.restart(next.split, { windowsSshAlias: next.audio.windowsSshAlias, peerRelay: next.peerRelay });
  }

  let afterAudio: Awaited<ReturnType<AudioController["getStatus"]>> | undefined;
  if (pbpSwapped && usbAfter.hubAttachedToMac !== usbBefore.hubAttachedToMac) {
    const curAudio = await audio.getStatus(next.audio);
    if (
      usbAfter.hubAttachedToMac &&
      audio.ensureMacOutput &&
      next.audio.outputDevice &&
      next.audio.outputDevice !== "System Default"
    ) {
      await audio.ensureMacOutput(next.audio);
    }
    if (curAudio.active && next.modules.audio && next.modules.audioProvider === "sonobus-aoo") {
      await audio.start(next.audio, { direction: "auto", peerRelay: next.peerRelay });
    }
    afterAudio = await audio.getStatus(next.audio);
    emitEvent("audio_changed", { action: afterAudio.active ? "start" : "stop", audio: afterAudio });
  }

  const afterStatus = await kvm.getStatus(next.split);
  const durationMs = Date.now() - startedAt;
  if (usbMovedToPeer) {
    logger.warn("kvm", "kvm.swap_usb_detached", `Swapped layout to ${nextLayout}; monitor USB hub moved to Peer Host`, {
      durationMs,
      meta: { layout: nextLayout, hubAttachedToMac: usbAfter.hubAttachedToMac, serverRunning: afterStatus.serverRunning },
    });
  } else {
    logger.info("kvm", "kvm.swap_layout", `Swapped layout to ${nextLayout}`, {
      durationMs,
      meta: { layout: nextLayout, pbpSwapped, serverRunning: afterStatus.serverRunning },
    });
  }
  emitEvent("state_changed", { reason: "kvm_swap", layout: nextLayout, usbMovedToPeer });
  return {
    ok: true as const,
    layout: nextLayout,
    pbpSwapped,
    usbMovedToPeer,
    usbHub: usbAfter,
    ...(afterAudio ? { audio: afterAudio } : {}),
    kvm: afterStatus,
    config: redactConfig(next),
    durationMs,
  };
}

async function handleWindowsWake(ctx: AppContext, set: { status?: number | string }) {
  const { ddc, kvm, store, logger } = ctx;
  const startedAt = Date.now();
  const cfg = store.read();
  const peerMac =
    cfg.hosts.find((h) => h.role === "peer" && h.wolMac)?.wolMac ?? cfg.hosts.find((h) => h.wolMac)?.wolMac;
  const res = await kvm.wakeWindows({ mac: peerMac, ddc });
  const durationMs = Date.now() - startedAt;
  logger.record({
    level: res.ok ? "info" : "error",
    category: "kvm",
    action: "wol.wake",
    ok: res.ok,
    durationMs,
    message: res.ok ? `Manual Wake-on-LAN sent via ${res.via}` : `Manual Wake-on-LAN failed: ${res.error ?? "error"}`,
    meta: { via: res.via, error: res.error },
  });
  if (!res.ok) set.status = 502;
  return { ...res, durationMs };
}

async function handlePrimaryWake(ctx: AppContext, set: { status?: number | string }) {
  const { store, logger } = ctx;
  const startedAt = Date.now();
  const cfg = store.read();
  const primaryMac = cfg.hosts.find((h) => h.role === "primary" && h.wolMac)?.wolMac;
  if (!primaryMac) {
    set.status = 400;
    return { ok: false as const, via: "none", error: "primary_wol_mac_not_configured", durationMs: 0 };
  }
  const res = await sendLanWolPacket(primaryMac);
  const durationMs = Date.now() - startedAt;
  logger.record({
    level: res.ok ? "info" : "error",
    category: "kvm",
    action: "wol.wake_primary",
    ok: res.ok,
    durationMs,
    message: res.ok ? "Primary Host Wake-on-LAN sent via LAN UDP" : `Primary Host Wake-on-LAN failed: ${res.error ?? "error"}`,
    meta: { targets: res.targets, error: res.error },
  });
  if (!res.ok) set.status = 502;
  return { ok: res.ok, via: res.ok ? "hub-udp" : "none", ...(res.error ? { error: res.error } : {}), durationMs };
}

export function createBridgeRoutes(ctx: AppContext) {
  const { kvm, audio, store } = ctx;
  return new Elysia({ prefix: "/api" })
    .get("/kvm/status", async () => {
      const config = store.read();
      const st =
        config.modules.kvmProvider !== "deskflow"
          ? await kvm.getStatus(config.split, config.modules.kvmProvider)
          : await kvm.getStatus(config.split);
      return { ok: true as const, kvm: { ...st, provider: st.provider ?? config.modules.kvmProvider } };
    })
    .post("/kvm/start", ({ set }) => handleKvmStart(ctx, set))
    .post("/kvm/stop", () => handleKvmStop(ctx))
    .get("/audio/status", async () => ({ ok: true as const, audio: await audio.getStatus(store.read().audio) }))
    .post("/audio/start", ({ set }) => handleAudioStart(ctx, set))
    .post("/audio/stop", () => handleAudioStop(ctx))
    .post("/workflow/stop-all", () => handleWorkflowStopAll(ctx))
    .post("/kvm/swap-layout", () => handleKvmSwapLayout(ctx))
    .post("/windows/wake", ({ set }) => handleWindowsWake(ctx, set))
    .post("/primary/wake", ({ set }) => handlePrimaryWake(ctx, set));
}
